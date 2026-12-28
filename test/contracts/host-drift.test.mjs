/**
 * Phase 5 contracts: host-drift classification (L1 / L2 / L3 / SKIP) on synthetic
 * baselines and on the real installed asar.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { HOST_ASAR, extractBaseline } from '../../scripts/asar-read.mjs';
import {
  CRITICAL_TOKENS,
  DARK_SELECTOR,
  EXIT_CODES,
  LEGACY_SLOT,
  classifyDrift,
} from '../../scripts/host-drift.mjs';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const baseline = JSON.parse(readFileSync(join(ROOT, 'docs', 'reference', 'host-baseline.json'), 'utf8'));
const clone = () => JSON.parse(JSON.stringify(baseline));
const codes = (report) => report.findings.map((finding) => finding.code);
const script = join(ROOT, 'scripts', 'host-drift.mjs');

test('host-drift: identical baselines are L1 with no findings', () => {
  const report = classifyDrift(baseline, clone());
  assert.equal(report.level, 'L1');
  assert.equal(report.exitCode, EXIT_CODES.L1);
  assert.deepEqual(report.findings, []);
  assert.equal(report.legacy.slot, LEGACY_SLOT);
  assert.equal(report.legacy.present, true);
  assert.equal(report.legacy.legacyMarker, true);
});

test('host-drift L1: version change inside the range, asar bytes and added tokens are compatible', () => {
  const current = clone();
  current.host.version = '0.4.0-rc.2';
  current.source.asarBytes += 1;
  current.tokens.light['--dsw-new-token'] = '1px solid';
  current.tokens.dark['--dsw-new-token'] = '1px solid';
  const report = classifyDrift(baseline, current);
  assert.equal(report.level, 'L1');
  assert.equal(report.exitCode, 0);
  assert.ok(codes(report).includes('host-version-changed'));
  assert.ok(codes(report).includes('asar-bytes-changed'));
  assert.ok(codes(report).includes('token-added'));
});

test('host-drift L2: token value change, legacy summary change and optional additions need attention', () => {
  const value = clone();
  value.tokens.light['--dsw-alias-bg-base'] = 'rgb(1, 2, 3)';
  let report = classifyDrift(baseline, value);
  assert.equal(report.level, 'L2');
  assert.equal(report.exitCode, EXIT_CODES.L2);
  assert.ok(codes(report).includes('token-value-changed'));
  assert.ok(report.findings.find((f) => f.code === 'token-value-changed').details.length > 0);

  const legacy = clone();
  legacy.slots[LEGACY_SLOT].summary = 'Legacy external Session menu rows, reworded by the host';
  report = classifyDrift(baseline, legacy);
  assert.equal(report.level, 'L2');
  assert.ok(codes(report).includes('slot-summary-changed'));
  assert.ok(report.legacy.findings.some((f) => f.code === 'slot-summary-changed' && f.legacy === true));
  assert.equal(report.legacy.legacyMarker, true);

  const marker = clone();
  marker.slots[LEGACY_SLOT].summary = 'External Session menu rows';
  report = classifyDrift(baseline, marker);
  assert.equal(report.level, 'L2');
  assert.ok(codes(report).includes('legacy-marker-lost'));
  assert.equal(report.legacy.legacyMarker, false);

  const optional = clone();
  optional.slots['settings.section'].registerOptions.push({ name: 'hint', requirement: 'optional', type: 'string' });
  report = classifyDrift(baseline, optional);
  assert.equal(report.level, 'L2');
  assert.ok(codes(report).includes('slot-register-option-added'));

  const payload = clone();
  payload.events['agent/status'].payload.extra = 'string';
  report = classifyDrift(baseline, payload);
  assert.equal(report.level, 'L2');
  assert.ok(codes(report).includes('event-payload-added'));

  const occupants = clone();
  occupants.slots[LEGACY_SLOT].occupants = ['some-package SomeRow id \'row\''];
  report = classifyDrift(baseline, occupants);
  assert.equal(report.level, 'L2');
  assert.ok(codes(report).includes('slot-occupants-added'));
  assert.ok(report.legacy.findings.some((f) => f.code === 'slot-occupants-added'));

  const tokenRemoved = clone();
  delete tokenRemoved.tokens.light['--dsw-alias-bg-mask-1'];
  report = classifyDrift(baseline, tokenRemoved);
  assert.equal(report.level, 'L2');
  assert.ok(codes(report).includes('token-removed'));
});

test('host-drift L3: missing slot, event, subscribe, dark selector, critical token or out-of-range version', () => {
  const cases = [
    ['slot-missing', (c) => { delete c.slots['settings.section.icon']; }],
    ['slot-kind-changed', (c) => { c.slots['settings.section'].kind = 'single'; }],
    ['slot-owner-props-changed', (c) => { c.slots['settings.section'].ownerProps = ['changed']; }],
    ['slot-register-option-removed', (c) => { c.slots['settings.section'].registerOptions = c.slots['settings.section'].registerOptions.filter((o) => o.name !== 'label'); }],
    ['slot-required-option-added', (c) => { c.slots['settings.section'].registerOptions.push({ name: 'required-new', requirement: 'required', type: 'string' }); }],
    ['event-missing', (c) => { c.events['agent/status'].found = false; }],
    ['event-signature-changed', (c) => { c.events['session/event'].signature = 'changed'; }],
    ['event-payload-removed', (c) => { delete c.events['agent/disposed'].payload.agent; }],
    ['question-prepend-option-missing', (c) => { c.events['user-questions/request'].listenerOption.found = false; }],
    ['session-query-missing', (c) => { c.sessionQuery.found = false; }],
    ['uisession-subscribe-missing', (c) => { c.clientContext.activeSessionId.alternatives.uiSession.subscribe.found = false; }],
    ['uisession-subscribe-signature-changed', (c) => { c.clientContext.activeSessionId.alternatives.uiSession.subscribe.signature = 'subscribe(fn: (value: T) => void): () => void'; }],
    ['uisession-subscribe-returns-changed', (c) => { c.clientContext.activeSessionId.alternatives.uiSession.subscribe.returns = '{ dispose(): void }'; }],
    ['uiworkspace-open-session-missing', (c) => { c.clientContext.uiWorkspace.openSession.found = false; }],
    ['dark-selector-missing', (c) => { c.tokens.selectors = c.tokens.selectors.map((s) => (s.selector === DARK_SELECTOR ? { ...s, selector: 'body.dark' } : s)); }],
    ['critical-token-missing', (c) => { delete c.tokens.light[CRITICAL_TOKENS[0]]; }],
    ['token-prefix-changed', (c) => { c.tokens.prefix = '--dsh-'; }],
    ['host-version-out-of-range', (c) => { c.host.version = '0.5.0'; }],
  ];
  for (const [expected, mutate] of cases) {
    const current = clone();
    mutate(current);
    const report = classifyDrift(baseline, current);
    assert.equal(report.level, 'L3', `${expected}: expected L3, got ${report.level}`);
    assert.equal(report.exitCode, 1, `${expected}: exit code`);
    assert.ok(codes(report).includes(expected), `${expected}: findings = ${codes(report).join(', ')}`);
  }
});

test('host-drift CLI: the real asar against the checked-in baseline is L1 exit 0 (or SKIP exit 3 without asar)', () => {
  const run = spawnSync(process.execPath, [script], { cwd: ROOT, encoding: 'utf8' });
  if (existsSync(HOST_ASAR)) {
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.ok(run.stdout.includes('host-drift:'), run.stdout);
    assert.ok(run.stdout.includes('L1'), run.stdout);
    assert.ok(run.stdout.includes('LEGACY'), run.stdout);
    const json = spawnSync(process.execPath, [script, '--json'], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(json.status, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.level, 'L1');
    assert.equal(parsed.exitCode, 0);
    assert.equal(parsed.legacy.slot, LEGACY_SLOT);
    const direct = classifyDrift(baseline, extractBaseline(HOST_ASAR));
    assert.equal(direct.level, 'L1');
  } else {
    assert.equal(run.status, 3, 'without an asar the check prints SKIP and exits 3');
    assert.ok(run.stdout.includes('SKIP'));
  }
});

test('host-drift CLI: missing baseline or missing asar prints SKIP and exits 3', () => {
  const missingAsar = spawnSync(process.execPath, [script], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, DSH_APP_ASAR: join(ROOT, 'does-not-exist', 'app.asar') },
  });
  assert.equal(missingAsar.status, 3, missingAsar.stderr || missingAsar.stdout);
  assert.ok(missingAsar.stdout.includes('SKIP'));

  const missingBaseline = spawnSync(process.execPath, [script, '--baseline', join(ROOT, 'does-not-exist', 'baseline.json')], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(missingBaseline.status, 3, missingBaseline.stderr || missingBaseline.stdout);
  assert.ok(missingBaseline.stdout.includes('SKIP'));
});
