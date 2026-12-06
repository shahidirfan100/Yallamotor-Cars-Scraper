import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

import { Actor, log } from 'apify';
import * as cheerio from 'cheerio';
import { Dataset } from 'crawlee';
import { Impit } from 'impit';

// Source contract and live evidence live in API_DISCOVERY.md. Read it before changing endpoints or parsers.
const DEFAULT_START_URL = 'https://uae.yallamotor.com/used-cars';
const SUPPORTED_HOSTS = /^(?:uae|egypt|ksa|qatar|kuwait|oman|bahrain)\.yallamotor\.com$/i;
const REQUEST_HEADERS = {
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'accept-language': 'en-US,en;q=0.9',
};

// Ordered by live reliability on 2026-10-29. Rotation still probes every profile, so the order is a starting point only.
const PROFILE_POOL = [
    'okhttp4',
    'okhttp5',
    'okhttp3',
    'okhttp',
    'ios18',
    'firefox128',
    'firefox133',
    'firefox',
    'chrome125',
    'chrome151',
    'chrome124',
    'chrome',
    'firefox144',
    'firefox135',
    'chrome142',
    'chrome136',
    'chrome131',
    'chrome116',
    'chrome110',
    'chrome107',
    'chrome104',
    'chrome101',
    'chrome100',
];

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 8;
const DETAIL_ATTEMPTS = 3;
const DETAIL_CONCURRENCY = 4;
const MAX_REDIRECTS = 4;
const MAX_IMAGES = 30;
const MAX_RETRY_DELAY_MS = 15_000;
const PROFILE_STATE_KEY = 'request-profile';

const IMAGE_VARIANT_SCORE = [
    /webp_listing_main/i,
    /listing_main/i,
    /slideshow_picture/i,
    /webp_mobile_listing_main/i,
    /mobile_listing_main/i,
    /webp_/i,
    /\.webp$/i,
];

const normalizeSpace = (value) =>
    String(value ?? '')
        .replace(/\s+/g, ' ')
        .trim();
const sleep = (ms) =>
    new Promise((resolve) => {
        setTimeout(resolve, ms);
    });

const stripEmptyValues = (input) => {
    if (Array.isArray(input)) {
        const cleaned = input.map((item) => stripEmptyValues(item)).filter((item) => item !== undefined);
        return cleaned.length ? cleaned : undefined;
    }

    if (input && typeof input === 'object') {
        const entries = Object.entries(input)
            .map(([key, value]) => [key, stripEmptyValues(value)])
            .filter(([, value]) => value !== undefined);
        return entries.length ? Object.fromEntries(entries) : undefined;
    }

    if (input === null || input === undefined) return undefined;
    if (typeof input === 'string' && input.trim() === '') return undefined;
    return input;
};

const toNumber = (value) => {
    if (value === null || value === undefined) return undefined;
    const parsed = Number(String(value).replace(/[^\d.-]/g, ''));
    return Number.isFinite(parsed) ? parsed : undefined;
};

const firstNonEmpty = (...values) =>
    values.find((value) => {
        if (value === null || value === undefined) return false;
        return typeof value === 'string' ? value.trim() !== '' : true;
    });

const toAbsoluteUrl = (value, baseUrl = DEFAULT_START_URL) => {
    try {
        return new URL(value, baseUrl).href;
    } catch {
        return undefined;
    }
};

const toCanonicalListingUrl = (value) => {
    const absolute = toAbsoluteUrl(value);
    if (!absolute) return undefined;
    return absolute.split('?')[0].split('#')[0];
};

const extractListingId = (url) => {
    const match = String(url ?? '').match(/-(\d{5,})(?:\?|#|$)/);
    return match ? Number(match[1]) : undefined;
};

const titleFromUrl = (url) => {
    const clean = String(url ?? '')
        .split('?')[0]
        .split('#')[0];
    const slug = clean.split('/').filter(Boolean).pop() || '';
    const withoutId = slug.replace(/-\d{5,}$/i, '');
    return normalizeSpace(withoutId.replace(/-/g, ' ')) || undefined;
};

const parseSlugMetadata = (cleanUrl) => {
    const parts = String(cleanUrl ?? '')
        .split('/')
        .filter(Boolean);
    const slug = parts[parts.length - 1] || '';
    const slugWithoutId = slug.replace(/-\d{5,}$/i, '');
    const tokens = slugWithoutId.split('-').filter(Boolean);
    const cityToken = tokens.length ? tokens[tokens.length - 1] : undefined;
    const yearToken = parts.find((part) => /^\d{4}$/.test(part));
    const usableCity = cityToken && !/^\d+$/.test(cityToken) && cityToken.length > 2 ? cityToken : undefined;

    return {
        titleFromSlug: normalizeSpace(slugWithoutId.replace(/-/g, ' ')) || undefined,
        yearFromPath: yearToken ? Number(yearToken) : undefined,
        cityFromSlug: usableCity ? normalizeSpace(usableCity.replace(/-/g, ' ')) : undefined,
    };
};

const safeJsonParse = (raw) => {
    try {
        return JSON.parse(raw);
    } catch {
        return undefined;
    }
};

const decodeNextImageUrl = (value) => {
    if (!value) return value;
    const marker = '/_next/image?url=';
    const index = value.indexOf(marker);
    if (index === -1) return value;
    const query = value.slice(index + marker.length).split('&')[0];
    try {
        return decodeURIComponent(query);
    } catch {
        return value;
    }
};

const normalizeImageUrl = (url) => {
    const decoded = decodeNextImageUrl(String(url ?? ''));
    const absolute = toAbsoluteUrl(decoded);
    if (!absolute) return undefined;
    const cleaned = absolute
        .replace(/\\\//g, '/')
        .replace(/&amp;/g, '&')
        .replace(/\.(webp|jpg|jpeg|png)\/$/i, '.$1');
    let parsed;
    try {
        parsed = new URL(cleaned);
    } catch {
        return undefined;
    }
    // Gallery and listing assets live under a b8cdn host. Anything else is site chrome.
    if (!/(^|\.)b8cdn\.com$/i.test(parsed.hostname)) return undefined;
    if (!/\/used_car\/.*\/pictures\//i.test(parsed.pathname)) return undefined;
    return `${parsed.origin}${parsed.pathname}`;
};

const imageVariantScore = (url) => {
    const index = IMAGE_VARIANT_SCORE.findIndex((pattern) => pattern.test(url));
    return index === -1 ? 999 : index;
};

const collectListingImages = (candidates) =>
    [
        ...new Set(
            candidates
                .flatMap((entry) => (Array.isArray(entry) ? entry : [entry]))
                .map((entry) => normalizeImageUrl(entry))
                .filter(Boolean),
        ),
    ].sort((a, b) => imageVariantScore(a) - imageVariantScore(b));

const parseAdditionalProperty = (properties) => {
    const result = {};
    if (!Array.isArray(properties)) return result;

    for (const item of properties) {
        const rawName = normalizeSpace(item?.name || item?.propertyID || '');
        const rawValue = normalizeSpace(item?.value || '');
        if (!rawName || !rawValue) continue;
        const key = rawName
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '_')
            .replace(/^_+|_+$/g, '');
        if (!key || result[key]) continue;
        result[key] = rawValue;
    }

    return result;
};

const typeIncludes = (block, type) => {
    const value = block?.['@type'];
    return value === type || (Array.isArray(value) && value.includes(type));
};

const loadListingDom = (htmlText) => {
    const $ = cheerio.load(String(htmlText));
    const jsonLdBlocks = [];

    $('script[type="application/ld+json"]').each((_, element) => {
        const parsed = safeJsonParse($(element).text().trim());
        if (!parsed) return;
        const queue = Array.isArray(parsed) ? [...parsed] : [parsed];
        while (queue.length) {
            const value = queue.shift();
            if (!value || typeof value !== 'object') continue;
            if (Array.isArray(value['@graph'])) queue.push(...value['@graph']);
            jsonLdBlocks.push(value);
        }
    });

    return { $, jsonLdBlocks };
};

const parseSpecs = ($card, $) => {
    const specs = {};
    $card.find('dl dt').each((_, dt) => {
        const key = normalizeSpace($(dt).text()).toLowerCase().replace(/\s+/g, '_');
        const value = normalizeSpace($(dt).next('dd').text());
        if (key && value && !specs[key]) specs[key] = value;
    });
    return specs;
};

const cardImage = ($card) => {
    const image = $card.find('img').first();
    const direct = image.attr('src');
    const fromSet = (image.attr('srcset') || '')
        .split(',')
        .map((part) => part.trim().split(/\s+/)[0])
        .filter(Boolean);
    return firstNonEmpty(normalizeImageUrl(direct), normalizeImageUrl(fromSet[0]));
};

const parseListingCards = ($) => {
    const byAdId = new Map();

    $('[data-ad-id]').each((_, element) => {
        const $card = $(element);
        const adId = Number($card.attr('data-ad-id'));
        if (!Number.isSafeInteger(adId)) return;

        const badges = $card
            .find('[role="status"]')
            .map((__, badge) => normalizeSpace($(badge).text()))
            .get()
            .filter(Boolean);
        const photosLabel = $card.find('[aria-label$="images available"]').first().attr('aria-label') || '';
        const ratingLabel = $card.find('[aria-label^="Deal Rating:"]').first().attr('aria-label') || '';
        const priceLabel = $card.find('[aria-label^="Price:"]').first().attr('aria-label') || '';
        const titleAttr = $card.find('a[aria-label^="View details for"]').first().attr('aria-label') || '';
        const href = $card.find('a[href*="/used-cars/"]').first().attr('href');
        const specs = parseSpecs($card, $);

        byAdId.set(adId, {
            badges,
            url: href,
            title:
                normalizeSpace(titleAttr.replace(/^View details for\s*/i, '')) ||
                normalizeSpace($card.find('h2, h3').first().text()) ||
                normalizeSpace($card.find('img').first().attr('alt')),
            price:
                toNumber(priceLabel) ??
                toNumber(($card.text().match(/(?:AED|SAR|EGP|QAR|KWD|BHD|OMR)\s*([\d,]+)/i) || [])[1]),
            photosCount: toNumber((photosLabel.match(/(\d+)/) || [])[1]),
            priceRating: normalizeSpace(ratingLabel.replace(/^deal rating:\s*/i, '')) || undefined,
            sellerDescription: normalizeSpace($card.find('p.line-clamp-2').first().text()) || undefined,
            regionalSpecs: specs.regional_specs,
            image: cardImage($card),
        });
    });

    return byAdId;
};

const parseGenericCards = ($) => {
    const cards = new Map();

    $('article').each((_, element) => {
        const $card = $(element);
        const href = $card.find('a[href*="/used-cars/"]').first().attr('href');
        const listingId = extractListingId(toCanonicalListingUrl(href));
        if (!listingId || cards.has(listingId)) return;

        const specs = parseSpecs($card, $);
        const price = toNumber(($card.text().match(/(?:AED|SAR|EGP|QAR|KWD|BHD|OMR)\s*([\d,]+)/i) || [])[1]);
        const image = cardImage($card);
        const titleAttr = $card.find('a[aria-label^="View details for"]').first().attr('aria-label') || '';

        cards.set(listingId, {
            url: href,
            title:
                normalizeSpace(titleAttr.replace(/^View details for\s*/i, '')) ||
                normalizeSpace($card.find('h2, h3').first().text()) ||
                normalizeSpace($card.find('img').first().attr('alt')),
            price,
            image,
            photosCount: toNumber(($card.text().match(/(\d+)\s+images? available/i) || [])[1]),
            priceRating:
                normalizeSpace(
                    ($card.find('[aria-label^="Deal Rating:"]').first().attr('aria-label') || '').replace(
                        /^deal rating:\s*/i,
                        '',
                    ),
                ) || undefined,
            sellerDescription: normalizeSpace($card.find('p.line-clamp-2').first().text()) || undefined,
            regionalSpecs: specs.regional_specs,
            badges: $card
                .find('[role="status"]')
                .map((__, badge) => normalizeSpace($(badge).text()))
                .get()
                .filter(Boolean),
        });
    });

    return cards;
};

const mapProductsByListingId = (jsonLdBlocks) => {
    const map = new Map();

    for (const block of jsonLdBlocks) {
        if (!typeIncludes(block, 'Product') && !typeIncludes(block, 'Car')) continue;
        const listingId = extractListingId(block?.url || block?.offers?.url);
        if (listingId && !map.has(listingId)) map.set(listingId, block);
    }

    return map;
};

const collectCarObjects = (root) => {
    const found = [];
    const queue = [{ value: root, depth: 0 }];
    let inspected = 0;

    while (queue.length && inspected < 8000) {
        const { value, depth } = queue.shift();
        inspected++;
        if (!value || typeof value !== 'object' || depth > 14) continue;
        if (Array.isArray(value)) {
            for (const item of value) queue.push({ value: item, depth: depth + 1 });
            continue;
        }

        const listingId = extractListingId(value.url || value.offers?.url);
        const looksLikeCar =
            (typeIncludes(value, 'Product') || typeIncludes(value, 'Car')) &&
            listingId &&
            (value.offers?.price !== undefined || value.vehicleModelDate || value.mileageFromOdometer);
        if (looksLikeCar) {
            found.push(value);
            continue;
        }

        for (const child of Object.values(value)) {
            if (child && typeof child === 'object') queue.push({ value: child, depth: depth + 1 });
        }
    }

    return found;
};

const normalizeDriveType = (value) => {
    const raw = normalizeSpace(value).replace(/^https?:\/\/schema\.org\//i, '');
    const labels = {
        FrontWheelDriveConfiguration: 'Front-wheel drive',
        RearWheelDriveConfiguration: 'Rear-wheel drive',
        AllWheelDriveConfiguration: 'All-wheel drive',
        FourWheelDriveConfiguration: 'Four-wheel drive',
    };
    return labels[raw] || raw || undefined;
};

const normalizeCondition = (value) => normalizeSpace(value).replace(/^https?:\/\/schema\.org\//i, '') || undefined;

const buildRecord = ({ product, card = {}, sourceUrl }) => {
    const listingUrl = toCanonicalListingUrl(product?.url || product?.offers?.url || card.url);
    const listingId = extractListingId(listingUrl);
    if (!listingUrl || !listingId) return undefined;
    // Promoted new-car cards can appear in used-car results. Keep the used-car contract clean.
    if (!/^\/used-cars\//.test(new URL(listingUrl).pathname)) return undefined;

    const slugMeta = parseSlugMetadata(listingUrl);
    const additionalProperty = parseAdditionalProperty(product?.additionalProperty);
    const offers = product?.offers || {};
    const badges = Array.isArray(card.badges) ? card.badges : [];
    const images = collectListingImages([card.image, product?.image, product?.images, product?.offers?.image]);

    const price = toNumber(offers.price ?? card.price);
    const currency = normalizeSpace(offers.priceCurrency || '') || undefined;
    const city =
        normalizeSpace(
            offers?.availableAtOrFrom?.address?.addressLocality ||
                offers?.availableAtOrFrom?.name ||
                slugMeta.cityFromSlug ||
                '',
        ) || undefined;
    const engine = product?.vehicleEngine || {};

    return stripEmptyValues({
        listing_id: listingId,
        title: normalizeSpace(product?.name || card.title || slugMeta.titleFromSlug || titleFromUrl(listingUrl)),
        url: listingUrl,
        price_aed: price,
        price_text: price !== undefined ? `${currency || 'AED'} ${price}` : undefined,
        currency,
        price_rating: card.priceRating,
        price_valid_until: normalizeSpace(offers.priceValidUntil || '') || undefined,
        availability: normalizeCondition(offers.availability),
        year: toNumber(product?.vehicleModelDate || product?.modelDate || slugMeta.yearFromPath),
        mileage_km: toNumber(product?.mileageFromOdometer?.value ?? product?.mileageFromOdometer),
        city,
        fuel_type: normalizeSpace(product?.fuelType || engine?.fuelType || '') || undefined,
        transmission: normalizeSpace(product?.vehicleTransmission || '') || undefined,
        regional_specs: additionalProperty.regional_specs || additionalProperty.specs || card.regionalSpecs,
        body_style: normalizeSpace(product?.bodyType || '') || undefined,
        drive_type: normalizeDriveType(product?.driveWheelConfiguration),
        color: normalizeSpace(product?.color || '') || undefined,
        number_of_doors: toNumber(product?.numberOfDoors?.value ?? product?.numberOfDoors),
        number_of_cylinders: toNumber(
            engine?.numberOfCylinders?.value ?? product?.numberOfCylinders ?? additionalProperty.number_of_cylinders,
        ),
        engine_displacement_cc: toNumber(engine?.engineDisplacement?.value),
        seating_capacity: toNumber(product?.vehicleSeatingCapacity?.value ?? product?.vehicleSeatingCapacity),
        condition: normalizeCondition(product?.itemCondition),
        seller_type: normalizeSpace(additionalProperty.seller_type || '') || undefined,
        certified: additionalProperty.certified || badges.find((badge) => /certified/i.test(badge)),
        featured: badges.some((badge) => /featured/i.test(badge)) || undefined,
        photos_count: card.photosCount,
        make: normalizeSpace(product?.brand?.name || '') || undefined,
        model: normalizeSpace(product?.model || '') || undefined,
        description: normalizeSpace(product?.description || '') || undefined,
        seller_description: card.sellerDescription,
        image_url: images[0],
        images: images.length ? images : undefined,
        source: new URL(sourceUrl).hostname,
        source_page: sourceUrl,
        scraped_at: new Date().toISOString(),
    });
};

const extractListingsFromJsonLd = (payload, sourceUrl) => {
    const { $, jsonLdBlocks } = loadListingDom(payload);
    const cardById = parseListingCards($);
    const productById = mapProductsByListingId(jsonLdBlocks);
    const candidates = [];
    const seen = new Set();

    const addCandidate = (product, card) => {
        const url = toCanonicalListingUrl(product?.url || product?.offers?.url || card?.url);
        const id = extractListingId(url);
        if (!id || seen.has(id)) return;
        seen.add(id);
        candidates.push({ product, card: cardById.get(id) || card || {} });
    };

    for (const block of jsonLdBlocks) {
        const elements =
            typeIncludes(block, 'ItemList') && Array.isArray(block.itemListElement) ? block.itemListElement : [];
        for (const entry of elements) {
            const rawProduct = entry?.item && typeof entry.item === 'object' ? entry.item : entry;
            const productId = extractListingId(rawProduct?.url || rawProduct?.offers?.url || entry?.url);
            const product =
                rawProduct?.offers || rawProduct?.brand || rawProduct?.name
                    ? rawProduct
                    : productById.get(productId) || rawProduct;
            addCandidate(product);
        }
    }

    for (const [id, product] of productById) {
        if (seen.has(id)) continue;
        addCandidate(product);
    }

    // Some layouts drop ItemList but keep cards. Use them only when structured data is absent.
    if (!candidates.length) {
        for (const [id, card] of cardById) {
            if (!seen.has(id)) {
                seen.add(id);
                candidates.push({ product: {}, card });
            }
        }
    }

    if (!candidates.length) {
        const generic = parseGenericCards($);
        for (const [id, card] of generic) {
            if (!seen.has(id)) {
                seen.add(id);
                candidates.push({ product: {}, card });
            }
        }
    }

    if (!candidates.length) {
        const nextData = safeJsonParse($('script#__NEXT_DATA__').text().trim());
        if (nextData) {
            for (const product of collectCarObjects(nextData)) addCandidate(product);
        }
    }

    const records = [];
    for (const { product, card } of candidates) {
        try {
            const record = buildRecord({ product, card, sourceUrl });
            if (record) records.push(record);
        } catch (error) {
            log.warning(`Skipped a malformed listing entry: ${error.message}`);
        }
    }

    return records;
};

const hasListingStructure = (body) =>
    /"@type"\s*:\s*(?:"ItemList"|\[[^\]]*"Product")|data-ad-id=|href="[^"]*\/used-cars\//i.test(String(body));
const hasNoResultsMarker = (body) =>
    /no (?:cars|listings|results) (?:found|match)|0 (?:cars|listings|results)|did not match any/i.test(String(body));

const extractDetailProduct = (payload) => {
    const { jsonLdBlocks } = loadListingDom(payload);
    return jsonLdBlocks.find((block) => typeIncludes(block, 'Car') || typeIncludes(block, 'Product'));
};

const extractGalleryImages = (payload, listingId) => {
    const unescaped = String(payload).replace(/\\"/g, '"').replace(/\\\//g, '/');
    const images = [];

    const picturesBlock = unescaped.match(/"pictures":\{"count":\d+[\s\S]{0,40000}?"slideshow_picture":\[([\s\S]*?)\]/);
    if (picturesBlock) {
        const parsed = safeJsonParse(`[${picturesBlock[1]}]`);
        if (Array.isArray(parsed)) images.push(...parsed);
    }

    if (!images.length && listingId) {
        const escapedId = String(listingId).replace(/[^\d]/g, '');
        const scoped = new RegExp(
            `https://[^/"'\\s\\\\]+\\.b8cdn\\.com/resized/used_car/[^"'\\s\\\\]+?/${escapedId}/pictures/[^"'\\s\\\\]+?/(?:listing_main|slideshow_picture)_[^"'\\s\\\\]+?\\.(?:jpg|jpeg|png|webp)`,
            'gi',
        );
        images.push(...(unescaped.match(scoped) || []));
    }

    return collectListingImages(images).slice(0, MAX_IMAGES);
};

const mergeDetailData = (record, detail) => {
    const product = detail.product || {};
    const offers = product.offers || {};
    const engine = product.vehicleEngine || {};
    const merged = { ...record };

    const directAssignments = {
        title: normalizeSpace(product.name),
        city: normalizeSpace(offers?.availableAtOrFrom?.address?.addressLocality || offers?.availableAtOrFrom?.name),
        fuel_type: normalizeSpace(product.fuelType || engine.fuelType),
        transmission: normalizeSpace(product.vehicleTransmission),
        body_style: normalizeSpace(product.bodyType),
        drive_type: normalizeDriveType(product.driveWheelConfiguration),
        color: normalizeSpace(product.color),
        condition: normalizeCondition(product.itemCondition),
        description: normalizeSpace(product.description),
        make: normalizeSpace(product.brand?.name),
        model: normalizeSpace(product.model),
    };

    for (const [key, value] of Object.entries(directAssignments)) {
        if (value) merged[key] = value;
    }

    const numeric = {
        year: toNumber(product.vehicleModelDate || product.modelDate),
        mileage_km: toNumber(product.mileageFromOdometer?.value ?? product.mileageFromOdometer),
        number_of_doors: toNumber(product.numberOfDoors?.value ?? product.numberOfDoors),
        number_of_cylinders: toNumber(engine.numberOfCylinders?.value ?? product.numberOfCylinders),
        engine_displacement_cc: toNumber(engine.engineDisplacement?.value),
        seating_capacity: toNumber(product.vehicleSeatingCapacity?.value ?? product.vehicleSeatingCapacity),
    };
    for (const [key, value] of Object.entries(numeric)) {
        if (value !== undefined) merged[key] = value;
    }

    if (detail.images?.length) {
        merged.images = detail.images;
        merged.image_url = detail.images[0];
        merged.photos_count = merged.photos_count || detail.images.length;
    }

    return stripEmptyValues(merged);
};

const getHeaderValue = (headers, name) => {
    if (!headers) return undefined;
    if (typeof headers.get === 'function') return headers.get(name);
    if (Array.isArray(headers)) {
        const pair = headers.find(([key]) => String(key).toLowerCase() === name.toLowerCase());
        return pair?.[1];
    }
    if (headers instanceof Map) return headers.get(name) ?? headers.get(name.toLowerCase());
    const key = Object.keys(headers).find((entry) => entry.toLowerCase() === name.toLowerCase());
    return key ? headers[key] : undefined;
};

const toHeaderRecord = (headers) => {
    if (!headers) return {};
    if (Array.isArray(headers)) return Object.fromEntries(headers);
    if (typeof headers.entries === 'function') return Object.fromEntries(headers.entries());
    if (headers instanceof Map) return Object.fromEntries(headers.entries());
    return Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
};

const isTlsProfileError = (error) =>
    /AlertReceived|DecodeError|TLS|handshake|certificate/i.test(String(error?.message || error));

const isChallenge = (body) =>
    /<title[^>]*>\s*Just a moment|_cf_chl_opt|Enable JavaScript and cookies/i.test(String(body));
const isTemporaryStatus = (status) => status === 408 || status === 425 || status === 429 || status >= 500;
const isRedirect = (status) => [301, 302, 303, 307, 308].includes(status);

const retryDelay = (retryAfter, attempt, now = Date.now()) => {
    const seconds = Number(retryAfter);
    const date = Date.parse(retryAfter);
    let requested = Number.isFinite(date) ? date - now : 0;
    if (retryAfter && Number.isFinite(seconds)) requested = seconds * 1000;
    const fallback = 800 * 2 ** Math.max(0, attempt - 1) + Math.floor(Math.random() * 500);
    return Math.min(MAX_RETRY_DELAY_MS, Math.max(0, requested) || fallback);
};

const blockedDelay = (retryAfter, attempt) =>
    Math.max(retryDelay(retryAfter, attempt), 1200 * attempt + Math.floor(Math.random() * 700));

const shortError = (error) =>
    normalizeSpace(error?.message || error)
        .split('\n')[0]
        .slice(0, 180);

const normalizeStartUrl = (value) => {
    if (typeof value !== 'string' || !value.trim()) {
        throw new Error('startUrl must be a non-empty YallaMotor used-cars URL.');
    }

    const url = new URL(value.trim());
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
        throw new Error('startUrl must be a public YallaMotor used-cars URL.');
    }

    let host = url.hostname.toLowerCase();
    if (host === 'www.yallamotor.com' || host === 'yallamotor.com') host = 'uae.yallamotor.com';
    if (!SUPPORTED_HOSTS.test(host)) {
        throw new Error(
            'startUrl must use a supported YallaMotor country host (uae, egypt, ksa, qatar, kuwait, oman, bahrain).',
        );
    }
    if (!/^\/used-cars(?:\/|$)/.test(url.pathname)) {
        throw new Error('startUrl must point to a YallaMotor used-cars page.');
    }

    url.protocol = 'https:';
    url.hostname = host;
    url.hash = '';
    url.searchParams.delete('_rsc');
    return url.href;
};

const positiveInteger = (value, name) => {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer.`);
    return value;
};

const parseLimit = (value, fallback, name) => {
    if (value === undefined || value === null || value === '') return fallback;
    const numeric = typeof value === 'string' ? Number(value) : value;
    return positiveInteger(numeric, name);
};

const buildPageUrl = (startUrl, page) => {
    const url = new URL(startUrl);
    url.searchParams.set('page', String(page));
    return url.href;
};

const createImpitClient = ({ browser, proxyUrl }) =>
    new Impit({
        browser,
        http3: false,
        timeout: REQUEST_TIMEOUT_MS,
        followRedirects: false,
        headers: REQUEST_HEADERS,
        ...(proxyUrl ? { proxyUrl } : {}),
    });

const createSession = (
    proxyConf,
    { clientFactory = createImpitClient, profileOrder = PROFILE_POOL, startProfile } = {},
) => {
    const profiles = profileOrder.length ? profileOrder : PROFILE_POOL;
    let profile = startProfile && profiles.includes(startProfile) ? startProfile : profiles[0];
    let sessionId = `yalla_${randomUUID().replaceAll('-', '')}`;
    let client;
    let proxyUrlPromise;
    const quarantined = new Set();
    const tried = new Set();
    const usesUnblocker = proxyConf?.groups?.some((group) => String(group).toUpperCase() === 'UNBLOCKER');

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
            client = clientFactory({ browser: profile, proxyUrl });
        }
        return client;
    };

    const rotate = async () => {
        tried.add(profile);
        client = undefined;
        proxyUrlPromise = undefined;
        sessionId = `yalla_${randomUUID().replaceAll('-', '')}`;
        const available = profiles.filter((candidate) => !quarantined.has(candidate) && !tried.has(candidate));
        if (!available.length) {
            tried.clear();
            const fallback = profiles.filter((candidate) => !quarantined.has(candidate));
            available.push(...(fallback.length ? fallback : profiles));
        }
        profile = available[0];
        return profile;
    };

    return {
        get profile() {
            return profile;
        },
        get quarantinedProfiles() {
            return [...quarantined];
        },
        quarantine(error) {
            if (!isTlsProfileError(error)) return false;
            quarantined.add(profile);
            return true;
        },
        async fetch(url, timeout = REQUEST_TIMEOUT_MS) {
            const activeClient = await getClient();
            let currentUrl = url;
            for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
                const response = await activeClient.fetch(currentUrl, { timeout });
                const body = await response.text();
                const headers = toHeaderRecord(response.headers);
                const location = getHeaderValue(headers, 'location');
                if (isRedirect(response.status) && location && hop < MAX_REDIRECTS) {
                    currentUrl = new URL(location, currentUrl).href;
                    continue;
                }
                return {
                    res: { status: response.status, headers, url: currentUrl },
                    body,
                };
            }
            throw new Error(`Too many redirects while fetching ${url}`);
        },
        rotate,
        async close() {
            client = undefined;
        },
    };
};

const fetchWithRecovery = async ({
    url,
    session,
    context,
    timeout = REQUEST_TIMEOUT_MS,
    attempts = MAX_ATTEMPTS,
    validate,
}) => {
    let lastReason = 'unknown failure';
    const attemptLog = [];

    for (let attempt = 1; attempt <= attempts; attempt++) {
        let result;
        try {
            result = await session.fetch(url, timeout);
        } catch (error) {
            lastReason = shortError(error);
            session.quarantine?.(error);
            attemptLog.push({ attempt, profile: session.profile, error: lastReason });
            if (attempt === attempts) break;
            log.warning(`${context}: ${lastReason}. Switching request profile (${attempt}/${attempts}).`);
            await session.rotate?.();
            await sleep(retryDelay(null, attempt));
            continue;
        }

        const { res, body } = result;
        const challenge = isChallenge(body);
        const valid = !validate || validate(body, res);
        attemptLog.push({
            attempt,
            profile: session.profile,
            status: res.status,
            bytes: body.length,
            challenge,
            valid,
        });

        if (res.status >= 200 && res.status < 300 && !challenge && valid) return result;

        if (res.status >= 200 && res.status < 300 && !challenge && !valid) {
            lastReason = 'response did not contain the expected page structure';
        } else if (challenge || res.status === 403 || res.status === 429) {
            lastReason = challenge ? 'Cloudflare challenge page' : `HTTP ${res.status}`;
        } else {
            lastReason = `HTTP ${res.status}`;
        }

        const blocked = challenge || res.status === 403 || res.status === 429;
        const retryable = blocked || isTemporaryStatus(res.status) || (res.status >= 200 && res.status < 300 && !valid);
        if (!retryable || attempt === attempts) break;

        log.warning(`${context}: ${lastReason}. Switching request profile (${attempt}/${attempts}).`);
        if (blocked || !valid) await session.rotate?.();
        const delay = blocked
            ? blockedDelay(getHeaderValue(res.headers, 'retry-after'), attempt)
            : retryDelay(getHeaderValue(res.headers, 'retry-after'), attempt);
        await sleep(delay);
    }

    const error = new Error(
        `Could not fetch ${context}: ${lastReason}. Check API_DISCOVERY.md and the request profile before changing the source.`,
    );
    error.diagnostics = { context, url, attempts: attemptLog, quarantined: session.quarantinedProfiles || [] };
    throw error;
};

const mapWithConcurrency = async (items, limit, worker) => {
    const results = new Array(items.length);
    let cursor = 0;

    const run = async () => {
        while (cursor < items.length) {
            const index = cursor++;
            results[index] = await worker(items[index], index);
        }
    };

    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
    return results;
};

const enrichRecordsWithDetails = async (records, session) => {
    let enriched = 0;
    let failed = 0;

    const merged = await mapWithConcurrency(records, DETAIL_CONCURRENCY, async (record) => {
        if (!record.url) return record;
        try {
            let detail;
            await fetchWithRecovery({
                url: record.url,
                session,
                context: `listing ${record.listing_id}`,
                attempts: DETAIL_ATTEMPTS,
                validate: (body) => {
                    const product = extractDetailProduct(body);
                    const images = extractGalleryImages(body, record.listing_id);
                    detail = { product, images };
                    return Boolean(product || images.length);
                },
            });
            enriched++;
            return mergeDetailData(record, detail);
        } catch (error) {
            failed++;
            if (failed <= 3)
                log.warning(
                    `Listing ${record.listing_id}: detail page unavailable (${shortError(error)}). Keeping listing data.`,
                );
            return record;
        }
    });

    if (failed) log.warning(`Detail pages: ${enriched} enriched, ${failed} kept at listing level.`);
    return { records: merged, enriched, failed };
};

const loadStartProfile = async () => {
    try {
        const state = await Actor.getValue(PROFILE_STATE_KEY);
        return typeof state?.browser === 'string' ? state.browser : undefined;
    } catch {
        return undefined;
    }
};

const saveProfile = async (session) => {
    try {
        await Actor.setValue(PROFILE_STATE_KEY, {
            browser: session.profile,
            updatedAt: new Date().toISOString(),
        });
    } catch {
        // Profile memory is an optimization. The run must not fail when key-value storage is unavailable.
    }
};

async function main() {
    let session;
    try {
        const input = (await Actor.getInput()) || {};
        const startUrl = normalizeStartUrl(input.startUrl ?? DEFAULT_START_URL);
        const resultsWanted = parseLimit(input.results_wanted, 20, 'results_wanted');
        const maxPages = parseLimit(input.max_pages, 10, 'max_pages');
        const collectDetails = input.collectDetails === true;
        const hasCustomProxyUrls =
            Array.isArray(input.proxyConfiguration?.proxyUrls) && input.proxyConfiguration.proxyUrls.length > 0;
        const useApifyProxy = Actor.isAtHome() && input.proxyConfiguration?.useApifyProxy === true;
        const proxyConf =
            useApifyProxy || hasCustomProxyUrls
                ? await Actor.createProxyConfiguration({ ...input.proxyConfiguration })
                : undefined;

        const startProfile = await loadStartProfile();
        session = createSession(proxyConf, { startProfile });

        const seenListingIds = new Set();
        let totalSaved = 0;
        let pagesProcessed = 0;
        let duplicatePages = 0;
        let stopReason = 'page limit';

        log.info(
            `Start | target=${resultsWanted} | pages<=${maxPages} | details=${collectDetails ? 'on' : 'off'} | host=${new URL(startUrl).hostname} | profile=${session.profile}`,
        );

        for (let page = 1; page <= maxPages && totalSaved < resultsWanted; page++) {
            const pageUrl = buildPageUrl(startUrl, page);
            const fetched = await fetchWithRecovery({
                url: pageUrl,
                session,
                context: `page ${page}`,
                validate: hasListingStructure,
            });

            if (page === 1) await saveProfile(session);

            const extracted = extractListingsFromJsonLd(fetched.body, fetched.res.url || pageUrl);
            if (!extracted.length) {
                if (hasNoResultsMarker(fetched.body)) {
                    stopReason = 'no matching listings';
                    log.info(`Page ${page} reports no matching listings. Stopping.`);
                    break;
                }
                throw new Error(`Page ${page} contained no parseable listings. The page structure may have changed.`);
            }

            const remaining = resultsWanted - totalSaved;
            const unique = [];
            for (const record of extracted) {
                if (!record.listing_id || seenListingIds.has(record.listing_id)) continue;
                seenListingIds.add(record.listing_id);
                unique.push(record);
                if (unique.length >= remaining) break;
            }

            pagesProcessed++;
            if (!unique.length) {
                duplicatePages++;
                log.info(`Page ${page}: duplicates only.`);
                if (duplicatePages >= 2) {
                    stopReason = 'repeated listings';
                    break;
                }
                continue;
            }
            duplicatePages = 0;

            const batch = collectDetails ? (await enrichRecordsWithDetails(unique, session)).records : unique;

            await Dataset.pushData(batch);
            totalSaved += batch.length;
            log.info(`Saved ${batch.length} records from page ${page}. Total: ${totalSaved}/${resultsWanted}`);
        }

        if (!totalSaved) {
            log.warning(`No listings saved. Stop reason: ${stopReason}.`);
        }
        log.info(`Done | saved=${totalSaved} | pages=${pagesProcessed} | stop=${stopReason}`);
    } finally {
        await session?.close();
    }
}

export {
    buildPageUrl,
    createSession,
    enrichRecordsWithDetails,
    extractDetailProduct,
    extractGalleryImages,
    extractListingsFromJsonLd,
    fetchWithRecovery,
    getHeaderValue,
    isChallenge,
    mergeDetailData,
    normalizeStartUrl,
    parseLimit,
    positiveInteger,
    retryDelay,
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        await Actor.init();
        await main();
        await Actor.exit();
    } catch (error) {
        log.exception(error, 'Actor failed');
        try {
            await Actor.setValue('run-diagnostics', {
                message: error.message,
                diagnostics: error.diagnostics || null,
                at: new Date().toISOString(),
            });
            log.info('Saved failure diagnostics to the run key-value store.');
        } catch {
            // Diagnostics are helpful but must not replace the original failure.
        }
        await Actor.exit({ exitCode: 1 });
    }
}
