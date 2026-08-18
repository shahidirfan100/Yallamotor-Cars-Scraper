import { Actor, log } from 'apify';
import { Dataset } from 'crawlee';
import { Impit } from 'impit';
import { CookieJar } from 'tough-cookie';
import * as cheerio from 'cheerio';

await Actor.init();

const BASE_URL = 'https://uae.yallamotor.com';
const DEFAULT_START_URL = `${BASE_URL}/used-cars`;
const RSC_TOKEN_FALLBACK = '17q52';
const DETAIL_IMAGE_CONCURRENCY = 5;
const PAGE_REQUEST_TIMEOUT_MS = 45000;
const DETAIL_REQUEST_TIMEOUT_MS = 18000;
const PAGE_MAX_ATTEMPTS = 4;
const DETAIL_MAX_ATTEMPTS = 3;
const MAX_CONSECUTIVE_BLOCKED_PAGES = 3;
const DETAIL_STAGGER_MAX_MS = 600;
const DETAIL_429_BACKOFF_MS = 1800;

const IMAGE_VARIANT_SCORE = [
    /webp_listing_main/i,
    /listing_main/i,
    /webp_mobile_listing_main/i,
    /mobile_listing_main/i,
    /webp_/i,
    /\.webp$/i,
];

const normalizeSpace = (value) => String(value || '').replace(/\s+/g, ' ').trim();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const mapWithConcurrency = async (items, concurrency, mapper) => {
    const normalizedConcurrency = Math.max(1, Math.min(concurrency, items.length || 1));
    const output = new Array(items.length);
    let index = 0;

    const workers = Array.from({ length: normalizedConcurrency }, async () => {
        while (true) {
            const currentIndex = index++;
            if (currentIndex >= items.length) break;
            output[currentIndex] = await mapper(items[currentIndex], currentIndex);
        }
    });

    await Promise.all(workers);
    return output;
};

const stripEmptyValues = (input) => {
    if (Array.isArray(input)) {
        const cleanedArray = input
            .map((item) => stripEmptyValues(item))
            .filter((item) => item !== undefined);
        return cleanedArray.length ? cleanedArray : undefined;
    }

    if (input && typeof input === 'object') {
        const cleanedEntries = Object.entries(input)
            .map(([key, value]) => [key, stripEmptyValues(value)])
            .filter(([, value]) => value !== undefined);
        return cleanedEntries.length ? Object.fromEntries(cleanedEntries) : undefined;
    }

    if (input === null || input === undefined) return undefined;
    if (typeof input === 'string' && input.trim() === '') return undefined;
    return input;
};

const toNumber = (value) => {
    if (value === null || value === undefined) return undefined;
    const asNumber = Number(String(value).replace(/[^\d.-]/g, ''));
    return Number.isFinite(asNumber) ? asNumber : undefined;
};

const toAbsoluteUrl = (value, baseUrl = BASE_URL) => {
    try {
        return new URL(value, baseUrl).href;
    } catch {
        return null;
    }
};

const toCanonicalListingUrl = (value) => {
    const absolute = toAbsoluteUrl(value);
    if (!absolute) return undefined;
    return absolute.split('?')[0].split('#')[0];
};

const extractListingId = (url) => {
    const match = String(url).match(/-(\d{5,})(?:\?|#|$)/);
    return match ? Number(match[1]) : undefined;
};

const titleFromUrl = (url) => {
    const clean = String(url || '').split('?')[0].split('#')[0];
    const slug = clean.split('/').filter(Boolean).pop() || '';
    const withoutId = slug.replace(/-\d{5,}$/i, '');
    return normalizeSpace(withoutId.replace(/-/g, ' ')) || undefined;
};

const parseSlugMetadata = (cleanUrl) => {
    const parts = String(cleanUrl || '').split('/').filter(Boolean);
    const slug = parts[parts.length - 1] || '';
    const slugWithoutId = slug.replace(/-\d{5,}$/i, '');
    const tokens = slugWithoutId.split('-').filter(Boolean);

    const cityToken = tokens.length ? tokens[tokens.length - 1] : undefined;
    const yearToken = parts.find((part) => /^\d{4}$/.test(part));

    return {
        titleFromSlug: normalizeSpace(slugWithoutId.replace(/-/g, ' ')) || undefined,
        yearFromPath: yearToken ? Number(yearToken) : undefined,
        cityFromSlug: cityToken ? normalizeSpace(cityToken.replace(/-/g, ' ')) : undefined,
    };
};

const buildRscUrl = (baseUrl, page, rscToken) => {
    const nextUrl = new URL(baseUrl);
    nextUrl.searchParams.set('page', String(page));
    nextUrl.searchParams.set('_rsc', rscToken);
    return nextUrl.href;
};

const extractRscToken = (htmlText) => {
    const tokenMatch = String(htmlText).match(/[_?&]rsc=([a-z0-9]+)/i);
    return tokenMatch ? tokenMatch[1] : undefined;
};

const safeJsonParse = (raw) => {
    try {
        return JSON.parse(raw);
    } catch {
        return undefined;
    }
};

const normalizeImageUrl = (url) => {
    const absolute = toAbsoluteUrl(url);
    if (!absolute) return undefined;
    const cleaned = absolute
        .replace(/\\\//g, '/')
        .replace(/&amp;/g, '&')
        .replace(/\.(webp|jpg|jpeg|png)\/$/i, '.$1');
    if (!/ymimg1\.b8cdn\.com/i.test(cleaned)) return undefined;
    if (!/\/used_car\/.*\/pictures\//i.test(cleaned)) return undefined;
    return cleaned.split('?')[0];
};

const getImageVariantScore = (url) => {
    const scoreIndex = IMAGE_VARIANT_SCORE.findIndex((pattern) => pattern.test(url));
    return scoreIndex === -1 ? 999 : scoreIndex;
};

const pickBestImage = (imageCandidates) => {
    const normalized = [...new Set(imageCandidates
        .flatMap((entry) => (Array.isArray(entry) ? entry : [entry]))
        .map((entry) => normalizeImageUrl(entry))
        .filter(Boolean))];

    if (!normalized.length) return undefined;

    const scored = normalized.map((url) => {
        const score = getImageVariantScore(url);
        return { url, score };
    });

    scored.sort((a, b) => a.score - b.score || a.url.localeCompare(b.url));
    return scored[0]?.url;
};

const imageNoisePattern = /(banner|coming_soon|placeholder|logo|ramadan|cars24|buy-car-better)/i;
const imageIdPattern = /\/used_car\/(?:[^/]+\/)*?(\d{5,})\/pictures\/(\d{5,})\//i;

const extractVehicleImagesFromPayload = (payload, targetListingId) => {
    const matches = String(payload).match(/https?:\/\/ymimg1\.b8cdn\.com\/[^"'\s)]+/gi) || [];
    const byPictureId = new Map();

    for (const raw of matches) {
        const normalized = normalizeImageUrl(raw);
        if (!normalized) continue;
        if (imageNoisePattern.test(normalized)) continue;

        const parsed = normalized.match(imageIdPattern);
        if (!parsed) continue;

        const listingId = Number(parsed[1]);
        const pictureId = parsed[2];
        if (!Number.isFinite(listingId) || listingId !== targetListingId) continue;

        if (!byPictureId.has(pictureId)) byPictureId.set(pictureId, []);
        byPictureId.get(pictureId).push(normalized);
    }

    const gallery = [...byPictureId.entries()]
        .sort((a, b) => Number(a[0]) - Number(b[0]))
        .map(([, variants]) => {
            const unique = [...new Set(variants)];
            unique.sort((left, right) => getImageVariantScore(left) - getImageVariantScore(right) || left.localeCompare(right));
            return unique[0];
        })
        .filter(Boolean);

    return gallery;
};

const parseAdditionalProperty = (properties) => {
    const result = {};
    if (!Array.isArray(properties)) return result;

    for (const item of properties) {
        const rawName = normalizeSpace(item?.name || item?.propertyID || '');
        const rawValue = normalizeSpace(item?.value || '');
        if (!rawName || !rawValue) continue;
        const key = rawName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
        if (!key || result[key]) continue;
        result[key] = rawValue;
    }

    return result;
};

const parseJsonLdBlocks = (htmlText) => {
    const $ = cheerio.load(String(htmlText));
    const blocks = [];

    $('script[type="application/ld+json"]').each((_, el) => {
        const parsed = safeJsonParse($(el).text().trim());
        if (parsed && typeof parsed === 'object') blocks.push(parsed);
    });

    return blocks;
};

const mapProductsByListingId = (jsonLdBlocks) => {
    const map = new Map();

    for (const block of jsonLdBlocks) {
        const type = block?.['@type'];
        const isCarProduct = type === 'Product'
            || type === 'Car'
            || (Array.isArray(type) && (type.includes('Product') || type.includes('Car')));

        if (!isCarProduct) continue;

        const offersUrl = block?.offers?.url || block?.url;
        const listingId = extractListingId(offersUrl);
        if (!listingId) continue;
        if (!map.has(listingId)) map.set(listingId, block);
    }

    return map;
};

const extractListingsFromJsonLd = (payload, sourceUrl) => {
    const jsonLdBlocks = parseJsonLdBlocks(payload);
    const itemListBlock = jsonLdBlocks.find((block) => block?.['@type'] === 'ItemList');
    const productById = mapProductsByListingId(jsonLdBlocks);
    const listElements = Array.isArray(itemListBlock?.itemListElement) ? itemListBlock.itemListElement : [];

    const records = [];
    const seen = new Set();

    for (const entry of listElements) {
        // Current structure: ListItem with nested Product/Car under `item`.
        // Legacy structure: flat entry with url/name/image plus standalone Product blocks.
        const product = (entry?.item && typeof entry.item === 'object')
            ? entry.item
            : (productById.get(extractListingId(toCanonicalListingUrl(entry?.url))) || {});
        const listingUrl = toCanonicalListingUrl(product?.url || entry?.url);
        const listingId = extractListingId(listingUrl);
        if (!listingUrl || !listingId || seen.has(listingId)) continue;
        seen.add(listingId);

        const slugMeta = parseSlugMetadata(listingUrl);
        const additionalProperty = parseAdditionalProperty(product.additionalProperty);

        const bestImage = pickBestImage([entry?.image, product?.image]);
        const offers = product?.offers || {};
        const price = toNumber(offers.price);
        const city = normalizeSpace(
            offers?.availableAtOrFrom?.address?.addressLocality
            || offers?.availableAtOrFrom?.name
            || slugMeta.cityFromSlug
            || '',
        );

        const record = stripEmptyValues({
            listing_id: listingId,
            title: normalizeSpace(entry?.name || product?.name || slugMeta.titleFromSlug || titleFromUrl(listingUrl)),
            url: listingUrl,
            price_aed: price,
            price_text: price ? `AED ${price}` : undefined,
            year: toNumber(product?.vehicleModelDate || product?.modelDate || slugMeta.yearFromPath),
            mileage_km: toNumber(product?.mileageFromOdometer?.value),
            city: city || undefined,
            fuel_type: normalizeSpace(product?.fuelType || product?.vehicleEngine?.fuelType || ''),
            transmission: normalizeSpace(product?.vehicleTransmission || ''),
            regional_specs: additionalProperty.regional_specs || additionalProperty.specs,
            body_style: normalizeSpace(product?.bodyType || ''),
            drive_type: normalizeSpace(product?.driveWheelConfiguration || ''),
            color: normalizeSpace(product?.color || ''),
            number_of_doors: toNumber(product?.numberOfDoors),
            number_of_cylinders: toNumber(product?.vehicleEngine?.engineDisplacement?.value),
            condition: normalizeSpace(product?.itemCondition || ''),
            seller_type: normalizeSpace(additionalProperty.seller_type || ''),
            certified: normalizeSpace(additionalProperty.certified || ''),
            make: normalizeSpace(product?.brand?.name || ''),
            model: normalizeSpace(product?.model || ''),
            description: normalizeSpace(product?.description || ''),
            image_url: bestImage,
            images: bestImage ? [bestImage] : undefined,
            source: new URL(sourceUrl).hostname,
            source_page: sourceUrl,
            scraped_at: new Date().toISOString(),
        });

        if (record) records.push(record);
    }

    return records;
};

const isBlockedResponse = (res, body) => {
    if (!res) return true;
    if (res.status === 403 || res.status === 429 || res.status >= 500) return true;
    const text = String(body || '');
    if (res.status === 200 && text.length < 50000) return true;
    return /Just a moment|_cf_chl_opt|Enable JavaScript and cookies/i.test(text);
};

const createSession = (proxyConf) => {
    let clientPromise = null;
    let proxySessionId = `yalla-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;

    return {
        getClient: async () => {
            if (!clientPromise) {
                clientPromise = (async () => {
                    const proxyUrl = proxyConf ? await proxyConf.newUrl(proxySessionId) : undefined;
                    return new Impit({
                        browser: 'chrome',
                        ignoreTlsErrors: true,
                        cookieJar: new CookieJar(),
                        timeout: PAGE_REQUEST_TIMEOUT_MS,
                        headers: { referer: BASE_URL },
                        ...(proxyUrl && { proxyUrl }),
                    });
                })();
            }
            return clientPromise;
        },
        rotate: async () => {
            clientPromise = null;
            proxySessionId = `yalla-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
        },
    };
};

const fetchPageWithRecovery = async ({ url, session, context }) => {
    let lastBlocked = null;

    for (let attempt = 1; attempt <= PAGE_MAX_ATTEMPTS; attempt++) {
        try {
            const client = await session.getClient();
            const res = await client.fetch(url);
            const body = await res.text();

            if (!isBlockedResponse(res, body)) {
                return { res, body };
            }

            lastBlocked = { status: res.status, bodyLength: body.length };
            log.warning(`Blocked response (status ${res.status}) for ${context}, attempt ${attempt}/${PAGE_MAX_ATTEMPTS}`);
        } catch (error) {
            lastBlocked = { error: error.message };
            log.warning(`Request error for ${context}: ${error.message} (attempt ${attempt}/${PAGE_MAX_ATTEMPTS})`);
        }

        if (attempt < PAGE_MAX_ATTEMPTS) {
            await sleep(700 * attempt + Math.floor(Math.random() * 900));
            if (attempt >= 2) await session.rotate();
        }
    }

    return null;
};

const fetchDetailImages = async ({ item, rscToken, session, startJitterMs = 0 }) => {
    if (startJitterMs) await sleep(startJitterMs);

    const detailUrl = new URL(item.url);
    detailUrl.searchParams.set('_rsc', rscToken);

    let lastFailure = null;

    for (let attempt = 1; attempt <= DETAIL_MAX_ATTEMPTS; attempt++) {
        try {
            const client = await session.getClient();
            const res = await client.fetch(detailUrl.href, { timeout: DETAIL_REQUEST_TIMEOUT_MS });
            const body = await res.text();

            if (!isBlockedResponse(res, body)) {
                const detailImages = extractVehicleImagesFromPayload(body, item.listing_id);
                if (!detailImages.length) return item;
                return stripEmptyValues({
                    ...item,
                    image_url: detailImages[0],
                    images: detailImages,
                });
            }

            lastFailure = { status: res.status };
            const isRateLimited = res.status === 429;

            if (attempt < DETAIL_MAX_ATTEMPTS) {
                if (isRateLimited) {
                    // IP-level rate limit: wait it out rather than rotating (rotation does not change the IP without a proxy).
                    const retryAfterSeconds = Number(res.headers.get('retry-after'));
                    const retryAfterMs = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
                        ? retryAfterSeconds * 1000
                        : 0;
                    await sleep(Math.min(3000, Math.max(DETAIL_429_BACKOFF_MS, retryAfterMs)) + Math.floor(Math.random() * 800));
                } else {
                    await sleep(300 + Math.floor(Math.random() * 400));
                    if (attempt >= 2) await session.rotate();
                }
            }
        } catch (error) {
            lastFailure = { error: error.message };
            if (attempt < DETAIL_MAX_ATTEMPTS) {
                await sleep(300 + Math.floor(Math.random() * 400));
                if (attempt >= 2) await session.rotate();
            }
        }
    }

    log.warning(`Detail fetch failed for listing ${item.listing_id}: ${JSON.stringify(lastFailure)}`);
    return item;
};

async function main() {
    try {
        const input = (await Actor.getInput()) || {};
        const {
            startUrl = DEFAULT_START_URL,
            results_wanted = 20,
            max_pages = 10,
            collectDetails = true,
            proxyConfiguration,
        } = input;

        const maxResults = Number.isFinite(+results_wanted) ? Math.max(1, +results_wanted) : 20;
        const maxPages = Number.isFinite(+max_pages) ? Math.max(1, +max_pages) : 10;
        const normalizedStartUrl = toCanonicalListingUrl(startUrl) || DEFAULT_START_URL;
        const proxyConf = proxyConfiguration ? await Actor.createProxyConfiguration({ ...proxyConfiguration }) : undefined;

        const session = createSession(proxyConf);

        let rscToken = RSC_TOKEN_FALLBACK;

        try {
            const client = await session.getClient();
            const probeResponse = await client.fetch(normalizedStartUrl);
            const probeBody = await probeResponse.text();
            const discoveredToken = extractRscToken(probeBody);
            if (discoveredToken) rscToken = discoveredToken;
        } catch (error) {
            log.warning(`Could not auto-discover RSC token, using fallback token. Reason: ${error.message}`);
        }

        log.info(`Using RSC token: ${rscToken}`);

        const seenListingIds = new Set();
        let totalSaved = 0;
        let consecutiveBlockedPages = 0;

        for (let page = 1; page <= maxPages && totalSaved < maxResults; page++) {
            const remaining = maxResults - totalSaved;
            const activeRscUrl = buildRscUrl(normalizedStartUrl, page, rscToken);
            log.info(`Fetching API page ${page}`);

            const fetched = await fetchPageWithRecovery({ url: activeRscUrl, session, context: `page ${page}` });
            if (!fetched) {
                consecutiveBlockedPages += 1;
                log.warning(`Page ${page} could not be fetched after ${PAGE_MAX_ATTEMPTS} attempts.`);
                if (consecutiveBlockedPages >= MAX_CONSECUTIVE_BLOCKED_PAGES) {
                    log.warning(`Stopping after ${consecutiveBlockedPages} consecutive blocked pages.`);
                    break;
                }
                continue;
            }
            consecutiveBlockedPages = 0;

            const extracted = extractListingsFromJsonLd(fetched.body, activeRscUrl);
            if (!extracted.length) {
                log.info(`No listings found on page ${page}. Stopping.`);
                break;
            }

            const unique = [];
            for (const item of extracted) {
                const id = item.listing_id;
                if (!id || seenListingIds.has(id)) continue;
                seenListingIds.add(id);
                unique.push(item);
                if (unique.length >= remaining) break;
            }

            if (!unique.length) {
                log.info(`Only duplicates found on page ${page}.`);
                continue;
            }

            const outputItems = [];
            if (collectDetails) {
                const detailStart = Date.now();
                const capped = unique.slice(0, remaining);
                const enrichedItems = await mapWithConcurrency(
                    capped,
                    DETAIL_IMAGE_CONCURRENCY,
                    (item) => fetchDetailImages({
                        item,
                        rscToken,
                        session,
                        startJitterMs: Math.floor(Math.random() * DETAIL_STAGGER_MAX_MS),
                    }),
                );
                outputItems.push(...enrichedItems);
                log.info(`Fetched detail galleries for ${outputItems.length} listings in ${Date.now() - detailStart} ms.`);
            } else {
                outputItems.push(...unique);
            }

            await Dataset.pushData(outputItems);
            totalSaved += outputItems.length;
            log.info(`Saved ${outputItems.length} records from page ${page}. Total: ${totalSaved}/${maxResults}`);
        }

        log.info(`Extraction complete. Total saved listings: ${totalSaved}`);
    } finally {
        await Actor.exit();
    }
}

main().catch((error) => {
    log.exception(error, 'Actor failed');
    process.exit(1);
});
