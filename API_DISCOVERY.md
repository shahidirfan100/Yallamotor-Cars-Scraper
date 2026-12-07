# API Discovery

Discovery date: 2026-10-29. This file replaces the earlier notes. Everything below was checked against live YallaMotor responses and the installed `impit` 0.14.7 client before the current actor code was written.

## Target

- Marketplace hosts: `uae.yallamotor.com`, `egypt.yallamotor.com`, `ksa.yallamotor.com`, `qatar.yallamotor.com`, `kuwait.yallamotor.com`, `oman.yallamotor.com`, `bahrain.yallamotor.com`
- Listing path: `/used-cars` and filtered paths such as `/used-cars/toyota/camry` or `/used-cars/bs_suv-crossover`
- Detail path: `/used-cars/{make}/{model}/{year}/{slug}-{listingId}`
- Pagination: `?page=N`, 22 to 25 listing entries per page
- Authentication: none for public listing and detail pages

`www.yallamotor.com` returns `301` to `uae.yallamotor.com`. The `sa` and `eg` hostnames do not resolve. Use `ksa` and `egypt` instead.

## Fresh source check

The public listing page is server rendered. It contains an `application/ld+json` `ItemList` with nested `Product` and `Car` entries, plus listing cards marked with `data-ad-id`. The cards carry badges, deal rating, photo count, regional specs, seller text, and the listing URL.

Live sample on 2026-10-29:

| Check                                             | Result                                     |
| ------------------------------------------------- | ------------------------------------------ |
| `GET https://uae.yallamotor.com/used-cars?page=1` | `200`, about 1.3 MB, 22 `ItemList` entries |
| `GET ...?page=2`                                  | `200`, different listing IDs               |
| `GET ...?page=4`                                  | `200`, different listing IDs               |
| `GET https://ksa.yallamotor.com/used-cars`        | `200`, same structure                      |
| `GET https://egypt.yallamotor.com/used-cars`      | `200`, same structure                      |
| `GET /used-cars/toyota/camry?page=1`              | `200`, filtered listings                   |
| `GET /used-cars/bs_suv-crossover?page=1`          | `200`, filtered listings                   |
| `GET /used-cars/ct_dubai?page=1`                  | `301` to `/used-cars/dubai?page=1`         |
| RSC request with `RSC: 1`                         | `200`, 337 bytes, no listing data          |
| `?_rsc=...` query                                 | Same HTML as a plain `?page=N` request     |

## Impit profile matrix

Checked against `https://uae.yallamotor.com/used-cars` on 2026-12-07 with `impit` 0.14.9, two fresh requests per profile. A pass means `200` with an `ItemList`, no Cloudflare interstitial.

| `browser`    | Round 1 | Round 2 | Decision    |
| ------------ | ------- | ------- | ----------- |
| `okhttp4`    | 200     | 200     | Primary     |
| `okhttp5`    | 200     | 200     | Rotation    |
| `okhttp3`    | 200     | 200     | Rotation    |
| `okhttp`     | 200     | 200     | Rotation    |
| `ios18`      | 200     | 200     | Rotation    |
| `firefox128` | 200     | 200     | Rotation    |
| `firefox`    | 200     | 200     | Rotation    |
| `chrome151`  | 200     | 200     | Rotation    |
| `chrome142`  | 200     | 200     | Rotation    |
| `chrome136`  | 200     | 200     | Rotation    |
| `chrome125`  | 403     | 200     | Rotation    |
| `chrome124`  | 403     | 200     | Rotation    |
| `firefox133` | 403     | 403     | Last resort |
| `chrome`     | 403     | 403     | Last resort |
| `firefox144` | 403     | 403     | Last resort |
| `firefox135` | 403     | 403     | Last resort |
| `chrome131`  | 403     | 403     | Last resort |
| `chrome116`  | 403     | 403     | Last resort |
| `chrome110`  | 403     | 403     | Last resort |
| `chrome107`  | 403     | 403     | Last resort |
| `chrome104`  | 403     | 403     | Last resort |
| `chrome101`  | 403     | 403     | Last resort |
| `chrome100`  | 403     | 403     | Last resort |

The Cloudflare challenge is intermittent and fingerprint sensitive. A profile that works once can fail on the next request. The actor therefore does not trust a fixed list. It starts from the last profile that worked, tries the highest priority untried profile after every block, and quarantines a profile only when the TLS handshake itself is rejected.

Re-run `npm run profiles:check` when the site starts blocking the current pool. The script checks every profile and prints `OK`, `CHALLENGE`, or an error without changing actor files.

`impit` 0.14.5 rejected `ios18` with a TLS decode error. Version 0.14.7 accepts it. The actor runs on 0.14.9, which returns the same results for every profile in the matrix, including the `chrome` and `firefox` families.

## Impit client behavior that affects the actor

Two issues were reproduced directly on Windows:

1. Passing a plain object as `headers` to `client.fetch(url, { headers: {...} })` throws `Failed to get Array length on RequestInit.headers` in both 0.14.5 and 0.14.7. Only an array of tuples works at the request level.
2. Response headers differ between versions. `impit` 0.14.5 returned a plain object without `.get()`. Version 0.14.7 returns a Headers-like object with `.get()` and `.entries()`.

The actor passes headers once through the `Impit` constructor, where a record is accepted, and reads response headers through a normalizer that handles objects, arrays, `Map`, and `Headers`. Do not move headers back into the per-request object form.

Redirects also changed between versions. In 0.14.5, a `301` from `/used-cars/ct_dubai?page=1` was returned even when redirects were requested. In 0.14.7, redirects are followed by default. The actor sets `followRedirects: false` and follows `Location` headers manually, which keeps behavior predictable across versions and makes filtered URL redirects explicit.

## JSON API candidates

Every candidate below was tested with desktop and app style headers, with and without a referer and origin.

| Candidate                                   | Result                                            | Decision |
| ------------------------------------------- | ------------------------------------------------- | -------- |
| `/api/v3/used_cars/search?page=1`           | `401 {"error":"unauthorized"}`                    | Rejected |
| `/api/v3/used_cars?page=1`                  | `401`                                             | Rejected |
| `/api/v3/listing/search?page=1`             | `401`                                             | Rejected |
| `/api/v3/search?page=1`                     | `401`                                             | Rejected |
| `/api/v3/used_cars/filters`                 | `401`                                             | Rejected |
| `/api/v3/location/get_cities/1`             | `401`                                             | Rejected |
| `/api/v1/used_cars/search?page=1`           | `401 {"status":401,"message":"Unauthorize User"}` | Rejected |
| `/api/v2/used_cars/{id}`                    | `302` to the site root                            | Rejected |
| `/graphql`                                  | `404` HTML error page                             | Rejected |
| `mobile-api.yallamotor.com`                 | DNS failure                                       | Rejected |
| `api.yallamotor.com`                        | DNS failure                                       | Rejected |
| `m.yallamotor.com`, `mobile.yallamotor.com` | DNS failure                                       | Rejected |

No public JSON endpoint returned listing data. The `api/v3` family requires credentials that the public site does not expose. The actor does not guess tokens or replay private credentials.

Re-checked on 2026-12-07: `/api/v3/used_cars/search?page=1` and `/api/v1/used_cars/search?page=1` now return the site 404 page instead of `401`, so the endpoint family was removed rather than opened up.

Public YallaMotor actor listings were reviewed for endpoint hypotheses. One listing used `sa` and `eg` country hosts and an RSC-first request. Live checks showed that `sa` and `eg` do not resolve, while `ksa` and `egypt` do. RSC returned a 337-byte component payload with no listing data. Neither hypothesis was adopted as-is.

The client JavaScript bundles were downloaded and searched for API hosts, tokens, and endpoint strings. They contain no listing API calls. Listing data is delivered by the server rendered HTML, so the HTML source is the correct public source.

## Selected source

- Format: server rendered HTML
- Parse path: `application/ld+json` `ItemList` with nested `Product` and `Car`, Next.js flight payload (`self.__next_f.push`) for the full car object, in-page listing cards, and escaped flight data for detail galleries
- Auth: none
- Pagination: `page` query parameter
- Fields available on listing pages: listing ID, title, URL, price, currency, price validity, availability, year, mileage, fuel type, transmission, body type, exterior and interior color, condition, make, model, trim, cylinders, engine size, doors, seats, drive type, description, image, full gallery, dealer name and logo, seller phone and WhatsApp, monthly payment, posted date, badges, video, card deal rating, photo count, regional specs, seller note
- Fields available only on detail pages: features list, view count, service and accident history, warranty flag, area, country code, last updated timestamp, high resolution gallery

The actor keeps listing pages as the default source because one request returns 22 listings with their gallery and seller fields. Detail pages are optional through `collectDetails` because each one adds a request and roughly 700 KB.

## Flight payload findings

Both page types embed `self.__next_f.push([1,"..."])` chunks. Rows are `<id>:<json>`, text rows are `<id>:T<byte length>,<text>`, and values that point at another row use `$<rowId>:<path>` references. React element rows are arrays shaped `["$", type, key, props]`, so a `props` path segment means index 3.

Live sample on 2026-12-07:

| Page    | Listing objects | Fields beyond JSON-LD                                                                                                                                  |
| ------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Listing | 21 to 26        | drive type, doors, seats, engine size, cylinders, interior color, dealer, seller phone, WhatsApp, monthly payment, posted date, gallery, video, badges |
| Detail  | 1 plus related  | features, views, service history, accident history, warranty, area, updated timestamp                                                                  |

Not every card carries the full shape: 17 of 26 cards on one page had it, and a short search-result shape covered most of the rest. The parser merges by `ad_id` and keeps the richest non-empty value, so a missing shape degrades to the JSON-LD and DOM fields instead of dropping the listing.

## Detail page findings

A detail page returns:

- A `Product` and `Car` JSON-LD block with `numberOfDoors`, `driveWheelConfiguration`, `vehicleEngine.engineDisplacement`, `vehicleSeatingCapacity`, and `offers.availableAtOrFrom` including the country code
- A flight object with `features`, `stats.views`, `service_history`, `accident_history`, `warranty`, `location.area`, `version.title`, `updated_at`, and the full `pictures.slideshow_picture` gallery

The gallery is not in the JSON-LD image field, which usually holds one image. The flight payload holds the full set, as do the listing cards. The actor reads `slideshow_picture` from the detail flight object, falls back to the escaped payload, and keeps up to 30 unique images. Detail failures keep the listing-level record intact.

The same detail URL with `RSC: 1` returns the flight stream only: 353 KB instead of 790 KB on 2026-12-07, with the same car object and no JSON-LD. The actor requests that form first and falls back to full HTML when the response has no car data.

Only the published `accident_history` value `0` is mapped to `No accidents`. Other codes were not observed, so they are left out rather than guessed.

## Parser fallback chain

1. `ItemList` entries with a nested `item` object.
2. Flat `ItemList` entries whose details live in a separate `Product` block.
3. Standalone `Product` or `Car` blocks.
4. Listing cards marked with `data-ad-id`.
5. Generic `article` cards containing a used-cars link.
6. `__NEXT_DATA__` car objects, if a future build adds that script.

A page is accepted only when it contains a listing marker (`ItemList`, `Product`, `data-ad-id`, or a used-cars link). A `200` response with a login page or challenge body is retried, not parsed as an empty result. An explicit no-results page stops the run with a normal message.

## Recovery design

- Profile pool: all documented `impit` browser values, ordered by the latest live check. Profiles that pass both rounds come first; the rest stay as a last resort so rotation never runs out.
- Rotation: after a block or network error, try the highest priority profile that has not been tried in this run. A stale start profile therefore falls back to `okhttp4` immediately.
- Quarantine: only TLS handshake failures remove a profile for the rest of the run.
- Proxy: one sticky session ID per request identity. Rotation requests a new session for residential or custom proxy configurations. Unblocker requests omit the session ID.
- Detail requests ask for the flight-only response (`RSC: 1`), about half the size of the full page. A response without car data falls back to the full HTML once.
- Concurrency: 10 detail requests at a time. The next listing page is fetched while the current page's details run.
- Retry budget: 8 attempts for listing pages, 3 for detail pages. Delays honor `Retry-After` and are capped at 15 seconds.
- Persisted identity: the last successful profile is stored under the `request-profile` key and tried first on the next run when available.
- Redirects: up to 4 manual hops.
- Validation: page structure is checked before a response is treated as usable.
- Failure behavior: a fatal listing page failure exits non-zero after saving any earlier page batches. Detail failures do not fail the run.

## Rejected alternatives

- Browser automation: not needed. The source is available over plain HTTP with impersonation.
- `got-scraping`: it also reaches the HTML, but it does not provide the browser profile rotation used here.
- Public JSON API: requires credentials that are not available, so it cannot be a supported source.
- RSC flight requests: return a tiny component payload with no listing data.
- Mobile hosts: do not resolve.
- `sa` and `eg` hostnames: do not resolve. The working hosts are `ksa` and `egypt`.

## Verified runs

- 2026-12-07: build 1.1.5, cloud run `1ND28F5vATfpgoq0B` on the Egypt marketplace collected 200 listings with details in 1m25s, `SUCCEEDED`.
- 2026-12-07: build 1.1.4, cloud run `16cgZ4NYGszisqpmc` on the Egypt marketplace collected 60 listings with details in 27 seconds, `SUCCEEDED`.
- 2026-12-07: local runs with details on collected 60 listings in 13 seconds (direct connection), including features, view count, area, and history labels.
- 2026-12-07: build 1.1.3 with the priority profile start check, cloud run `b8ddFjTSWYUkRU1lZ` finished `SUCCEEDED` with 10 records, no retries.
- 2026-12-07: build 1.1.1 on `just_martin/yallamotor-cars-scraper`, cloud run `tqMgTvdRDLfyjuezQ` finished `SUCCEEDED` with 10 records from one listing page in about 3 seconds, default input.
- 2026-12-07: local run with `collectDetails` enabled saved 5 records, then 3 records, with features, view count, history labels, area, and country code.
- 2026-12-07: local run without details saved 8 records from a Toyota filtered URL, including dealer, gallery, posted date, and badges.

## Failure log

### 2026-12-07 - detail collection was the slow path

Symptom: a 200-listing run with `collectDetails` on took about 3m44s, roughly 28 to 50 seconds per listing page.

Cause: each detail request downloaded the full 790 KB page, details ran 4 at a time, and every listing page waited for its details before the next page was fetched.

Fix: detail requests now ask for the flight-only response (`RSC: 1`), 353 KB with the same car object. Concurrency is 10 and the next listing page is prefetched while the current page's details run. A 200-listing run with details now takes 1m25s on the cloud, down from about 5m15s at the old rate. A detail response without car data falls back to full HTML once, tracked by `recovery passes request headers` and `raw flight responses...` in `main.test.js`.

### 2026-12-07 - listing flight payload was unparsed

Symptom: default runs returned only JSON-LD and DOM fields, so dealer, seller contact, gallery, trim, and listing metadata were missing unless `collectDetails` was on.

Cause: the full car object lives in the Next.js flight payload, and the parser only read JSON-LD, cards, and the escaped detail gallery.

Fix: added a flight row tokenizer with `$row:path` reference resolution for listing and detail pages. Detail-only fields (features, views, history, area) are merged when `collectDetails` is on. Covered by `flight payload resolves shared references`, `listing flight data adds dealer...`, and `detail flight data adds features...` in `main.test.js`.

### 2026-12-07 - public JSON API endpoints removed

Symptom: `/api/v3/used_cars/search?page=1` and `/api/v1/used_cars/search?page=1` returned the site 404 page instead of `401`.

Cause: the endpoint family was removed from the public site.

Fix: no source change. The server rendered HTML remains the supported source. Table above records the check.

### 2026-12-07 - dependency bump to apify 4, crawlee 4, impit 0.14.9

Symptom: `Actor.getInput` failed with `Found the input both in the default key-value store and in a "INPUT" or "INPUT.json" file`, and one test compared impit to a hardcoded version.

Cause: apify 4 rejects duplicate input locations; the project still had a root `INPUT.json` next to `storage/key_value_stores/default/INPUT.json`.

Fix: removed the root `INPUT.json`, updated the version assertion to a minimum check, and re-ran the profile matrix. A local run with `collectDetails` on saved 5 records without retries.
