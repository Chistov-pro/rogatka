// Opt-in repeat test. Install Playwright outside the repository before running.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright');

const origin = 'http://127.0.0.1:3019';
const id = '115158814';
const root = path.join(__dirname, '..');
const key = 'chistov.analytics-consent.v1';
const markers = ['qa-mail-marker', 'qa-phone-marker', 'qa-message-marker'];
const sdk = 'https://mc.yandex.ru/metrika/tag.js?id=' + id;
const allowed = url => url.href === sdk ||
  (url.origin === 'https://mc.yandex.ru' && url.pathname === '/watch/' + id);
const goals = ['product_view', 'request_offer', 'phone_click', 'telegram_click',
  'whatsapp_click', 'max_click', 'email_click'];

async function main() {
  assert.equal(process.argv[2], '--send-to-115158814');
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({serviceWorkers: 'block'});
    const rows = [];
    const violations = [];
    const preview = fs.readFileSync(path.join(root, 'analytics.js'), 'utf8')
      .replace('const counter = 114697939;', 'const counter = ' + id + ';')
      .replace('const productionEnabled = false;', 'const productionEnabled = true;')
      .replace(/const productionOrigin = location.protocol[\s\S]*?location.port === '';/,
        "const productionOrigin = location.origin === '" + origin + "';")
      .replace(/const loopback = .*?;/, 'const loopback = false;');
    assert.ok(!preview.includes('114697939'));
    await context.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin === origin) {
        if (url.pathname === '/analytics.js') {
          return route.fulfill({contentType: 'application/javascript', body: preview});
        }
        const file = path.resolve(root, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
        if (file.startsWith(root + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
          return route.fulfill({path: file});
        }
        return route.abort();
      }
      const payload = decodeSafe(request.url() + '\n' + (request.postData() || '') +
        '\n' + JSON.stringify(await request.allHeaders()));
      const leaked = markers.filter(marker => payload.includes(marker));
      const endpoint = url.pathname === '/watch/' + id || url.href === sdk ? url.pathname :
        url.pathname.split('/').slice(0, 2).join('/').replace(/[^a-z/-]/gi, '_');
      const row = {host: url.hostname, endpoint, method: request.method(),
        queryKeys: [...url.searchParams.keys()].filter(k => /^[a-z0-9_-]{1,32}$/i.test(k)),
        goals: goals.filter(goal => payload.includes(goal)), leakedMarkers: leaked.length};
      rows.push(row);
      if (leaked.length && allowed(url)) violations.push(row);
      if (!allowed(url) || leaked.length) {
        row.result = 'blocked';
        return route.abort();
      }
      try {
        const response = await route.fetch({maxRedirects: 0});
        row.result = response.status();
        if (response.status() >= 300 && response.status() < 400) {
          try { row.redirectHost = new URL(response.headers().location, url).hostname; } catch {}
          return route.abort();
        }
        await route.fulfill({response});
      } catch {
        row.result = 'network-error';
        await route.abort();
      }
    });
    const page = await context.newPage();
    await page.goto(origin + '/#hero', {waitUntil: 'domcontentloaded'});
    const metrika = () => rows.filter(r => r.host === 'mc.yandex.ru');
    assert.equal(metrika().length, 0);
    await page.locator('[data-consent="rejected"]').click();
    assert.equal(metrika().length, 0);
    await page.locator('#analytics-settings').click();
    try {
      await Promise.all([
        page.waitForResponse(r => r.url().startsWith('https://mc.yandex.ru/watch/' + id + '?') &&
          r.ok(), {timeout: 20000}),
        page.locator('[data-consent="accepted"]').click()
      ]);
      for (const card of await page.locator('.price-card').all()) {
        await card.evaluate(el => el.scrollIntoView({block: 'center', behavior: 'instant'}));
        await page.waitForTimeout(300);
      }
      await page.locator('[data-buy]').first().click();
      for (const [prefix, synthetic] of [
        ['tel:', 'tel:qa-phone-marker'], ['mailto:', 'mailto:qa-mail-marker@example.invalid?body=qa-message-marker'],
        ['https://t.me/', 'https://t.me/qa-message-marker'], ['https://wa.me/', 'https://wa.me/qa-phone-marker'],
        ['https://max.ru/', 'https://max.ru/qa-message-marker']
      ]) {
        await page.locator('a[href^="' + prefix + '"]').first().evaluate((el, href) => {
          el.href = href;
          el.addEventListener('click', event => event.preventDefault(), {once: true});
          el.click();
        }, synthetic);
      }
      await page.keyboard.press('Escape');
      await page.waitForTimeout(3500);
      const missing = goals.filter(goal => !rows.some(row => row.goals.includes(goal) &&
        Number.isInteger(row.result) && row.result >= 200 && row.result < 300));
      const before = metrika().length;
      await page.locator('#analytics-settings').click();
      await page.locator('[data-consent="rejected"]').click();
      await page.waitForFunction(k => localStorage.getItem(k) === 'rejected' &&
        !document.querySelector('script[src*="mc.yandex.ru"]'), key);
      await page.waitForTimeout(3000);
      assert.equal(metrika().length, before, 'Metrika network attempts after withdrawal');
      assert.deepEqual(violations, [], 'Synthetic marker would have leaked');
      assert.deepEqual(missing, [], 'Goals without confirmed 2xx network evidence');
    } finally {
      console.log(JSON.stringify(rows, null, 2));
    }
  } finally { await browser.close(); }
}

function decodeSafe(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
