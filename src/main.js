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

// Ordered by live reliability on 2026-12-07 (impit 0.14.9). Rotation still probes every profile,
// so the order is only a starting point.
// Profiles that passed the live check on 2026-12-07. They are always tried before the rest,
// including when a saved profile from an older run points at a blocked one.
const PRIORITY_PROFILES = new Set([
    'okhttp4',
    'okhttp5',
    'okhttp3',
    'okhttp',
    'ios18',
    'firefox128',
    'firefox',
    'chrome151',
    'chrome142',
    'chrome136',
    'chrome125',
    'chrome124',
]);

const PROFILE_POOL = [
    'okhttp4',
    'okhttp5',
    'okhttp3',
    'okhttp',
    'ios18',
    'firefox128',
    'firefox',
    'chrome151',
    'chrome142',
    'chrome136',
    'chrome125',
    'chrome124',
    'firefox133',
    'chrome',
    'firefox144',
    'firefox135',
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
const DETAIL_CONCURRENCY = 10;
const DETAIL_HEADERS = [['rsc', '1']];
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
    if (typeof value !== 'string' || !value.trim()) return undefined;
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

// Listing and detail pages carry a Next.js flight payload with the full car object,
// including values the JSON-LD and DOM omit (dealer, gallery, features, stats).
const parseFlightRows = (htmlText, raw = false) => {
    const chunks = [];
    if (!raw) {
        for (const match of String(htmlText).matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g)) {
            try {
                chunks.push(JSON.parse(match[1]));
            } catch {
                // A chunk that is not a JSON string is not part of the payload.
            }
        }
    }
    const flight = Buffer.from(raw ? String(htmlText) : chunks.join(''), 'utf8');
    const rows = new Map();
    let pos = 0;

    while (pos < flight.length) {
        if (flight[pos] === 0x0a) {
            pos++;
            continue;
        }
        const head = flight
            .subarray(pos, Math.min(pos + 12, flight.length))
            .toString('latin1')
            .match(/^([0-9a-z]+):/);
        if (!head) {
            const newline = flight.indexOf(0x0a, pos);
            if (newline < 0) break;
            pos = newline + 1;
            continue;
        }
        pos += head[0].length;

        // Text rows are byte-length prefixed, so the next row can start on the same line.
        if (flight[pos] === 0x54) {
            const lengthMatch = flight
                .subarray(pos + 1, pos + 9)
                .toString('latin1')
                .match(/^([0-9a-f]+),/);
            if (!lengthMatch) {
                const newline = flight.indexOf(0x0a, pos);
                if (newline < 0) break;
                pos = newline + 1;
                continue;
            }
            pos += 1 + lengthMatch[0].length + parseInt(lengthMatch[1], 16);
            continue;
        }

        const newline = flight.indexOf(0x0a, pos);
        const rowEnd = newline < 0 ? flight.length : newline;
        try {
            rows.set(head[1], JSON.parse(flight.subarray(pos, rowEnd).toString('utf8')));
        } catch {
            // Non-JSON rows (module imports) are not needed.
        }
        pos = rowEnd + 1;
    }

    return rows;
};

const isFlightElement = (value) => Array.isArray(value) && value[0] === '$';
const flightProperty = (value, key) => {
    if (!isFlightElement(value)) return value?.[key];
    return key === 'props' ? value[3] : value[3]?.[key];
};

const getFlightPath = (rows, rowId, path) => {
    let value = rows.get(rowId);
    for (const key of path) {
        if (value === null || value === undefined) return undefined;
        value = /^\d+$/.test(key) ? value[Number(key)] : flightProperty(value, key);
    }
    return value;
};

const resolveFlightValue = (rows, value, depth = 0, seen = new Set()) => {
    if (depth > 14) return undefined;
    if (typeof value === 'string' && value.startsWith('$') && value !== '$undefined') {
        if (seen.has(value)) return undefined;
        const match = value.match(/^\$([0-9a-z]+)(?::(.*))?$/i);
        if (!match) return undefined;
        return resolveFlightValue(
            rows,
            getFlightPath(rows, match[1], match[2] ? match[2].split(':') : []),
            depth + 1,
            new Set([...seen, value]),
        );
    }
    if (Array.isArray(value)) return value.map((entry) => resolveFlightValue(rows, entry, depth + 1, seen));
    if (value && typeof value === 'object') {
        const output = {};
        for (const [key, entry] of Object.entries(value)) {
            output[key] = resolveFlightValue(rows, entry, depth + 1, seen);
        }
        return output;
    }
    return value;
};

const parseFlightListings = (htmlText) => {
    const html = String(htmlText);
    const rows = html.includes('self.__next_f.push') ? parseFlightRows(html) : parseFlightRows(html, true);
    const byId = new Map();
    const queue = [...rows.values()];

    for (let cursor = 0; cursor < queue.length; cursor++) {
        const value = queue[cursor];
        if (!value || typeof value !== 'object') continue;
        if (typeof value.ad_id === 'number' && (value.km_driven !== undefined || value.complete_url)) {
            const flight = resolveFlightValue(rows, value);
            const existing = byId.get(value.ad_id) || {};
            // Cards appear twice: a short search-result shape and the full shape. Keep the richest value.
            byId.set(value.ad_id, { ...existing, ...stripEmptyValues(flight) });
            continue;
        }
        for (const child of Object.values(value)) {
            if (child && typeof child === 'object') queue.push(child);
        }
    }

    return byId;
};

const toIsoDate = (value) => {
    const match = String(value ?? '').match(/^(\d{2})\/(\d{2})\/(\d{2})$/);
    return match ? `20${match[3]}-${match[1]}-${match[2]}` : undefined;
};

const badgeLabels = (badges) => {
    if (!Array.isArray(badges)) return [];
    return badges.map((badge) => normalizeSpace(typeof badge === 'string' ? badge : badge?.badge)).filter(Boolean);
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
        'Front Wheel Drive': 'Front-wheel drive',
        'Rear Wheel Drive': 'Rear-wheel drive',
        'All Wheel Drive': 'All-wheel drive',
        'Four Wheel Drive': 'Four-wheel drive',
        FWD: 'Front-wheel drive',
        RWD: 'Rear-wheel drive',
        AWD: 'All-wheel drive',
        '4WD': 'Four-wheel drive',
    };
    return labels[raw] || raw || undefined;
};

const normalizeCondition = (value) => normalizeSpace(value).replace(/^https?:\/\/schema\.org\//i, '') || undefined;

const buildRecord = ({ product, card = {}, flight = {}, sourceUrl }) => {
    const listingUrl = toCanonicalListingUrl(product?.url || product?.offers?.url || card.url || flight.complete_url);
    const listingId = extractListingId(listingUrl);
    if (!listingUrl || !listingId) return undefined;
    // Promoted new-car cards can appear in used-car results. Keep the used-car contract clean.
    if (!/^\/used-cars\//.test(new URL(listingUrl).pathname)) return undefined;

    const slugMeta = parseSlugMetadata(listingUrl);
    const additionalProperty = parseAdditionalProperty(product?.additionalProperty);
    const offers = product?.offers || {};
    const badges = [...(Array.isArray(card.badges) ? card.badges : []), ...badgeLabels(flight.selected_badges)];
    const images = collectListingImages([
        card.image,
        product?.image,
        product?.images,
        product?.offers?.image,
        flight.gallery,
    ]).slice(0, MAX_IMAGES);

    const price = toNumber(offers.price ?? card.price ?? (flight.price_hidden ? undefined : flight.price));
    const currency = normalizeSpace(offers.priceCurrency || flight.currency || '') || undefined;
    const city =
        normalizeSpace(
            offers?.availableAtOrFrom?.address?.addressLocality ||
                offers?.availableAtOrFrom?.name ||
                flight.city ||
                slugMeta.cityFromSlug ||
                '',
        ) || undefined;
    const engine = product?.vehicleEngine || {};

    return stripEmptyValues({
        listing_id: listingId,
        title: normalizeSpace(
            product?.name || card.title || flight.title || slugMeta.titleFromSlug || titleFromUrl(listingUrl),
        ),
        url: listingUrl,
        price_aed: price,
        price_text: price !== undefined ? `${currency || 'AED'} ${price}` : undefined,
        currency,
        price_rating: card.priceRating,
        price_valid_until: normalizeSpace(offers.priceValidUntil || '') || undefined,
        availability: normalizeCondition(offers.availability),
        year: toNumber(product?.vehicleModelDate || product?.modelDate || flight.year || slugMeta.yearFromPath),
        mileage_km: toNumber(product?.mileageFromOdometer?.value ?? product?.mileageFromOdometer ?? flight.km_driven),
        city,
        area: normalizeSpace(flight.location?.area?.title) || undefined,
        fuel_type: normalizeSpace(product?.fuelType || engine?.fuelType || flight.fuel_type || '') || undefined,
        transmission: normalizeSpace(product?.vehicleTransmission || flight.transmission_type || '') || undefined,
        regional_specs:
            additionalProperty.regional_specs ||
            additionalProperty.specs ||
            card.regionalSpecs ||
            normalizeSpace(flight.regional_specs) ||
            undefined,
        body_style: normalizeSpace(product?.bodyType || flight.body_style || '') || undefined,
        drive_type: normalizeDriveType(product?.driveWheelConfiguration) || normalizeDriveType(flight.drive_type),
        color: normalizeSpace(product?.color || flight.exterior_color || '') || undefined,
        interior_color: normalizeSpace(flight.interior_color) || undefined,
        number_of_doors: toNumber(product?.numberOfDoors?.value ?? product?.numberOfDoors ?? flight.doors),
        number_of_cylinders: toNumber(
            engine?.numberOfCylinders?.value ??
                product?.numberOfCylinders ??
                additionalProperty.number_of_cylinders ??
                flight.cylinders,
        ),
        engine_displacement_cc: toNumber(engine?.engineDisplacement?.value ?? flight.engine_cc) || undefined,
        seating_capacity:
            toNumber(product?.vehicleSeatingCapacity?.value ?? product?.vehicleSeatingCapacity ?? flight.seats) ||
            undefined,
        condition: normalizeCondition(product?.itemCondition),
        seller_type: normalizeSpace(additionalProperty.seller_type || '') || undefined,
        seller_name: normalizeSpace(flight.seller_name) || undefined,
        seller_phone: normalizeSpace(flight.seller_phone) || undefined,
        whatsapp_number: normalizeSpace(flight.whatsapp_number) || undefined,
        dealer_name: normalizeSpace(flight.auto_company?.name) || undefined,
        dealer_slug: normalizeSpace(flight.auto_company?.slug) || undefined,
        dealer_logo: toAbsoluteUrl(flight.auto_company?.logo),
        subtitle: normalizeSpace(flight.subtitle) || undefined,
        trim: normalizeSpace(flight.version?.title) || undefined,
        monthly_payment: flight.show_emi_price ? toNumber(flight.emi_price) : undefined,
        posted_date: toIsoDate(flight.created_at),
        status: normalizeSpace(flight.status) || undefined,
        video_url: toAbsoluteUrl(flight.video_url),
        inspection_report_url: toAbsoluteUrl(flight.inspection_report_link),
        badges: badges.length ? [...new Set(badges)] : undefined,
        warranty_available:
            flight.warranty === true ||
            flight.warranty_available === true ||
            badges.some((badge) => /warranty/i.test(badge)) ||
            undefined,
        inspected: flight.inspected === true || undefined,
        financing_available:
            flight.finance_available === true || badges.some((badge) => /financing/i.test(badge)) || undefined,
        certified:
            flight.is_certified === true ||
            additionalProperty.certified ||
            badges.find((badge) => /certified/i.test(badge)) ||
            undefined,
        featured: flight.is_featured === true || badges.some((badge) => /featured/i.test(badge)) || undefined,
        photos_count: card.photosCount ?? toNumber(flight.pictures_count),
        make:
            normalizeSpace(product?.brand?.name || flight.make?.title || flight.make_title || flight.make_name || '') ||
            undefined,
        model:
            normalizeSpace(product?.model || flight.model?.title || flight.model_title || flight.model_name || '') ||
            undefined,
        description: normalizeSpace(product?.description || flight.schema_description || '') || undefined,
        seller_description: card.sellerDescription || normalizeSpace(flight.short_description) || undefined,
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
    const flightById = parseFlightListings(payload);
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
            const record = buildRecord({
                product,
                card,
                flight: flightById.get(extractListingId(product?.url || card.url)),
                sourceUrl,
            });
            if (record) records.push(record);
        } catch (error) {
            log.warning(`Skipped a malformed listing entry: ${error.message}`);
        }
    }

    return records;
};

const hasListingStructure = (body) =>
    /"@type"\s*:\s*(?:"ItemList"|\[[^\]]*"Product")|data-ad-id=|href="[^"]*\/used-cars\//i.test(String(body));
const hasDetailStructure = (body) => /"@type"\s*:\s*(?:"Car"|\[[^\]]*"Car")|"km_driven"\s*:/i.test(String(body));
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
    const flight = detail.flight || {};
    const offers = product.offers || {};
    const engine = product.vehicleEngine || {};
    const merged = { ...record };

    const directAssignments = {
        title: normalizeSpace(product.name || flight.title),
        city: normalizeSpace(
            offers?.availableAtOrFrom?.address?.addressLocality ||
                offers?.availableAtOrFrom?.name ||
                flight.location?.city?.title,
        ),
        area: normalizeSpace(flight.location?.area?.title),
        country_code: normalizeSpace(offers?.availableAtOrFrom?.address?.addressCountry),
        fuel_type: normalizeSpace(product.fuelType || engine.fuelType || flight.fuel_type),
        transmission: normalizeSpace(product.vehicleTransmission || flight.transmission_type),
        body_style: normalizeSpace(product.bodyType || flight.body_style),
        drive_type: normalizeDriveType(product.driveWheelConfiguration) || normalizeDriveType(flight.drive_type),
        color: normalizeSpace(product.color || flight.exterior_color),
        interior_color: normalizeSpace(flight.interior_color),
        condition: normalizeCondition(product.itemCondition),
        description: normalizeSpace(product.description),
        make: normalizeSpace(product.brand?.name || flight.make?.title || flight.make_title || flight.make_name),
        model: normalizeSpace(product.model || flight.model?.title || flight.model_title || flight.model_name),
        trim: normalizeSpace(flight.version?.title),
        subtitle: normalizeSpace(flight.subtitle),
        status: normalizeSpace(flight.status),
        last_updated: normalizeSpace(flight.updated_at),
        seller_name: normalizeSpace(flight.seller?.name || flight.seller_name),
        seller_phone: normalizeSpace(flight.seller?.phone || flight.seller_phone || flight.mobile),
        dealer_name: normalizeSpace(flight.auto_company?.name),
        dealer_slug: normalizeSpace(flight.auto_company?.slug),
        dealer_logo: toAbsoluteUrl(flight.auto_company?.logo),
        dealer_address: normalizeSpace(flight.auto_company?.address),
        video_url: toAbsoluteUrl(flight.video_url),
        // Only the published "No accidents" code is mapped; other codes are not verified.
        accident_history: flight.accident_history === 0 ? 'No accidents' : undefined,
        service_history: flight.service_history === true ? 'Available' : undefined,
    };

    if (flight.service_history === false) directAssignments.service_history = 'Not available';

    for (const [key, value] of Object.entries(directAssignments)) {
        if (value) merged[key] = value;
    }

    const numeric = {
        year: toNumber(product.vehicleModelDate || product.modelDate || flight.year),
        mileage_km: toNumber(product.mileageFromOdometer?.value ?? product.mileageFromOdometer ?? flight.km_driven),
        number_of_doors: toNumber(product.numberOfDoors?.value ?? product.numberOfDoors ?? flight.doors),
        number_of_cylinders: toNumber(engine.numberOfCylinders?.value ?? product.numberOfCylinders ?? flight.cylinders),
        engine_displacement_cc: toNumber(engine.engineDisplacement?.value ?? flight.engine_cc) || undefined,
        seating_capacity:
            toNumber(product.vehicleSeatingCapacity?.value ?? product.vehicleSeatingCapacity ?? flight.seats) ||
            undefined,
        views: toNumber(flight.stats?.views),
    };
    for (const [key, value] of Object.entries(numeric)) {
        if (value !== undefined) merged[key] = value;
    }

    if (flight.warranty === true || flight.warranty_available === true) merged.warranty_available = true;

    const features = Array.isArray(flight.features)
        ? flight.features.map((feature) => normalizeSpace(feature?.name)).filter(Boolean)
        : [];
    if (features.length) merged.features = [...new Set(features)];

    const detailImages = collectListingImages([
        flight.pictures?.slideshow_picture,
        flight.gallery,
        detail.images,
    ]).slice(0, MAX_IMAGES);
    if (detailImages.length) {
        merged.images = detailImages;
        merged.image_url = detailImages[0];
        merged.photos_count = merged.photos_count || detailImages.length;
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
    const hasPriority = profiles.some((candidate) => PRIORITY_PROFILES.has(candidate));
    const usableStart =
        startProfile && profiles.includes(startProfile) && (!hasPriority || PRIORITY_PROFILES.has(startProfile));
    let profile = usableStart ? startProfile : profiles[0];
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
        async fetch(url, requestHeaders, timeout = REQUEST_TIMEOUT_MS) {
            const activeClient = await getClient();
            let currentUrl = url;
            for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
                const response = await activeClient.fetch(
                    currentUrl,
                    requestHeaders ? { timeout, headers: requestHeaders } : { timeout },
                );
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
    headers,
    validate,
}) => {
    let lastReason = 'unknown failure';
    const attemptLog = [];

    for (let attempt = 1; attempt <= attempts; attempt++) {
        let result;
        try {
            result = await session.fetch(url, headers, timeout);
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
        const context = `listing ${record.listing_id}`;
        const fetchDetail = (headers) =>
            fetchWithRecovery({
                url: record.url,
                session,
                context,
                attempts: DETAIL_ATTEMPTS,
                headers,
                validate: hasDetailStructure,
            });
        try {
            // The flight-only response is about half the size of the full page.
            let fetched = await fetchDetail(DETAIL_HEADERS);
            let product = extractDetailProduct(fetched.body);
            let flight = parseFlightListings(fetched.body).get(record.listing_id) || {};
            if (!product && !flight.complete_url) {
                fetched = await fetchDetail(undefined);
                product = extractDetailProduct(fetched.body);
                flight = parseFlightListings(fetched.body).get(record.listing_id) || {};
            }
            const images = extractGalleryImages(fetched.body, record.listing_id);
            if (!product && !images.length && !flight.complete_url) {
                throw new Error('detail page did not expose car data');
            }
            enriched++;
            return mergeDetailData(record, { product, images, flight });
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

        let nextPage;
        for (let page = 1; page <= maxPages && totalSaved < resultsWanted; page++) {
            const pageUrl = buildPageUrl(startUrl, page);
            const fetched = await (nextPage?.page === page
                ? nextPage.promise
                : fetchWithRecovery({ url: pageUrl, session, context: `page ${page}`, validate: hasListingStructure }));
            nextPage = undefined;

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

            // Start the next listing page while this page's detail requests are still running.
            if (collectDetails && page < maxPages && totalSaved + unique.length < resultsWanted) {
                const promise = fetchWithRecovery({
                    url: buildPageUrl(startUrl, page + 1),
                    session,
                    context: `page ${page + 1}`,
                    validate: hasListingStructure,
                });
                promise.catch(() => {});
                nextPage = { page: page + 1, promise };
            }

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
    extractDetailProduct,
    extractGalleryImages,
    extractListingsFromJsonLd,
    fetchWithRecovery,
    getHeaderValue,
    isChallenge,
    mergeDetailData,
    normalizeStartUrl,
    parseFlightListings,
    parseLimit,
    positiveInteger,
    PRIORITY_PROFILES,
    PROFILE_POOL,
    retryDelay,
    toIsoDate,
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
