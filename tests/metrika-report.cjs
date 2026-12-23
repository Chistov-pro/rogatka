// Read the audit bundle without a browser, network requests or access to the cabinet.
const fs = require('node:fs');
const path = require('node:path');
const {sdkDiagnosticPath} = require('./metrika-live.cjs');

const goals = ['product_view', 'request_offer', 'phone_click', 'telegram_click',
  'whatsapp_click', 'max_click', 'email_click'];
const models = ['side:plastik', 'side:fanera', 'vertical:plastik', 'vertical:fanera'];
const gateCases = ['direct', 'internal', 'utm', 'utm-extra-field', 'yclid',
  'organic-yandex', 'organic-google'];
const sourceCases = ['direct', 'utm', 'yclid', 'organic-yandex', 'organic-google'];
const frequencyCases = ['product-fast', 'product-spaced'];
const runs = ['unit', 'desktop-offline', 'mobile-offline', 'attribution-gate-offline',
  'attribution-probe-offline', 'frequency-offline', 'goals-and-background-live',
  'attribution-live', 'frequency-live'];

const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const timestamp = value => typeof value === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) ? value : null;
const goalCounts = checks => Object.fromEntries(goals.map(name => [name, {
  attempts: count(checks?.goalNetwork?.[name]?.attempts),
  http2xx: count(checks?.goalNetwork?.[name]?.http2xx)
}]));

function foreground(report, mode, width, height) {
  const c = report?.checks;
  const network = goalCounts(c);
  const details = {
    viewport: {width: count(report?.viewport?.width), height: count(report?.viewport?.height)},
    beforeCookies: count(c?.cookiesBeforeConsent?.analytics),
    acceptedCookies: count(c?.cookiesAccepted?.analytics),
    afterCookies: count(c?.cookiesWithdrawn?.analytics),
    afterWithdrawalRequests: count(c?.withdrawnAttempts),
    repeatedViews: count(c?.repeatViewAttempts),
    reaccepted: c?.reacceptWatchHttp2xx === true,
    goals: network,
    markers: Array.isArray(report?.requests) && report.requests.length &&
      report.requests.every(row => count(row?.leakedMarkers) !== null)
      ? report.requests.reduce((sum, row) => sum + row.leakedMarkers, 0) : null,
    models: Object.fromEntries(models.map(name => [name, {
      attempts: count(c?.models?.[name]?.attempts), http2xx: count(c?.models?.[name]?.http2xx),
      elapsedMs: Array.isArray(c?.models?.[name]?.elapsedMs)
        ? c.models[name].elapsedMs.filter(value => count(value) !== null) : []
    }]))
  };
  const passed = report?.mode === mode && details.viewport.width === width &&
    details.viewport.height === height && c?.bannerFitsViewport === true && c?.offerDialogOpened === true &&
    details.beforeCookies === 0 && details.afterCookies === 0 && details.markers === 0 &&
    details.afterWithdrawalRequests === 0 && details.repeatedViews === 0 && details.reaccepted &&
    Object.entries(network).every(([name, v]) => v.attempts === v.http2xx &&
      v.http2xx === (name === 'product_view' ? 4 : 1)) &&
    Object.values(details.models).every(v => v.attempts === 1 && v.http2xx === 1);
  if (mode === 'real-sdk') {
    details.startedAt = timestamp(report?.startedAt);
    details.blockedSdk = summarizeSdk(report?.sdkDiagnostics);
  }
  return {passed, details};
}

function summarizeSdk(rows) {
  const result = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!/^[a-f0-9]{16}$/.test(row?.pathGroup ?? '')) continue;
    const type = ['image', 'document', 'script', 'fetch', 'xhr'].includes(row.resourceType) ? row.resourceType : 'other';
    const sdkPath = typeof row.path === 'string' && row.path.startsWith('/metrika/')
      ? sdkDiagnosticPath(new URL('https://mc.yandex.ru' + row.path)) : '[redacted]';
    const key = row.pathGroup + ':' + type;
    const item = result.get(key) || {type, path: sdkPath, attempts: 0};
    item.attempts++;
    result.set(key, item);
  }
  return [...result.values()];
}

function cases(report, wanted, mode, group) {
  const records = Array.isArray(report?.results) ? report.results : [];
  const details = wanted.map(name => {
    const matches = records.filter(record => record?.case === name);
    if (matches.length !== 1) return {case: name, passed: false};
    const r = matches[0];
    if (group === 'gate') {
      const allowedCases = report.profile === 'review-candidate'
        ? ['direct', 'internal', 'utm', 'organic-yandex', 'organic-google'] : ['direct', 'internal'];
      const expected = allowedCases.includes(name) ? 1 : 0;
      return {case: name, passed: r.sdkStubAttempts === expected &&
        (r.passed === undefined || r.passed === true)};
    }
    const item = {case: name, startedAt: timestamp(r.startedAt), passed: r.passed === true && r.beforeConsent === 0};
    if (group === 'source') {
      const hits = Array.isArray(r.rows) ? r.rows.filter(row => row?.path === '/watch/115158814' &&
        (mode === 'real-sdk' ? count(row.result) >= 200 && count(row.result) < 300 : row.result === 'stub')) : [];
      item.hitsWithExpectedFields = hits.filter(row => row.pagePath === true && row.expectedQuery === true &&
        (name !== 'utm' || ['utm_source', 'utm_medium', 'utm_campaign'].every(
          key => Array.isArray(row.utmFields) && row.utmFields.includes(key))) &&
        (name !== 'yclid' || row.syntheticYclid === true) &&
        (!name.startsWith('organic-') || row.searchReferrer === true)).length;
      item.passed = item.passed && r.wireEvidence === true && item.hitsWithExpectedFields > 0;
    }
    if (group === 'frequency') {
      item.intervalMs = count(r.intervalMs);
      item.models = Object.fromEntries(models.map(model => [model, {
        attempts: count(r.modelResults?.[model]?.attempts), responses: count(r.modelResults?.[model]?.responses),
        elapsedMs: Array.isArray(r.modelResults?.[model]?.elapsedMs)
          ? r.modelResults[model].elapsedMs.filter(value => count(value) !== null) : []
      }]));
      item.passed = item.passed && item.intervalMs === (name === 'product-fast' ? 300 : 2000) &&
        Object.values(item.models).every(model => model.attempts === 1 && model.responses === 1);
    }
    return item;
  });
  return {passed: report?.mode === mode && records.length === wanted.length && details.every(row => row.passed), details};
}

function unitSummary(log) {
  const total = Number(log?.match(/^(?:ℹ|#) tests (\d+)\s*$/m)?.[1]);
  const passed = Number(log?.match(/^(?:ℹ|#) pass (\d+)\s*$/m)?.[1]);
  const failed = Number(log?.match(/^(?:ℹ|#) fail (\d+)\s*$/m)?.[1]);
  return {passed: total > 0 && total === passed && failed === 0,
    details: {total: count(total), passed: count(passed), failed: count(failed)}};
}

function summarize(manifest, reports, expectedCommit) {
  const commit = /^[a-f0-9]{40}$/.test(manifest?.commit ?? '') ? manifest.commit : null;
  const provenance = !!commit && (!expectedCommit || commit === expectedCommit);
  const statuses = Array.isArray(manifest?.runs) ? manifest.runs : [];
  const evaluated = {};
  for (const name of runs) {
    const report = reports[name];
    const selected = statuses.filter(row => row?.name === name);
    const exitCode = selected.length === 1 ? count(selected[0].exitCode) : null;
    const mode = name.endsWith('-live') ? 'real-sdk' : 'offline-stub';
    let result;
    if (name === 'unit') result = unitSummary(report);
    else if (['desktop-offline', 'mobile-offline', 'goals-and-background-live'].includes(name)) {
      result = name === 'mobile-offline' ? foreground(report, mode, 390, 844) : foreground(report, mode, 1440, 900);
    } else if (name === 'attribution-gate-offline') result = cases(report, gateCases, mode, 'gate');
    else if (name.startsWith('attribution-')) result = cases(report, sourceCases, mode, 'source');
    else result = cases(report, frequencyCases, mode, 'frequency');
    evaluated[name] = {exitCode, status: !provenance || report == null || exitCode === null
      ? 'unverified' : exitCode !== 0 || !result.passed ? 'inconsistent-or-failed' : 'confirmed-in-bundle',
    details: result.details};
  }
  return {commit, provenance, allReportsConsistent: Object.values(evaluated)
    .every(run => run.status === 'confirmed-in-bundle'), cabinetConfirmed: false, release: 'NOT READY',
  runs: evaluated};
}

function main(directory, expectedCommit) {
  if (!directory || (expectedCommit && !/^[a-f0-9]{40}$/.test(expectedCommit))) {
    throw new Error('Usage: node tests/metrika-report.cjs <audit-directory> [expected-commit]');
  }
  const read = filename => {
    try { return fs.readFileSync(path.join(directory, filename), 'utf8').replace(/^\uFEFF/, ''); }
    catch { return undefined; }
  };
  const json = filename => {
    try { return JSON.parse(read(filename)); } catch { return undefined; }
  };
  // Use fixed filenames, never a path taken from the imported manifest.
  const reports = Object.fromEntries(runs.map(name => [name, name === 'unit' ? read('unit.txt') : json(name + '.json')]));
  const summary = summarize(json('manifest.json'), reports, expectedCommit);
  console.log(JSON.stringify(summary, null, 2));
  if (!summary.allReportsConsistent) process.exitCode = 1;
}

module.exports = {summarize};
if (require.main === module) {
  try { main(process.argv[2], process.argv[3]); } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
