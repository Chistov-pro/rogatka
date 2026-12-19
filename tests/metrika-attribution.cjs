// Browser attribution gate check. The real SDK requires an explicit test-counter flag.
const fs = require('node:fs');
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

function classifyHit(url, body, {expectedUrl, expectedReferrer, internalReferrer}) {
  const fields = new URLSearchParams(body);
  const values = name => [...url.searchParams.getAll(name), ...fields.getAll(name)];
  const pages = values('page-url');
  const refs = values('page-ref');
  const pageUrl = pages.length === 0 ? 'missing' : pages.length > 1 ? 'duplicate' :
    pages[0] === expectedUrl ? 'expected' : 'different';
  const ref = refs[0] || '';
  const referrer = refs.length > 1 ? 'duplicate' :
    ref === expectedReferrer ? 'expected' : !ref ? 'missing' :
    internalReferrer && ref === internalReferrer ? 'safe-browser-internal' : 'different';
  return {pageUrl, referrer, expectedFields: pageUrl === 'expected' &&
    (referrer === 'expected' || referrer === 'safe-browser-internal')};
}

class CheckFailed extends Error {}

function check(condition, code) {
  if (!condition) throw new CheckFailed(code);
}

const offlineSdk = `window.ym = (...args) => {
  window.captureInit(...args);
  if (args[1] !== 'init') return;
  const config = args[2];
  const params = new URLSearchParams({'page-url': config.url,
    'page-ref': config.referrer || document.referrer});
  const image = new Image();
  // Model an SDK retry independently of the redirect target.
  image.onerror = () => {
    params.set('rn', '1');
    const retry = new Image();
    retry.src = 'https://mc.yandex.ru/watch/115158814?' + params;
  };
  image.src = 'https://mc.yandex.ru/watch/115158814?' + params;
};`;

async function main() {
  const flag = process.argv[2];
  const selector = process.argv[3];
  const live = flag === '--send-to-115158814';
  const report = {mode: live ? 'real-sdk' : 'offline-stub', profile: 'review-candidate',
    startedAt: new Date().toISOString(), results: []};
  let browser;
  try {
    check(!source.includes('114697939'), 'unsafe-counter-configuration');
    check(flag === undefined || live, 'invalid-arguments');
    check(selector === undefined || selector === '--internal-only', 'invalid-arguments');
    const {chromium} = require('playwright');
    browser = await chromium.launch({executablePath: process.env.METRIKA_CHROMIUM_PATH || undefined});
    for (const fixture of selector ? cases.filter(item => item.name === 'internal') : cases) {
      const result = {case: fixture.name, passed: false, sdkAttempts: 0, sdkResponses: [], hits: [],
        blockedProviderAttempts: 0, blockedMarkers: 0, routeErrors: 0, afterWithdrawalAttempts: null};
      report.results.push(result);
      let context;
      let stage = 'browser-context';
      try {
        context = await browser.newContext({serviceWorkers: 'block', offline: !live});
        let providerAttempts = 0;
        let canSend = false;
        const hits = result.hits;
        const calls = [];
        const expectedUrl = origin + '/' + (fixture.allowedQuery || '');
        const expectedReferrer = fixture.referer?.startsWith('https://') ? fixture.referer : '';
        const expectation = {expectedUrl, expectedReferrer,
          internalReferrer: fixture.name === 'internal' ? origin + '/privacy.html' : null};
        await context.exposeFunction('captureInit', (...args) => calls.push(args));
        const handleRequest = async route => {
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
          if (!canSend || !allowed(url, request.method(), body) || (url.href !== sdk && !watch)) {
            if (url.hostname === 'mc.yandex.ru') result.blockedProviderAttempts++;
            return route.abort();
          }
          if (decodeSafe(url.href + '\n' + body + '\n' +
            JSON.stringify(await request.allHeaders())).includes('qa-private-marker')) {
            result.blockedMarkers++;
            result.blockedProviderAttempts++;
            return route.abort();
          }
          if (url.href === sdk) result.sdkAttempts++;
          const hit = watch ? classifyHit(url, body, expectation) : null;
          if (hit) {
            hits.push(hit);
            if (!hit.expectedFields) {
              hit.status = 'blocked-fields';
              result.blockedProviderAttempts++;
              return route.abort();
            }
          }
          if (!live) {
            if (url.href === sdk) {
              result.sdkResponses.push('stub');
              return route.fulfill({contentType: 'application/javascript', body: offlineSdk});
            }
            hit.status = fixture.name === 'internal' && !url.searchParams.has('rn') ? 302 : 200;
            if (hit.status === 302) return route.abort();
            return route.fulfill({status: 200, contentType: 'image/gif',
              body: Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')});
          }
          const record = status => { if (hit) hit.status = status; else result.sdkResponses.push(status); };
          let response;
          try {
            response = await route.fetch({maxRedirects: 0, timeout: 15000});
          } catch {
            record('network-error');
            return route.abort();
          }
          record(response.status());
          if (response.status() >= 300 && response.status() < 400) return route.abort();
          return route.fulfill({response});
        };
        await context.route('**/*', async route => {
          try { await handleRequest(route); } catch {
            result.routeErrors++;
            await route.abort().catch(() => {});
          }
        });
        stage = 'landing';
        const page = await context.newPage();
        await page.goto(origin + fixture.path, {waitUntil: 'domcontentloaded', referer: fixture.referer});
        check(await page.evaluate(() => document.referrer) === (fixture.referer || ''), 'browser-referrer-mismatch');
        check(providerAttempts === 0, 'request-before-consent');
        stage = 'consent';
        canSend = !!fixture.init;
        await page.locator('[data-consent="accepted"]').click();
        check(await page.evaluate(k => localStorage.getItem(k), key) === 'accepted', 'consent-not-persisted');
        let watchFailure;
        if (fixture.init) {
          stage = 'sdk';
          await page.waitForFunction(() => !!document.querySelector('script[src*="mc.yandex.ru"]'));
          await page.waitForLoadState('networkidle');
          check(result.sdkAttempts === 1, 'unexpected-sdk-attempt-count');
          const successful = status => Number.isInteger(status) && status >= 200 && status < 300;
          check(result.sdkResponses.some(status => successful(status) || (!live && status === 'stub')),
            'sdk-no-success-response');
          if (!live) check(calls.length === 1 && calls[0][0] === 115158814 && calls[0][1] === 'init' &&
            calls[0][2].url === expectedUrl && calls[0][2].referrer === expectedReferrer, 'unexpected-init-fields');
          stage = 'watch';
          const deadline = Date.now() + 5000;
          while (!hits.some(hit => successful(hit.status) || !hit.expectedFields) && Date.now() < deadline) {
            await page.waitForTimeout(100);
          }
          watchFailure = hits.some(hit => !hit.expectedFields) ? 'watch-fields-rejected' :
            hits.some(hit => successful(hit.status)) ? null : hits.length ? 'watch-no-success-response' : 'watch-not-sent';
          if (!live && fixture.name === 'internal') {
            check(hits[0]?.status === 302 && hits[1]?.status === 200 &&
              hits[1].referrer === 'safe-browser-internal', 'stub-redirect-regression');
          }
        } else {
          stage = 'blocked-landing';
          await page.waitForLoadState('networkidle');
          check(providerAttempts === 0 && calls.length === 0, 'request-from-ineligible-landing');
        }
        if (fixture.init) {
          stage = 'withdrawal';
          await page.locator('#analytics-settings').click();
          const beforeWithdrawal = providerAttempts;
          canSend = false;
          await Promise.all([
            page.waitForNavigation({waitUntil: 'domcontentloaded', timeout: 10000}),
            page.locator('[data-consent="rejected"]').evaluate(button => button.click())
          ]);
          await page.waitForLoadState('networkidle');
          result.afterWithdrawalAttempts = providerAttempts - beforeWithdrawal;
          check(result.afterWithdrawalAttempts === 0, 'request-after-withdrawal');
          check(await page.evaluate(k => localStorage.getItem(k), key) === 'rejected', 'withdrawal-not-persisted');
          check(await page.locator('script[src*="mc.yandex.ru"]').count() === 0, 'sdk-present-after-withdrawal');
        }
        stage = 'privacy';
        check(result.routeErrors === 0, 'route-handler-error');
        check(result.blockedMarkers === 0, 'forbidden-marker-blocked');
        stage = 'watch';
        check(!watchFailure, watchFailure);
        result.passed = true;
      } catch (error) {
        result.failure = {stage, code: error instanceof CheckFailed ? error.message :
          error?.name === 'TimeoutError' ? 'timeout' : 'browser-error'};
      } finally {
        if (!live) result.sdkStubAttempts = result.sdkAttempts;
        try { await context?.close(); } catch {
          result.passed = false;
          result.failure ??= {stage: 'cleanup', code: 'browser-error'};
        }
      }
    }
  } catch (error) {
    report.failure = {stage: 'setup', code: error instanceof CheckFailed ? error.message : 'setup-error'};
  } finally {
    try { await browser?.close(); } catch { report.failure ??= {stage: 'cleanup', code: 'browser-error'}; }
    console.log(JSON.stringify(report, null, 2));
  }
  const failures = report.results.filter(result => !result.passed);
  for (const result of failures) console.error(result.case + ': ' + result.failure.code);
  if (report.failure) console.error(report.failure.stage + ': ' + report.failure.code);
  if (report.failure || failures.length) process.exitCode = 1;
}

module.exports = {classifyHit};
if (require.main === module) main();
