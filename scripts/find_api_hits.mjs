import fs from 'node:fs';
import https from 'node:https';

const inputPath = 'urlscan_js_urls.txt';
const outputPath = 'js_api_hits.json';

const urls = fs
    .readFileSync(inputPath, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((url) => url.endsWith('.js'));

const patterns = [
    /\/api\/v\d+\/[a-z0-9_\/-]+/gi,
    /https?:\/\/[^"'\s]*api[^"'\s]*/gi,
    /used-cars[^"'\s]*/gi,
    /_rsc=[a-z0-9]+/gi,
];

function fetchText(url) {
    return new Promise((resolve) => {
        https.get(url, (res) => {
            let body = '';
            res.on('data', (chunk) => {
                body += chunk;
            });
            res.on('end', () => {
                resolve({ url, statusCode: res.statusCode || 0, body });
            });
        }).on('error', () => {
            resolve({ url, statusCode: 0, body: '' });
        });
    });
}

const findings = [];
for (const url of urls) {
    const response = await fetchText(url);
    if (response.statusCode !== 200 || !response.body) continue;

    const hits = new Set();
    for (const pattern of patterns) {
        const matches = response.body.match(pattern) || [];
        for (const match of matches) {
            if (match.length >= 6) hits.add(match);
        }
    }

    if (hits.size) {
        findings.push({
            url,
            hits: [...hits].slice(0, 80),
        });
    }
}

fs.writeFileSync(outputPath, JSON.stringify(findings, null, 2));
console.log(`filesWithHits=${findings.length}`);
