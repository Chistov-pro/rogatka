const test = require('node:test');
const assert = require('node:assert/strict');
const {allowed, routeShape, evidence, decodeSafe, redirectSummary} = require('./metrika-live.cjs');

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
