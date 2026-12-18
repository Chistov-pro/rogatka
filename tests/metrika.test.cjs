const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../analytics.js'), 'utf8');
const origin = 'https://xn--80addhrlzphp.xn--p1ai';

function harness({enabled = true, hash = '', query = '', referrer = '', storage = true, cookieAccess = true, saved} = {}) {
  const calls = [], scripts = [], handlers = {}, cookies = [];
  let choice = saved, reloads = 0, observe;
  const button = {focus() {}};
  const panel = {hidden: true, querySelector: () => button,
    addEventListener: (_, fn) => { handlers.choice = fn; }};
  const window = {addEventListener: (name, fn) => { handlers[name] = fn; }};
  const localStorage = {getItem() { if (!storage) throw Error(); return choice; },
    setItem(_, value) { if (!storage) throw Error(); choice = value; }};
  const card = {querySelector: () => ({dataset: {buy: 'side:plastik'}})};
  const document = {referrer, head: {append: script => scripts.push(script)},
    querySelector: selector => selector === '#analytics-consent' ? panel : {...button, addEventListener() {}},
    querySelectorAll: () => [card], createElement: () => ({remove() {}}),
    addEventListener: (_, fn) => { handlers.click = fn; },
    get cookie() { if (!cookieAccess) throw Error(); return '_ym_uid=demo; essential=keep'; },
    set cookie(value) { cookies.push(value); }};
  class Observer {
    constructor(cb) { observe = () => cb([{target: card, intersectionRatio: 1}]); }
    observe() {} unobserve() {} disconnect() {}
  }
  window.IntersectionObserver = Observer;
  vm.runInNewContext(source.replace('productionEnabled = false', 'productionEnabled = ' + enabled),
    {window, document, localStorage, URL, IntersectionObserver: Observer,
      location: {protocol: 'https:', hostname: new URL(origin).hostname, origin, port: '',
        pathname: '/', search: query, hash, reload() { reloads++; }},
      history: {replaceState() {}}});
  return {calls, scripts, cookies, panel, window, observe,
    reloads: () => reloads,
    link(href) { handlers.click({target: {closest: () => ({getAttribute: () => href})}}); },
    choose(value) { handlers.choice({target: {closest: () => ({dataset: {consent: value}})}}); },
    remote(value) { choice = value; handlers.storage({key: 'chistov.analytics-consent.v1', storageArea: localStorage}); },
    restore(value) { choice = value; handlers.pageshow({persisted: true}); },
    load() { assert.equal(typeof window.ym.a, 'undefined'); assert.ok(window.ym.l > 0);
      window.ym = (...args) => calls.push(args); scripts.at(-1).onload(); }};
}

test('inactive production displays consent without requesting SDK', () => {
  const h = harness({enabled: false, query: '?utm_source=fixture'});
  assert.equal(h.panel.hidden, false);
  h.choose('accepted');
  assert.equal(h.scripts.length, 0);
});

test('safe anchor/internal referrer, bootstrap, queued views and offer', () => {
  const h = harness({hash: '#hero', referrer: origin + '/privacy.html'});
  h.choose('rejected');
  assert.equal(h.scripts.length, 0);
  h.choose('accepted');
  h.observe(); h.observe();
  h.window.ChistovAnalytics.track('open_order_form');
  h.load();
  assert.deepEqual(h.calls.map(x => x[2]?.product || x[2]?.url || x[2]),
    [origin + '/', 'product_view', 'request_offer']);
  assert.equal(h.calls[1][3].product, 'side:plastik');
  assert.equal(h.calls[0][2].referrer, '');
  h.remote('rejected');
  assert.equal(h.calls.at(-1)[1], 'destruct');
  assert.equal(h.reloads(), 1);
  assert.ok(h.cookies.every(x => x.startsWith('_ym_uid=')));
  h.window.ChistovAnalytics.track('open_order_form');
  assert.equal(h.calls.length, 4);
});

test('withdrawal during download cancels init and pending events', () => {
  const h = harness();
  h.choose('accepted');
  h.observe();
  h.choose('rejected');
  assert.equal(h.scripts[0].onload, null);
  assert.equal(h.calls.length, 0);
  assert.equal(h.reloads(), 1);
});

test('stale SDK callback after withdrawal cannot initialize or reload again', () => {
  const h = harness();
  h.choose('accepted');
  const callback = h.scripts[0].onload;
  h.choose('rejected');
  callback();
  assert.equal(h.calls.length, 0);
  assert.equal(h.reloads(), 1);
});

test('restoring a frozen page honours a withdrawal missed while suspended', () => {
  const h = harness();
  h.choose('accepted');
  h.load();
  h.restore('rejected');
  assert.equal(h.calls.at(-1)[1], 'destruct');
  assert.equal(h.reloads(), 1);
});

test('revocation still stops and reloads if the cookie API is blocked', () => {
  const h = harness({cookieAccess: false});
  h.choose('accepted');
  h.load();
  h.choose('rejected');
  assert.equal(h.calls.at(-1)[1], 'destruct');
  assert.equal(h.reloads(), 1);
});

test('a full pre-load contact queue does not displace a product view', () => {
  const h = harness();
  h.choose('accepted');
  for (let i = 0; i < 80; i++) h.link('tel:fixture');
  h.observe(); h.observe();
  h.load();
  assert.equal(h.calls.filter(x => x[2] === 'phone_click').length, 64);
  assert.equal(h.calls.filter(x => x[2] === 'product_view').length, 1);
});

test('unsafe context and unavailable storage fail closed', () => {
  for (const options of [{hash: '#private'}, {query: '?utm_term=fixture'},
    {referrer: 'https://example.invalid/'}, {referrer: origin + '/?private=fixture'}, {storage: false}]) {
    const h = harness(options);
    h.choose('accepted');
    assert.equal(h.scripts.length, 0);
  }
});

test('attribution matrix: direct and clean internal only, no raw source in init', () => {
  const cases = [
    ['direct', {}, true],
    ['internal anchor', {hash: '#prices', referrer: origin + '/privacy.html'}, true],
    ['UTM campaign', {query: '?utm_source=yandex&utm_medium=cpc&utm_campaign=synthetic'}, false],
    ['UTM with arbitrary field', {query: '?utm_campaign=synthetic&utm_content=qa-private-marker'}, false],
    ['yclid', {query: '?yclid=1234567890'}, false],
    ['organic Yandex', {referrer: 'https://yandex.ru/search/?text=qa-private-marker'}, false],
    ['organic Google', {referrer: 'https://www.google.com/'}, false],
    ['internal source with query', {referrer: origin + '/?utm_campaign=synthetic'}, false]
  ];
  for (const [label, opts, permitted] of cases) {
    const h = harness(opts);
    h.choose('accepted');
    assert.equal(h.scripts.length, Number(permitted), label);
    if (!permitted) continue;
    h.load();
    const params = h.calls[0][2];
    assert.equal(params.url, origin + '/', label);
    assert.equal(params.referrer, '', label);
  }
});

test('reaccept after reload and emit only fixed contact goal names', () => {
  const h = harness({saved: 'rejected', referrer: origin + '/'});
  assert.equal(h.scripts.length, 0);
  h.choose('accepted');
  for (const href of ['tel:fixture', 'mailto:fixture@example.invalid?body=private',
    'https://t.me/fixture', 'https://wa.me/fixture', 'https://max.ru/fixture']) h.link(href);
  h.load();
  assert.deepEqual(h.calls.slice(1).map(x => [x.length, x[2]]), [
    [3, 'phone_click'], [3, 'email_click'], [3, 'telegram_click'],
    [3, 'whatsapp_click'], [3, 'max_click']
  ]);
});
