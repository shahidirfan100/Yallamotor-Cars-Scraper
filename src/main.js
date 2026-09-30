import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

import { Actor, log } from 'apify';
import * as cheerio from 'cheerio';
import { Dataset } from 'crawlee';
import { Impit } from 'impit';

const BASE_URL = 'https://uae.yallamotor.com';
const DEFAULT_START_URL = `${BASE_URL}/used-cars`;

const IMPIT_BROWSERS = ['chrome', 'firefox', 'okhttp4', 'chrome151', 'firefox144'];
const REQUEST_HEADERS = {
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'accept-language': 'en-US,en;q=0.9',
};

const IMAGE_VARIANT_SCORE = [
    /webp_listing_main/i,
    /listing_main/i,
    /webp_mobile_listing_main/i,
    /mobile_listing_main/i,
    /webp_/i,
    /\.webp$/i,
];

const normalizeSpace = (value) => String(value || '').replace(/\s+/g, ' ').trim();
const sleep = (ms) => new Promise((resolve) => {
    setTimeout(resolve, ms);
});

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

const collectListingImages = (imageCandidates) => [...new Set(imageCandidates
    .flatMap((entry) => (Array.isArray(entry) ? entry : [entry]))
    .map((entry) => normalizeImageUrl(entry))
    .filter(Boolean))]
    .sort((a, b) => getImageVariantScore(a) - getImageVariantScore(b) || a.localeCompare(b));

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

const loadListingDom = (htmlText) => {
    const $ = cheerio.load(String(htmlText));
    const jsonLdBlocks = [];

    $('script[type="application/ld+json"]').each((_, el) => {
        const parsed = safeJsonParse($(el).text().trim());
        if (parsed && typeof parsed === 'object') jsonLdBlocks.push(parsed);
    });

    return { $, jsonLdBlocks };
};

const parseListingCards = ($) => {
    const byAdId = new Map();

    $('[data-ad-id]').each((_, el) => {
        const $card = $(el);
        const adId = Number($card.attr('data-ad-id'));
        if (!Number.isSafeInteger(adId)) return;

        const badges = $card.find('[role="status"]')
            .map((__, badge) => normalizeSpace($(badge).text()))
            .get()
            .filter(Boolean);
        const photosLabel = $card.find('[aria-label$="images available"]').first().attr('aria-label') || '';
        const ratingLabel = $card.find('[aria-label^="Deal Rating:"]').first().attr('aria-label') || '';

        const specs = {};
        $card.find('dl dt').each((__, dt) => {
            const key = normalizeSpace($(dt).text()).toLowerCase().replace(/\s+/g, '_');
            const value = normalizeSpace($(dt).next('dd').text());
            if (key && value && !specs[key]) specs[key] = value;
        });

        byAdId.set(adId, {
            badges,
            photosCount: toNumber((photosLabel.match(/(\d+)/) || [])[1]),
            priceRating: normalizeSpace(ratingLabel.replace(/^deal rating:\s*/i, '')) || undefined,
            sellerDescription: normalizeSpace($card.find('p.line-clamp-2').first().text()) || undefined,
            regionalSpecs: specs.regional_specs,
        });
    });

    return byAdId;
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
    const { $, jsonLdBlocks } = loadListingDom(payload);
    const itemListBlock = jsonLdBlocks.find((block) => block?.['@type'] === 'ItemList');
    const productById = mapProductsByListingId(jsonLdBlocks);
    const cardById = parseListingCards($);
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
        const card = cardById.get(listingId) || {};
        const badges = card.badges || [];

        const listingImages = collectListingImages([entry?.image, product?.image]);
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
            currency: normalizeSpace(offers.priceCurrency || '') || undefined,
            price_rating: card.priceRating,
            price_valid_until: normalizeSpace(offers.priceValidUntil || '') || undefined,
            availability: normalizeSpace(offers.availability || '').replace(/^https?:\/\/schema\.org\//i, '') || undefined,
            year: toNumber(product?.vehicleModelDate || product?.modelDate || slugMeta.yearFromPath),
            mileage_km: toNumber(product?.mileageFromOdometer?.value),
            city: city || undefined,
            fuel_type: normalizeSpace(product?.fuelType || product?.vehicleEngine?.fuelType || ''),
            transmission: normalizeSpace(product?.vehicleTransmission || ''),
            regional_specs: additionalProperty.regional_specs || additionalProperty.specs || card.regionalSpecs,
            body_style: normalizeSpace(product?.bodyType || ''),
            drive_type: normalizeSpace(product?.driveWheelConfiguration || ''),
            color: normalizeSpace(product?.color || ''),
            number_of_doors: toNumber(product?.numberOfDoors),
            number_of_cylinders: toNumber(product?.vehicleEngine?.engineDisplacement?.value),
            condition: normalizeSpace(product?.itemCondition || ''),
            seller_type: normalizeSpace(additionalProperty.seller_type || ''),
            certified: additionalProperty.certified || badges.find((badge) => /certified/i.test(badge)),
            featured: badges.some((badge) => /featured/i.test(badge)) || undefined,
            photos_count: card.photosCount,
            make: normalizeSpace(product?.brand?.name || ''),
            model: normalizeSpace(product?.model || ''),
            description: normalizeSpace(product?.description || ''),
            seller_description: card.sellerDescription,
            image_url: listingImages[0],
            images: listingImages.length ? listingImages : undefined,
            source: new URL(sourceUrl).hostname,
            source_page: sourceUrl,
            scraped_at: new Date().toISOString(),
        });

        if (record) records.push(record);
    }

    return records;
};

const REQUEST_TIMEOUT_MS = 30000;
const MAX_ATTEMPTS = 4;

const isChallenge = (body) => /<title[^>]*>\s*Just a moment|_cf_chl_opt|Enable JavaScript and cookies/i.test(String(body));
const isTemporaryStatus = (status) => status === 429 || status >= 500;

const retryDelay = (retryAfter, attempt, now = Date.now()) => {
    const seconds = Number(retryAfter);
    const date = Date.parse(retryAfter);
    let requested = Number.isFinite(date) ? date - now : 0;
    if (retryAfter && Number.isFinite(seconds)) requested = seconds * 1000;
    return Math.min(10000, Math.max(0, requested) || 700 * (2 ** (attempt - 1)) + Math.floor(Math.random() * 500));
};

const normalizeStartUrl = (value) => {
    if (typeof value !== 'string' || !value.trim()) throw new Error('startUrl must be a non-empty YallaMotor used-cars URL.');
    const url = new URL(value.trim());
    if (!['https:', 'http:'].includes(url.protocol)
        || !['uae.yallamotor.com', 'egypt.yallamotor.com'].includes(url.hostname)
        || !/^\/used-cars(?:\/|$)/.test(url.pathname)
        || url.username || url.password) {
        throw new Error('startUrl must be a public UAE or Egypt YallaMotor used-cars URL.');
    }
    url.hash = '';
    url.searchParams.delete('_rsc');
    return url.href;
};

const positiveInteger = (value, name) => {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer.`);
    return value;
};

const buildPageUrl = (startUrl, page) => {
    const url = new URL(startUrl);
    url.searchParams.set('page', String(page));
    return url.href;
};

const createImpitClient = ({ browser, proxyUrl }) => new Impit({
    browser,
    http3: false,
    ...(proxyUrl ? { proxyUrl } : {}),
});

const createSession = (proxyConf, clientFactory = createImpitClient) => {
    let browserIndex = 0;
    let sessionId = `yalla_${randomUUID().replaceAll('-', '')}`;
    let client;
    const usesUnblocker = proxyConf?.groups?.some((group) => group.toUpperCase() === 'UNBLOCKER');
    let proxyUrlPromise;
    const getProxyUrl = () => {
        proxyUrlPromise ??= Promise.resolve()
            .then(() => (proxyConf ? proxyConf.newUrl(usesUnblocker ? undefined : sessionId) : undefined))
            .catch((error) => {
                proxyUrlPromise = undefined;
                throw error;
            });
        return proxyUrlPromise;
    };
    const getClient = async () => {
        if (!client) {
            const proxyUrl = await getProxyUrl();
            client = clientFactory({ browser: IMPIT_BROWSERS[browserIndex], proxyUrl });
        }
        return client;
    };

    return {
        async fetch(url, timeout = REQUEST_TIMEOUT_MS) {
            const activeClient = await getClient();
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeout);
            try {
                const res = await activeClient.fetch(url, { headers: REQUEST_HEADERS, signal: controller.signal });
                const body = await res.text();
                return { res: { status: res.status, headers: res.headers }, body };
            } finally {
                clearTimeout(timer);
            }
        },
        async rotate() {
            client = undefined;
            proxyUrlPromise = undefined;
            sessionId = `yalla_${randomUUID().replaceAll('-', '')}`;
            browserIndex = (browserIndex + 1) % IMPIT_BROWSERS.length;
        },
        async close() {
            client = undefined;
        },
    };
};

const fetchWithRecovery = async ({ url, session, context, timeout = REQUEST_TIMEOUT_MS, attempts = MAX_ATTEMPTS }) => {
    for (let attempt = 1; attempt <= attempts; attempt++) {
        let result;
        try {
            result = await session.fetch(url, timeout);
        } catch (error) {
            if (attempt === attempts) throw new Error(`Request failed for ${context} after ${attempt} attempts.`, { cause: error });
            log.warning(`${context}: request failed, retrying (${attempt}/${attempts}).`);
            await session.rotate?.();
            await sleep(retryDelay(null, attempt));
            continue;
        }
        const { res, body } = result;
        if (res.status >= 200 && res.status < 300 && !isChallenge(body)) return result;
        const blocked = isChallenge(body) || res.status === 403 || res.status === 429;
        if (blocked && attempt < attempts) {
            log.warning(`${context}: blocked (HTTP ${res.status}), retrying (${attempt}/${attempts}).`);
            await session.rotate?.();
            const backoff = 1500 * attempt + Math.floor(Math.random() * 800);
            await sleep(Math.max(retryDelay(res.headers?.get('retry-after'), attempt), backoff));
            continue;
        }
        if (!isTemporaryStatus(res.status) || attempt === attempts) {
            throw new Error(`Could not fetch ${context}: HTTP ${res.status}${isChallenge(body) ? ' (challenge page)' : ''}. Check proxy access and source availability.`);
        }
        log.warning(`${context}: HTTP ${res.status}, retrying (${attempt}/${attempts}).`);
        await sleep(retryDelay(res.headers?.get('retry-after'), attempt));
    }
    throw new Error(`Could not fetch ${context}.`);
};

async function main() {
    let session;
    try {
        const input = (await Actor.getInput()) || {};
        const {
            startUrl = DEFAULT_START_URL,
            results_wanted = 20,
            max_pages = 10,
            proxyConfiguration,
        } = input;

        const maxResults = positiveInteger(results_wanted, 'results_wanted');
        const maxPages = positiveInteger(max_pages, 'max_pages');
        const normalizedStartUrl = normalizeStartUrl(startUrl);
        const proxyConf = proxyConfiguration ? await Actor.createProxyConfiguration({ ...proxyConfiguration }) : undefined;

        session = createSession(proxyConf);

        const seenListingIds = new Set();
        let totalSaved = 0;

        for (let page = 1; page <= maxPages && totalSaved < maxResults; page++) {
            const remaining = maxResults - totalSaved;
            const pageUrl = buildPageUrl(normalizedStartUrl, page);
            log.info(`Fetching listing page ${page}`);

            const fetched = await fetchWithRecovery({ url: pageUrl, session, context: `page ${page}` });
            const itemList = loadListingDom(fetched.body).jsonLdBlocks.find((block) => block?.['@type'] === 'ItemList');
            if (!Array.isArray(itemList?.itemListElement)) {
                throw new Error(`Page ${page} is missing the expected ItemList data; refusing to treat it as an empty search.`);
            }
            const extracted = extractListingsFromJsonLd(fetched.body, pageUrl);
            if (itemList.itemListElement.length && !extracted.length) {
                throw new Error(`Page ${page} contains listing data, but no valid listings could be parsed.`);
            }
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

            const outputItems = unique;
            await Dataset.pushData(outputItems);
            totalSaved += outputItems.length;
            log.info(`Saved ${outputItems.length} records from page ${page}. Total: ${totalSaved}/${maxResults}`);
        }

        log.info(`Extraction complete. Total saved listings: ${totalSaved}`);
    } finally {
        await session?.close();
    }
}

export { buildPageUrl, createSession, extractListingsFromJsonLd, fetchWithRecovery, isChallenge, normalizeStartUrl, positiveInteger, retryDelay };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        await Actor.init();
        await main();
        await Actor.exit();
    } catch (error) {
        log.exception(error, 'Actor failed');
        await Actor.exit({ exitCode: 1 });
    }
}
