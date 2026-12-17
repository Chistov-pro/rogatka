// Browser-only attribution gate check. All responses are fulfilled locally or aborted.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {chromium} = require('playwright');

const origin = 'http://127.0.0.1:3019';
const sdk = 'https://mc.yandex.ru/metrika/tag.js?id=115158814';
const key = 'chistov.analytics-consent.v1';
const source = fs.readFileSync(require.resolve('../analytics.js'), 'utf8')
  .replace('const counter = 114697939;', 'const counter = 115158814;')
  .replace('const productionEnabled = false;', 'const productionEnabled = true;')
  .replace(/const productionOrigin = location.protocol[\s\S]*?location.port === '';/,
    "const productionOrigin = location.origin === '" + origin + "';")
  .replace(/const loopback = .*?;/, 'const loopback = false;');
const html = `<!doctype html><meta charset="utf-8">
<button id="analytics-settings" hidden>Settings</button>
<aside id="analytics-consent" hidden><button data-consent="accepted">Accept</button></aside>
<script src="/analytics.js" defer></script>`;
const cases = [
  {name: 'direct', path: '/', init: true},
  {name: 'internal', path: '/#prices', referer: origin + '/privacy.html', init: true},
  {name: 'utm', path: '/?utm_source=yandex&utm_medium=cpc&utm_campaign=synthetic'},
  {name: 'utm-extra-field', path: '/?utm_campaign=synthetic&utm_content=qa-private-marker'},
  {name: 'yclid', path: '/?yclid=1234567890'},
  {name: 'organic-yandex', path: '/', referer: 'https://yandex.ru/search/?text=qa-private-marker'},
  {name: 'organic-google', path: '/', referer: 'https://www.google.com/'}
];

async function main() {
  assert.ok(!source.includes('114697939'));
  const browser = await chromium.launch({executablePath: process.env.METRIKA_CHROMIUM_PATH || undefined});
  const results = [];
  try {
    for (const fixture of cases) {
      const context = await browser.newContext({serviceWorkers: 'block', offline: true});
      try {
        let sdkAttempts = 0;
        const calls = [];
        await context.exposeFunction('captureInit', (...args) => calls.push(args));
        await context.route('**/*', route => {
          const url = new URL(route.request().url());
          if (url.href === sdk) {
            sdkAttempts++;
            return route.fulfill({contentType: 'application/javascript',
              body: "window.ym = (...args) => window.captureInit(...args);"});
          }
          if (url.origin !== origin) return route.abort();
          if (url.pathname === '/analytics.js') return route.fulfill({
            contentType: 'application/javascript', body: source});
          if (url.pathname === '/') return route.fulfill({contentType: 'text/html', body: html});
          return route.abort();
        });
        const page = await context.newPage();
        await page.goto(origin + fixture.path, {waitUntil: 'domcontentloaded', referer: fixture.referer});
        assert.equal(await page.evaluate(() => document.referrer), fixture.referer || '', fixture.name);
        assert.equal(sdkAttempts, 0, fixture.name);
        await page.locator('[data-consent="accepted"]').click();
        assert.equal(await page.evaluate(k => localStorage.getItem(k), key), 'accepted');
        if (fixture.init) {
          await page.waitForFunction(() => !!document.querySelector('script[src*="mc.yandex.ru"]'));
          await page.waitForLoadState('networkidle');
          assert.equal(sdkAttempts, 1, fixture.name);
          assert.equal(calls.length, 1, fixture.name);
          assert.equal(calls[0][0], 115158814);
          assert.equal(calls[0][1], 'init');
          assert.equal(calls[0][2].url, origin + '/');
          assert.equal(calls[0][2].referrer, '');
        } else {
          await page.waitForLoadState('networkidle');
          assert.equal(sdkAttempts, 0, fixture.name);
          assert.equal(calls.length, 0, fixture.name);
        }
        results.push({case: fixture.name, sdkStubAttempts: sdkAttempts});
      } finally { await context.close(); }
    }
    console.log(JSON.stringify({mode: 'offline-stub', results}, null, 2));
  } finally { await browser.close(); }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
