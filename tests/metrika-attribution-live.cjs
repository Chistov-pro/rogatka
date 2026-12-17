// Standalone experiment, not loaded by the catalogue.
const assert = require('node:assert/strict');
const {chromium} = require('playwright');
const {allowed, decodeSafe, routeShape} = require('./metrika-live.cjs');

const origin = 'http://127.0.0.1:3019';
const id = 115158814;
const sdk = 'https://mc.yandex.ru/metrika/tag.js?id=' + id;
const campaign = {utm_source: 'yandex', utm_medium: 'cpc', utm_campaign: 'qa_metrika_115158814'};
const clickId = '900000000000000001'; // Synthetic; cannot validate a real Direct click.
const marker = 'qa-reject-this-user-field';
const cases = [
  {name: 'direct', pathname: '/qa-direct'},
  {name: 'utm', pathname: '/qa-utm', query: {...campaign, note: marker}, keep: campaign},
  {name: 'yclid', pathname: '/qa-yclid', query: {yclid: clickId, note: marker}, keep: {yclid: clickId}},
  {name: 'organic-yandex', pathname: '/qa-organic-yandex', referrer: 'https://yandex.ru/'},
  {name: 'organic-google', pathname: '/qa-organic-google', referrer: 'https://www.google.com/'}
];

function probeHtml(cleanUrl, referrer) {
  const config = JSON.stringify({url: cleanUrl.href, referrer: referrer || '',
    clickmap: false, trackLinks: false, accurateTrackBounce: false, webvisor: false, ecommerce: false});
  return `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer">
<button id="accept">Accept synthetic analytics</button>
<script>
document.querySelector('#accept').addEventListener('click', () => {
  history.replaceState(null, '', ${JSON.stringify(cleanUrl.pathname + cleanUrl.search)});
  window.ym = function () { (window.ym.a = window.ym.a || []).push(arguments); };
  window.ym.l = Date.now();
  const script = document.createElement('script');
  script.src = ${JSON.stringify(sdk)};
  script.async = true;
  script.referrerPolicy = 'no-referrer';
  script.onload = () => window.ym(${id}, 'init', ${config});
  document.head.append(script);
}, {once: true});
</script>`;
}

async function runCase(browser, fixture, live) {
  const startedAt = new Date().toISOString();
  const context = await browser.newContext({serviceWorkers: 'block', offline: !live});
  const rows = [];
  try {
    const landing = new URL(fixture.pathname, origin);
    for (const [key, value] of Object.entries(fixture.query || {})) landing.searchParams.set(key, value);
    const clean = new URL(fixture.pathname, origin);
    for (const [key, value] of Object.entries(fixture.keep || {})) {
      if (landing.searchParams.getAll(key).length === 1 && landing.searchParams.get(key) === value) {
        clean.searchParams.set(key, value);
      }
    }
    await context.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.href === landing.href && request.isNavigationRequest()) {
        return route.fulfill({contentType: 'text/html', body: probeHtml(clean, fixture.referrer)});
      }
      const body = request.postData() || '';
      const payload = decodeSafe(request.url() + '\n' + body);
      const full = payload + '\n' + decodeSafe(JSON.stringify(await request.allHeaders()));
      const row = {host: url.hostname, path: routeShape(url), method: request.method(),
        forbiddenMarker: full.includes(marker), pagePath: payload.includes(fixture.pathname),
        utmFields: Object.keys(campaign).filter(key => payload.includes(key + '=' + campaign[key])),
        syntheticYclid: payload.includes('yclid=' + clickId),
        searchReferrer: !!fixture.referrer && payload.includes(fixture.referrer)};
      rows.push(row);
      // This experiment only sends a visit, using the existing SDK and base watch routes.
      if (row.forbiddenMarker || !allowed(url, request.method(), body) ||
          (url.href !== sdk && url.pathname !== '/watch/' + id)) {
        row.result = 'blocked';
        return route.abort();
      }
      if (!live) {
        row.result = 'stub';
        if (url.href === sdk) return route.fulfill({contentType: 'application/javascript',
          body: `window.ym = (_, action, cfg) => {
            if (action === 'init') {
              const params = new URLSearchParams({'page-url': cfg.url, 'page-ref': cfg.referrer});
              new Image().src = 'https://mc.yandex.ru/watch/115158814?' + params;
            }
          };`});
        return route.fulfill({status: 204});
      }
      try {
        const response = await route.fetch({maxRedirects: 0, timeout: 15000});
        row.result = response.status();
        if (row.result >= 300 && row.result < 400) return route.abort();
        return route.fulfill({response});
      } catch {
        row.result = 'network-error';
        return route.abort();
      }
    });
    const page = await context.newPage();
    await page.goto(landing.href, {referer: fixture.referrer});
    const beforeConsent = rows.length;
    await page.locator('#accept').click();
    await page.waitForLoadState('networkidle', {timeout: 20000}).catch(() => {});
    await page.waitForTimeout(1000);
    const hits = rows.filter(row => row.path === '/watch/' + id &&
      (live ? row.result >= 200 && row.result < 300 : row.result === 'stub'));
    const wireEvidence = hits.some(row => row.pagePath &&
      (fixture.name !== 'utm' || row.utmFields.length === 3) &&
      (fixture.name !== 'yclid' || row.syntheticYclid) &&
      (!fixture.referrer || row.searchReferrer));
    const passed = beforeConsent === 0 && wireEvidence && !rows.some(row => row.forbiddenMarker);
    return {case: fixture.name, startedAt, localPath: fixture.pathname,
      beforeConsent, wireEvidence, passed, rows};
  } finally { await context.close(); }
}

async function main() {
  const mode = process.argv[2];
  assert.ok(['--offline', '--send-to-115158814'].includes(mode), 'Choose --offline or --send-to-115158814');
  const live = mode === '--send-to-115158814';
  const browser = await chromium.launch({executablePath: process.env.METRIKA_CHROMIUM_PATH || undefined});
  try {
    const results = [];
    for (const fixture of cases) {
      try { results.push(await runCase(browser, fixture, live)); }
      catch { results.push({case: fixture.name, passed: false, error: 'browser-probe-failed'}); }
    }
    console.log(JSON.stringify({mode: live ? 'real-sdk' : 'offline-stub', results}, null, 2));
    if (results.some(result => !result.passed)) process.exitCode = 1;
  } finally { await browser.close(); }
}

main().catch(() => {
  console.error('Attribution experiment could not start');
  process.exitCode = 1;
});
