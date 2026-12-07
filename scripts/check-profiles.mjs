/* eslint-disable no-console */
import { Impit } from 'impit';

import { PRIORITY_PROFILES, PROFILE_POOL } from '../src/main.js';

const url = process.argv[2] || 'https://uae.yallamotor.com/used-cars';
const profiles = PROFILE_POOL;

const isChallenge = (body) => /<title[^>]*>\s*Just a moment|_cf_chl_opt|Enable JavaScript and cookies/i.test(body);

console.log(`Checking ${profiles.length} impit profiles against ${url}\n`);

for (const browser of profiles) {
    const started = Date.now();
    try {
        const client = new Impit({ browser, http3: false, timeout: 30_000, followRedirects: false });
        const response = await client.fetch(url);
        const body = await response.text();
        const ok = response.status === 200 && /"@type"\s*:\s*"ItemList"/.test(body) && !isChallenge(body);
        let marker = 'NO_LIST';
        if (ok) marker = 'OK';
        else if (isChallenge(body)) marker = 'CHALLENGE';
        console.log(
            `${browser.padEnd(14)} ${String(response.status).padEnd(4)} ${marker.padEnd(10)} ${String(
                PRIORITY_PROFILES.has(browser) ? 'priority' : 'fallback',
            ).padEnd(9)} ${body.length} bytes ${Date.now() - started} ms`,
        );
    } catch (error) {
        console.log(`${browser.padEnd(14)} ERR  ${String(error.message).split('\n')[0]}`);
    }
}
