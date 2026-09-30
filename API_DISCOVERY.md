## API Discovery

> Current implementation: see the 2026-09-30 maintenance update below. Earlier sections are historical evidence and do not describe the current request flow.

### Target
- Domain: `uae.yallamotor.com`
- Focus path: `/used-cars`

### Existing Actor Output Audit (Before Rewrite)
- Existing fields: `listing_id`, `title`, `url`, `price_aed`, `price_text`, `year`, `mileage_km`, `city`, `fuel_type`, `transmission`, `regional_specs`, `body_style`, `previous_owners`, `images`, `source`, `source_page`, `data_source`, `scraped_at`, plus a few detail-only fields.
- Main quality issues observed:
  - Image arrays were very large (often hundreds of URLs per listing).
  - Multiple size variants of the same image were included (`thumb`, `listing_main`, `webp_*`).
  - Irrelevant non-listing assets were mixed into image output for some listings.

### Endpoint Candidates (URLScan + Live Probe)

| Endpoint | MIME | Status | Notes |
|---|---|---|---|
| `https://uae.yallamotor.com/api/v3/used_cars/search?page=1` | `application/json` (expected) | `403` (Cloudflare challenge) | Rich API exists but blocked in direct HTTP tests |
| `https://uae.yallamotor.com/used-cars?page=1&_rsc=17q52` | `text/html` (SSR/Next response) | `200` | Contains `ItemList` + per-car `Product/Car` JSON-LD blocks with rich listing data |
| `https://uae.yallamotor.com/api/v3/footer_links?place_id=1&locale=en` | `application/json` | `200` | Not listing data (navigation only) |
| `https://uae.yallamotor.com/api/v3/location/get_cities/1?locale=en` | `application/json` | `200` | Not listing data (reference only) |

### Scoring (Per apify-updater rules)

| Candidate | JSON Direct (+30) | >15 fields (+25) | No auth (+20) | Pagination (+15) | Extends current fields (+10) | Total |
|---|---:|---:|---:|---:|---:|---:|
| `/api/v3/used_cars/search` | 30 | 25 | 0 (blocked) | 15 | 10 | 80 (not usable due 403) |
| `/used-cars?page=N&_rsc=...` + JSON-LD | 0 | 25 | 20 | 15 | 10 | 70 (usable) |

### Selected API
- Endpoint: `https://uae.yallamotor.com/used-cars?page=<page>&_rsc=<token>`
- Method: `GET`
- Auth: None (works without login in server-side requests)
- Pagination: `page` query parameter
- Fields available (from JSON-LD): listing URL, listing title, image, make/brand, model, year, price, currency, mileage, fuel type, transmission, body type, color, doors, engine/cylinders, city, condition, seller metadata, description, and more.
- Fields newly added vs prior behavior: `image_url` (single canonical image), `make`, `model`, `color`, `drive_type`, `condition`, `certified`.
- Field count: ~25+ non-empty fields per listing on page 1 (vs smaller stable subset previously used).

### Why this endpoint was selected
- It is currently the richest **working** source under direct HTTP extraction.
- It avoids the direct `api/v3/used_cars/*` 403 issue.
- JSON-LD blocks provide structured per-listing data and one canonical listing image, which prevents duplicate/irrelevant image noise.

---

## Maintenance Update (2026-08-18)

### JSON-LD structure changed
The used-cars page no longer exposes flat `Product/Car` JSON-LD blocks. Today the listing data lives **inside** the `ItemList` block:

```json
{
  "@type": "ItemList",
  "itemListElement": [
    {
      "@type": "ListItem",
      "position": 1,
      "item": {
        "@type": ["Product", "Car"],
        "name": "Used Nissan Sentra  1.6L SV 2014",
        "url": "https://uae.yallamotor.com/used-cars/nissan/sentra/2014/...-2130608",
        "brand": { "@type": "Brand", "name": "nissan" },
        "model": "sentra",
        "vehicleModelDate": "2014",
        "mileageFromOdometer": { "@type": "QuantitativeValue", "value": 333000 },
        "offers": { "@type": "Offer", "price": 12000, "priceCurrency": "AED" },
        "...": "and more"
      }
    }
  ]
}
```

The parser reads `itemListElement[i].item` first and falls back to the legacy flat shape for backward compatibility. The `_rsc` query parameter is cosmetic (plain `?page=N` returns the same HTML); it is kept so the documented request pattern stays stable.

### Cloudflare protection
Both `uae.yallamotor.com` and `egypt.yallamotor.com` now serve a Cloudflare managed/JS challenge to datacenter IPs. It is intermittent: a fresh session may get `403` or a `200` challenge page (title `Just a moment...`, ~6 KB body, no `ItemList`). The previous actor stopped immediately on that page and saved `0` listings.

Mitigations implemented in `src/main.js`:
- The HTTP client is now **impit** (Chrome TLS + header impersonation), which passes the challenge far more reliably than `got-scraping`.
- One session = one `Impit` instance + shared `CookieJar` (tough-cookie) + stable proxy session id, giving cookie/IP continuity across pagination like a real browser.
- Block detection: `403/429/5xx`, tiny 200 bodies (<50 KB), or `Just a moment` / `_cf_chl_opt` / `Enable JavaScript and cookies` markers.
- Bounded recovery: up to 4 attempts per page with backoff, session rotation after repeated blocks, and a stop after 3 consecutive blocked pages.
- Detail galleries reuse the same session and retry once on a blocked/empty response.

### Live behavior observed (Aug 2026)
| Request profile | Result |
|---|---|
| impit `browser: 'chrome'` + cookie jar | `200`, `ItemList` with 22 items per page |
| `?page=N` (any N) | same HTML as `?page=N&_rsc=...` |
| `RSC: 1` flight request | `text/x-component`, 253 B (stale token; not used) |
| `api/v3/used_cars/search?page=1` | `401` (auth required, not usable) |
| plain `got-scraping` XHR-style headers | intermittent `403` challenge |

## Maintenance Update (2026-09-30)

### Reported failure and root cause

- Cloud build run failed at page 1 with `HTTP 403 (challenge page)` after the Patchright Chrome session recovery was exhausted. Headless browser automation is reliably fingerprinted and challenged by YallaMotor's Cloudflare edge, so the actor saved 0 records even though the source itself is reachable.
- Direct `fetch`/undici and impit **without** impersonation also return the Cloudflare `Just a moment...` interstitial (HTTP 403). The failure is fingerprint-based, not an outage or a proxy-only problem.

### Scope and acceptance checks

- Preserve the public `startUrl`, `collectDetails`, `results_wanted`, `max_pages`, and `proxyConfiguration` inputs and the existing JSON-LD output mapping.
- Replace browser automation with a TLS/HTTP-impersonating HTTP client; keep all implementation code in `src/main.js`.
- Files in scope: `src/main.js`, `package.json`/lockfile, `Dockerfile`, active input schema, focused regression tests, local test input, and relevant documentation.
- Acceptance: lint and regression tests pass; listing smoke produces non-empty records; pagination respects the requested cap; filters are preserved; blocked/malformed pages do not become successful empty searches; detail failures preserve core listing data.

### Current selected source

- Endpoint: the caller's public UAE/Egypt (and GCC) `/used-cars` URL with its original filter parameters and a `page` parameter.
- Method: `impit` `GET` with browser impersonation and `http3: false`. No browser process, no separate cookie jar.
- Format: HTML containing structured `application/ld+json` `ItemList` entries with nested `Product`/`Car` objects; detail pages carry the full `ymimg1.b8cdn.com` gallery.
- Auth: none for the public listing source. The `api/v3/...` JSON endpoints return `401 {"error":"unauthorized"}` and were rejected rather than used without a verified authentication flow.
- Pagination: each live page exposes 22 entries and `?page=N` advances correctly.
- Fields: unchanged existing mapper. No new public fields were added.
- `_rsc` is not needed for the HTML/JSON-LD source and is removed. No token is hardcoded or logged.

### Impit browser-profile matrix (verified 2026-09-30, repeated for stability)

| `browser` value | Listing page result | Decision |
|---|---|---|
| `chrome` | `200`, `ItemList` (~1,261,190 B) | Selected (primary) |
| `chrome151` | `200`, `ItemList` | Selected (rotation) |
| `firefox` | `200`, `ItemList` | Selected (rotation) |
| `firefox144` | `200`, `ItemList` | Selected (rotation) |
| `okhttp4` | `200`, `ItemList` | Selected (rotation) |
| `chrome136` | `403` challenge | Rejected |
| `chrome142` | `403` challenge | Rejected |
| `ios18` | TLS handshake failure | Rejected |
| *none* (no impersonation) | `403` challenge | Rejected |
| `got-scraping` desktop Chrome (comparison) | `200`, `ItemList` | Equivalent; impit preferred |

The five working profiles are rotated on a block, so a challenged fingerprint is always replaced by a different one.

### Evidence matrix

| Candidate | Profile/context | Status and marker | Pagination | Decision |
|---|---|---|---|---|
| Patchright Chrome | Headless browser navigation and in-page fetch | Cloudflare challenge, no ItemList | Blocked on page 1 | Removed |
| Public listing source | impit `chrome` | `200`, ItemList with 22 entries | `?page=N` returns 22 | Selected (primary) |
| Public listing source | impit `firefox`, `firefox144`, `okhttp4`, `chrome151` | `200`, ItemList | Same | Rotation pool |
| Public listing source | impit `chrome136`, `chrome142` | `403` challenge | Not verified | Rejected |
| Public listing source | impit `ios18` | TLS handshake error | Not verified | Rejected |
| `/api/v3/used_cars/search`, `/api/v3/used_cars`, `/api/v3/listing/search`, `/api/v3/search` | impit `chrome`, `accept: application/json` | `401 {"error":"unauthorized"}` | Not usable | Rejected |
| UAE / Egypt / KSA country hosts | impit `chrome` | `200`, ItemList with 22 entries each | Yes | Confirmed |
| Detail page | impit `chrome` | `200`, 61 target gallery images for a live listing | n/a | Confirmed |

### Session, recovery, and deployment

- One session = one rotating impit client. `IMPIT_BROWSERS = ['chrome','firefox','okhttp4','chrome151','firefox144']`. The client is constructed lazily and reused. On `403`, `429`, a challenge body, or a network error the session rotates to the next profile (and, when proxying, a fresh sticky proxy session) with capped backoff.
- Cloudflare rate-limits bursts from a single fingerprint/IP, so requests are paced with a minimum interval plus jitter (`REQUEST_MIN_INTERVAL_MS` / `REQUEST_INTERVAL_JITTER_MS`). A live multi-page run hit a page-1 challenge once, rotated `chrome` → `firefox`, and completed 45 unique records across 3 pages.
- Detail galleries run at concurrency 3 with staggered starts using the same session and rotation. A detail failure keeps the listing-level record and its image.
- Proxy handling is unchanged: `Actor.createProxyConfiguration()`. Residential/custom proxy requests keep one sticky session id; Unblocker requests omit the session id. No paid proxy is silently enabled and none was tested locally.
- Short valid pages are not classified as blocked based on byte length. An explicit empty ItemList is valid; missing/malformed ItemList data fails clearly.
- Partial page batches remain saved on a later failure. Fatal failures exit nonzero; cleanup no longer masks the error with an unconditional successful Actor exit.
- `src/main.js` no longer imports a browser. Docker uses the lightweight `apify/actor-node:22` base image (no browser layer, no download hooks), and `impit` ships prebuilt per-platform binaries recorded in `package-lock.json` (including `impit-linux-x64-gnu` for the Docker build).

## Maintenance Update (2026-09-30 — Speed pass)

Supersedes the pacing, detail-gallery, and proxy notes in the section above.

### Changes
- **Detail-page visiting removed.** The Actor no longer opens individual listing pages for multi-image galleries. Rows are built entirely from the listing pages' JSON-LD `ItemList`, which already carries all mapped fields. `collectDetails` remains in the input schema but is deprecated and ignored so existing saved inputs keep validating.
- **Images kept from listing data.** `image_url` and `images` are populated from the listing page. `collectListingImages()` normalizes and dedupes every image value (`entry.image` / `product.image`, string or array), so a listing page that exposes several images yields several. Today the listing source exposes one image per listing.
- **Listing-page card extras.** The search-result cards carry fields the JSON-LD omits. Keyed by `data-ad-id`, the parser reads `[role="status"]` badges (`featured`, `certified`), `[aria-label^="Deal Rating:"]` (`price_rating`), `[aria-label$="images available"]` (`photos_count` — the gallery size, without opening the listing), the `dl` specs list (`regional_specs`), and the `p.line-clamp-2` snippet (`seller_description`). The JSON-LD `offers` block also contributes `currency`, `price_valid_until`, and `availability`.
- **Bulk image API check (no detail visits).** The listing page, its embedded Next.js RSC flight payload (`self.__next_f`), and the JSON-LD `ItemList` all expose exactly one image per listing; the flight payload adds only UI translation strings, not extra listing data. All `/api/v3/used_cars/*` variants (including `/pictures`, `/images`, `/media`) return `401 {"error":"unauthorized"}`. `/api/v2/used_cars/{id}` is a catch-all that returns the HTML page, not JSON. Full multi-photo galleries exist only in the per-listing detail HTML (server-rendered, ~759 KB, 15 images for the sampled listing), so collecting them requires a detail visit. No public bulk image source was found, so the Actor keeps the single listing-level image and stays fast.
- **Pacing removed.** The fixed minimum interval between requests was dropped for speed; recovery relies on the existing bounded retries plus browser-profile and sticky-proxy rotation. `REQUEST_TIMEOUT_MS` was lowered from 45s to 30s so a stalled request fails over sooner.
- **Residential proxy is the default input.** `proxyConfiguration.default` is now `{"useApifyProxy": true, "apifyProxyGroups": ["RESIDENTIAL"]}`.
- **Quieter logs.** Per-page logs no longer print the active client profile, and retry messages are shorter.

### Evidence
- Cloud run on build `1.0.11` with detail visiting still enabled took ~2m26s for 44 records (about 34s per page of detail galleries). With detail visiting removed and no pacing, the same listing pages are fetched back-to-back and per-page work drops to JSON-LD parsing plus a single push.
- Local run: 66 records across 3 listing pages in ~17s (no detail requests).
- Profile/proxy rotation is unchanged and still handles the intermittent Cloudflare 403 that occurs on the first attempt from a fresh session.

