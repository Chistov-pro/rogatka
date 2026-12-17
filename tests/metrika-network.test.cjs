const test = require('node:test');
const assert = require('node:assert/strict');
const {allowed, routeShape, evidence, decodeSafe, redirectSummary, cookieMetadata,
  resourceFingerprint, sdkDiagnosticPath, initiatorSummary} = require('./metrika-live.cjs');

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

test('only fixed model and goal markers are collected, including nested encoding', () => {
  const payload = decodeSafe('site-info=%257B%2522product%2522%253A%2522side%253Aplastik%2522%257D&goal=product_view&private=%ZZ');
  assert.deepEqual(evidence(payload), {goals: ['product_view'], models: ['side:plastik']});
});

test('redirect summary excludes credentials, query and fragment', () => {
  const from = 'https://mc.yandex.ru/watch/115158814';
  assert.deepEqual(redirectSummary('https://user:pass@example.invalid/private?token=fixture#fragment', from),
    {host: 'example.invalid', endpoint: '/[redacted]', followed: false});
  assert.deepEqual(redirectSummary('/watch/115158814/?fixture=marker', from),
    {host: 'mc.yandex.ru', endpoint: '/watch/115158814/', followed: false});
  assert.equal(redirectSummary(undefined, from), null);
});
