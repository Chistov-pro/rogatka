// Standalone experiment, not loaded by the catalogue.
const assert = require('node:assert/strict');
const {chromium} = require('playwright');
const {allowed, decodeSafe, routeShape, evidence} = require('./metrika-live.cjs');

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
const models = ['side:plastik', 'side:fanera', 'vertical:plastik', 'vertical:fanera'];
const frequencyCases = [
  {name: 'product-fast', pathname: '/qa-product-fast', intervalMs: 300},
  {name: 'product-spaced', pathname: '/qa-product-spaced', intervalMs: 2000}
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
  const started = process.hrtime.bigint();
  const elapsed = () => Number((process.hrtime.bigint() - started) / 1000000n);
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
      if (url.origin === origin) return route.abort();
      const body = request.postData() || '';
      const payload = decodeSafe(request.url() + '\n' + body);
      const full = payload + '\n' + decodeSafe(JSON.stringify(await request.allHeaders()));
      const readField = name => [...url.searchParams.getAll(name), ...new URLSearchParams(body).getAll(name)];
      const pages = readField('page-url');
      const refs = readField('page-ref');
      let reportedUrl;
      try { if (pages.length === 1) reportedUrl = new URL(pages[0]); } catch {}
      const matchingPage = reportedUrl?.origin === clean.origin && reportedUrl.pathname === clean.pathname;
      const matchingQuery = matchingPage && !reportedUrl.hash &&
        JSON.stringify([...reportedUrl.searchParams].sort()) === JSON.stringify([...clean.searchParams].sort());
      const row = {host: url.hostname, path: routeShape(url), method: request.method(), elapsedMs: elapsed(),
        forbiddenMarker: full.includes(marker), pagePath: matchingPage, expectedQuery: matchingQuery,
        utmFields: Object.keys(campaign).filter(key => reportedUrl?.searchParams.get(key) === campaign[key]),
        syntheticYclid: reportedUrl?.searchParams.get('yclid') === clickId,
        searchReferrer: !!fixture.referrer && refs.length === 1 && refs[0] === fixture.referrer,
        ...(fixture.intervalMs ? evidence(url, body) : {})};
      rows.push(row);
      // Only the frequency experiment may exercise the existing verified product route.
      if (row.forbiddenMarker || !allowed(url, request.method(), body) ||
          (url.href !== sdk && url.pathname !== '/watch/' + id &&
            !(fixture.intervalMs && url.pathname === '/watch/' + id + '/1'))) {
        row.result = 'blocked';
        return route.abort();
      }
      if (!live) {
        row.result = 'stub';
        if (url.href === sdk) return route.fulfill({contentType: 'application/javascript',
          body: `window.ym = (_, action, cfg, params) => {
            if (action === 'init') {
              const params = new URLSearchParams({'page-url': cfg.url, 'page-ref': cfg.referrer});
              new Image().src = 'https://mc.yandex.ru/watch/115158814?' + params;
            } else if (action === 'reachGoal') {
              const data = new URLSearchParams({'page-url': 'goal://127.0.0.1:3019/' + cfg,
                'site-info': JSON.stringify(params)});
              fetch('https://mc.yandex.ru/watch/115158814/1', {method: 'POST', body: data}).catch(() => {});
            }
          };`});
        return route.fulfill({status: 204, headers: {'access-control-allow-origin': origin}});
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
    const success = row => live ? row.result >= 200 && row.result < 300 : row.result === 'stub';
    const hits = () => rows.filter(row => row.path === '/watch/' + id && success(row));
    const deadline = Date.now() + 18000;
    while (hits().length === 0 && Date.now() < deadline &&
        !rows.some(row => row.path === '/metrika/tag.js' &&
          row.result !== undefined && !success(row))) await page.waitForTimeout(100);
    if (fixture.intervalMs) {
      const scheduledModels = [];
      if (beforeConsent === 0 && hits().length) {
        for (const product of models) {
          scheduledModels.push({product, elapsedMs: elapsed()});
          await page.evaluate(({id, product}) => window.ym(id, 'reachGoal', 'product_view', {product}), {id, product});
          await page.waitForTimeout(fixture.intervalMs);
        }
        await page.waitForTimeout(3000);
      }
      const modelResults = Object.fromEntries(models.map(product => {
        const matches = rows.filter(r => r.goals.includes('product_view') && r.models.includes(product));
        return [product, {attempts: matches.length, responses: matches.filter(success).length,
          elapsedMs: matches.map(row => row.elapsedMs)}];
      }));
      const passed = beforeConsent === 0 && !rows.some(row => row.forbiddenMarker) &&
        Object.values(modelResults).every(result => result.attempts === 1 && result.responses === 1);
      return {case: fixture.name, startedAt, localPath: fixture.pathname, beforeConsent,
        intervalMs: fixture.intervalMs, scheduledModels, modelResults, passed, rows};
    }
    await page.waitForTimeout(1000);
    const wireEvidence = hits().some(row => row.pagePath && row.expectedQuery &&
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
    for (const fixture of process.argv.includes('--frequency') ? frequencyCases : cases) {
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
