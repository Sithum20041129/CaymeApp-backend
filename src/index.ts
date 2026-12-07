export interface Env {
	WP_BASE_URL: string;
}

const CORS_HEADERS: Record<string, string> = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
	'Access-Control-Allow-Headers': 'Content-Type',
	'Access-Control-Expose-Headers': 'X-WP-Total, X-WP-TotalPages, X-Page, X-Per-Page',
};

const DEFAULT_IMAGE_MAX_WIDTH = 1000;
const MIN_IMAGE_WIDTH = 64;
const MAX_IMAGE_WIDTH = 2000;
const IMAGE_CACHE_TTL = 86400; // 24 hours
const CATALOG_INDEX_TTL = 900; // 15 minutes
const CATEGORIES_CACHE_TTL = 900; // 15 minutes
const WSRV_ORIGIN = 'https://wsrv.nl';

const DEFAULT_PER_PAGE = 20;
const MAX_PER_PAGE = 100;

const BRAND_NAMES = [
	'Cayman Newlight',
	'Hyundai Lighting',
	'Luceva',
] as const;

type BrandName = (typeof BRAND_NAMES)[number];

const KNOWN_PRODUCT_TYPES = [
	'Pendant',
	'Ceiling',
	'Downlight',
	'Spot',
	'Track',
	'Magnetic Track',
	'Linear',
	'Panel',
	'Wall',
	'Floor',
	'Garden',
	'Lawn',
	'Inground',
	'Flood',
	'High Bay',
	'Step',
	'Strip',
	'Driver',
	'LED Bulb',
];

const UNIVERSAL_IMAGE_MIME_TYPES = new Set([
	'image/png',
	'image/jpeg',
	'image/gif',
]);

interface FormattedProduct {
	id: number;
	name: string;
	slug: string;
	permalink?: string;
	short_description: unknown;
	description: unknown;
	categories: { id: number; name: string; slug?: string }[];
	images: { id: number; alt: string; src: string }[];
}

interface RawWpCategory {
	id: number;
	name: string;
	slug: string;
	parent?: number;
	count?: number;
	image?: { src?: string; [key: string]: unknown } | null;
	[key: string]: unknown;
}

interface IndexedProduct {
	product: FormattedProduct;
	brand: BrandName;
	categories: string[];
	categoryIds: number[];
	categorySlugs: string[];
	powers: string[];
	colorTemperatures: string[];
	voltages: string[];
	searchHaystack: string;
}

interface FilterOptionsPayload {
	categories: string[];
	brands: BrandName[];
	productTypes: string[];
	powers: string[];
	colorTemperatures: string[];
	voltages: string[];
}

interface FilterMetadataPayload {
	totalProducts: number;
	brandSubcategories: Record<BrandName, string[]>;
	options: FilterOptionsPayload;
}

interface CatalogIndex {
	items: IndexedProduct[];
	filters: FilterMetadataPayload;
}

// Warm-isolate caches to avoid repeated edge cache JSON deserialization or parallel rebuilds
let memoryCatalogIndex: { key: string; data: CatalogIndex; expiresAt: number } | null = null;
let pendingCatalogIndex: { key: string; promise: Promise<CatalogIndex> } | null = null;

export default {
	async fetch(
		request: Request,
		env: Env,
		ctx: ExecutionContext
	): Promise<Response> {
		if (request.method === 'OPTIONS') {
			return new Response(null, { headers: CORS_HEADERS });
		}

		if (request.method !== 'GET' && request.method !== 'HEAD') {
			return jsonResponse({ error: 'Method not allowed' }, 405);
		}

		const isHead = request.method === 'HEAD';
		const cache = caches.default;
		const cacheKey = new Request(request.url, { method: 'GET' });
		const cached = await cache.match(cacheKey);
		if (cached) {
			const headers = new Headers(cached.headers);
			headers.set('X-Cache', 'HIT');
			for (const [k, v] of Object.entries(CORS_HEADERS)) {
				headers.set(k, v);
			}
			if (isHead) {
				await cached.body?.cancel();
			}
			return new Response(isHead ? null : cached.body, {
				status: cached.status,
				headers,
			});
		}

		const response = await handleGetRequest(request, env, ctx);

		const cacheControl = response.headers.get('Cache-Control') || '';
		if (response.status === 200 && cacheControl.includes('public')) {
			ctx.waitUntil(cache.put(cacheKey, response.clone()));
		}

		const headers = new Headers(response.headers);
		headers.set('X-Cache', 'MISS');
		if (isHead) {
			await response.body?.cancel();
		}
		return new Response(isHead ? null : response.body, {
			status: response.status,
			headers,
		});
	},
};

async function handleGetRequest(
	request: Request,
	env: Env,
	ctx: ExecutionContext
): Promise<Response> {
	const url = new URL(request.url);
	const workerOrigin = url.origin;

	try {
		// 1. Proxy, normalize & cache product images for universal iOS & Android compatibility
		if (url.pathname === '/api/image') {
			return await handleImageRequest(url, env);
		}

		// 2. Fetch product list (paginated, sorted, and optionally filtered on the backend)
		if (url.pathname === '/api/products') {
			return await handleProductsRequest(url, workerOrigin, env, ctx);
		}

		// 3. Fetch full-catalogue filter options & brand subcategories across all products
		if (url.pathname === '/api/filters') {
			const index = await loadCatalogIndex(workerOrigin, env, ctx);
			return jsonResponse(index.filters, 200, CATALOG_INDEX_TTL);
		}

		// 4. Fetch single product by ID (/api/products/123)
		const singleMatch = url.pathname.match(/^\/api\/products\/(\d+)$/);
		if (singleMatch) {
			const productId = singleMatch[1];
			const wpRes = await fetch(
				`${env.WP_BASE_URL}/wp-json/wc/store/v1/products/${productId}`,
				{
					headers: { 'User-Agent': 'CaymeMobileApp/1.0' },
					cf: { cacheTtl: 300, cacheEverything: true },
				}
			);

			if (!wpRes.ok) {
				return jsonResponse(
					{ error: 'Product not found', upstreamStatus: wpRes.status },
					wpRes.status
				);
			}

			const rawProduct = await wpRes.json();
			return jsonResponse(
				formatProduct(rawProduct, workerOrigin, env.WP_BASE_URL),
				200,
				300
			);
		}

		// 5. Fetch lighting categories & brands
		if (url.pathname === '/api/categories') {
			const rawCategories = await fetchAllWpCategories(env);
			const categories = rawCategories.map((cat) => ({
				...cat,
				image: cat.image?.src
					? {
							...cat.image,
							src: buildProxyImageUrl(
								workerOrigin,
								cat.image.src,
								env.WP_BASE_URL
							),
						}
					: cat.image,
			}));
			return jsonResponse(categories, 200, CATEGORIES_CACHE_TTL);
		}

		return jsonResponse({ error: 'Route not found' }, 404);
	} catch (err: any) {
		const status =
			typeof err?.status === 'number' && err.status >= 400 && err.status < 600
				? err.status
				: 500;
		return jsonResponse(
			{
				error: err?.message || 'Internal Server Error',
				...(err?.upstreamStatus ? { upstreamStatus: err.upstreamStatus } : {}),
			},
			status
		);
	}
}

async function handleProductsRequest(
	url: URL,
	workerOrigin: string,
	env: Env,
	ctx: ExecutionContext
): Promise<Response> {
	const page = parsePositiveInt(url.searchParams.get('page'), 1);
	const perPage = Math.min(
		parsePositiveInt(url.searchParams.get('per_page'), DEFAULT_PER_PAGE),
		MAX_PER_PAGE
	);

	const sort = (url.searchParams.get('sort') || 'newest').trim().toLowerCase();
	const rawCategory = (url.searchParams.get('category') || '').trim();
	const search = (url.searchParams.get('search') || '').trim();
	const brands = parseCsvParam(url.searchParams.get('brand'));
	const categories = parseCsvParam(rawCategory);
	const productTypes = parseCsvParam(url.searchParams.get('product_type'));
	const powers = parseCsvParam(url.searchParams.get('power'));
	const ccts = parseCsvParam(url.searchParams.get('cct'));
	const voltages = parseCsvParam(url.searchParams.get('voltage'));

	const hasSpecOrSearchFilters =
		search.length > 0 ||
		productTypes.length > 0 ||
		powers.length > 0 ||
		ccts.length > 0 ||
		voltages.length > 0;

	const isNumericCategoryOnly =
		rawCategory.length > 0 && /^\d+(,\d+)*$/.test(rawCategory);

	// Fast Path A: No rich filters (default browsing, pagination, sorting, or direct numeric category IDs)
	if (!hasSpecOrSearchFilters && brands.length === 0 && (rawCategory === '' || isNumericCategoryOnly)) {
		return await fetchDirectWpProductsPage({
			page,
			perPage,
			sort,
			categoryIds: rawCategory,
			workerOrigin,
			env,
		});
	}

	// Fast Path B: Brand and/or category name/slug filters only (no spec/search filters)
	// Resolve against WooCommerce categories to query WordPress directly in 1 upstream call
	if (!hasSpecOrSearchFilters && (brands.length > 0 || categories.length > 0)) {
		const wpCategories = await loadCachedWpCategories(workerOrigin, env, ctx);
		const resolvedIds = resolveDirectCategoryIds(brands, categories, wpCategories);
		if (resolvedIds !== null) {
			if (resolvedIds.length === 0) {
				return jsonResponse([], 200, 300, buildPaginationHeaders(0, page, perPage));
			}
			return await fetchDirectWpProductsPage({
				page,
				perPage,
				sort,
				categoryIds: resolvedIds.join(','),
				categoryOperator: 'in',
				workerOrigin,
				env,
			});
		}
	}

	// Indexed Path: Full-catalogue backend filtering (specs, product types, search, or complex combinations)
	const index = await loadCatalogIndex(workerOrigin, env, ctx);
	const filtered = filterIndexedProducts(index.items, {
		search,
		brands,
		categories,
		productTypes,
		powers,
		ccts,
		voltages,
		sort,
	});

	const total = filtered.length;
	const start = (page - 1) * perPage;
	const pageItems = filtered.slice(start, start + perPage).map((entry) => entry.product);

	return jsonResponse(
		pageItems,
		200,
		300,
		buildPaginationHeaders(total, page, perPage)
	);
}

async function fetchDirectWpProductsPage(opts: {
	page: number;
	perPage: number;
	sort: string;
	categoryIds?: string;
	categoryOperator?: 'in' | 'and';
	workerOrigin: string;
	env: Env;
}): Promise<Response> {
	const wpUrl = new URL(`${opts.env.WP_BASE_URL}/wp-json/wc/store/v1/products`);
	wpUrl.searchParams.set('page', String(opts.page));
	wpUrl.searchParams.set('per_page', String(opts.perPage));
	if (opts.categoryIds) {
		wpUrl.searchParams.set('category', opts.categoryIds);
		if (opts.categoryOperator) {
			wpUrl.searchParams.set('category_operator', opts.categoryOperator);
		}
	}
	if (opts.sort === 'name-asc') {
		wpUrl.searchParams.set('orderby', 'title');
		wpUrl.searchParams.set('order', 'asc');
	} else if (opts.sort === 'name-desc') {
		wpUrl.searchParams.set('orderby', 'title');
		wpUrl.searchParams.set('order', 'desc');
	}

	const wpRes = await fetch(wpUrl.toString(), {
		headers: { 'User-Agent': 'CaymeMobileApp/1.0' },
		cf: { cacheTtl: 300, cacheEverything: true },
	});

	if (!wpRes.ok) {
		return jsonResponse(
			{ error: 'Upstream WordPress error', upstreamStatus: wpRes.status },
			wpRes.status
		);
	}

	const rawProducts: any[] = await wpRes.json();
	const products = rawProducts.map((item) =>
		formatProduct(item, opts.workerOrigin, opts.env.WP_BASE_URL)
	);

	const totalHeader = wpRes.headers.get('X-WP-Total');
	const totalPagesHeader = wpRes.headers.get('X-WP-TotalPages');
	const extraHeaders: Record<string, string> = {
		'X-Page': String(opts.page),
		'X-Per-Page': String(opts.perPage),
	};
	if (totalHeader !== null) {
		extraHeaders['X-WP-Total'] = totalHeader;
	}
	if (totalPagesHeader !== null) {
		extraHeaders['X-WP-TotalPages'] = totalPagesHeader;
	}

	return jsonResponse(products, 200, 300, extraHeaders);
}

async function fetchAllWpCategories(env: Env): Promise<RawWpCategory[]> {
	const wpRes = await fetch(
		`${env.WP_BASE_URL}/wp-json/wc/store/v1/products/categories?per_page=100`,
		{
			headers: { 'User-Agent': 'CaymeMobileApp/1.0' },
			cf: { cacheTtl: CATEGORIES_CACHE_TTL, cacheEverything: true },
		}
	);
	if (!wpRes.ok) {
		const error: any = new Error('Upstream WordPress error');
		error.status = wpRes.status;
		error.upstreamStatus = wpRes.status;
		throw error;
	}
	return (await wpRes.json()) as RawWpCategory[];
}

async function loadCachedWpCategories(
	workerOrigin: string,
	env: Env,
	ctx: ExecutionContext
): Promise<RawWpCategory[]> {
	const cache = caches.default;
	const cacheKey = new Request(
		`${workerOrigin}/__internal/wp-categories-v1?wp=${encodeURIComponent(env.WP_BASE_URL)}`,
		{ method: 'GET' }
	);
	const cached = await cache.match(cacheKey);
	if (cached) {
		return (await cached.json()) as RawWpCategory[];
	}

	const categories = await fetchAllWpCategories(env);
	const toStore = new Response(JSON.stringify(categories), {
		status: 200,
		headers: {
			'Content-Type': 'application/json',
			'Cache-Control': `public, max-age=${CATEGORIES_CACHE_TTL}`,
		},
	});
	ctx.waitUntil(cache.put(cacheKey, toStore));
	return categories;
}

/**
 * Resolves brand and/or category filters to exact WooCommerce category IDs when possible.
 * Returns null if the combination cannot be accurately represented by an OR list of category IDs
 * (in which case the caller falls back to the full catalog index).
 */
function resolveDirectCategoryIds(
	brands: string[],
	categories: string[],
	wpCategories: RawWpCategory[]
): number[] | null {
	const brandCatByName = new Map<string, RawWpCategory>();
	for (const cat of wpCategories) {
		const norm = normalizeText(cat.name);
		for (const brand of BRAND_NAMES) {
			if (norm === normalizeText(brand) || normalizeText(cat.slug) === normalizeText(brand)) {
				brandCatByName.set(normalizeText(brand), cat);
			}
		}
	}

	const matchedBrandCats: RawWpCategory[] = [];
	for (const b of brands) {
		const found = brandCatByName.get(normalizeText(b));
		if (!found) return null;
		matchedBrandCats.push(found);
	}

	// Brand(s) only: querying parent brand category ID(s) includes all child categories in WooCommerce
	if (categories.length === 0) {
		return matchedBrandCats.map((c) => c.id);
	}

	// Category(ies) only (no brand restriction): match any WP category by name/slug/ID
	if (matchedBrandCats.length === 0) {
		const ids = new Set<number>();
		for (const target of categories) {
			if (/^\d+$/.test(target)) {
				ids.add(Number.parseInt(target, 10));
				continue;
			}
			for (const cat of wpCategories) {
				if (categoryEntryMatches(cat, target)) {
					ids.add(cat.id);
				}
			}
		}
		return Array.from(ids);
	}

	// Brand(s) + Category(ies): fast path works cleanly when the categories exist as child categories of the selected brand(s)
	const brandIds = new Set(matchedBrandCats.map((c) => c.id));
	const childIds = new Set<number>();
	for (const target of categories) {
		let matchedAnyChild = false;
		for (const cat of wpCategories) {
			if (cat.parent && brandIds.has(cat.parent) && categoryEntryMatches(cat, target)) {
				childIds.add(cat.id);
				matchedAnyChild = true;
			}
		}
		// If a selected category isn't a direct child of the selected brand(s) (e.g. top-level "Home Light"),
		// fall back to full index for accurate AND intersection between brand and top-level category.
		if (!matchedAnyChild) {
			return null;
		}
	}
	return Array.from(childIds);
}

async function loadCatalogIndex(
	workerOrigin: string,
	env: Env,
	ctx: ExecutionContext
): Promise<CatalogIndex> {
	const indexKey = `${workerOrigin}/__internal/catalog-index-v1?wp=${encodeURIComponent(env.WP_BASE_URL)}`;

	if (
		memoryCatalogIndex &&
		memoryCatalogIndex.key === indexKey &&
		Date.now() < memoryCatalogIndex.expiresAt
	) {
		return memoryCatalogIndex.data;
	}

	if (pendingCatalogIndex && pendingCatalogIndex.key === indexKey) {
		return await pendingCatalogIndex.promise;
	}

	const promise = (async () => {
		const cache = caches.default;
		const cacheKey = new Request(indexKey, { method: 'GET' });
		const cached = await cache.match(cacheKey);
		if (cached) {
			const parsed = (await cached.json()) as CatalogIndex;
			memoryCatalogIndex = {
				key: indexKey,
				data: parsed,
				expiresAt: Date.now() + CATALOG_INDEX_TTL * 1000,
			};
			return parsed;
		}

		const built = await buildCatalogIndex(workerOrigin, env);
		memoryCatalogIndex = {
			key: indexKey,
			data: built,
			expiresAt: Date.now() + CATALOG_INDEX_TTL * 1000,
		};
		const toStore = new Response(JSON.stringify(built), {
			status: 200,
			headers: {
				'Content-Type': 'application/json',
				'Cache-Control': `public, max-age=${CATALOG_INDEX_TTL}`,
			},
		});
		ctx.waitUntil(cache.put(cacheKey, toStore));
		return built;
	})();

	pendingCatalogIndex = { key: indexKey, promise };
	try {
		return await promise;
	} finally {
		if (pendingCatalogIndex?.promise === promise) {
			pendingCatalogIndex = null;
		}
	}
}

async function buildCatalogIndex(
	workerOrigin: string,
	env: Env
): Promise<CatalogIndex> {
	const firstPageUrl = `${env.WP_BASE_URL}/wp-json/wc/store/v1/products?per_page=${MAX_PER_PAGE}&page=1`;
	const [firstPageRes, wpCategories] = await Promise.all([
		fetch(firstPageUrl, {
			headers: { 'User-Agent': 'CaymeMobileApp/1.0' },
			cf: { cacheTtl: 300, cacheEverything: true },
		}),
		fetchAllWpCategories(env).catch(() => [] as RawWpCategory[]),
	]);

	if (!firstPageRes.ok) {
		const error: any = new Error('Upstream WordPress error');
		error.status = firstPageRes.status;
		error.upstreamStatus = firstPageRes.status;
		throw error;
	}

	const firstPageProducts: any[] = await firstPageRes.json();
	const totalPages = Math.max(
		1,
		parsePositiveInt(firstPageRes.headers.get('X-WP-TotalPages'), 1)
	);

	let allRawProducts: any[] = [...firstPageProducts];

	if (totalPages > 1) {
		const pageNumbers = Array.from({ length: totalPages - 1 }, (_, i) => i + 2);
		const otherPages = await Promise.all(
			pageNumbers.map(async (p) => {
				const res = await fetch(
					`${env.WP_BASE_URL}/wp-json/wc/store/v1/products?per_page=${MAX_PER_PAGE}&page=${p}`,
					{
						headers: { 'User-Agent': 'CaymeMobileApp/1.0' },
						cf: { cacheTtl: 300, cacheEverything: true },
					}
				);
				if (!res.ok) return [];
				return (await res.json()) as any[];
			})
		);
		for (const pageData of otherPages) {
			allRawProducts = allRawProducts.concat(pageData);
		}
	}

	// Build parent lookup map from WooCommerce categories for accurate brand attribution
	const categoryById = new Map<number, RawWpCategory>();
	for (const cat of wpCategories) {
		categoryById.set(cat.id, cat);
	}

	const seenIds = new Set<number>();
	const items: IndexedProduct[] = [];

	for (const raw of allRawProducts) {
		if (seenIds.has(raw.id)) continue;
		seenIds.add(raw.id);

		const product = formatProduct(raw, workerOrigin, env.WP_BASE_URL);
		const brand = detectBrandFromCategories(product.categories, categoryById);
		const catNames = product.categories.map((c) => stripHtml(c.name));
		const catIds = product.categories.map((c) => c.id);
		const catSlugs = product.categories
			.map((c) => c.slug || '')
			.filter(Boolean);

		const variants = parseVariantsFromHtml(
			typeof product.description === 'string' ? product.description : ''
		);
		const powerSet = new Set<string>();
		const cctSet = new Set<string>();
		const voltageSet = new Set<string>();
		const variantTokens: string[] = [];

		for (const v of variants) {
			if (v.power) powerSet.add(v.power.trim());
			if (v.colorTemperature) cctSet.add(v.colorTemperature.trim());
			if (v.voltage) voltageSet.add(v.voltage.trim());
			if (v.inputVoltage) voltageSet.add(v.inputVoltage.trim());
			for (const val of Object.values(v)) {
				if (val) variantTokens.push(val);
			}
		}

		const productName = stripHtml(product.name || '');
		const searchHaystack = `${productName} ${product.slug || ''} ${brand} ${catNames.join(' ')} ${variantTokens.join(' ')}`.toLowerCase();

		items.push({
			product,
			brand,
			categories: catNames,
			categoryIds: catIds,
			categorySlugs: catSlugs,
			powers: Array.from(powerSet),
			colorTemperatures: Array.from(cctSet),
			voltages: Array.from(voltageSet),
			searchHaystack,
		});
	}

	const filters = buildFilterMetadata(items);
	return { items, filters };
}

function buildFilterMetadata(items: IndexedProduct[]): FilterMetadataPayload {
	const brandSubSets: Record<BrandName, Set<string>> = {
		'Cayman Newlight': new Set<string>(),
		'Hyundai Lighting': new Set<string>(),
		Luceva: new Set<string>(),
	};

	const categorySet = new Set<string>();
	const brandSet = new Set<BrandName>();
	const typeSet = new Set<string>();
	const powerSet = new Set<string>();
	const cctSet = new Set<string>();
	const voltageSet = new Set<string>();

	for (const entry of items) {
		brandSet.add(entry.brand);
		for (const c of entry.categories) {
			if (!isBrandCategoryName(c)) {
				categorySet.add(c);
				brandSubSets[entry.brand].add(c);
			}
			const normCat = normalizeText(c);
			const compactCat = normCat.replace(/\s+/g, '');
			for (const t of KNOWN_PRODUCT_TYPES) {
				const normType = normalizeText(t);
				const compactType = normType.replace(/\s+/g, '');
				if (normCat.includes(normType) || compactCat.includes(compactType)) {
					typeSet.add(t);
				}
			}
		}
		for (const pw of entry.powers) powerSet.add(pw);
		for (const ct of entry.colorTemperatures) cctSet.add(ct);
		for (const vl of entry.voltages) voltageSet.add(vl);
	}

	const brandSubcategories: Record<BrandName, string[]> = {
		'Cayman Newlight': Array.from(brandSubSets['Cayman Newlight']).sort(),
		'Hyundai Lighting': Array.from(brandSubSets['Hyundai Lighting']).sort(),
		Luceva: Array.from(brandSubSets.Luceva).sort(),
	};

	return {
		totalProducts: items.length,
		brandSubcategories,
		options: {
			categories: Array.from(categorySet).sort(),
			brands: BRAND_NAMES.filter((b) => brandSet.has(b)),
			productTypes: Array.from(typeSet).sort(),
			powers: Array.from(powerSet).sort((a, b) => {
				const na = Number.parseFloat(a) || 9999;
				const nb = Number.parseFloat(b) || 9999;
				return na - nb;
			}),
			colorTemperatures: Array.from(cctSet).sort(),
			voltages: Array.from(voltageSet).sort(),
		},
	};
}

function filterIndexedProducts(
	items: IndexedProduct[],
	query: {
		search: string;
		brands: string[];
		categories: string[];
		productTypes: string[];
		powers: string[];
		ccts: string[];
		voltages: string[];
		sort: string;
	}
): IndexedProduct[] {
	const q = query.search.trim().toLowerCase();
	const normBrands = query.brands.map(normalizeText);
	const powerSet = new Set(query.powers.map((v) => v.trim().toLowerCase()));
	const cctSet = new Set(query.ccts.map((v) => v.trim().toLowerCase()));
	const voltageSet = new Set(query.voltages.map((v) => v.trim().toLowerCase()));

	const filtered = items.filter((entry) => {
		if (q && !entry.searchHaystack.includes(q)) {
			return false;
		}

		if (
			normBrands.length > 0 &&
			!normBrands.includes(normalizeText(entry.brand))
		) {
			return false;
		}

		if (query.categories.length > 0) {
			const matched = query.categories.some((target) => {
				if (/^\d+$/.test(target)) {
					return entry.categoryIds.includes(Number.parseInt(target, 10));
				}
				return (
					entry.categories.some((c) => textsMatchCategory(c, target)) ||
					entry.categorySlugs.some((s) => textsMatchCategory(s, target))
				);
			});
			if (!matched) return false;
		}

		if (query.productTypes.length > 0) {
			const matched = query.productTypes.some((typeLabel) => {
				const normTarget = normalizeText(typeLabel);
				const compactTarget = normTarget.replace(/\s+/g, '');
				return entry.categories.some((cat) => {
					const normCat = normalizeText(cat);
					return (
						normCat.includes(normTarget) ||
						normCat.replace(/\s+/g, '').includes(compactTarget)
					);
				});
			});
			if (!matched) return false;
		}

		if (powerSet.size > 0) {
			if (!entry.powers.some((pw) => powerSet.has(pw.trim().toLowerCase()))) {
				return false;
			}
		}

		if (cctSet.size > 0) {
			if (
				!entry.colorTemperatures.some((ct) =>
					cctSet.has(ct.trim().toLowerCase())
				)
			) {
				return false;
			}
		}

		if (voltageSet.size > 0) {
			if (
				!entry.voltages.some((vl) => voltageSet.has(vl.trim().toLowerCase()))
			) {
				return false;
			}
		}

		return true;
	});

	if (query.sort === 'name-asc') {
		return [...filtered].sort((a, b) =>
			stripHtml(a.product.name).localeCompare(stripHtml(b.product.name))
		);
	}
	if (query.sort === 'name-desc') {
		return [...filtered].sort((a, b) =>
			stripHtml(b.product.name).localeCompare(stripHtml(a.product.name))
		);
	}
	return filtered;
}

function buildPaginationHeaders(
	total: number,
	page: number,
	perPage: number
): Record<string, string> {
	const totalPages = total === 0 ? 0 : Math.ceil(total / perPage);
	return {
		'X-WP-Total': String(total),
		'X-WP-TotalPages': String(totalPages),
		'X-Page': String(page),
		'X-Per-Page': String(perPage),
	};
}

function parsePositiveInt(raw: string | null, fallback: number): number {
	if (!raw || !/^\d+$/.test(raw.trim())) return fallback;
	const parsed = Number.parseInt(raw.trim(), 10);
	return parsed > 0 ? parsed : fallback;
}

function parseCsvParam(raw: string | null): string[] {
	if (!raw) return [];
	return raw
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean);
}

function normalizeText(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, ' ')
		.trim();
}

function textsMatchCategory(candidate: string, target: string): boolean {
	const a = normalizeText(candidate);
	const b = normalizeText(target);
	if (!a || !b) return false;
	if (a === b || a.includes(b) || b.includes(a)) return true;
	const ca = a.replace(/\s+/g, '');
	const cb = b.replace(/\s+/g, '');
	return ca === cb || ca.includes(cb) || cb.includes(ca);
}

function categoryEntryMatches(cat: RawWpCategory, target: string): boolean {
	return (
		textsMatchCategory(cat.name, target) ||
		textsMatchCategory(cat.slug, target)
	);
}

function isBrandCategoryName(name: string): boolean {
	const norm = normalizeText(name);
	return BRAND_NAMES.some((b) => normalizeText(b) === norm);
}

function detectBrandFromCategories(
	categories: { id: number; name: string; slug?: string }[],
	categoryById: Map<number, RawWpCategory>
): BrandName {
	for (const c of categories) {
		const combined = `${c.name || ''} ${c.slug || ''}`.toLowerCase();
		if (combined.includes('hyundai')) return 'Hyundai Lighting';
		if (combined.includes('luceva')) return 'Luceva';

		// Check parent category in WP hierarchy if available
		const full = categoryById.get(c.id);
		if (full?.parent) {
			const parentCat = categoryById.get(full.parent);
			const parentCombined = `${parentCat?.name || ''} ${parentCat?.slug || ''}`.toLowerCase();
			if (parentCombined.includes('hyundai')) return 'Hyundai Lighting';
			if (parentCombined.includes('luceva')) return 'Luceva';
			if (parentCombined.includes('cayman')) return 'Cayman Newlight';
		}
	}
	return 'Cayman Newlight';
}

function stripHtml(value: string): string {
	return value
		.replace(/<[^>]+>/g, ' ')
		.replace(/&amp;/g, '&')
		.replace(/&nbsp;/g, ' ')
		.replace(/&#8211;/g, '–')
		.replace(/\s+/g, ' ')
		.trim();
}

function normalizeSpecKey(raw: string): string {
	const k = raw
		.toLowerCase()
		.replace(/\s+/g, ' ')
		.replace('v oltage', 'voltage')
		.replace('efficieny', 'efficiency')
		.replace('efficacy', 'efficiency')
		.trim();

	const map: Record<string, string> = {
		'item no.': 'itemNo',
		'item no': 'itemNo',
		power: 'power',
		voltage: 'voltage',
		'input voltage': 'inputVoltage',
		'output voltage': 'outputVoltage',
		'output current': 'outputCurrent',
		'color temperature': 'colorTemperature',
		'led colour': 'ledColour',
		luminous: 'luminousOutput',
		lumen: 'luminousOutput',
		'luminous efficiency': 'luminousEfficiency',
		size: 'dimensions',
		'size (l*w*h)': 'dimensions',
		'light size': 'dimensions',
		'housing size': 'housingSize',
		'cut-out': 'cutOut',
		'beam angle': 'beamAngle',
		cri: 'cri',
		material: 'material',
		'operating temperature': 'operatingTemperature',
		'tape length': 'tapeLength',
	};
	return map[k] ?? k;
}

function parseVariantsFromHtml(html: string): Record<string, string>[] {
	const rows = html.match(/<tr[^>]*>[\s\S]*?<\/tr>/gi);
	if (!rows || rows.length < 2) return [];

	const headerCells = rows[0].match(/<t[hd][^>]*>[\s\S]*?<\/t[hd]>/gi) ?? [];
	const headers = headerCells.map((c) => normalizeSpecKey(stripHtml(c)));

	const variants: Record<string, string>[] = [];
	for (let i = 1; i < rows.length; i++) {
		const cells = rows[i].match(/<t[hd][^>]*>[\s\S]*?<\/t[hd]>/gi) ?? [];
		const values = cells.map((c) => stripHtml(c));
		if (!values.some(Boolean)) continue;

		const variant: Record<string, string> = {};
		values.forEach((val, idx) => {
			const key = headers[idx];
			if (key && val) {
				variant[key] = val;
			}
		});
		if (Object.keys(variant).length > 0) {
			variants.push(variant);
		}
	}
	return variants;
}

async function handleImageRequest(url: URL, env: Env): Promise<Response> {
	const targetImage = url.searchParams.get('url');
	if (!targetImage) {
		return jsonResponse({ error: 'Missing url parameter' }, 400);
	}

	let parsedTarget: URL;
	try {
		parsedTarget = new URL(targetImage);
	} catch {
		return jsonResponse({ error: 'Invalid url parameter' }, 400);
	}

	if (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') {
		return jsonResponse({ error: 'Unsupported URL protocol' }, 400);
	}

	const wpBase = new URL(env.WP_BASE_URL);
	const allowedHost = wpBase.hostname;
	if (
		parsedTarget.hostname !== allowedHost &&
		!parsedTarget.hostname.endsWith(`.${allowedHost}`)
	) {
		return jsonResponse({ error: 'Domain not allowed' }, 403);
	}

	// Upgrade plain http:// to https:// when WP_BASE_URL uses HTTPS (prevents iOS ATS blocks)
	if (wpBase.protocol === 'https:' && parsedTarget.protocol === 'http:') {
		parsedTarget.protocol = 'https:';
	}

	// Parse optional ?w= width parameter (default 1000, clamped to 64..2000)
	const widthParam = url.searchParams.get('w');
	let width = DEFAULT_IMAGE_MAX_WIDTH;
	if (widthParam !== null) {
		if (!/^\d+$/.test(widthParam)) {
			return jsonResponse({ error: 'Invalid w parameter' }, 400);
		}
		const parsedWidth = Number.parseInt(widthParam, 10);
		if (parsedWidth <= 0) {
			return jsonResponse({ error: 'Invalid w parameter' }, 400);
		}
		width = Math.min(Math.max(parsedWidth, MIN_IMAGE_WIDTH), MAX_IMAGE_WIDTH);
	}

	// Parse optional ?format= parameter ('png' or 'jpg'); default keeps JPEGs as jpg and converts SVG/WebP/AVIF/PNG to png
	const formatParam = url.searchParams.get('format')?.toLowerCase() ?? null;
	let targetFormat: 'png' | 'jpg';
	if (formatParam === null) {
		targetFormat = inferOutputFormat(parsedTarget.pathname);
	} else if (formatParam === 'png') {
		targetFormat = 'png';
	} else if (formatParam === 'jpg' || formatParam === 'jpeg') {
		targetFormat = 'jpg';
	} else {
		return jsonResponse(
			{ error: 'Unsupported format parameter (use png or jpg)' },
			400
		);
	}

	// Primary path: normalize & resize via wsrv.nl (handles Canva SVGs with <mask>/<filter>, WebP, AVIF, CMYK JPEGs, and oversized files)
	const wsrvUrl = buildWsrvUrl(parsedTarget.toString(), width, targetFormat);
	try {
		const wsrvRes = await fetch(wsrvUrl.toString(), {
			headers: {
				'User-Agent': 'CaymeMobileApp/1.0',
				Accept: 'image/png,image/jpeg,image/gif,*/*;q=0.8',
			},
			cf: { cacheTtl: IMAGE_CACHE_TTL, cacheEverything: true },
		});

		const wsrvMime = normalizeMimeType(wsrvRes.headers.get('Content-Type'));
		if (wsrvRes.ok && UNIVERSAL_IMAGE_MIME_TYPES.has(wsrvMime)) {
			return buildCleanImageResponse(wsrvRes.body, {
				contentType: wsrvMime,
				cacheControl: `public, max-age=${IMAGE_CACHE_TTL}, stale-while-revalidate=${IMAGE_CACHE_TTL}`,
				normalizedBy: `wsrv-${targetFormat}`,
				width,
			});
		}
		await wsrvRes.body?.cancel();
	} catch {
		// Fall through to resilient direct fallback below
	}

	// Fallback path: fetch directly from WordPress and serve only if universally compatible on iOS & Android
	const directRes = await fetch(parsedTarget.toString(), {
		headers: {
			'User-Agent': 'CaymeMobileApp/1.0',
			Referer: env.WP_BASE_URL,
		},
		cf: { cacheTtl: 300, cacheEverything: true },
	});

	if (!directRes.ok) {
		return jsonResponse(
			{ error: 'Failed to fetch image', upstreamStatus: directRes.status },
			directRes.status
		);
	}

	const rawBytes = new Uint8Array(await directRes.arrayBuffer());
	const headerMime = normalizeMimeType(directRes.headers.get('Content-Type'));
	const sniffedMime = sniffUniversalImageMime(rawBytes);

	// Serve directly if magic bytes confirm a universal PNG, JPEG, or GIF (fixes wrong/missing Content-Type headers too)
	if (sniffedMime) {
		return buildCleanImageResponse(rawBytes, {
			contentType: sniffedMime,
			cacheControl: 'private, max-age=300',
			normalizedBy: 'direct-fallback',
		});
	}

	// For unmasked Canva SVGs wrapping a single embedded PNG/JPEG, extract the embedded raster image as a fallback
	if (
		headerMime === 'image/svg+xml' ||
		parsedTarget.pathname.toLowerCase().endsWith('.svg')
	) {
		const extracted = tryExtractSimpleSvgImage(rawBytes);
		if (extracted) {
			return buildCleanImageResponse(extracted.bytes, {
				contentType: extracted.mime,
				cacheControl: 'private, max-age=300',
				normalizedBy: 'svg-extracted-fallback',
			});
		}
	}

	return jsonResponse(
		{
			error:
				'Image conversion failed and source format is not universally supported on iOS/Android',
			sourceContentType: headerMime || 'unknown',
		},
		502
	);
}

function buildWsrvUrl(
	sourceUrl: string,
	width: number,
	format: 'png' | 'jpg'
): URL {
	const wsrvUrl = new URL(`${WSRV_ORIGIN}/`);
	wsrvUrl.searchParams.set('url', sourceUrl);
	wsrvUrl.searchParams.set('w', String(width));
	wsrvUrl.searchParams.set('we', '1');
	wsrvUrl.searchParams.set('output', format);
	if (format === 'jpg') {
		wsrvUrl.searchParams.set('q', '85');
	}
	return wsrvUrl;
}

function inferOutputFormat(pathname: string): 'png' | 'jpg' {
	const lower = pathname.toLowerCase();
	if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
		return 'jpg';
	}
	return 'png';
}

function normalizeMimeType(contentType: string | null): string {
	if (!contentType) return '';
	const mime = contentType.split(';')[0].trim().toLowerCase();
	if (mime === 'image/jpg') return 'image/jpeg';
	return mime;
}

function sniffUniversalImageMime(bytes: Uint8Array): string | null {
	if (bytes.length < 4) return null;

	// PNG: 89 50 4E 47 0D 0A 1A 0A
	if (
		bytes.length >= 8 &&
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47 &&
		bytes[4] === 0x0d &&
		bytes[5] === 0x0a &&
		bytes[6] === 0x1a &&
		bytes[7] === 0x0a
	) {
		return 'image/png';
	}

	// JPEG: FF D8 FF
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return 'image/jpeg';
	}

	// GIF: GIF87a or GIF89a
	if (
		bytes.length >= 6 &&
		bytes[0] === 0x47 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x38 &&
		(bytes[4] === 0x37 || bytes[4] === 0x39) &&
		bytes[5] === 0x61
	) {
		return 'image/gif';
	}

	return null;
}

function tryExtractSimpleSvgImage(
	svgBytes: Uint8Array
): { bytes: Uint8Array; mime: string } | null {
	const svgText = new TextDecoder('utf-8').decode(svgBytes);
	const lower = svgText.toLowerCase();

	// Do not extract from masked/filtered SVGs because the RGB layer lacks the alpha mask
	if (lower.includes('<mask') || lower.includes('<filter')) {
		return null;
	}

	const matches = [
		...svgText.matchAll(
			/data:image\/(png|jpeg|jpg);base64,([A-Za-z0-9+/=\s]+)/gi
		),
	];
	if (matches.length !== 1) {
		return null;
	}

	const rawMime = matches[0][1].toLowerCase();
	const base64Data = matches[0][2].replace(/\s+/g, '');
	try {
		const binaryString = atob(base64Data);
		const bytes = new Uint8Array(binaryString.length);
		for (let i = 0; i < binaryString.length; i++) {
			bytes[i] = binaryString.charCodeAt(i);
		}
		const sniffed = sniffUniversalImageMime(bytes);
		if (!sniffed) return null;
		return {
			bytes,
			mime: rawMime === 'png' ? 'image/png' : 'image/jpeg',
		};
	} catch {
		return null;
	}
}

function buildCleanImageResponse(
	body: ReadableStream<Uint8Array> | Uint8Array | null,
	options: {
		contentType: string;
		cacheControl: string;
		normalizedBy: string;
		width?: number;
	}
): Response {
	const headers = new Headers({
		'Content-Type': options.contentType,
		'Cache-Control': options.cacheControl,
		'X-Content-Type-Options': 'nosniff',
		'X-Image-Normalized': options.normalizedBy,
		...CORS_HEADERS,
	});
	if (options.width !== undefined) {
		headers.set('X-Image-Width', String(options.width));
	}
	return new Response(body, { status: 200, headers });
}

function buildProxyImageUrl(
	workerOrigin: string,
	rawImageUrl: string,
	wpBaseUrl: string
): string {
	let normalized = rawImageUrl;
	try {
		const parsed = new URL(rawImageUrl);
		const wpBase = new URL(wpBaseUrl);
		if (
			wpBase.protocol === 'https:' &&
			parsed.protocol === 'http:' &&
			(parsed.hostname === wpBase.hostname ||
				parsed.hostname.endsWith(`.${wpBase.hostname}`))
		) {
			parsed.protocol = 'https:';
		}
		normalized = parsed.toString();
	} catch {
		// Keep raw value if unparseable
	}
	return `${workerOrigin}/api/image?url=${encodeURIComponent(normalized)}`;
}

function upgradeInsecureWpLinks(html: unknown, wpBaseUrl: string): unknown {
	if (typeof html !== 'string' || !html) return html;
	try {
		const wpBase = new URL(wpBaseUrl);
		if (wpBase.protocol !== 'https:') return html;
		const insecureOrigin = `http://${wpBase.hostname}`;
		const secureOrigin = `https://${wpBase.hostname}`;
		return html.replaceAll(insecureOrigin, secureOrigin);
	} catch {
		return html;
	}
}

function formatProduct(
	item: any,
	workerOrigin: string,
	wpBaseUrl: string
): FormattedProduct {
	const formatted: FormattedProduct = {
		id: item.id,
		name: item.name,
		slug: item.slug,
		short_description: upgradeInsecureWpLinks(item.short_description, wpBaseUrl),
		description: upgradeInsecureWpLinks(item.description, wpBaseUrl),
		categories:
			item.categories?.map((c: any) => ({
				id: c.id,
				name: c.name,
				...(c.slug ? { slug: c.slug } : {}),
			})) || [],
		images:
			item.images?.map((img: any) => ({
				id: img.id,
				alt: img.alt || item.name,
				src: buildProxyImageUrl(workerOrigin, img.src, wpBaseUrl),
			})) || [],
	};
	if (typeof item.permalink === 'string' && item.permalink) {
		formatted.permalink = String(
			upgradeInsecureWpLinks(item.permalink, wpBaseUrl)
		);
	}
	return formatted;
}

function jsonResponse(
	data: unknown,
	status = 200,
	maxAge = 0,
	extraHeaders?: Record<string, string>
): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: {
			'Content-Type': 'application/json',
			'Cache-Control':
				maxAge > 0
					? `public, max-age=${maxAge}, stale-while-revalidate=${maxAge * 2}`
					: 'no-store',
			...CORS_HEADERS,
			...(extraHeaders || {}),
		},
	});
}
