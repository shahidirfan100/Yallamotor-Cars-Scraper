import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
    buildPageUrl,
    createSession,
    extractListingsFromJsonLd,
    fetchWithRecovery,
    isChallenge,
    normalizeStartUrl,
    positiveInteger,
    retryDelay,
} from './src/main.js';

const response = (status, body = '', retryAfter = null) => ({
    res: { status, headers: new Headers(retryAfter ? { 'retry-after': retryAfter } : {}) },
    body,
});
const source = 'https://uae.yallamotor.com/used-cars?page=1';
const product = {
    '@type': ['Product', 'Car'],
    name: 'Used Nissan Sentra 2014',
    url: 'https://uae.yallamotor.com/used-cars/nissan/sentra/2014/used-nissan-sentra-dubai-2130608',
    brand: { name: 'nissan' },
    model: 'sentra',
    vehicleModelDate: '2014',
    mileageFromOdometer: { value: 100000 },
    offers: { price: 12000, availableAtOrFrom: { address: { addressLocality: 'Dubai' } } },
};
const script = (data) => `<script type="application/ld+json">${JSON.stringify(data)}</script>`;

test('URL normalization preserves user filters and drops only cosmetic RSC/hash', () => {
    const normalized = normalizeStartUrl(' https://uae.yallamotor.com/used-cars?price_max=50000&sort=recent&_rsc=old#results ');
    const url = new URL(buildPageUrl(normalized, 2));
    assert.equal(url.searchParams.get('price_max'), '50000');
    assert.equal(url.searchParams.get('sort'), 'recent');
    assert.equal(url.searchParams.get('page'), '2');
    assert.equal(url.searchParams.has('_rsc'), false);
    assert.equal(url.hash, '');
    assert.equal(new URL(normalizeStartUrl('https://egypt.yallamotor.com/used-cars')).hostname, 'egypt.yallamotor.com');
});

test('invalid supplied URLs fail instead of silently using the default search', () => {
    for (const url of ['', 'not-a-url', 'https://example.com/used-cars', 'https://uae.yallamotor.com/news', 'ftp://uae.yallamotor.com/used-cars']) {
        assert.throws(() => normalizeStartUrl(url));
    }
});

test('limits must be positive integers', () => {
    assert.equal(positiveInteger(25, 'results_wanted'), 25);
    for (const value of [0, -1, 1.5, '20', null, Infinity]) {
        assert.throws(() => positiveInteger(value, 'results_wanted'));
    }
});

test('challenge detection does not classify short legitimate pages as blocked', () => {
    assert.equal(isChallenge(script({ '@type': 'ItemList', itemListElement: [] })), false);
    assert.equal(isChallenge('<title>Just a moment...</title>'), true);
    assert.equal(isChallenge('window._cf_chl_opt = {}'), true);
});

test('nested JSON-LD mapping retains fields and deduplicates listing IDs', () => {
    const items = extractListingsFromJsonLd(script({ '@type': 'ItemList', itemListElement: [{ item: product }, { item: product }] }), source);
    assert.equal(items.length, 1);
    assert.equal(items[0].listing_id, 2130608);
    assert.equal(items[0].price_aed, 12000);
    assert.equal(items[0].mileage_km, 100000);
    assert.equal(items[0].make, 'nissan');
    assert.equal(items[0].city, 'Dubai');
    assert.equal(items[0].source_page, source);
    assert.equal('image_url' in items[0], false);
    assert.equal('images' in items[0], false);
});

test('legacy JSON-LD listing and standalone product remain supported', () => {
    const html = script({ '@type': 'ItemList', itemListElement: [{ url: product.url }] }) + script(product);
    assert.equal(extractListingsFromJsonLd(html, source)[0].price_aed, 12000);
    assert.deepEqual(extractListingsFromJsonLd(script({ '@type': 'ItemList', itemListElement: [] }), source), []);
});

test('listing images are collected from listing JSON-LD without detail visits', () => {
    const base = 'https://ymimg1.b8cdn.com/resized/used_car/2026/6/8/2115949/pictures';
    const withImages = {
        ...product,
        image: [`${base}/1/thumb_x.jpg`, `${base}/2/listing_main_x.jpg`],
    };
    const items = extractListingsFromJsonLd(script({ '@type': 'ItemList', itemListElement: [{ item: withImages }] }), source);
    assert.equal(items[0].image_url, `${base}/2/listing_main_x.jpg`);
    assert.deepEqual(items[0].images, [`${base}/2/listing_main_x.jpg`, `${base}/1/thumb_x.jpg`]);
});

test('listing card extras are merged from the listing page DOM', () => {
    const card = `
        <div data-ad-id="2130608">
            <span role="status">Featured</span>
            <button aria-label="Deal Rating: Fair Deal"></button>
            <span aria-label="15 images available"></span>
            <dl><dt>Regional specs</dt><dd>GCC Specs</dd></dl>
            <p class="line-clamp-2">Two owners, accident free.</p>
        </div>`;
    const html = `${card}${script({ '@type': 'ItemList', itemListElement: [{ item: product }] })}`;
    const item = extractListingsFromJsonLd(html, source)[0];
    assert.equal(item.featured, true);
    assert.equal(item.price_rating, 'Fair Deal');
    assert.equal(item.photos_count, 15);
    assert.equal(item.regional_specs, 'GCC Specs');
    assert.equal(item.seller_description, 'Two owners, accident free.');
});

test('permanent HTTP errors are not repeatedly fetched', async () => {
    for (const status of [400, 401, 404]) {
        let calls = 0;
        const session = { fetch: async () => { calls++; return response(status); } };
        await assert.rejects(fetchWithRecovery({ url: source, session, context: 'page 1' }), new RegExp(`HTTP ${status}`));
        assert.equal(calls, 1);
    }
});

test('a blocked request rotates browser profiles across the retry budget', async () => {
    let calls = 0;
    let rotations = 0;
    const session = {
        fetch: async () => { calls++; return response(403); },
        rotate: async () => { rotations++; },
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
            return calls === 1 ? response(200, '<title>Just a moment...</title>') : response(200, 'valid', null);
        },
        rotate: async () => { rotations++; },
    };
    const result = await fetchWithRecovery({ url: source, session, context: 'page 1', attempts: 3 });
    assert.equal(result.body, 'valid');
    assert.equal(calls, 2);
    assert.equal(rotations, 1);
});

test('temporary failures retry within the requested budget', async () => {
    let calls = 0;
    const session = { fetch: async () => response(++calls === 1 ? 503 : 200, 'valid', '0.001') };
    const result = await fetchWithRecovery({ url: source, session, context: 'page 1', attempts: 2 });
    assert.equal(result.body, 'valid');
    assert.equal(calls, 2);
    await assert.rejects(fetchWithRecovery({ url: source, session: { fetch: async () => response(429) }, context: 'page 1', attempts: 1 }), /HTTP 429/);
});

test('a transient client-construction failure retries without reacquiring a proxy session', async () => {
    let constructions = 0;
    let proxyCalls = 0;
    const client = {
        fetch: async () => ({ status: 200, headers: new Headers(), text: async () => 'valid page' }),
    };
    const clientFactory = () => {
        constructions++;
        if (constructions === 1) throw new Error('Temporary client failure');
        return client;
    };
    const proxy = { groups: ['RESIDENTIAL'], newUrl: async () => { proxyCalls++; return undefined; } };
    const session = createSession(proxy, clientFactory);
    await assert.rejects(session.fetch(source), /Temporary client failure/);
    assert.equal((await session.fetch(source)).res.status, 200);
    assert.equal(constructions, 2);
    assert.equal(proxyCalls, 1);
    await session.close();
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

test('Retry-After supports seconds and dates with a capped delay', () => {
    assert.equal(retryDelay('2', 1), 2000);
    assert.equal(retryDelay('300', 1), 10000);
    const now = Date.UTC(2026, 8, 30, 10, 0, 0);
    assert.equal(retryDelay(new Date(now + 3000).toUTCString(), 1, now), 3000);
});

test('active schema defaults and HTTP client stay consistent', () => {
    const actor = JSON.parse(readFileSync(new URL('./.actor/actor.json', import.meta.url)));
    const schema = JSON.parse(readFileSync(new URL(`./.actor/${actor.input}`, import.meta.url)));
    const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url)));
    const docker = readFileSync(new URL('./Dockerfile', import.meta.url), 'utf8');
    assert.equal(schema.properties.startUrl.prefill, schema.properties.startUrl.default);
    assert.equal(Object.values(schema.properties).filter((field) => 'prefill' in field).length, 1);
    assert.equal(schema.properties.results_wanted.default, 20);
    assert.equal(schema.properties.max_pages.default, 10);
    assert.equal(schema.properties.proxyConfiguration.default.useApifyProxy, true);
    assert.deepEqual(schema.properties.proxyConfiguration.default.apifyProxyGroups, ['RESIDENTIAL']);
    assert.ok(docker.includes('apify/actor-node:22'));
    assert.equal(pkg.dependencies.impit, '^0.14.5');
    assert.equal('patchright' in pkg.dependencies, false);
    assert.equal('playwright' in pkg.dependencies, false);
    const main = readFileSync(new URL('./src/main.js', import.meta.url), 'utf8');
    assert.ok(main.includes("import { Impit } from 'impit'"));
    assert.equal(/from ['"](patchright|playwright)['"]/.test(main), false);
    assert.equal('tough-cookie' in pkg.dependencies, false);
});

test('Docker npm ci receives a synchronized dependency lockfile', () => {
    const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url)));
    const lock = JSON.parse(readFileSync(new URL('./package-lock.json', import.meta.url)));
    const docker = readFileSync(new URL('./Dockerfile', import.meta.url), 'utf8');
    const ignored = readFileSync(new URL('./.dockerignore', import.meta.url), 'utf8')
        .split(/\r?\n/).map((line) => line.trim());
    assert.ok(docker.includes('npm ci --omit=dev'));
    assert.ok(docker.includes('COPY --chown=myuser:myuser package*.json ./'));
    assert.equal(ignored.includes('package-lock.json'), false);
    assert.deepEqual(lock.packages[''].dependencies, pkg.dependencies);
    assert.deepEqual(lock.packages[''].devDependencies, pkg.devDependencies);
    const wasmRuntime = lock.packages['node_modules/@napi-rs/wasm-runtime'];
    for (const dependency of Object.keys(wasmRuntime.dependencies)) {
        assert.ok(lock.packages[`node_modules/${dependency}`], `Missing cross-platform lock entry: ${dependency}`);
    }
});
