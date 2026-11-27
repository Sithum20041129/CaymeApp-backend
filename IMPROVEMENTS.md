# `cayme-api` & `cayme-native` Proxy Improvements

## 1. Proxy Separation (`cayme-native` → `cayme-api`)
- Removed direct WordPress/WooCommerce Store API calls (`https://caymelighting.com/wp-json/wc/store/v1`) from `cayme-native`.
- Configured `cayme-native` to read `EXPO_PUBLIC_API_URL` from `.env` and fetch live catalog data from `cayme-api` (`/api/products`).
- Product images returned by `cayme-api` are automatically rewritten to route through `/api/image?url=...` with CORS headers and 24-hour caching.

## 2. Formatted Edge Caching (`cayme-api`)
Updated `src/index.ts` to cache **already-formatted** `200 OK` responses directly in Cloudflare's Edge Cache API (`caches.default`) using `ctx.waitUntil(...)`:

- **Cache Lookup:** Incoming `GET` requests check `caches.default` using a canonical GET cache key before calling WordPress or running `formatProduct`.
- **Cache Headers:**
  - `/api/products` and `/api/products/:id`: `public, max-age=300, stale-while-revalidate=600` (5 min fresh + 10 min stale-while-revalidate)
  - `/api/categories`: `public, max-age=900, stale-while-revalidate=1800` (15 min fresh + 30 min stale-while-revalidate)
  - `/api/image`: `public, max-age=86400, stale-while-revalidate=86400` (24 hours)
- **Diagnostics:** Responses include an `X-Cache: HIT` or `X-Cache: MISS` header so cache behavior can be verified directly in `wrangler tail` or HTTP response headers.
- **Error Responses:** Non-`200` responses (`4xx`/`5xx`) use `no-store` and are never cached at the edge.

## 3. Deploying & Verifying
From the `cayme-api` directory:

```bash
npm test            # Run Vitest suite
npx wrangler deploy # Deploy updated worker to Cloudflare
npx wrangler tail   # Stream live requests & verify X-Cache HIT/MISS
```
