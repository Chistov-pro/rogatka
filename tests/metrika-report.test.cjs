const test = require('node:test');
const assert = require('node:assert/strict');
const {summarize} = require('./metrika-report.cjs');

const commit = '2da0c4bb084ec7cec00c4a35eff4c2096baa7be9';
const models = ['side:plastik', 'side:fanera', 'vertical:plastik', 'vertical:fanera'];
const goals = ['product_view', 'request_offer', 'phone_click', 'telegram_click',
  'whatsapp_click', 'max_click', 'email_click'];
const entry = n => ({attempts: n, http2xx: n});

function fixture() {
  const caseNames = ['direct', 'utm', 'yclid', 'organic-yandex', 'organic-google'];
  const gate = [...caseNames, 'internal', 'utm-extra-field'];
  const timestamp = '2026-12-18T15:40:00.000Z';
  const sizes = (width, height) => ({mode: 'offline-stub', viewport: {width, height},
    checks: {
      bannerFitsViewport: true, offerDialogOpened: true,
      cookiesBeforeConsent: {analytics: 0}, cookiesAccepted: {analytics: 3}, cookiesWithdrawn: {analytics: 0},
      withdrawnAttempts: 0, repeatViewAttempts: 0, reacceptWatchHttp2xx: true,
      goalNetwork: Object.fromEntries(goals.map(name => [name, entry(name === 'product_view' ? 4 : 1)])),
      models: Object.fromEntries(models.map(name => [name, entry(1)]))
    }, requests: [{leakedMarkers: 0}]});
  const attribution = (mode, result) => ({mode, results: caseNames.map(name => ({
    case: name, startedAt: timestamp, passed: true, beforeConsent: 0, wireEvidence: true,
    rows: [{path: '/watch/115158814', result, pagePath: true, expectedQuery: true,
      utmFields: ['utm_source', 'utm_medium', 'utm_campaign'], syntheticYclid: true, searchReferrer: true}]
  }))});
  const frequency = {results: ['product-fast', 'product-spaced'].map((name, i) => ({
    case: name, startedAt: timestamp, passed: true, beforeConsent: 0, intervalMs: i ? 2000 : 300,
    modelResults: Object.fromEntries(models.map(model => [model, {attempts: 1, responses: 1}]))
  }))};
  const reports = {
    unit: 'ℹ tests 18\nℹ pass 18\nℹ fail 0\n',
    'desktop-offline': sizes(1440, 900),
    'mobile-offline': sizes(390, 844),
    'attribution-gate-offline': {mode: 'offline-stub', results: gate.map(name => ({
      case: name, sdkStubAttempts: Number(name === 'direct' || name === 'internal')
    }))},
    'attribution-probe-offline': attribution('offline-stub', 'stub'),
    'frequency-offline': {...frequency, mode: 'offline-stub'},
    'goals-and-background-live': {...sizes(1440, 900), mode: 'real-sdk', sdkDiagnostics: [
      {pathGroup: 'aabbccddeeff1234', resourceType: 'document', path: '/metrika/not-for-export?token=secret'}
    ]},
    'attribution-live': attribution('real-sdk', 200),
    'frequency-live': {...frequency, mode: 'real-sdk'}
  };
  const manifest = {commit, runs: Object.keys(reports).map(name => ({name, exitCode: 0}))};
  return {manifest, reports};
}

test('nine consistent artifacts never imply cabinet confirmation or publication readiness', () => {
  const {manifest, reports} = fixture();
  const audit = summarize(manifest, reports, commit);
  assert.equal(audit.allReportsConsistent, true);
  assert.equal(audit.cabinetConfirmed, false);
  assert.equal(audit.release, 'NOT READY');
  assert.equal(audit.runs['goals-and-background-live'].details.blockedSdk[0].path, '/metrika/[redacted]');
  assert.ok(!JSON.stringify(audit).includes('secret'));
});

test('exit code zero cannot mask mismatched model counts, duplicate cases or missing reports', () => {
  const {manifest, reports} = fixture();
  delete reports.unit;
  reports['goals-and-background-live'].checks.models['side:plastik'].http2xx = 0;
  reports['attribution-live'].results = [...reports['attribution-live'].results, {case: 'direct', passed: true}];
  const audit = summarize(manifest, reports, commit);
  assert.equal(audit.allReportsConsistent, false);
  assert.equal(audit.runs.unit.status, 'unverified');
  assert.equal(audit.runs['goals-and-background-live'].status, 'inconsistent-or-failed');
  assert.equal(audit.runs['attribution-live'].status, 'inconsistent-or-failed');
});

test('records from a different commit do not pass provenance validation', () => {
  const {manifest, reports} = fixture();
  const audit = summarize(manifest, reports, 'a'.repeat(40));
  assert.equal(audit.provenance, false);
  assert.ok(Object.values(audit.runs).every(run => run.status === 'unverified'));
});
