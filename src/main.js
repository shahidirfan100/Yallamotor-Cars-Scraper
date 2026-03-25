import { Actor, log } from 'apify';
import { Dataset } from 'crawlee';
import { gotScraping } from 'got-scraping';
import * as cheerio from 'cheerio';

await Actor.init();

const BASE_URL = 'https://uae.yallamotor.com';
const DEFAULT_START_URL = `${BASE_URL}/used-cars`;
const RSC_TOKEN_FALLBACK = '17q52';
const DETAIL_IMAGE_CONCURRENCY = 8;
const DETAIL_REQUEST_TIMEOUT_MS = 18000;
const USER_AGENTS = [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:147.0) Gecko/20100101 Firefox/147.0',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 15.7; rv:147.0) Gecko/20100101 Firefox/147.0',
    'Mozilla/5.0 (X11; Linux x86_64; rv:147.0) Gecko/20100101 Firefox/147.0',
];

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

const randomUserAgent = () => USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];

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
        const listingUrl = toCanonicalListingUrl(entry?.url);
        const listingId = extractListingId(listingUrl);
        if (!listingUrl || !listingId || seen.has(listingId)) continue;
        seen.add(listingId);

        const slugMeta = parseSlugMetadata(listingUrl);
        const product = productById.get(listingId) || {};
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
            source: 'uae.yallamotor.com',
            source_page: sourceUrl,
            scraped_at: new Date().toISOString(),
        });

        if (record) records.push(record);
    }

    return records;
};

const buildRequestOptions = (url, proxyUrl, options = {}) => ({
    url,
    proxyUrl,
    headers: {
        'user-agent': randomUserAgent(),
        'accept': '*/*',
        'accept-language': 'en-US,en;q=0.9',
        'cache-control': 'no-cache',
        'pragma': 'no-cache',
        'referer': BASE_URL,
        'x-requested-with': 'XMLHttpRequest',
    },
    timeout: { request: options.requestTimeoutMs || 45000 },
    retry: { limit: Number.isInteger(options.retryLimit) ? options.retryLimit : 1 },
    throwHttpErrors: false,
});

const fetchDetailImages = async ({ item, rscToken, proxyConf }) => {
    const detailUrl = new URL(item.url);
    detailUrl.searchParams.set('_rsc', rscToken);

    let response;
    for (let attempt = 1; attempt <= 2; attempt++) {
        const detailProxyUrl = proxyConf ? await proxyConf.newUrl() : undefined;
        try {
            response = await gotScraping(buildRequestOptions(detailUrl.href, detailProxyUrl, {
                requestTimeoutMs: DETAIL_REQUEST_TIMEOUT_MS,
                retryLimit: 0,
            }));
            if (response.statusCode < 400) break;
        } catch {
            // ignore and retry once
        }
        if (attempt < 2) await sleep(250 + Math.floor(Math.random() * 350));
    }

    if (!response || response.statusCode >= 400) return item;

    const detailImages = extractVehicleImagesFromPayload(response.body, item.listing_id);
    if (!detailImages.length) return item;

    return stripEmptyValues({
        ...item,
        image_url: detailImages[0],
        images: detailImages,
    });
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

        let rscToken = RSC_TOKEN_FALLBACK;
        const firstProxyUrl = proxyConf ? await proxyConf.newUrl() : undefined;

        try {
            const probeResponse = await gotScraping(buildRequestOptions(normalizedStartUrl, firstProxyUrl));
            const discoveredToken = extractRscToken(probeResponse.body);
            if (discoveredToken) rscToken = discoveredToken;
        } catch (error) {
            log.warning(`Could not auto-discover RSC token, using fallback token. Reason: ${error.message}`);
        }

        log.info(`Using RSC token: ${rscToken}`);

        const seenListingIds = new Set();
        let totalSaved = 0;

        for (let page = 1; page <= maxPages && totalSaved < maxResults; page++) {
            const remaining = maxResults - totalSaved;
            let response;
            let activeRscUrl = buildRscUrl(normalizedStartUrl, page, rscToken);
            log.info(`Fetching API page ${page}: ${activeRscUrl}`);

            for (let attempt = 1; attempt <= 3; attempt++) {
                const pageProxyUrl = proxyConf ? await proxyConf.newUrl() : undefined;

                try {
                    response = await gotScraping(buildRequestOptions(activeRscUrl, pageProxyUrl));
                } catch (error) {
                    log.warning(`Page ${page} request attempt ${attempt} failed: ${error.message}`);
                    if (attempt < 3) await sleep(700 + Math.floor(Math.random() * 900));
                    continue;
                }

                if (response.statusCode < 400) break;
                log.warning(`API page ${page} attempt ${attempt} returned status ${response.statusCode}`);

                // 403 often clears after a short retry with fresh headers/proxy.
                if (response.statusCode === 403 && attempt < 3) {
                    if (attempt === 1) {
                        const probeProxyUrl = proxyConf ? await proxyConf.newUrl() : undefined;
                        try {
                            const probe = await gotScraping(buildRequestOptions(normalizedStartUrl, probeProxyUrl));
                            const refreshedToken = extractRscToken(probe.body);
                            if (refreshedToken && refreshedToken !== rscToken) {
                                rscToken = refreshedToken;
                                activeRscUrl = buildRscUrl(normalizedStartUrl, page, rscToken);
                                log.info(`Refreshed RSC token to ${rscToken} after 403`);
                            }
                        } catch {
                            // Keep current token and continue retries.
                        }
                    }

                    await sleep(700 + Math.floor(Math.random() * 900));
                    continue;
                }

                break;
            }

            if (!response || response.statusCode >= 400) {
                continue;
            }

            const extracted = extractListingsFromJsonLd(response.body, activeRscUrl);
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
                    (item) => fetchDetailImages({ item, rscToken, proxyConf }),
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
