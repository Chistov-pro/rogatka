(function () {
  'use strict';
  const key = 'chistov.analytics-consent.v1';
  const counter = 114697939;
  // Activation requires a separate reviewed change and a network audit.
  const productionEnabled = false;
  const productionHost = 'xn--80addhrlzphp.xn--p1ai';
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  const productionOrigin = location.protocol === 'https:' &&
    location.hostname === productionHost && location.port === '';
  if (!loopback && !productionOrigin) return;
  const withdrawalMarker = '#analytics-disabled';
  const panel = document.querySelector('#analytics-consent');
  const settings = document.querySelector('#analytics-settings');
  const viewed = new Set();
  const products = new Set(['side:plastik', 'side:fanera', 'vertical:plastik', 'vertical:fanera']);
  function modelOf(card) {
    return card.querySelector('[data-buy]')?.dataset.buy;
  }
  let choice;
  try { choice = localStorage.getItem(key); } catch { /* Storage may be disabled. */ }
  if (location.hash === withdrawalMarker) choice = 'rejected';
  let initialized = false;
  let tag = null;
  let ready = false;
  const pending = [];
  const maxPendingContacts = 64;
  const publicPaths = new Set(['/', '/index.html', '/privacy.html']);
  const publicAnchors = new Set(['', '#hero', '#compatibility', '#faq', '#material',
    '#mount', '#order', '#prices', '#analytics']);

  function safePage() {
    if (!publicPaths.has(location.pathname) || location.search ||
        !publicAnchors.has(location.hash)) return false;
    if (!document.referrer) return true;
    try {
      const source = new URL(document.referrer);
      return source.origin === location.origin && publicPaths.has(source.pathname) &&
        !source.search && publicAnchors.has(source.hash);
    } catch { return false; }
  }

  function persistedConsent() {
    try { return localStorage.getItem(key) === 'accepted'; }
    catch { return false; }
  }

  function startCounter() {
    if (loopback) {
      if (!initialized) {
        initialized = true;
        mock('init');
      }
      return;
    }
    if (!productionEnabled || !productionOrigin) return;
    // The SDK can inspect the document independently of the init parameters.
    // Refuse ambiguous inputs until a separately approved attribution design exists.
    if (tag || window.ym || !safePage() || !persistedConsent()) return;
    // Install the Yandex bootstrap queue before evaluating tag.js.
    const bootstrap = function () {
      (bootstrap.a = bootstrap.a || []).push(arguments);
    };
    bootstrap.l = Date.now();
    window.ym = bootstrap;
    const script = document.createElement('script');
    tag = script;
    tag.async = true;
    tag.referrerPolicy = 'no-referrer';
    tag.src = 'https://mc.yandex.ru/metrika/tag.js?id=' + counter;
    tag.onerror = () => {
      if (tag !== script) return;
      tag.remove();
      tag = null;
      pending.length = 0;
      viewed.clear();
      if (window.ym === bootstrap) delete window.ym;
    };
    tag.onload = () => {
      if (tag !== script) return;
      if (choice !== 'accepted' || !persistedConsent() || !safePage()) {
        stopCounter();
        return;
      }
      if (typeof window.ym !== 'function') return;
      window.ym(counter, 'init', {
        ssr: true,
        url: location.origin + location.pathname,
        referrer: '',
        clickmap: false,
        trackLinks: false,
        webvisor: false,
        ecommerce: false,
        accurateTrackBounce: false
      });
      ready = true;
      for (const [name, product] of pending.splice(0)) goal(name, product);
    };
    document.head.append(tag);
  }

  function stopCounter() {
    pending.length = 0;
    if (!tag) return;
    tag.onload = null;
    tag.onerror = null;
    tag.remove();
    tag = null;
    const wasReady = ready;
    ready = false;
    try {
      if (wasReady && typeof window.ym === 'function') window.ym(counter, 'destruct');
    } finally {
      removeAnalyticsCookies();
      // If persistence fails, a fragment blocks reactivation on the reload.
      try {
        if (localStorage.getItem(key) === 'accepted') {
          history.replaceState(null, '', location.pathname + location.search + withdrawalMarker);
        }
      } catch {
        history.replaceState(null, '', location.pathname + location.search + withdrawalMarker);
      }
      location.reload();
    }
  }

  // Local mock. The event detail deliberately excludes URLs, referrers and form data.
  function mock(command, goal, product) {
    const detail = {counter, command};
    if (goal) detail.goal = goal;
    if (goal === 'product_view' && products.has(product)) detail.product = product;
    document.dispatchEvent(new CustomEvent('chistov:metrika-mock', {detail: Object.freeze(detail)}));
  }

  function goal(name, product) {
    if (choice !== 'accepted') return false;
    if (loopback && initialized) {
      mock('reachGoal', name, product);
      return true;
    }
    if (!tag || !persistedConsent() || !safePage()) return false;
    if (!ready) {
      // Product views are deduplicated separately and must survive a burst of clicks.
      if (name !== 'product_view' &&
          pending.filter(([goalName]) => goalName !== 'product_view').length >= maxPendingContacts) return false;
      pending.push([name, product]);
      return true;
    }
    try {
      if (name === 'product_view' && products.has(product)) {
        window.ym(counter, 'reachGoal', name, {product});
      } else {
        window.ym(counter, 'reachGoal', name);
      }
      return true;
    } catch { return false; }
  }

  const observer = typeof window.IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
    if (choice !== 'accepted') return;
    for (const entry of entries) {
      const product = modelOf(entry.target);
      if (entry.intersectionRatio < 0.5 || !products.has(product) || viewed.has(product)) continue;
      if (goal('product_view', product)) {
        viewed.add(product);
        observer.unobserve(entry.target);
      }
    }
  }, {threshold: 0.5}) : null;

  function removeAnalyticsCookies() {
    let cookies;
    try { cookies = document.cookie.split(';'); }
    catch { return; }
    const paths = new Set(['/']);
    let path = '';
    for (const part of location.pathname.split('/').filter(Boolean)) {
      path += '/' + part;
      paths.add(path);
      paths.add(path + '/');
    }
    for (const item of cookies) {
      const name = item.split('=')[0].trim();
      if (!/^(?:_ym_[a-z0-9_]+|yandexuid|ymex)$/i.test(name)) continue;
      for (const scope of paths) {
        const expiry = name + '=; Max-Age=0; Path=' + scope;
        try {
          document.cookie = expiry;
          document.cookie = expiry + '; Domain=' + location.hostname;
        } catch { /* Cookie access must not prevent SDK shutdown. */ }
      }
    }
  }

  function applyChoice() {
    observer?.disconnect();
    if (choice === 'accepted') {
      startCounter();
      if (loopback || productionEnabled) document.querySelectorAll('.price-card').forEach(card => {
        const product = modelOf(card);
        if (products.has(product) && !viewed.has(product)) observer?.observe(card);
      });
    } else {
      stopCounter();
      if (choice === 'rejected') removeAnalyticsCookies();
    }
    panel.hidden = choice === 'accepted' || choice === 'rejected';
  }

  settings.addEventListener('click', () => {
    panel.hidden = false;
    panel.querySelector('button').focus();
  });
  panel.addEventListener('click', event => {
    const button = event.target.closest('button[data-consent]');
    if (!button) return;
    choice = button.dataset.consent;
    try {
      localStorage.setItem(key, choice);
      if (location.hash === withdrawalMarker) {
        history.replaceState(null, '', location.pathname + location.search);
      }
    } catch { /* Keep the choice for this page. */ }
    applyChoice();
    settings.focus();
  });
  window.addEventListener('storage', event => {
    if (event.key !== key && event.key !== null) return;
    try {
      if (event.storageArea !== localStorage) return;
      choice = location.hash === withdrawalMarker ? 'rejected' : localStorage.getItem(key);
    } catch { return; }
    applyChoice();
  });
  window.addEventListener('pageshow', event => {
    if (!event.persisted || loopback) return;
    // A cached document can miss a storage event while it is suspended.
    try { choice = localStorage.getItem(key); } catch { choice = null; }
    if (location.hash === withdrawalMarker) choice = 'rejected';
    applyChoice();
  });

  document.addEventListener('click', event => {
    const href = event.target.closest('a[href]')?.getAttribute('href') || '';
    if (/^tel:/i.test(href)) goal('phone_click');
    else if (/^mailto:/i.test(href)) goal('email_click');
    else if (/^https:\/\/t\.me\//i.test(href)) goal('telegram_click');
    else if (/^https:\/\/wa\.me(?:[/?#]|$)/i.test(href)) goal('whatsapp_click');
    else if (/^https:\/\/max\.ru\//i.test(href)) goal('max_click');
  });

  window.ChistovAnalytics = Object.freeze({
    track(name) {
      if (name === 'open_order_form') goal('request_offer');
    }
  });
  settings.hidden = false;
  applyChoice();
})();
