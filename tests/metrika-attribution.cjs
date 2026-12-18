// Browser attribution gate check. The real SDK requires an explicit test-counter flag.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {chromium} = require('playwright');
const {allowed, decodeSafe} = require('./metrika-live.cjs');

const origin = 'http://127.0.0.1:3019';
const sdk = 'https://mc.yandex.ru/metrika/tag.js?id=115158814';
const key = 'chistov.analytics-consent.v1';
const source = fs.readFileSync(require.resolve('../analytics.js'), 'utf8')
  .replace('const counter = 114697939;', 'const counter = 115158814;')
  .replace('const productionEnabled = false;', 'const productionEnabled = true;')
  .replace('const approvedCampaigns = [];', 'const approvedCampaigns = [["yandex", "cpc", "synthetic"]];')
  .replace(/const productionOrigin = location.protocol[\s\S]*?location.port === '';/,
    "const productionOrigin = location.origin === '" + origin + "';")
  .replace(/const loopback = .*?;/, 'const loopback = false;');
const html = `<!doctype html><meta charset="utf-8">
<button id="analytics-settings" hidden>Settings</button>
<aside id="analytics-consent" hidden><button data-consent="accepted">Accept</button>
<button data-consent="rejected">Reject</button></aside>
<script src="/analytics.js" defer></script>`;
const cases = [
  {name: 'direct', path: '/', init: true},
  {name: 'internal', path: '/#prices', referer: origin + '/privacy.html', init: true},
  {name: 'utm', path: '/?utm_source=yandex&utm_medium=cpc&utm_campaign=synthetic', init: true,
    allowedQuery: '?utm_source=yandex&utm_medium=cpc&utm_campaign=synthetic'},
  {name: 'utm-extra-field', path: '/?utm_source=yandex&utm_medium=cpc&utm_campaign=synthetic&utm_content=qa-private-marker'},
  {name: 'yclid', path: '/?yclid=1234567890'},
  {name: 'organic-yandex', path: '/', referer: 'https://yandex.ru/', init: true},
  {name: 'organic-google', path: '/', referer: 'https://www.google.com/', init: true}
];

async function main() {
  assert.ok(!source.includes('114697939'));
  const flag = process.argv[2];
  assert.ok(flag === undefined || flag === '--send-to-115158814', 'Use no arguments or --send-to-115158814');
  const live = flag === '--send-to-115158814';
  const browser = await chromium.launch({executablePath: process.env.METRIKA_CHROMIUM_PATH || undefined});
  const startedAt = new Date().toISOString();
  const results = [];
  try {
    for (const fixture of cases) {
      const context = await browser.newContext({serviceWorkers: 'block', offline: !live});
      try {
        let sdkAttempts = 0;
        let providerAttempts = 0;
        let unexpectedMarker = false;
        const hits = [];
        const calls = [];
        const expectedUrl = origin + '/' + (fixture.allowedQuery || '');
        const expectedReferrer = fixture.referer?.startsWith('https://') ? fixture.referer : '';
        await context.exposeFunction('captureInit', (...args) => calls.push(args));
        await context.route('**/*', async route => {
          const request = route.request();
          const url = new URL(request.url());
          if (/(?:^|\.)(?:yandex\.(?:ru|com)|yastatic\.net)$/.test(url.hostname)) providerAttempts++;
          if (url.origin === origin) {
            if (url.pathname === '/analytics.js') return route.fulfill({
              contentType: 'application/javascript', body: source});
            if (url.pathname === '/') return route.fulfill({contentType: 'text/html', body: html});
            return route.abort();
          }
          const body = request.postData() || '';
          const watch = url.pathname === '/watch/115158814';
          if (!allowed(url, request.method(), body) || (url.href !== sdk && !watch)) return route.abort();
          if (decodeSafe(url.href + '\n' + body + '\n' +
            JSON.stringify(await request.allHeaders())).includes('qa-private-marker')) {
            unexpectedMarker = true;
            return route.abort();
          }
          if (url.href === sdk) sdkAttempts++;
          if (!live) {
            if (url.href === sdk) return route.fulfill({contentType: 'application/javascript',
              body: "window.ym = (...args) => window.captureInit(...args);"});
            return route.abort();
          }
          try {
            const response = await route.fetch({maxRedirects: 0, timeout: 15000});
            if (watch) {
              const fields = new URLSearchParams(body);
              const pages = [...url.searchParams.getAll('page-url'), ...fields.getAll('page-url')];
              const refs = [...url.searchParams.getAll('page-ref'), ...fields.getAll('page-ref')];
              hits.push({status: response.status(), expectedFields: pages.length === 1 &&
                pages[0] === expectedUrl && refs.length <= 1 && (refs[0] || '') === expectedReferrer});
            }
            if (response.status() >= 300 && response.status() < 400) return route.abort();
            return route.fulfill({response});
          } catch {
            return route.abort();
          }
        });
        const page = await context.newPage();
        await page.goto(origin + fixture.path, {waitUntil: 'domcontentloaded', referer: fixture.referer});
        assert.equal(await page.evaluate(() => document.referrer), fixture.referer || '', fixture.name);
        assert.equal(providerAttempts, 0, fixture.name);
        await page.locator('[data-consent="accepted"]').click();
        assert.equal(await page.evaluate(k => localStorage.getItem(k), key), 'accepted');
        if (fixture.init) {
          await page.waitForFunction(() => !!document.querySelector('script[src*="mc.yandex.ru"]'));
          await page.waitForLoadState('networkidle');
          assert.equal(sdkAttempts, 1, fixture.name);
          if (live) {
            const deadline = Date.now() + 5000;
            while (!hits.some(hit => hit.status >= 200 && hit.status < 300) && Date.now() < deadline) {
              await page.waitForTimeout(100);
            }
            const ok = hits.filter(hit => hit.status >= 200 && hit.status < 300);
            assert.ok(ok.length > 0 && ok.every(hit => hit.expectedFields), fixture.name + ': missing expected hit');
          } else {
            assert.equal(calls.length, 1, fixture.name);
            assert.equal(calls[0][0], 115158814);
            assert.equal(calls[0][1], 'init');
            assert.equal(calls[0][2].url, expectedUrl);
            assert.equal(calls[0][2].referrer, expectedReferrer);
          }
        } else {
          await page.waitForLoadState('networkidle');
          assert.equal(providerAttempts, 0, fixture.name);
          assert.equal(calls.length, 0, fixture.name);
        }
        let afterWithdrawalAttempts = null;
        if (fixture.init) {
          await page.locator('#analytics-settings').click();
          const beforeWithdrawal = providerAttempts;
          await Promise.all([
            page.waitForNavigation({waitUntil: 'domcontentloaded', timeout: 10000}),
            page.locator('[data-consent="rejected"]').evaluate(button => button.click())
          ]);
          await page.waitForLoadState('networkidle');
          afterWithdrawalAttempts = providerAttempts - beforeWithdrawal;
          assert.equal(afterWithdrawalAttempts, 0, fixture.name);
          assert.equal(await page.evaluate(k => localStorage.getItem(k), key), 'rejected');
          assert.equal(await page.locator('script[src*="mc.yandex.ru"]').count(), 0, fixture.name);
        }
        assert.equal(unexpectedMarker, false, fixture.name);
        results.push(live ? {case: fixture.name, sdkAttempts, hits, afterWithdrawalAttempts} :
          {case: fixture.name, sdkStubAttempts: sdkAttempts, afterWithdrawalAttempts});
      } finally { await context.close(); }
    }
    console.log(JSON.stringify({mode: live ? 'real-sdk' : 'offline-stub', profile: 'review-candidate',
      startedAt, results}, null, 2));
  } finally { await browser.close(); }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
