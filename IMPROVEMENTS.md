# `cayme-api` & `cayme-native` Proxy Improvements

## 1. Proxy Separation (`cayme-native` → `cayme-api`)
- Removed direct WordPress/WooCommerce Store API calls (`https://caymelighting.com/wp-json/wc/store/v1`) from `cayme-native`.
- Configured `cayme-native` to read `EXPO_PUBLIC_API_URL` from `.env` and fetch live catalog data from `cayme-api` (`/api/products`).
- Product and category images returned by `cayme-api` are automatically rewritten to route through `/api/image?url=...` with HTTPS enforcement, CORS headers, and 24-hour caching.

## 2. Universal iOS & Android Image Normalization (`/api/image`)
Many WooCommerce product images on `caymelighting.com` are Canva-exported `.svg` files (using `<filter><feColorMatrix>` + `<mask>` + embedded base64 PNGs) or `.webp` (`VP8X` + alpha), which render inconsistently or blank on iOS (`CoreSVG` / `UIImage`).

Updated `/api/image` in `src/index.ts` to guarantee universally compatible mobile images:
- **Format Conversion (Edge-Cached `302` Redirect):** Validates the domain allowlist, upgrades `http://` → `https://`, and issues an edge-cached `302` redirect to `wsrv.nl` to convert `.svg`, `.webp`, `.avif`, and `.png` images to clean `image/png` (preserving transparency) and `.jpg`/`.jpeg` images to sRGB `image/jpeg` (`q=85`). Redirecting avoids Cloudflare Workers' Worker-to-Cloudflare `fetch()` restrictions on `wsrv.nl` while iOS (`expo-image`/`URLSession`), Android (`expo-image`/`Glide`), and browsers fetch `wsrv.nl` directly with `200 OK`.
- **Mobile Resizing:** Caps oversized images to `1000px` max width by default without enlarging smaller images (`we=1`). Callers can optionally specify `?w=<64..2000>`, `?format=png|jpg`, or `?direct=1` (direct WordPress fetch with magic-byte MIME fixing and unmasked SVG extraction).
- **Header Sanitization:** Strips noisy/problematic upstream headers (`Content-Encoding`, `Content-Length`, `Vary`, `Content-Security-Policy`, `ETag: ...;gz`, etc.) and sets clean `Content-Type`, `X-Content-Type-Options: nosniff`, `Cache-Control`, and `X-Image-Normalized` diagnostic headers.
- **HTTPS & ATS Safety:** Automatically upgrades plain `http://` WordPress image URLs and description links to `https://` to prevent iOS App Transport Security (ATS) blocks.
- **Resilient Fallbacks:** If the image converter is temporarily unavailable, `/api/image` validates magic bytes (`PNG`/`JPEG`/`GIF`) before falling back directly (fixing misconfigured `Content-Type` headers), extracts single-layer unmasked Canva SVG PNGs, and avoids edge-caching degraded responses (`Cache-Control: private, max-age=300` or `no-store`).

## 3. Formatted Edge Caching (`cayme-api`)
Updated `src/index.ts` to cache **already-formatted** `200 OK` responses directly in Cloudflare's Edge Cache API (`caches.default`) using `ctx.waitUntil(...)`:

- **Cache Lookup:** Incoming `GET` (and `HEAD`) requests check `caches.default` using a canonical GET cache key before calling WordPress or running `formatProduct`.
- **Cache Headers:**
  - `/api/products` and `/api/products/:id`: `public, max-age=300, stale-while-revalidate=600` (5 min fresh + 10 min stale-while-revalidate)
  - `/api/categories`: `public, max-age=900, stale-while-revalidate=1800` (15 min fresh + 30 min stale-while-revalidate)
  - `/api/image`: `public, max-age=86400, stale-while-revalidate=86400` (24 hours)
- **Diagnostics:** Responses include `X-Cache: HIT|MISS`, `X-Image-Normalized`, and `X-Image-Width` headers so cache and conversion behavior can be verified directly in `wrangler tail` or `curl -I`.
- **Error Responses:** Non-`200` responses (`4xx`/`5xx`) use `no-store` and are never cached at the edge.

## 4. Deploying & Verifying
From the `cayme-api` directory:

```bash
npm test            # Run Vitest suite
npx wrangler deploy # Deploy updated worker to Cloudflare
npx wrangler tail   # Stream live requests & verify X-Cache HIT/MISS
```
