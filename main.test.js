import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import * as cheerio from 'cheerio';

import {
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
    assert.equal(pkg.dependencies.impit, '^0.14.7');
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

test('detail enrichment accepts Product structured data without requiring Car', async () => {
    const record = { listing_id: 2130608, url: product.url, title: 'Listing title' };
    const body = script({ ...product, '@type': 'Product', name: 'Detail title' });
    const session = { fetch: async () => ({ res: { status: 200, headers: {} }, body }) };
    const result = await enrichRecordsWithDetails([record], session);
    assert.equal(result.enriched, 1);
    assert.equal(result.failed, 0);
    assert.equal(result.records[0].title, 'Detail title');
});

test('detail enrichment keeps a usable gallery when structured car data is absent', async () => {
    const url = 'https://ymimg1.b8cdn.com/resized/used_car/2026/6/8/2115949/pictures/1/listing_main_x.jpg';
    const record = { listing_id: 2115949, url: product.url, title: 'Listing title' };
    const body = `<img src="${url}">`;
    const session = { fetch: async () => ({ res: { status: 200, headers: {} }, body }) };
    const result = await enrichRecordsWithDetails([record], session);
    assert.equal(result.enriched, 1);
    assert.equal(result.failed, 0);
    assert.equal(result.records[0].title, 'Listing title');
    assert.deepEqual(result.records[0].images, [url]);
});

for (const [input, wanted, pages] of [
    [{}, 20, 1],
    [{ startUrl: 'https://ksa.yallamotor.com/used-cars?price_max=50000', results_wanted: 2 }, 2, 1],
    [{ results_wanted: 100, max_pages: 5 }, 100, 5],
]) {
    test(`YallaMotor saves ${wanted} unique listings across ${pages} page(s)`, async () => {
        const raw = readFileSync(new URL('./src/main.js', import.meta.url), 'utf8');
        const program = raw.slice(0, raw.indexOf('\nexport {')).replace(/^import .*;\r?\n/gm, '');
        const requests = [];
        const records = [];
        await vm.runInNewContext(`(async () => { ${program}; await main(); })()`, {
            Actor: { getInput: async () => input, isAtHome: () => false, getValue: async () => null, setValue: async () => {} },
            Dataset: { pushData: async (items) => records.push(...items) },
            Impit: class {
                async fetch(url) {
                    const request = new URL(url);
                    requests.push(request);
                    const page = Number(request.searchParams.get('page'));
                    const ids = Array.from({ length: 25 }, (_, index) => 2100000 + ((page - 1) * 24) + index);
                    const body = script({
                        '@type': 'ItemList',
                        itemListElement: ids.map((id) => ({
                            item: { ...product, url: `${request.origin}/used-cars/nissan/fixture-${id}`, name: `Car ${id}` },
                        })),
                    });
                    return { status: 200, headers: new Headers(), text: async () => body };
                }
            },
            log: { info() {}, warning() {} },
            randomUUID,
            cheerio,
            URL,
            Headers,
        });
        assert.equal(records.length, wanted);
        assert.equal(new Set(records.map((record) => record.listing_id)).size, wanted);
        assert.equal(requests.length, pages);
        assert.deepEqual(requests.map((request) => Number(request.searchParams.get('page'))), Array.from({ length: pages }, (_, i) => i + 1));
        if (input.startUrl) {
            assert.ok(requests.every((request) => request.hostname === 'ksa.yallamotor.com'));
            assert.ok(requests.every((request) => request.searchParams.get('price_max') === '50000'));
        }
    });
}
