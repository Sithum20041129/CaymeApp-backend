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
});
