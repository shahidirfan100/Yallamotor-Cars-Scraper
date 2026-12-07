import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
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
    retryDelay,
    toIsoDate,
} from './src/main.js';

const source = 'https://uae.yallamotor.com/used-cars?page=1';
const product = {
    '@type': ['Product', 'Car'],
    name: 'Used Nissan Sentra 2014',
    url: 'https://uae.yallamotor.com/used-cars/nissan/sentra/2014/used-nissan-sentra-dubai-2130608',
    brand: { name: 'nissan' },
    model: 'sentra',
    vehicleModelDate: '2014',
    mileageFromOdometer: { value: 100000 },
    offers: { price: 12000, priceCurrency: 'AED', availableAtOrFrom: { address: { addressLocality: 'Dubai' } } },
};
const script = (data) => `<script type="application/ld+json">${JSON.stringify(data)}</script>`;
const response = (status, body = '', headers = {}) => ({ res: { status, headers, url: source }, body });
const pageResponse = (status, body, headers = {}) => ({
    status,
    headers,
    url: source,
    text: async () => body,
});

test('URL normalization preserves user filters and drops only cosmetic RSC/hash', () => {
    const normalized = normalizeStartUrl(
        ' https://uae.yallamotor.com/used-cars?price_max=50000&sort=recent&_rsc=old#results ',
    );
    const url = new URL(buildPageUrl(normalized, 2));
    assert.equal(url.searchParams.get('price_max'), '50000');
    assert.equal(url.searchParams.get('sort'), 'recent');
    assert.equal(url.searchParams.get('page'), '2');
    assert.equal(url.searchParams.has('_rsc'), false);
    assert.equal(url.hash, '');
    assert.equal(new URL(normalizeStartUrl('https://egypt.yallamotor.com/used-cars')).hostname, 'egypt.yallamotor.com');
    assert.equal(
        new URL(normalizeStartUrl('https://ksa.yallamotor.com/used-cars?page=2')).hostname,
        'ksa.yallamotor.com',
    );
    assert.equal(new URL(normalizeStartUrl('https://www.yallamotor.com/used-cars')).hostname, 'uae.yallamotor.com');
});

test('invalid or unsupported supplied URLs fail instead of silently using the default search', () => {
    for (const url of [
        '',
        'not-a-url',
        'https://example.com/used-cars',
        'https://uae.yallamotor.com/news',
        'ftp://uae.yallamotor.com/used-cars',
    ]) {
        assert.throws(() => normalizeStartUrl(url));
    }
});

test('limits accept schema integers and numeric API input only within bounds', () => {
    assert.equal(positiveInteger(25, 'results_wanted'), 25);
    for (const value of [0, -1, 1.5, null, Infinity]) {
        assert.throws(() => positiveInteger(value, 'results_wanted'));
    }
    assert.equal(parseLimit(undefined, 20, 'results_wanted'), 20);
    assert.equal(parseLimit('15', 20, 'results_wanted'), 15);
    assert.throws(() => parseLimit('abc', 20, 'results_wanted'));
});

test('challenge detection ignores Cloudflare script tags on valid pages', () => {
    assert.equal(isChallenge(script({ '@type': 'ItemList', itemListElement: [] })), false);
    assert.equal(isChallenge('<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>'), false);
    assert.equal(isChallenge('<title>Just a moment...</title>'), true);
    assert.equal(isChallenge('window._cf_chl_opt = {}'), true);
});

test('nested JSON-LD mapping retains fields and deduplicates listing IDs', () => {
    const items = extractListingsFromJsonLd(
        script({ '@type': 'ItemList', itemListElement: [{ item: product }, { item: product }] }),
        source,
    );
    assert.equal(items.length, 1);
    assert.equal(items[0].listing_id, 2130608);
    assert.equal(items[0].price_aed, 12000);
    assert.equal(items[0].price_text, 'AED 12000');
    assert.equal(items[0].mileage_km, 100000);
    assert.equal(items[0].make, 'nissan');
    assert.equal(items[0].city, 'Dubai');
    assert.equal(items[0].source_page, source);
    assert.equal('image_url' in items[0], false);
});

test('legacy JSON-LD listing and standalone product remain supported', () => {
    const html = script({ '@type': 'ItemList', itemListElement: [{ url: product.url }] }) + script(product);
    assert.equal(extractListingsFromJsonLd(html, source)[0].price_aed, 12000);
    assert.deepEqual(extractListingsFromJsonLd(script({ '@type': 'ItemList', itemListElement: [] }), source), []);
});

test('promoted new-car cards are excluded from the used-car dataset', () => {
    const newCar = {
        ...product,
        url: 'https://uae.yallamotor.com/new-cars/toyota/camry/inventory/new-toyota-camry-2026-2130999',
    };
    const items = extractListingsFromJsonLd(
        script({ '@type': 'ItemList', itemListElement: [{ item: product }, { item: newCar }] }),
        source,
    );
    assert.equal(items.length, 1);
    assert.equal(items[0].listing_id, 2130608);
});

test('listing images are collected from JSON-LD without detail visits', () => {
    const base = 'https://ymimg1.b8cdn.com/resized/used_car/2026/6/8/2115949/pictures';
    const withImages = {
        ...product,
        image: [`${base}/1/thumb_x.jpg`, `${base}/2/listing_main_x.jpg`],
    };
    const items = extractListingsFromJsonLd(
        script({ '@type': 'ItemList', itemListElement: [{ item: withImages }] }),
        source,
    );
    assert.equal(items[0].image_url, `${base}/2/listing_main_x.jpg`);
    assert.deepEqual(items[0].images, [`${base}/2/listing_main_x.jpg`, `${base}/1/thumb_x.jpg`]);
});

test('listing card extras and card-only fallback are merged from the page DOM', () => {
    const card = `
        <article data-ad-id="2130608">
            <a aria-label="View details for Used Nissan Sentra 2014" href="/used-cars/nissan/sentra/2014/used-nissan-sentra-dubai-2130608">
                <img src="/_next/image?url=https%3A%2F%2Fymimg1.b8cdn.com%2Fresized%2Fused_car%2F2026%2F6%2F8%2F2115949%2Fpictures%2F2%2Fwebp_listing_main_x.webp&amp;w=640&amp;q=75" alt="Used Nissan Sentra 2014">
            </a>
            <span role="status">Featured</span>
            <button aria-label="Deal Rating: Fair Deal"></button>
            <span aria-label="15 images available"></span>
            <span aria-label="Price: AED 12,000"></span>
            <dl><dt>Regional specs</dt><dd>GCC Specs</dd></dl>
            <p class="line-clamp-2">Two owners, accident free.</p>
        </article>`;
    const html = `${card}${script({ '@type': 'ItemList', itemListElement: [{ item: product }] })}`;
    const item = extractListingsFromJsonLd(html, source)[0];
    assert.equal(item.featured, true);
    assert.equal(item.price_rating, 'Fair Deal');
    assert.equal(item.photos_count, 15);
    assert.equal(item.regional_specs, 'GCC Specs');
    assert.equal(item.seller_description, 'Two owners, accident free.');
    assert.equal(
        item.image_url,
        'https://ymimg1.b8cdn.com/resized/used_car/2026/6/8/2115949/pictures/2/webp_listing_main_x.webp',
    );

    const cardOnly = extractListingsFromJsonLd(card, source)[0];
    assert.equal(cardOnly.listing_id, 2130608);
    assert.equal(cardOnly.price_aed, 12000);
});

test('detail product and escaped hydration gallery are parsed', () => {
    const detailHtml = `${script({ ...product, numberOfDoors: { value: 4 }, driveWheelConfiguration: 'https://schema.org/FrontWheelDriveConfiguration', vehicleEngine: { engineDisplacement: { value: 1600 } }, offers: { ...product.offers, availableAtOrFrom: { address: { addressLocality: 'Sharjah' } } } })}
        <script>self.__next_f.push([1,"{\\"pictures\\":{\\"count\\":2,\\"thumb_pictures\\":[\\"https://ymimg1.b8cdn.com/resized/used_car/2026/6/8/2115949/pictures/1/thumb_x.jpg\\"],\\"slideshow_picture\\":[\\"https://ymimg1.b8cdn.com/resized/used_car/2026/6/8/2115949/pictures/1/listing_main_x.jpg\\",\\"https://ymimg1.b8cdn.com/resized/used_car/2026/6/8/2115949/pictures/2/listing_main_y.jpg\\"]}}"])</script>`;
    const extractedProduct = extractDetailProduct(detailHtml);
    assert.equal(extractedProduct.numberOfDoors.value, 4);

    const images = extractGalleryImages(detailHtml, 2115949);
    assert.deepEqual(images, [
        'https://ymimg1.b8cdn.com/resized/used_car/2026/6/8/2115949/pictures/1/listing_main_x.jpg',
        'https://ymimg1.b8cdn.com/resized/used_car/2026/6/8/2115949/pictures/2/listing_main_y.jpg',
    ]);

    const merged = mergeDetailData(
        { listing_id: 2115949, city: 'dubai', images: ['old.jpg'] },
        { product: extractedProduct, images },
    );
    assert.equal(merged.city, 'Sharjah');
    assert.equal(merged.drive_type, 'Front-wheel drive');
    assert.equal(merged.engine_displacement_cc, 1600);
    assert.deepEqual(merged.images, images);
});

test('raw flight responses from the detail request are parsed without the script wrapper', () => {
    const raw = `1:{"ad_id":2130608,"km_driven":100000,"complete_url":"/used-cars/x","stats":{"views":5}}\n`;
    const flights = parseFlightListings(raw);
    assert.equal(flights.get(2130608).stats.views, 5);
});

test('recovery passes request headers to the session', async () => {
    const calls = [];
    const session = {
        fetch: async (...args) => {
            calls.push(args);
            return response(200, 'ok');
        },
    };
    await fetchWithRecovery({ url: source, session, context: 'detail', headers: [['rsc', '1']] });
    assert.deepEqual(calls[0][1], [['rsc', '1']]);
});

test('response headers are readable from objects, arrays, and Headers', () => {
    assert.equal(getHeaderValue({ 'Retry-After': '2' }, 'retry-after'), '2');
    assert.equal(getHeaderValue([['retry-after', '3']], 'retry-after'), '3');
    assert.equal(getHeaderValue(new Headers({ 'retry-after': '4' }), 'retry-after'), '4');
});

test('permanent HTTP errors are not repeatedly fetched', async () => {
    for (const status of [400, 401, 404]) {
        let calls = 0;
        const session = {
            fetch: async () => {
                calls++;
                return response(status);
            },
        };
        await assert.rejects(
            fetchWithRecovery({ url: source, session, context: 'page 1' }),
            new RegExp(`HTTP ${status}`),
        );
        assert.equal(calls, 1);
    }
});

test('a blocked request rotates browser profiles across the retry budget', async () => {
    let calls = 0;
    let rotations = 0;
    const session = {
        fetch: async () => {
            calls++;
            return response(403);
        },
        rotate: async () => {
            rotations++;
        },
    };
    await assert.rejects(fetchWithRecovery({ url: source, session, context: 'page 1', attempts: 2 }), /HTTP 403/);
    assert.equal(calls, 2);
    assert.equal(rotations, 1);
});

test('a challenge page is treated as a block and recovered', async () => {
    let calls = 0;
    let rotations = 0;
    const session = {
        fetch: async () => {
            calls++;
            return calls === 1 ? response(200, '<title>Just a moment...</title>') : response(200, 'valid page');
        },
        rotate: async () => {
            rotations++;
        },
    };
    const result = await fetchWithRecovery({ url: source, session, context: 'page 1', attempts: 3 });
    assert.equal(result.body, 'valid page');
    assert.equal(calls, 2);
    assert.equal(rotations, 1);
});

test('a soft block with the wrong page structure is retried and never returned as data', async () => {
    let calls = 0;
    const session = {
        fetch: async () => {
            calls++;
            return calls === 1
                ? response(200, '<html>login</html>')
                : response(200, '<script type="application/ld+json">{"@type":"ItemList"}</script>');
        },
        rotate: async () => {},
    };
    const result = await fetchWithRecovery({
        url: source,
        session,
        context: 'page 1',
        attempts: 2,
        validate: (body) => body.includes('ItemList'),
    });
    assert.ok(result.body.includes('ItemList'));
    assert.equal(calls, 2);
});

test('temporary failures retry within the requested budget', async () => {
    let calls = 0;
    const session = { fetch: async () => response(++calls === 1 ? 503 : 200, 'valid page', '0.001') };
    const result = await fetchWithRecovery({ url: source, session, context: 'page 1', attempts: 2 });
    assert.equal(result.body, 'valid page');
    assert.equal(calls, 2);
    await assert.rejects(
        fetchWithRecovery({
            url: source,
            session: { fetch: async () => response(429) },
            context: 'page 1',
            attempts: 1,
        }),
        /HTTP 429/,
    );
});

test('Retry-After supports seconds and dates with a capped delay', () => {
    assert.equal(retryDelay('2', 1), 2000);
    assert.equal(retryDelay('300', 1), 15000);
    const now = Date.UTC(2026, 8, 30, 10, 0, 0);
    assert.equal(retryDelay(new Date(now + 3000).toUTCString(), 1, now), 3000);
});

test('session follows redirects manually and returns plain response headers', async () => {
    const calls = [];
    const client = {
        fetch: async (url, options) => {
            calls.push({ url, options });
            return calls.length === 1
                ? pageResponse(301, '/used-cars/dubai', [['location', '/used-cars/dubai']])
                : pageResponse(200, 'valid page', [['content-type', 'text/html']]);
        },
    };
    const session = createSession(undefined, { clientFactory: () => client, profileOrder: ['okhttp4'] });
    const result = await session.fetch(source);
    assert.equal(result.res.status, 200);
    assert.equal(result.res.url, 'https://uae.yallamotor.com/used-cars/dubai');
    assert.equal(result.res.headers['content-type'], 'text/html');
    assert.equal(calls[0].options.timeout, 30000);
    assert.equal('headers' in calls[0].options, false);
});

test('session quarantines TLS-incompatible profiles and rotates to the next one', async () => {
    const browsers = [];
    const clientFactory = ({ browser }) => {
        browsers.push(browser);
        if (browser === 'chrome100') throw new Error('ConnectError: AlertReceived(DecodeError)');
        return { fetch: async () => pageResponse(200, 'valid page') };
    };
    const session = createSession(undefined, { clientFactory, profileOrder: ['chrome100', 'okhttp4'] });
    await assert.rejects(session.fetch(source), /AlertReceived/);
    assert.equal(session.quarantine(new Error('ConnectError: AlertReceived(DecodeError)')), true);
    assert.equal(session.quarantine(new Error('Temporary proxy failure')), false);
    await session.rotate();
    assert.equal(session.profile, 'okhttp4');
    assert.deepEqual(session.quarantinedProfiles, ['chrome100']);
    assert.equal((await session.fetch(source)).res.status, 200);
    assert.deepEqual(browsers, ['chrome100', 'okhttp4']);
});

test('rotation returns to the highest-priority untried profile after a stale start', async () => {
    const browserCalls = [];
    const clientFactory = ({ browser }) => {
        browserCalls.push(browser);
        return { fetch: async () => pageResponse(200, 'valid page') };
    };
    const session = createSession(undefined, {
        clientFactory,
        profileOrder: ['okhttp4', 'ios18', 'chrome136'],
        startProfile: 'chrome136',
    });
    assert.equal(session.profile, 'chrome136');
    await session.rotate();
    assert.equal(session.profile, 'okhttp4');
    await session.fetch(source);
    assert.deepEqual(browserCalls, ['okhttp4']);
});

test('a saved profile outside the verified set is skipped in favour of a passing profile', () => {
    const session = createSession(undefined, {
        profileOrder: ['okhttp4', 'chrome100'],
        startProfile: 'chrome100',
    });
    assert.equal(session.profile, 'okhttp4');
});

test('failed proxy acquisition is retried with the same session identity', async () => {
    const ids = [];
    const proxy = {
        groups: ['RESIDENTIAL'],
        newUrl: async (id) => {
            ids.push(id);
            throw new Error('Temporary proxy failure');
        },
    };
    const session = createSession(proxy);
    await assert.rejects(session.fetch(source), /Temporary proxy failure/);
    await assert.rejects(session.fetch(source), /Temporary proxy failure/);
    assert.equal(ids.length, 2);
    assert.equal(ids[0], ids[1]);
    await session.close();
});

test('active schema, runtime defaults, and HTTP client stay consistent', () => {
    const actor = JSON.parse(readFileSync(new URL('./.actor/actor.json', import.meta.url)));
    const schema = JSON.parse(readFileSync(new URL(`./.actor/${actor.input}`, import.meta.url)));
    const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url)));
    const docker = readFileSync(new URL('./Dockerfile', import.meta.url), 'utf8');
    assert.equal(schema.properties.startUrl.prefill, schema.properties.startUrl.default);
    assert.equal(Object.values(schema.properties).filter((field) => 'prefill' in field).length, 1);
    assert.equal(schema.properties.collectDetails.default, false);
    assert.equal(schema.properties.results_wanted.default, 20);
    assert.equal(schema.properties.max_pages.default, 10);
    assert.equal(schema.properties.proxyConfiguration.default.useApifyProxy, true);
    assert.deepEqual(schema.properties.proxyConfiguration.default.apifyProxyGroups, ['RESIDENTIAL']);
    assert.ok(docker.includes('apify/actor-node:22'));
    assert.ok(docker.includes("import('impit')"));
    const impitVersion = pkg.dependencies.impit.replace(/^\^/, '').split('.').map(Number);
    const [impitMajor, impitMinor, impitPatch] = impitVersion;
    // 0.14.7 is the first release that accepts the ios18 profile.
    assert.ok(impitMajor > 0 || impitMinor > 14 || (impitMinor === 14 && impitPatch >= 7));
    assert.equal('patchright' in pkg.dependencies, false);
    assert.equal('playwright' in pkg.dependencies, false);
    const main = readFileSync(new URL('./src/main.js', import.meta.url), 'utf8');
    assert.ok(main.includes("import { Impit } from 'impit'"));
    assert.ok(main.includes('API_DISCOVERY.md'));
    assert.equal(/from ['"](patchright|playwright)['"]/.test(main), false);
    assert.equal('tough-cookie' in pkg.dependencies, false);
});

test('Docker production install receives a synchronized dependency lockfile', () => {
    const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url)));
    const lock = JSON.parse(readFileSync(new URL('./package-lock.json', import.meta.url)));
    const docker = readFileSync(new URL('./Dockerfile', import.meta.url), 'utf8');
    const ignored = readFileSync(new URL('./.dockerignore', import.meta.url), 'utf8')
        .split(/\r?\n/)
        .map((line) => line.trim());
    assert.ok(docker.includes('npm install --omit=dev'));
    assert.ok(docker.includes('COPY --chown=myuser:myuser package*.json ./'));
    assert.equal(ignored.includes('package-lock.json'), false);
    assert.deepEqual(lock.packages[''].dependencies, pkg.dependencies);
    assert.deepEqual(lock.packages[''].devDependencies, pkg.devDependencies);
    const wasmRuntime = lock.packages['node_modules/@napi-rs/wasm-runtime'];
    for (const dependency of Object.keys(wasmRuntime.dependencies)) {
        assert.ok(lock.packages[`node_modules/${dependency}`], `Missing cross-platform lock entry: ${dependency}`);
    }
});

const flightPage = (rows) => {
    const payload = rows.map(([id, body]) => `${id}:${JSON.stringify(body)}`).join('\n');
    return `<script>self.__next_f.push([1,${JSON.stringify(payload)}])</script>`;
};

const listingHtml = (flightRows) =>
    [
        script({
            '@type': 'ItemList',
            itemListElement: [
                {
                    '@type': 'ListItem',
                    item: {
                        ...product,
                        '@type': ['Product', 'Car'],
                    },
                },
            ],
        }),
        flightPage(flightRows),
    ].join('');

test('flight payload resolves shared references and keeps the richest card shape', () => {
    const html = flightPage([
        [
            '7e',
            [
                '$',
                '$L',
                null,
                {
                    cars: [
                        {
                            ad_id: 2130608,
                            km_driven: 100000,
                            complete_url: '/used-cars/nissan/sentra/2014/used-nissan-sentra-dubai-2130608',
                            transmission_type: 'Automatic',
                            engine_cc: 0,
                            seats: 0,
                            doors: '4',
                            cylinders: '4',
                            auto_company: '$7e:props:cars:1:auto_company',
                            gallery: '$8:gallery',
                        },
                        { auto_company: { name: 'Alba Cars', slug: 'alba-cars-3488' } },
                    ],
                },
            ],
        ],
        [
            '8',
            { gallery: ['https://ymimg1.b8cdn.com/resized/used_car/2026/12/1/2130608/pictures/1/listing_main_1.jpg'] },
        ],
    ]);

    const flights = parseFlightListings(html);
    const flight = flights.get(2130608);
    assert.equal(flight.auto_company.name, 'Alba Cars');
    assert.equal(flight.gallery.length, 1);
    assert.equal(flight.transmission_type, 'Automatic');
});

test('listing flight data adds dealer, seller, gallery, and listing metadata without detail visits', () => {
    const html = listingHtml([
        [
            '7e',
            [
                '$',
                '$L',
                null,
                {
                    cars: [
                        {
                            ad_id: 2130608,
                            km_driven: 100000,
                            complete_url: '/used-cars/nissan/sentra/2014/used-nissan-sentra-dubai-2130608',
                            price: 12000,
                            currency: 'AED',
                            year: 2014,
                            drive_type: 'Front Wheel Drive',
                            doors: '4',
                            seats: 5,
                            cylinders: '4',
                            engine_cc: '1600',
                            interior_color: 'Beige',
                            transmission_type: 'Automatic',
                            fuel_type: 'Petrol',
                            body_style: 'Sedan',
                            exterior_color: 'White',
                            regional_specs: 'GCC Specs',
                            version: { title: '1.6 S' },
                            seller_phone: '+971500000000',
                            whatsapp_number: '+971500000001',
                            subtitle: 'Single owner, full service history',
                            created_at: '10/14/26',
                            status: 'active',
                            pricing_hidden: false,
                            emi_price: 850,
                            show_emi_price: true,
                            pictures_count: 12,
                            is_certified: false,
                            is_featured: true,
                            auto_company: { name: 'Alba Cars', slug: 'alba-cars-3488' },
                            selected_badges: [{ badge: 'Low mileage' }, { badge: 'Financing Available' }],
                            video_url: 'https://ymimg1.b8cdn.com/uploads/video/used_car/2130608.mp4',
                            gallery: [
                                'https://ymimg1.b8cdn.com/resized/used_car/2026/12/1/2130608/pictures/1/listing_main_1.jpg',
                                'https://ymimg1.b8cdn.com/resized/used_car/2026/12/1/2130608/pictures/2/listing_main_2.jpg',
                            ],
                        },
                    ],
                },
            ],
        ],
    ]);

    const record = extractListingsFromJsonLd(html, source)[0];
    assert.equal(record.dealer_name, 'Alba Cars');
    assert.equal(record.seller_phone, '+971500000000');
    assert.equal(record.whatsapp_number, '+971500000001');
    assert.equal(record.trim, '1.6 S');
    assert.equal(record.interior_color, 'Beige');
    assert.equal(record.drive_type, 'Front-wheel drive');
    assert.equal(record.number_of_doors, 4);
    assert.equal(record.seating_capacity, 5);
    assert.equal(record.engine_displacement_cc, 1600);
    assert.equal(record.monthly_payment, 850);
    assert.equal(record.posted_date, '2026-10-14');
    assert.equal(record.photos_count, 12);
    assert.equal(record.financing_available, true);
    assert.equal(record.badges.includes('Low mileage'), true);
    assert.equal(record.video_url, 'https://ymimg1.b8cdn.com/uploads/video/used_car/2130608.mp4');
    assert.deepEqual(record.images, [
        'https://ymimg1.b8cdn.com/resized/used_car/2026/12/1/2130608/pictures/1/listing_main_1.jpg',
        'https://ymimg1.b8cdn.com/resized/used_car/2026/12/1/2130608/pictures/2/listing_main_2.jpg',
    ]);
});

test('detail flight data adds features, views, history, and area', () => {
    const flight = {
        complete_url: '/used-cars/nissan/sentra/2014/used-nissan-sentra-dubai-2130608',
        features: [{ name: 'Airbags' }, { name: 'Cruise Control' }],
        stats: { views: 46 },
        updated_at: '2026-12-07T10:03:38+00:00',
        warranty: false,
        service_history: false,
        accident_history: 0,
        interior_color: 'Beige',
        location: { city: { title: 'Dubai' }, area: { title: 'Dubai Land' } },
        seller: { name: 'Ali', phone: '+971500000000' },
        auto_company: { name: 'Alba Cars', slug: 'alba-cars-3488' },
        version: { title: '1.6 S' },
    };

    const merged = mergeDetailData({ listing_id: 2130608, url: product.url }, { product, images: [], flight });
    assert.deepEqual(merged.features, ['Airbags', 'Cruise Control']);
    assert.equal(merged.views, 46);
    assert.equal(merged.last_updated, '2026-12-07T10:03:38+00:00');
    assert.equal(merged.service_history, 'Not available');
    assert.equal(merged.accident_history, 'No accidents');
    assert.equal(merged.area, 'Dubai Land');
    assert.equal(merged.seller_name, 'Ali');
    assert.equal(merged.dealer_name, 'Alba Cars');
    assert.equal(merged.trim, '1.6 S');
    assert.equal(merged.warranty_available, undefined);
});

test('source dates convert from the published month/day/year format', () => {
    assert.equal(toIsoDate('10/14/26'), '2026-10-14');
    assert.equal(toIsoDate('12/03/26'), '2026-12-03');
    assert.equal(toIsoDate('2026-10-14'), undefined);
    assert.equal(toIsoDate(undefined), undefined);
});
