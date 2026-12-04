export interface Env {
	WP_BASE_URL: string;
}

const CORS_HEADERS: Record<string, string> = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
	'Access-Control-Allow-Headers': 'Content-Type',
};

const DEFAULT_IMAGE_MAX_WIDTH = 1000;
const MIN_IMAGE_WIDTH = 64;
const MAX_IMAGE_WIDTH = 2000;
const IMAGE_CACHE_TTL = 86400; // 24 hours
const WSRV_ORIGIN = 'https://wsrv.nl';

const UNIVERSAL_IMAGE_MIME_TYPES = new Set([
	'image/png',
	'image/jpeg',
	'image/gif',
]);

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

		const response = await handleGetRequest(request, env);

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

async function handleGetRequest(request: Request, env: Env): Promise<Response> {
	const url = new URL(request.url);
	const workerOrigin = url.origin;

	try {
		// 1. Proxy, normalize & cache product images for universal iOS & Android compatibility
		if (url.pathname === '/api/image') {
			return await handleImageRequest(url, env);
		}

		// 2. Fetch product list (supports ?page=, ?per_page=, ?category=, ?search=)
		if (url.pathname === '/api/products') {
			const page = url.searchParams.get('page') || '1';
			const perPage = url.searchParams.get('per_page') || '20';
			const category = url.searchParams.get('category') || '';
			const search = url.searchParams.get('search') || '';

			const wpUrl = new URL(`${env.WP_BASE_URL}/wp-json/wc/store/v1/products`);
			wpUrl.searchParams.set('page', page);
			wpUrl.searchParams.set('per_page', perPage);
			if (category) wpUrl.searchParams.set('category', category);
			if (search) wpUrl.searchParams.set('search', search);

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
				formatProduct(item, workerOrigin, env.WP_BASE_URL)
			);

			return jsonResponse(products, 200, 300);
		}

		// 3. Fetch single product by ID (/api/products/123)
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

		// 4. Fetch lighting categories & brands
		if (url.pathname === '/api/categories') {
			const wpRes = await fetch(
				`${env.WP_BASE_URL}/wp-json/wc/store/v1/products/categories?per_page=50`,
				{
					headers: { 'User-Agent': 'CaymeMobileApp/1.0' },
					cf: { cacheTtl: 900, cacheEverything: true },
				}
			);

			if (!wpRes.ok) {
				return jsonResponse(
					{ error: 'Upstream WordPress error', upstreamStatus: wpRes.status },
					wpRes.status
				);
			}

			const rawCategories: any[] = await wpRes.json();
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
			return jsonResponse(categories, 200, 900);
		}

		return jsonResponse({ error: 'Route not found' }, 404);
	} catch (err: any) {
		return jsonResponse({ error: err.message || 'Internal Server Error' }, 500);
	}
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
		return jsonResponse({ error: 'Unsupported format parameter (use png or jpg)' }, 400);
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
	if (headerMime === 'image/svg+xml' || parsedTarget.pathname.toLowerCase().endsWith('.svg')) {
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
			error: 'Image conversion failed and source format is not universally supported on iOS/Android',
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

function formatProduct(item: any, workerOrigin: string, wpBaseUrl: string) {
	return {
		id: item.id,
		name: item.name,
		slug: item.slug,
		short_description: upgradeInsecureWpLinks(item.short_description, wpBaseUrl),
		description: upgradeInsecureWpLinks(item.description, wpBaseUrl),
		categories:
			item.categories?.map((c: any) => ({ id: c.id, name: c.name })) || [],
		images:
			item.images?.map((img: any) => ({
				id: img.id,
				alt: img.alt || item.name,
				src: buildProxyImageUrl(workerOrigin, img.src, wpBaseUrl),
			})) || [],
	};
}

function jsonResponse(data: unknown, status = 200, maxAge = 0): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: {
			'Content-Type': 'application/json',
			'Cache-Control':
				maxAge > 0
					? `public, max-age=${maxAge}, stale-while-revalidate=${maxAge * 2}`
					: 'no-store',
			...CORS_HEADERS,
		},
	});
}
