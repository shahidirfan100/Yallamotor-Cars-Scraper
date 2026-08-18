## API Discovery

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
