import {
	env,
	createExecutionContext,
	waitOnExecutionContext,
} from "cloudflare:test";
import { describe, it, expect, vi, afterEach } from "vitest";
import worker from "../src/index";

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

// Minimal valid 1x1 PNG bytes (with proper PNG signature)
const SAMPLE_PNG_BYTES = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
	0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
	0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
	0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41,
	0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
	0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d,
	0xb0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
	0x44, 0xae, 0x42, 0x60, 0x82,
]);

// Minimal valid JPEG signature bytes
const SAMPLE_JPEG_BYTES = new Uint8Array([
	0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);

function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (const b of bytes) {
		binary += String.fromCharCode(b);
	}
	return btoa(binary);
}

describe("cayme-api worker", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("returns 405 for non-GET/HEAD requests", async () => {
		const request = new IncomingRequest("https://example.com/api/products", {
			method: "POST",
		});
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(405);
	});

	it("returns 404 for unknown routes", async () => {
		const request = new IncomingRequest("https://example.com/unknown");
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(404);
		expect(response.headers.get("X-Cache")).toBe("MISS");
	});

	it("caches formatted /api/products responses at the edge and upgrades http links", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify([
					{
						id: 1,
						name: "Test Lamp",
						slug: "test-lamp",
						short_description: '<img src="http://caymelighting.com/a.png">',
						description: "Full",
						categories: [{ id: 10, name: "Home Light" }],
						images: [
							{
								id: 99,
								alt: "Lamp",
								src: "http://caymelighting.com/wp-content/uploads/lamp.jpg",
							},
						],
					},
				]),
				{ status: 200, headers: { "Content-Type": "application/json" } }
			)
		);

		const url = "https://example.com/api/products?per_page=40&page=1";

		// First request: MISS, fetches from WordPress and stores formatted JSON
		const ctx1 = createExecutionContext();
		const res1 = await worker.fetch(new IncomingRequest(url), env, ctx1);
		await waitOnExecutionContext(ctx1);

		expect(res1.status).toBe(200);
		expect(res1.headers.get("X-Cache")).toBe("MISS");
		const body1 = (await res1.json()) as any[];
		expect(body1[0].images[0].src).toBe(
			"https://example.com/api/image?url=https%3A%2F%2Fcaymelighting.com%2Fwp-content%2Fuploads%2Flamp.jpg"
		);
		expect(body1[0].short_description).toBe(
			'<img src="https://caymelighting.com/a.png">'
		);
		expect(fetchSpy).toHaveBeenCalledTimes(1);

		// Second request: HIT, served from edge cache without calling WordPress
		const ctx2 = createExecutionContext();
		const res2 = await worker.fetch(new IncomingRequest(url), env, ctx2);
		await waitOnExecutionContext(ctx2);

		expect(res2.status).toBe(200);
		expect(res2.headers.get("X-Cache")).toBe("HIT");
		const body2 = (await res2.json()) as any[];
		expect(body2).toEqual(body1);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
	});

	it("normalizes Canva SVG images to PNG via wsrv.nl with clean headers and edge cache", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(SAMPLE_PNG_BYTES, {
				status: 200,
				headers: {
					"Content-Type": "image/png",
					Vary: "Accept-Encoding",
					"Content-Security-Policy": "upgrade-insecure-requests",
					"X-Powered-By": "upstream",
				},
			})
		);

		const source = "https://caymelighting.com/wp-content/uploads/2026/11/PD-P92059.svg";
		const apiUrl = `https://example.com/api/image?url=${encodeURIComponent(source)}`;

		const ctx1 = createExecutionContext();
		const res1 = await worker.fetch(new IncomingRequest(apiUrl), env, ctx1);
		await waitOnExecutionContext(ctx1);

		expect(res1.status).toBe(200);
		expect(res1.headers.get("Content-Type")).toBe("image/png");
		expect(res1.headers.get("X-Image-Normalized")).toBe("wsrv-png");
		expect(res1.headers.get("X-Image-Width")).toBe("1000");
		expect(res1.headers.get("X-Cache")).toBe("MISS");
		// Upstream noisy headers must not be forwarded
		expect(res1.headers.get("Vary")).toBeNull();
		expect(res1.headers.get("Content-Security-Policy")).toBeNull();
		expect(res1.headers.get("X-Powered-By")).toBeNull();

		const calledUrl = new URL(String(fetchSpy.mock.calls[0][0]));
		expect(calledUrl.origin).toBe("https://wsrv.nl");
		expect(calledUrl.searchParams.get("url")).toBe(source);
		expect(calledUrl.searchParams.get("w")).toBe("1000");
		expect(calledUrl.searchParams.get("output")).toBe("png");

		// Second request should be served from Cloudflare edge cache
		const ctx2 = createExecutionContext();
		const res2 = await worker.fetch(new IncomingRequest(apiUrl), env, ctx2);
		await waitOnExecutionContext(ctx2);

		expect(res2.status).toBe(200);
		expect(res2.headers.get("X-Cache")).toBe("HIT");
		expect(fetchSpy).toHaveBeenCalledTimes(1);
	});

	it("supports custom ?w= clamping and JPEG output for .jpg images", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(SAMPLE_JPEG_BYTES, {
				status: 200,
				headers: { "Content-Type": "image/jpeg" },
			})
		);

		const source = "https://caymelighting.com/wp-content/uploads/2026/11/lamp.jpg";
		const apiUrl = `https://example.com/api/image?url=${encodeURIComponent(source)}&w=5000`;

		const ctx = createExecutionContext();
		const res = await worker.fetch(new IncomingRequest(apiUrl), env, ctx);
		await waitOnExecutionContext(ctx);

		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe("image/jpeg");
		expect(res.headers.get("X-Image-Normalized")).toBe("wsrv-jpg");
		expect(res.headers.get("X-Image-Width")).toBe("2000");

		const calledUrl = new URL(String(fetchSpy.mock.calls[0][0]));
		expect(calledUrl.searchParams.get("w")).toBe("2000");
		expect(calledUrl.searchParams.get("output")).toBe("jpg");
		expect(calledUrl.searchParams.get("q")).toBe("85");
	});

	it("supports HEAD requests on /api/image without a response body", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(SAMPLE_PNG_BYTES, {
				status: 200,
				headers: { "Content-Type": "image/png" },
			})
		);

		const source = "https://caymelighting.com/wp-content/uploads/2026/11/head-check.webp";
		const apiUrl = `https://example.com/api/image?url=${encodeURIComponent(source)}`;

		const ctx = createExecutionContext();
		const res = await worker.fetch(
			new IncomingRequest(apiUrl, { method: "HEAD" }),
			env,
			ctx
		);
		await waitOnExecutionContext(ctx);

		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe("image/png");
		expect((await res.arrayBuffer()).byteLength).toBe(0);
	});

	it("falls back to direct PNG with corrected Content-Type when wsrv.nl fails", async () => {
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(new Response("Service Unavailable", { status: 503 }))
			.mockResolvedValueOnce(
				new Response(SAMPLE_PNG_BYTES, {
					status: 200,
					// Wrong MIME type from upstream; magic bytes should fix it
					headers: { "Content-Type": "application/octet-stream" },
				})
			);

		const source = "https://caymelighting.com/wp-content/uploads/2026/11/direct-fallback.png";
		const apiUrl = `https://example.com/api/image?url=${encodeURIComponent(source)}`;

		const ctx = createExecutionContext();
		const res = await worker.fetch(new IncomingRequest(apiUrl), env, ctx);
		await waitOnExecutionContext(ctx);

		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe("image/png");
		expect(res.headers.get("X-Image-Normalized")).toBe("direct-fallback");
		expect(res.headers.get("Cache-Control")).toBe("private, max-age=300");
		expect(fetchSpy).toHaveBeenCalledTimes(2);
	});

	it("extracts embedded PNG from an unmasked Canva SVG when wsrv.nl fails", async () => {
		const simpleSvg = `<svg xmlns="http://www.w3.org/2000/svg"><defs/><g><image xlink:href="data:image/png;base64,${toBase64(SAMPLE_PNG_BYTES)}"/></g></svg>`;
		vi.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(new Response("Error", { status: 502 }))
			.mockResolvedValueOnce(
				new Response(simpleSvg, {
					status: 200,
					headers: { "Content-Type": "image/svg+xml" },
				})
			);

		const source = "https://caymelighting.com/wp-content/uploads/2026/11/simple-fallback.svg";
		const apiUrl = `https://example.com/api/image?url=${encodeURIComponent(source)}`;

		const ctx = createExecutionContext();
		const res = await worker.fetch(new IncomingRequest(apiUrl), env, ctx);
		await waitOnExecutionContext(ctx);

		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe("image/png");
		expect(res.headers.get("X-Image-Normalized")).toBe("svg-extracted-fallback");
	});

	it("returns 502 instead of broken masked SVG when wsrv.nl fails", async () => {
		const maskedSvg = `<svg xmlns="http://www.w3.org/2000/svg"><defs><mask id="m"><image xlink:href="data:image/png;base64,${toBase64(SAMPLE_PNG_BYTES)}"/></mask></defs></svg>`;
		vi.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(new Response("Error", { status: 502 }))
			.mockResolvedValueOnce(
				new Response(maskedSvg, {
					status: 200,
					headers: { "Content-Type": "image/svg+xml" },
				})
			);

		const source = "https://caymelighting.com/wp-content/uploads/2026/11/masked-fallback.svg";
		const apiUrl = `https://example.com/api/image?url=${encodeURIComponent(source)}`;

		const ctx = createExecutionContext();
		const res = await worker.fetch(new IncomingRequest(apiUrl), env, ctx);
		await waitOnExecutionContext(ctx);

		expect(res.status).toBe(502);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
	});

	it("rejects disallowed domains and invalid query parameters", async () => {
		const ctx1 = createExecutionContext();
		const res1 = await worker.fetch(
			new IncomingRequest(
				"https://example.com/api/image?url=https%3A%2F%2Fevil.com%2Fa.png"
			),
			env,
			ctx1
		);
		await waitOnExecutionContext(ctx1);
		expect(res1.status).toBe(403);

		const ctx2 = createExecutionContext();
		const res2 = await worker.fetch(
			new IncomingRequest(
				"https://example.com/api/image?url=https%3A%2F%2Fcaymelighting.com%2Fa.png&w=abc"
			),
			env,
			ctx2
		);
		await waitOnExecutionContext(ctx2);
		expect(res2.status).toBe(400);

		const ctx3 = createExecutionContext();
		const res3 = await worker.fetch(
			new IncomingRequest(
				"https://example.com/api/image?url=https%3A%2F%2Fcaymelighting.com%2Fa.png&format=webp"
			),
			env,
			ctx3
		);
		await waitOnExecutionContext(ctx3);
		expect(res3.status).toBe(400);
	});

	it("forwards pagination headers and sort params on /api/products", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify([
					{
						id: 101,
						name: "Alpha Lamp",
						slug: "alpha-lamp",
						permalink: "http://caymelighting.com/product/alpha-lamp/",
						short_description: "",
						description: "",
						categories: [{ id: 132, name: "Cayman Newlight", slug: "cayman-newlight" }],
						images: [],
					},
				]),
				{
					status: 200,
					headers: {
						"Content-Type": "application/json",
						"X-WP-Total": "514",
						"X-WP-TotalPages": "26",
					},
				}
			)
		);

		const ctx = createExecutionContext();
		const res = await worker.fetch(
			new IncomingRequest(
				"https://pagination.example.com/api/products?page=2&per_page=20&sort=name-asc"
			),
			env,
			ctx
		);
		await waitOnExecutionContext(ctx);

		expect(res.status).toBe(200);
		expect(res.headers.get("X-WP-Total")).toBe("514");
		expect(res.headers.get("X-WP-TotalPages")).toBe("26");
		expect(res.headers.get("X-Page")).toBe("2");
		expect(res.headers.get("X-Per-Page")).toBe("20");
		expect(res.headers.get("Access-Control-Expose-Headers")).toContain("X-WP-Total");

		const calledUrl = new URL(String(fetchSpy.mock.calls[0][0]));
		expect(calledUrl.searchParams.get("page")).toBe("2");
		expect(calledUrl.searchParams.get("per_page")).toBe("20");
		expect(calledUrl.searchParams.get("orderby")).toBe("title");
		expect(calledUrl.searchParams.get("order")).toBe("asc");

		const body = (await res.json()) as any[];
		expect(body[0].permalink).toBe("https://caymelighting.com/product/alpha-lamp/");
		expect(body[0].categories[0].slug).toBe("cayman-newlight");
	});

	it("filters by specs and search across multiple upstream pages and serves /api/filters", async () => {
		const mockCategories = [
			{ id: 132, name: "Cayman Newlight", slug: "cayman-newlight", parent: 0 },
			{ id: 133, name: "Hyundai Lighting", slug: "hyundai-lighting", parent: 0 },
			{ id: 154, name: "WALL LIGHT", slug: "wall-light", parent: 132 },
			{ id: 168, name: "DOWN LIGHT", slug: "down-light-hyundai-lighting", parent: 133 },
		];

		const page1 = [
			{
				id: 1,
				name: "WL-100",
				slug: "wl-100",
				short_description: "",
				description:
					"<table><tr><th>Power</th><th>Color Temperature</th></tr><tr><td>12W</td><td>3000K</td></tr></table>",
				categories: [{ id: 154, name: "WALL LIGHT", slug: "wall-light" }],
				images: [],
			},
			{
				id: 2,
				name: "DL-200",
				slug: "dl-200",
				short_description: "",
				description:
					"<table><tr><th>Power</th><th>Color Temperature</th></tr><tr><td>24W</td><td>4000K</td></tr></table>",
				categories: [
					{ id: 133, name: "Hyundai Lighting", slug: "hyundai-lighting" },
					{ id: 168, name: "DOWN LIGHT", slug: "down-light-hyundai-lighting" },
				],
				images: [],
			},
		];

		const page2 = [
			{
				id: 3,
				name: "WL-300",
				slug: "wl-300",
				short_description: "",
				description:
					"<table><tr><th>Power</th><th>Color Temperature</th></tr><tr><td>12W</td><td>4000K</td></tr></table>",
				categories: [{ id: 154, name: "WALL LIGHT", slug: "wall-light" }],
				images: [],
			},
		];

		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const u = new URL(String(input));
			if (u.pathname.endsWith("/products/categories")) {
				return new Response(JSON.stringify(mockCategories), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (u.searchParams.get("page") === "2") {
				return new Response(JSON.stringify(page2), {
					status: 200,
					headers: {
						"Content-Type": "application/json",
						"X-WP-Total": "3",
						"X-WP-TotalPages": "2",
					},
				});
			}
			return new Response(JSON.stringify(page1), {
				status: 200,
				headers: {
					"Content-Type": "application/json",
					"X-WP-Total": "3",
					"X-WP-TotalPages": "2",
				},
			});
		});

		// 1. /api/filters returns metadata across all pages
		const ctxFilters = createExecutionContext();
		const resFilters = await worker.fetch(
			new IncomingRequest("https://indexed.example.com/api/filters"),
			env,
			ctxFilters
		);
		await waitOnExecutionContext(ctxFilters);
		expect(resFilters.status).toBe(200);
		const meta = (await resFilters.json()) as any;
		expect(meta.totalProducts).toBe(3);
		expect(meta.brandSubcategories["Cayman Newlight"]).toEqual(["WALL LIGHT"]);
		expect(meta.brandSubcategories["Hyundai Lighting"]).toEqual(["DOWN LIGHT"]);
		expect(meta.options.powers).toEqual(["12W", "24W"]);
		expect(meta.options.colorTemperatures).toEqual(["3000K", "4000K"]);

		// 2. Paginated backend spec filter (?power=12W&per_page=1&page=1 and page=2)
		const ctxP1 = createExecutionContext();
		const resP1 = await worker.fetch(
			new IncomingRequest(
				"https://indexed.example.com/api/products?power=12W&per_page=1&page=1"
			),
			env,
			ctxP1
		);
		await waitOnExecutionContext(ctxP1);
		expect(resP1.status).toBe(200);
		expect(resP1.headers.get("X-WP-Total")).toBe("2");
		expect(resP1.headers.get("X-WP-TotalPages")).toBe("2");
		const p1Body = (await resP1.json()) as any[];
		expect(p1Body).toHaveLength(1);
		expect(p1Body[0].name).toBe("WL-100");

		const ctxP2 = createExecutionContext();
		const resP2 = await worker.fetch(
			new IncomingRequest(
				"https://indexed.example.com/api/products?power=12W&per_page=1&page=2"
			),
			env,
			ctxP2
		);
		await waitOnExecutionContext(ctxP2);
		expect(resP2.status).toBe(200);
		const p2Body = (await resP2.json()) as any[];
		expect(p2Body).toHaveLength(1);
		expect(p2Body[0].name).toBe("WL-300");

		// 3. Backend search finds specs (3000K) across full catalog
		const ctxSearch = createExecutionContext();
		const resSearch = await worker.fetch(
			new IncomingRequest(
				"https://indexed.example.com/api/products?search=3000K"
			),
			env,
			ctxSearch
		);
		await waitOnExecutionContext(ctxSearch);
		expect(resSearch.status).toBe(200);
		expect(resSearch.headers.get("X-WP-Total")).toBe("1");
		const searchBody = (await resSearch.json()) as any[];
		expect(searchBody[0].name).toBe("WL-100");
	});
});
