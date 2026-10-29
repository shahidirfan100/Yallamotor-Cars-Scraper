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

Two fresh requests were made per profile on 2026-10-29. A pass means `200` with an `ItemList`, no Cloudflare interstitial.

| `browser`    | Round 1 | Round 2 | Decision    |
| ------------ | ------- | ------- | ----------- |
| `okhttp4`    | 200     | 200     | Primary     |
| `okhttp5`    | 200     | 200     | Rotation    |
| `okhttp3`    | 200     | 200     | Rotation    |
| `okhttp`     | 200     | 200     | Rotation    |
| `ios18`      | 200     | 200     | Rotation    |
| `firefox128` | 200     | 200     | Rotation    |
| `firefox133` | 200     | 200     | Rotation    |
| `firefox`    | 200     | 200     | Rotation    |
| `chrome125`  | 200     | 403     | Rotation    |
| `chrome151`  | 200     | 403     | Rotation    |
| `chrome124`  | 403     | 200     | Rotation    |
| `chrome`     | 403     | 200     | Rotation    |
| `firefox144` | 403     | 200     | Rotation    |
| `firefox135` | 403     | 403     | Last resort |
| `chrome142`  | 403     | 403     | Last resort |
| `chrome136`  | 403     | 403     | Last resort |
| `chrome131`  | 403     | 403     | Last resort |
| `chrome116`  | 403     | 403     | Last resort |
| `chrome110`  | 403     | 403     | Last resort |
| `chrome107`  | 403     | 403     | Last resort |
| `chrome104`  | 403     | 403     | Last resort |
| `chrome101`  | 403     | 403     | Last resort |
| `chrome100`  | 403     | 403     | Last resort |

The Cloudflare challenge is intermittent and fingerprint sensitive. A profile that works once can fail on the next request. The actor therefore does not trust a fixed list. It starts from the last profile that worked, tries the highest priority untried profile after every block, and quarantines a profile only when the TLS handshake itself is rejected.

Re-run `npm run profiles:check` when the site starts blocking the current pool. The script checks every profile and prints `OK`, `CHALLENGE`, or an error without changing actor files.

`impit` 0.14.5 rejected `ios18` with a TLS decode error. Version 0.14.7 accepts it, which is why the dependency was raised to `^0.14.7`.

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

Public YallaMotor actor listings were reviewed for endpoint hypotheses. One listing used `sa` and `eg` country hosts and an RSC-first request. Live checks showed that `sa` and `eg` do not resolve, while `ksa` and `egypt` do. RSC returned a 337-byte component payload with no listing data. Neither hypothesis was adopted as-is.

The client JavaScript bundles were downloaded and searched for API hosts, tokens, and endpoint strings. They contain no listing API calls. Listing data is delivered by the server rendered HTML, so the HTML source is the correct public source.

## Selected source

- Format: server rendered HTML
- Parse path: `application/ld+json` `ItemList` with nested `Product` and `Car`, in-page listing cards, and escaped Next.js flight data for detail galleries
- Auth: none
- Pagination: `page` query parameter
- Fields available on listing pages: listing ID, title, URL, price, currency, price validity, availability, year, mileage, fuel type, transmission, body type, color, condition, make, model, description, image, card badges, deal rating, photo count, regional specs, seller note
- Fields available only on detail pages: accurate city, drive type, door count, engine displacement, cylinder count when published, seating capacity, full gallery images

The actor keeps listing pages as the default source because one request returns 22 listings. Detail pages are optional through `collectDetails` because each one adds a request and roughly 700 KB.

## Detail page findings

A detail page returns:

- A `Product` and `Car` JSON-LD block with `numberOfDoors`, `driveWheelConfiguration`, `vehicleEngine.engineDisplacement`, `vehicleSeatingCapacity`, and `offers.availableAtOrFrom`
- An escaped Next.js hydration payload with `"pictures":{"count":N,"thumb_pictures":[...],"slideshow_picture":[...]}`

The gallery is not in the JSON-LD image field, which usually holds one image. The hydration payload holds the full set. The actor unescapes the payload, reads the `slideshow_picture` array for the current listing ID, and keeps up to 30 unique images. Detail failures keep the listing-level record intact.

## Parser fallback chain

1. `ItemList` entries with a nested `item` object.
2. Flat `ItemList` entries whose details live in a separate `Product` block.
3. Standalone `Product` or `Car` blocks.
4. Listing cards marked with `data-ad-id`.
5. Generic `article` cards containing a used-cars link.
6. `__NEXT_DATA__` car objects, if a future build adds that script.

A page is accepted only when it contains a listing marker (`ItemList`, `Product`, `data-ad-id`, or a used-cars link). A `200` response with a login page or challenge body is retried, not parsed as an empty result. An explicit no-results page stops the run with a normal message.

## Recovery design

- Profile pool: all documented `impit` browser values, ordered by live reliability.
- Rotation: after a block or network error, try the highest priority profile that has not been tried in this run. A stale start profile therefore falls back to `okhttp4` immediately.
- Quarantine: only TLS handshake failures remove a profile for the rest of the run.
- Proxy: one sticky session ID per request identity. Rotation requests a new session for residential or custom proxy configurations. Unblocker requests omit the session ID.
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
