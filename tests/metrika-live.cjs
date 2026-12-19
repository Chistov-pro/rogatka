// Opt-in repeat test. Install Playwright outside the repository before running.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {createHmac, randomBytes} = require('node:crypto');

const origin = 'http://127.0.0.1:3019';
const id = '115158814';
const root = path.join(__dirname, '..');
const key = 'chistov.analytics-consent.v1';
const markers = ['qa-mail-marker', 'qa-phone-marker', 'qa-message-marker'];
const sdk = 'https://mc.yandex.ru/metrika/tag.js?id=' + id;
const allowed = (url, method, body = '') => !url.username && !url.password && !url.hash &&
  ((method === 'GET' && url.href === sdk) ||
   (['GET', 'POST'].includes(method) && url.origin === 'https://mc.yandex.ru' &&
    url.pathname === '/watch/' + id) ||
   (method === 'POST' && url.origin === 'https://mc.yandex.ru' &&
    url.pathname === '/watch/' + id + '/1' && verifiedView(url, body)));
const goals = ['product_view', 'request_offer', 'phone_click', 'telegram_click',
  'whatsapp_click', 'max_click', 'email_click'];
const models = ['side:plastik', 'side:fanera', 'vertical:plastik', 'vertical:fanera'];
const analyticsCookie = /^(?:_ym_[a-z0-9_]+|yandexuid|ymex)$/i;
const yandexHost = host => /(?:^|\.)(?:yandex\.(?:ru|com)|yastatic\.net)$/.test(host);
const reportableQueryKeys = new Set(['id', 'page-url', 'page-ref', 'site-info',
  'browser-info', 't', 'rn', 'wmode', 'wv-type', 'force-urlencoded']);

const stubSdk = `window.ym = (id, command, name, params) => {
  const endpoint = 'https://mc.yandex.ru/watch/' + id;
  if (command === 'init') {
    document.cookie = '_ym_uid=synthetic; Path=/';
    fetch(endpoint + '?page-url=' + encodeURIComponent(name.url)).catch(() => {});
    new Image().src = 'https://mc.yandex.ru/metrika/advert.gif';
  } else if (command === 'reachGoal') {
    const data = new URLSearchParams({'page-url': 'goal://127.0.0.1:3019/' + name});
    if (params) data.set('site-info', JSON.stringify(params));
    fetch(endpoint + (params ? '/1' : ''), {method: 'POST', body: data}).catch(() => {});
  }
};`;

function routeShape(url) {
  const parts = url.pathname.split('/');
  const known = new Set(['', 'watch', id, 'metrika', 'tag.js', '1', '2', '3']);
  return parts.map(part => known.has(part) ? part : '[redacted]').join('/');
}

function resourceFingerprint(url, key) {
  return createHmac('sha256', key).update(url.origin + url.pathname).digest('hex').slice(0, 16);
}

// Reporting vocabulary only. This list never grants network access.
const staticSdkPaths = new Set([
  '/metrika/tag.js', '/metrika/advert.gif', '/metrika/iframe.html',
  '/metrika/ifr.html', '/metrika/sync', '/metrika/sync_cookie',
  '/metrika/sync_cookie_image', '/metrika/sync_cookie_image_check',
  '/metrika/sync_cookie_document'
]);

function sdkDiagnosticPath(url) {
  return url.origin === 'https://mc.yandex.ru' && staticSdkPaths.has(url.pathname) ?
    url.pathname : routeShape(url);
}

function initiatorSummary(initiator) {
  const type = ['parser', 'script', 'preload', 'SignedExchange', 'preflight', 'other']
    .includes(initiator?.type) ? initiator.type : 'other';
  const frames = [];
  for (let stack = initiator?.stack; stack && frames.length < 6; stack = stack.parent) {
    for (const frame of stack.callFrames || []) {
      if (frames.length === 6) break;
      try {
        const url = new URL(frame.url);
        const source = url.origin === origin ? 'local-page' :
          url.origin === 'https://mc.yandex.ru' ? sdkDiagnosticPath(url) : 'other';
        frames.push({source, line: frame.lineNumber, column: frame.columnNumber});
      } catch { /* No raw source location in the report. */ }
    }
  }
  let parserSource;
  try {
    const url = new URL(initiator?.url);
    parserSource = url.origin === origin ? 'local-page' :
      url.origin === 'https://mc.yandex.ru' ? sdkDiagnosticPath(url) : 'other';
  } catch { /* No URL for this initiator. */ }
  return {type, parserSource, frames};
}

function readField(url, fields, name) {
  const values = [...url.searchParams.getAll(name), ...fields.getAll(name)];
  return values.length === 1 ? values[0] : null;
}

function evidence(url, body = '') {
  const empty = {goals: [], models: []};
  if (url.origin !== 'https://mc.yandex.ru' || !url.pathname.startsWith('/watch/')) return empty;
  const fields = new URLSearchParams(body);
  const pageUrl = readField(url, fields, 'page-url');
  if (!pageUrl) return empty;
  const goalMatch = /^goal:\/\/[^?#]+\/([^/?#]+)$/.exec(decodeSafe(pageUrl));
  const goal = goalMatch?.[1];
  if (!goals.includes(goal)) return empty;
  const result = {goals: [goal], models: []};
  if (goal !== 'product_view') return result;
  const info = readField(url, fields, 'site-info');
  try {
    const model = JSON.parse(info)?.product;
    if (models.includes(model)) result.models.push(model);
  } catch { /* No model evidence if site-info is absent or ambiguous. */ }
  return result;
}

function verifiedView(url, body) {
  const fields = new URLSearchParams(body);
  const info = [...url.searchParams.getAll('site-info'), ...fields.getAll('site-info')];
  if (info.length !== 1) return false;
  const pageUrls = [...url.searchParams.getAll('page-url'), ...fields.getAll('page-url')];
  if (pageUrls.length !== 1 || !/^goal:\/\/[^?#]+\/product_view$/.test(decodeSafe(pageUrls[0]))) return false;
  try {
    const data = JSON.parse(info[0]);
    return data !== null && typeof data === 'object' && !Array.isArray(data) &&
      models.includes(data.product);
  } catch { return false; }
}

function cookieMetadata(cookie) {
  return {name: cookie.name, domain: cookie.domain, path: cookie.path,
    expiresAt: cookie.expires > 0 ? new Date(cookie.expires * 1000).toISOString() : null,
    session: cookie.expires === -1};
}

function redirectSummary(locationHeader, from) {
  if (!locationHeader) return null;
  try {
    const target = new URL(locationHeader, from);
    return {host: target.hostname, endpoint: routeShape(target), followed: false};
  } catch { return null; }
}

async function main() {
  const offline = process.argv[2] === '--offline';
  assert.ok(offline || process.argv[2] === '--send-to-115158814', 'Choose --offline or --send-to-115158814');
  const diagnose = process.argv.includes('--diagnose-sdk');
  const viewport = process.argv.includes('--mobile') ? {width: 390, height: 844} : {width: 1440, height: 900};
  const {chromium} = require('playwright');
  const browser = await chromium.launch({executablePath: process.env.METRIKA_CHROMIUM_PATH || undefined});
  const startedAt = new Date().toISOString();
  const started = process.hrtime.bigint();
  try {
    const context = await browser.newContext({serviceWorkers: 'block', viewport, offline,
      isMobile: viewport.width === 390, hasTouch: viewport.width === 390});
    const rows = [];
    const fingerprintKey = randomBytes(32);
    const initiators = new Map();
    const violations = [];
    const checks = {};
    let phase = 'before-consent';
    const snapshot = async () => {
      const cookies = await context.cookies(origin);
      const analytics = cookies.filter(c => analyticsCookie.test(c.name));
      return {analytics: analytics.length, metadata: analytics.map(cookieMetadata),
        other: cookies.filter(c => !analyticsCookie.test(c.name)).length};
    };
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
      const requestPhase = phase;
      const elapsedMs = Number((process.hrtime.bigint() - started) / 1000000n);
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
      const body = request.postData() || '';
      const payload = decodeSafe(request.url() + '\n' + body);
      const inspection = payload + '\n' + decodeSafe(JSON.stringify(await request.allHeaders()));
      const leaked = markers.filter(marker => inspection.includes(marker));
      const permitted = allowed(url, request.method(), body);
      const queryKeys = [...url.searchParams.keys()];
      const row = {phase: requestPhase, elapsedMs,
        host: url.hostname, endpoint: routeShape(url), method: request.method(),
        resourceType: request.resourceType(),
        pathGroup: resourceFingerprint(url, fingerprintKey),
        queryKeys: queryKeys.filter(k => reportableQueryKeys.has(k)),
        otherQueryKeyCount: queryKeys.filter(k => !reportableQueryKeys.has(k)).length,
        hasSiteInfo: /(?:^|[?&\n])site-info=/.test(payload),
        ...evidence(url, body), leakedMarkers: leaked.length};
      rows.push(row);
      if (leaked.length && (yandexHost(url.hostname) || permitted)) violations.push(row);
      if (!permitted || leaked.length) {
        row.result = 'blocked';
        row.blockReason = leaked.length ? 'marker' : 'outside-allowlist';
        return route.abort();
      }
      if (offline) {
        row.result = url.href === sdk ? 200 : 204;
        row.simulated = true;
        if (url.href === sdk) return route.fulfill({contentType: 'application/javascript', body: stubSdk});
        return route.fulfill({status: 204, headers: {'access-control-allow-origin': origin}});
      }
      try {
        const response = await route.fetch({maxRedirects: 0, timeout: 15000});
        row.result = response.status();
        if (response.status() >= 300 && response.status() < 400) {
          row.redirect = redirectSummary(response.headers().location, url);
          return route.abort();
        }
        await route.fulfill({response});
      } catch {
        row.result = 'network-error';
        await route.abort();
      }
    });
    const page = await context.newPage();
    const peer = await context.newPage();
    if (diagnose) for (const tab of [page, peer]) {
      const session = await context.newCDPSession(tab);
      session.on('Network.requestWillBeSent', event => {
        const url = new URL(event.request.url);
        if (url.origin !== 'https://mc.yandex.ru' || !url.pathname.startsWith('/metrika/')) return;
        const group = resourceFingerprint(url, fingerprintKey);
        const entry = initiators.get(group) || {path: sdkDiagnosticPath(url), sources: []};
        const source = initiatorSummary(event.initiator);
        if (!entry.sources.some(previous => JSON.stringify(previous) === JSON.stringify(source))) {
          entry.sources.push(source);
        }
        initiators.set(group, entry);
      });
      await session.send('Network.enable');
    }
    await page.goto(origin + '/#hero', {waitUntil: 'domcontentloaded'});
    await peer.goto(origin + '/#hero', {waitUntil: 'domcontentloaded'});
    const metrika = () => rows.filter(r => yandexHost(r.host));
    try {
      const banner = await page.locator('#analytics-consent').boundingBox();
      assert.ok(banner && banner.width > 0 && banner.x >= 0 && banner.y >= 0 &&
        banner.x + banner.width <= viewport.width + 1 &&
        banner.y + banner.height <= viewport.height + 1, 'Consent panel must fit viewport');
      checks.bannerFitsViewport = true;
      assert.equal(await page.locator('#analytics-consent a').getAttribute('href'), 'privacy.html#analytics');
      checks.cookiesBeforeConsent = await snapshot();
      assert.equal(checks.cookiesBeforeConsent.analytics, 0);
      assert.equal(metrika().length, 0);
      await page.locator('[data-consent="rejected"]').click();
      assert.equal(metrika().length, 0);
      await page.locator('#analytics-settings').click();
      phase = 'accepted';
      await Promise.all([
        page.waitForResponse(r => allowed(new URL(r.url()), r.request().method()) &&
          new URL(r.url()).pathname === '/watch/' + id && r.ok(), {timeout: 20000}),
        page.locator('[data-consent="accepted"]').click()
      ]);
      for (const product of models) {
        const card = page.locator('.price-card').filter({has: page.locator('[data-buy="' + product + '"]')});
        await card.evaluate(el => el.scrollIntoView({block: 'center', behavior: 'instant'}));
        const deadline = Date.now() + 4000;
        // Wait for this card's observer and network attempt before moving the viewport.
        while (!rows.some(row => row.phase === 'accepted' && row.goals.includes('product_view') &&
          row.models.includes(product)) && Date.now() < deadline) await page.waitForTimeout(100);
      }
      await page.locator('[data-buy]').first().click();
      await page.locator('#formOverlay.active').waitFor();
      checks.offerDialogOpened = true;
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
      checks.cookiesAccepted = await snapshot();
      const firstViews = rows.filter(r => r.phase === 'accepted' && r.goals.includes('product_view'));
      checks.models = Object.fromEntries(models.map(model => [model, {
        attempts: firstViews.filter(r => r.models.includes(model)).length,
        http2xx: firstViews.filter(r => r.models.includes(model) && ok(r)).length,
        elapsedMs: firstViews.filter(r => r.models.includes(model)).map(r => r.elapsedMs)
      }]));
      checks.goalNetwork = Object.fromEntries(goals.map(goal => [goal, {
        attempts: rows.filter(r => r.phase === 'accepted' && r.goals.includes(goal)).length,
        http2xx: rows.filter(r => r.phase === 'accepted' && r.goals.includes(goal) && ok(r)).length
      }]));
      phase = 'repeat-views';
      for (const card of await page.locator('.price-card').all()) {
        await card.evaluate(el => el.scrollIntoView({block: 'center', behavior: 'instant'}));
        await page.waitForTimeout(300);
      }
      await page.waitForTimeout(2000);
      checks.repeatViewAttempts = rows.filter(r => r.phase === phase && r.goals.includes('product_view')).length;
      const missing = goals.filter(goal => !rows.some(row => row.goals.includes(goal) &&
        ok(row)));
      await peer.waitForFunction(() => !!document.querySelector('script[src*="mc.yandex.ru"]'));
      await page.locator('#analytics-settings').click();
      phase = 'withdrawn';
      // Start the observation window immediately before the actual handler, after Playwright auto-waits.
      await page.locator('[data-consent="rejected"]').evaluate(button => button.click());
      for (const tab of [page, peer]) {
        await tab.waitForFunction(k => localStorage.getItem(k) === 'rejected' &&
          !document.querySelector('script[src*="mc.yandex.ru"]'), key);
      }
      await page.locator('[data-buy]').first().click();
      await page.keyboard.press('Escape');
      await page.waitForTimeout(3000);
      checks.cookiesWithdrawn = await snapshot();
      await peer.close();
      await page.waitForTimeout(1500);
      checks.withdrawnAttempts = metrika().filter(row => row.phase === 'withdrawn').length;
      phase = 'reaccepted';
      await page.locator('#analytics-settings').click();
      await Promise.all([
        page.waitForResponse(r => allowed(new URL(r.url()), r.request().method()) &&
          new URL(r.url()).pathname === '/watch/' + id && r.ok(), {timeout: 20000}),
        page.locator('[data-consent="accepted"]').click()
      ]);
      checks.reacceptWatchHttp2xx = true;
      assert.equal(checks.repeatViewAttempts, 0);
      assert.equal(checks.withdrawnAttempts, 0, 'Metrika network attempts after withdrawal');
      assert.equal(checks.cookiesWithdrawn.analytics, 0, 'Analytics cookies after withdrawal');
      assert.deepEqual(violations, [], 'Synthetic marker would have leaked');
      assert.deepEqual(missing, [], 'Goals without confirmed 2xx network evidence');
      assert.ok(goals.filter(goal => goal !== 'product_view').every(goal =>
        checks.goalNetwork[goal].attempts === 1 && checks.goalNetwork[goal].http2xx === 1),
      'Expected one network attempt per contact or offer goal');
      assert.ok(Object.values(checks.models).every(x => x.attempts === 1 && x.http2xx === 1),
        'Expected one confirmed network attempt per model');
    } finally {
      const blockedBackground = rows.filter(row => row.result === 'blocked' &&
        row.goals.length === 0 && yandexHost(row.host));
      const sdkDiagnostics = diagnose ? blockedBackground
        .filter(row => row.host === 'mc.yandex.ru')
        .map(row => ({phase: row.phase, resourceType: row.resourceType, pathGroup: row.pathGroup,
          ...(initiators.get(row.pathGroup) || {path: row.endpoint, sources: []})})) : undefined;
      console.log(JSON.stringify({mode: offline ? 'offline-stub' : 'real-sdk', viewport, startedAt,
        checks, blockedBackground, sdkDiagnostics, requests: rows}, null, 2));
    }
  } finally { await browser.close(); }
}

function decodeSafe(value) {
  for (let i = 0; i < 3; i++) {
    const decoded = value.replace(/(?:%[0-9a-f]{2})+/gi, chunk => {
      try { return decodeURIComponent(chunk); } catch { return chunk; }
    });
    if (decoded === value) break;
    value = decoded;
  }
  return value;
}

function ok(row) {
  return Number.isInteger(row.result) && row.result >= 200 && row.result < 300;
}

module.exports = {allowed, routeShape, evidence, decodeSafe, redirectSummary, cookieMetadata, resourceFingerprint,
  sdkDiagnosticPath, initiatorSummary};
if (require.main === module) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
