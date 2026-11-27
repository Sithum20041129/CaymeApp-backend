import {
	env,
	createExecutionContext,
	waitOnExecutionContext,
} from "cloudflare:test";
import { describe, it, expect, vi, afterEach } from "vitest";
import worker from "../src/index";

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

describe("cayme-api worker", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("returns 405 for non-GET requests", async () => {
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

	it("caches formatted /api/products responses at the edge", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify([
					{
						id: 1,
						name: "Test Lamp",
						slug: "test-lamp",
						short_description: "Short",
						description: "Full",
						categories: [{ id: 10, name: "Home Light" }],
						images: [
							{
								id: 99,
								alt: "Lamp",
								src: "https://caymelighting.com/wp-content/uploads/lamp.jpg",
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
});
