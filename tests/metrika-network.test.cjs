const test = require('node:test');
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const {allowed, routeShape, evidence, decodeSafe, redirectSummary, cookieMetadata,
  resourceFingerprint, sdkDiagnosticPath, initiatorSummary} = require('./metrika-live.cjs');
const {classifyHit} = require('./metrika-attribution.cjs');

test('only the exact clean synthetic internal referrer can substitute for an empty init referrer', () => {
  const expectedUrl = 'http://127.0.0.1:3019/';
  const internalReferrer = expectedUrl + 'privacy.html';
  const watch = new URL('https://mc.yandex.ru/watch/115158814');
  watch.searchParams.set('page-url', expectedUrl);
  const expectations = {expectedUrl, expectedReferrer: '', internalReferrer};
  const fields = value => new URLSearchParams({'page-ref': value}).toString();
  assert.deepEqual(classifyHit(watch, fields(internalReferrer), expectations),
    {pageUrl: 'expected', referrer: 'safe-browser-internal', expectedFields: true});
  for (const raw of [internalReferrer + '?private=secret', internalReferrer + '#prices',
    expectedUrl + 'other.html', 'https://external.invalid/']) {
    const outcome = classifyHit(watch, fields(raw), expectations);
    assert.equal(outcome.expectedFields, false);
    assert.equal(outcome.referrer, 'different');
    assert.ok(!JSON.stringify(outcome).includes(raw));
  }
  assert.equal(classifyHit(watch, fields(internalReferrer), {...expectations, internalReferrer: null}).expectedFields, false);
  assert.equal(classifyHit(watch, fields(internalReferrer) + '&page-ref=', expectations).referrer, 'duplicate');
  assert.equal(classifyHit(watch, fields(internalReferrer) + '&page-url=', expectations).pageUrl, 'duplicate');
});

test('setup failure still emits a parseable JSON report and exits unsuccessfully', () => {
  const outcome = spawnSync(process.execPath, [require.resolve('./metrika-attribution.cjs'), '--invalid'],
    {encoding: 'utf8'});
  assert.equal(outcome.status, 1);
  assert.deepEqual(JSON.parse(outcome.stdout).failure, {stage: 'setup', code: 'invalid-arguments'});
  assert.match(outcome.stderr, /invalid-arguments/);
});

test('diagnostic reports static SDK paths and redacts identifiers in initiators', () => {
  const base = 'https://mc.yandex.ru';
  assert.equal(sdkDiagnosticPath(new URL(base + '/metrika/advert.gif?uid=secret')), '/metrika/advert.gif');
  assert.equal(sdkDiagnosticPath(new URL(base + '/metrika/qa-private-marker')), '/metrika/[redacted]');
  assert.equal(allowed(new URL(base + '/metrika/advert.gif'), 'GET'), false);
  const summary = initiatorSummary({type: 'script', url: base + '/metrika/ifr.html?token=secret',
    stack: {callFrames: [{url: base + '/metrika/tag.js?id=115158814', functionName: 'secret',
      lineNumber: 1, columnNumber: 2}]}});
  assert.deepEqual(summary, {type: 'script', parserSource: '/metrika/ifr.html',
    frames: [{source: '/metrika/tag.js', line: 1, column: 2}]});
});

test('resource grouping distinguishes hidden paths without exposing them', () => {
  const url = value => new URL('https://mc.yandex.ru/metrika/' + value);
  const key = Buffer.alloc(32, 1);
  const first = resourceFingerprint(url('resource-a?fixture=secret'), key);
  assert.match(first, /^[a-f0-9]{16}$/);
  assert.equal(first, resourceFingerprint(url('resource-a'), key));
  assert.notEqual(first, resourceFingerprint(url('resource-b'), key));
  assert.notEqual(first, resourceFingerprint(url('resource-a'), Buffer.alloc(32, 2)));
});

test('confirmed product route requires POST, exact goal and approved model', () => {
  const endpoint = 'https://mc.yandex.ru/watch/115158814/1';
  const payload = (product, goal = 'product_view') => new URLSearchParams({
    'page-url': 'goal://127.0.0.1:3019/' + goal,
    'site-info': JSON.stringify({product})
  }).toString();
  for (const model of ['side:plastik', 'side:fanera', 'vertical:plastik', 'vertical:fanera']) {
    assert.ok(allowed(new URL(endpoint), 'POST', payload(model)));
    assert.ok(allowed(new URL(endpoint + '?' + payload(model)), 'POST'));
  }
  for (const href of [endpoint + '/', endpoint + '0', endpoint.replace('/1', '/2'),
    endpoint.replace('115158814', '114697939'), endpoint.replace('.ru', '.com'),
    endpoint.replace('https:', 'http:')]) {
    assert.equal(allowed(new URL(href), 'POST', payload('side:plastik')), false, href);
  }
  assert.equal(allowed(new URL(endpoint), 'GET', payload('side:plastik')), false);
  for (const body of ['', payload('unknown'), payload('side:plastik', 'request_offer'),
    payload('side:plastik') + '&site-info=%7B%7D',
    payload('side:plastik').replace('site-info=', 'other='), 'site-info=%ZZ']) {
    assert.equal(allowed(new URL(endpoint), 'POST', body), false);
  }
});

test('cookie metadata omits value and distinguishes session expiration', () => {
  const cookie = {name: '_ym_uid', domain: '127.0.0.1', path: '/', value: 'secret'};
  assert.deepEqual(cookieMetadata({...cookie, expires: -1}), {
    name: '_ym_uid', domain: '127.0.0.1', path: '/', expiresAt: null, session: true
  });
  assert.equal(cookieMetadata({...cookie, expires: 1800000000}).expiresAt,
    new Date(1800000000000).toISOString());
});

test('only exact HTTPS routes and methods for designated counter', () => {
  const origin = 'https://mc.yandex.ru';
  for (const method of ['GET', 'POST']) {
    assert.ok(allowed(new URL(origin + '/watch/115158814?site-info=fixture'), method));
    for (const href of [
      origin + '/watch/115158814/', origin + '/watch/114697939',
      origin + '/watch/115158814/suffix', origin + '/watch/115158814#fragment',
      'https://mc.yandex.com/watch/115158814', 'http://mc.yandex.ru/watch/115158814',
      'https://user@mc.yandex.ru/watch/115158814'
    ]) assert.equal(allowed(new URL(href), method), false, href);
  }
  const sdk = new URL(origin + '/metrika/tag.js?id=115158814');
  assert.ok(allowed(sdk, 'GET'));
  assert.equal(allowed(sdk, 'POST'), false);
  assert.equal(allowed(new URL(origin + '/watch/115158814'), 'PUT'), false);
});

test('diagnostic preserves route structure without recording unknown path values', () => {
  assert.equal(routeShape(new URL('https://mc.yandex.ru/watch/115158814/')), '/watch/115158814/');
  assert.equal(routeShape(new URL('https://mc.yandex.ru/watch/115158814/qa-marker')), '/watch/115158814/[redacted]');
});

test('only the structured goal and model prove a goal hit', () => {
  const request = new URL('https://mc.yandex.ru/watch/115158814/1');
  const goal = { 'page-url': 'goal://127.0.0.1:3019/product_view' };
  const product = {'site-info': JSON.stringify({product: 'side:plastik'})};
  const form = fields => new URLSearchParams(fields).toString();
  assert.deepEqual(evidence(request, form({...goal, ...product})),
    {goals: ['product_view'], models: ['side:plastik']});
  assert.deepEqual(evidence(request, form({...goal, 'site-info': '{"note":"side:plastik"}'})),
    {goals: ['product_view'], models: []});
  assert.deepEqual(evidence(request, form({...goal, 'page-url': 'goal://127.0.0.1/product_view_extra', ...product})),
    {goals: [], models: []});
  assert.deepEqual(evidence(request, form({'page-url': 'http://127.0.0.1/?note=product_view', ...product})),
    {goals: [], models: []});
  assert.deepEqual(evidence(new URL(request.href + '?' + form(goal)), form({...goal, ...product})),
    {goals: [], models: []});
  assert.equal(decodeSafe('private=%ZZ&marker=%2571%2561'), 'private=%ZZ&marker=qa');
});

test('redirect summary excludes credentials, query and fragment', () => {
  const from = 'https://mc.yandex.ru/watch/115158814';
  assert.deepEqual(redirectSummary('https://user:pass@example.invalid/private?token=fixture#fragment', from),
    {host: 'example.invalid', endpoint: '/[redacted]', followed: false});
  assert.deepEqual(redirectSummary('/watch/115158814/?fixture=marker', from),
    {host: 'mc.yandex.ru', endpoint: '/watch/115158814/', followed: false});
  assert.equal(redirectSummary(undefined, from), null);
});
