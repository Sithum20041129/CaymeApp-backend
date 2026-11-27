export interface Env {
	WP_BASE_URL: string;
}

const CORS_HEADERS: Record<string, string> = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'GET, OPTIONS',
	'Access-Control-Allow-Headers': 'Content-Type',
};

export default {
	async fetch(
		request: Request,
		env: Env,
		ctx: ExecutionContext
	): Promise<Response> {
		if (request.method === 'OPTIONS') {
			return new Response(null, { headers: CORS_HEADERS });
		}

		if (request.method !== 'GET') {
			return jsonResponse({ error: 'Method not allowed' }, 405);
		}

		const cache = caches.default;
		const cacheKey = new Request(request.url, { method: 'GET' });
		const cached = await cache.match(cacheKey);
		if (cached) {
			const headers = new Headers(cached.headers);
			headers.set('X-Cache', 'HIT');
			for (const [k, v] of Object.entries(CORS_HEADERS)) {
				headers.set(k, v);
			}
			return new Response(cached.body, { status: cached.status, headers });
		}

		const response = await handleGetRequest(request, env);

		const cacheControl = response.headers.get('Cache-Control') || '';
		if (response.status === 200 && cacheControl.includes('public')) {
			ctx.waitUntil(cache.put(cacheKey, response.clone()));
		}

		const headers = new Headers(response.headers);
		headers.set('X-Cache', 'MISS');
		return new Response(response.body, { status: response.status, headers });
	},
};

async function handleGetRequest(request: Request, env: Env): Promise<Response> {
	const url = new URL(request.url);
	const workerOrigin = url.origin;

	try {
		// 1. Proxy & cache product images securely
		if (url.pathname === '/api/image') {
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

			const allowedHost = new URL(env.WP_BASE_URL).hostname;
			if (
				parsedTarget.hostname !== allowedHost &&
				!parsedTarget.hostname.endsWith(`.${allowedHost}`)
			) {
				return jsonResponse({ error: 'Domain not allowed' }, 403);
			}

			const imageRes = await fetch(parsedTarget.toString(), {
				headers: {
					'User-Agent': 'CaymeMobileApp/1.0',
					Referer: env.WP_BASE_URL,
				},
				cf: { cacheTtl: 86400, cacheEverything: true },
			});

			if (!imageRes.ok) {
				return jsonResponse(
					{ error: 'Failed to fetch image', upstreamStatus: imageRes.status },
					imageRes.status
				);
			}

			const headers = new Headers(imageRes.headers);
			headers.set('Cache-Control', 'public, max-age=86400, stale-while-revalidate=86400');
			headers.set('Access-Control-Allow-Origin', '*');

			return new Response(imageRes.body, { status: 200, headers });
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
			const products = rawProducts.map((item) => formatProduct(item, workerOrigin));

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
			return jsonResponse(formatProduct(rawProduct, workerOrigin), 200, 300);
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
							src: `${workerOrigin}/api/image?url=${encodeURIComponent(cat.image.src)}`,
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

function formatProduct(item: any, workerOrigin: string) {
	return {
		id: item.id,
		name: item.name,
		slug: item.slug,
		short_description: item.short_description,
		description: item.description,
		categories:
			item.categories?.map((c: any) => ({ id: c.id, name: c.name })) || [],
		images:
			item.images?.map((img: any) => ({
				id: img.id,
				alt: img.alt || item.name,
				src: `${workerOrigin}/api/image?url=${encodeURIComponent(img.src)}`,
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