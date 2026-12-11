#!/usr/bin/env node
/**
 * Phase 3 test report: runs every automated test (the same files as
 * `npm test`) and reports PASS/FAIL for the live tests L1 to L12 of
 * docs/PHASE3_LIVE_TESTS.md.
 *
 *   npm run test:phase3              # print the report, write docs/PHASE3_TEST_REPORT.md
 *   npm run test:phase3 -- --no-write  # print only
 *
 * How a test counts towards an L-case:
 *   - "scenario" tests: tests/phase3Live.test.mjs, named "L<n>: …". They run
 *     the real AveoOps code end to end against an in-memory Jira site.
 *   - "supporting" tests: the unit tests, assigned below by file and name.
 * An L-case passes when it has at least one scenario test and every test
 * assigned to it passed. The exit code is 1 when anything failed.
 *
 * Nothing here talks to Jira or Forge: no network, no credentials.
 */
import { run } from 'node:test';
import { readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const testsDir = join(root, 'tests');
const reportPath = join(root, 'docs', 'PHASE3_TEST_REPORT.md');
const write = !process.argv.includes('--no-write');

/** What each live test checks, and what only the real site can still show. */
const CASES = {
  L1: { title: 'First escalation at a predicted delay of 5 min', live: 'Done on the site (TURN-41). Nothing more needed.' },
  L2: { title: 'Worse delay: comment on the existing escalation, no duplicate', live: 'Read TURN-41: one "delay growing" comment per new 5-min level, no second Delay Escalation for TURN-28.' },
  L3: { title: 'Recovery: only AveoOps flags removed, escalation stays open', live: 'Optional: the same logic ran here against the real code.' },
  L4: { title: 'Closed escalation + new crossing = new episode', live: 'Optional (needs closing an escalation on the site: your call).' },
  L5: { title: 'Task not started 5 min after plan is flagged', live: 'Optional: the real 5-min scheduled trigger cadence.' },
  L6: { title: 'Human flags are never removed', live: 'Optional.' },
  L7: { title: 'Jira task changes reach the forecast and the page', live: 'B2: a log line "Trigger: TURN-… changed" after a board move (event delivery and filter expression).' },
  L8: { title: 'Queue coalescing', live: 'Logs during a real create: one evaluation, the rest "already queued".' },
  L9: { title: 'No infinite processing or escalation loop', live: 'B1: `selfGenerated` in the trigger marker after AveoOps flags something (readiness tab).' },
  L10: { title: 'What-if never writes', live: 'None: the what-if is the same read-only code path.' },
  L11: { title: 'Escalations, links, comments and flags visible in Jira', live: 'JQL on the site: `issuetype = "Delay Escalation"` and `Flagged is not EMPTY`.' },
  L12: { title: 'Readiness and Phase 0 to 2 regression', live: 'Readiness tab on the site: the scheduled marker shows `sweep { queued, error: null }`.' },
};

/**
 * Supporting unit tests: [file, name pattern, L-cases]. First match wins.
 * Files not listed here (Phase 0 to 2) count towards L12.
 */
const SUPPORT = [
  ['escalationRules', /exactly at 5 min|opening at|below the threshold|levels:|latched|missing turnaround comment/, ['L1']],
  ['escalationRules', /^worse:/, ['L2']],
  ['escalationRules', /^recovery:|completed turnaround/, ['L3']],
  ['escalationRules', /closed|crossing again/, ['L4']],
  ['escalationRules', /task flag:/, ['L5']],
  ['escalationRules', /turnaround flag cycles/, ['L3', 'L6']],
  ['escalationRules', /what-if/, ['L10']],
  ['escalationRules', /cause:/, ['L11']],
  ['escalationRules', /./, ['L9']],
  ['escalationText', /./, ['L11']],
  ['escalationEffects', /X17/, ['L2', 'L9']],
  ['escalationEffects', /./, ['L9']],
  ['escalationFlags', /F8|F9/, ['L5']],
  ['escalationFlags', /F11/, ['L3']],
  ['escalationFlags', /F3|F4|F10|F13|decideFlag|Turnaround completed/, ['L6']],
  ['escalationFlags', /F6|Flagged field missing/, ['L11']],
  ['escalationFlags', /./, ['L9']],
  ['escalationOrchestration', /trigger loop guard|lease|rounds|duplicated sweep/, ['L9']],
  ['escalationOrchestration', /^trigger|revision bump/, ['L7']],
  ['escalationOrchestration', /coalescing|clears `pending:`/, ['L8']],
  ['escalationOrchestration', /^sweep:/, ['L5', 'L9']],
  ['escalationOrchestration', /what-if/, ['L10']],
  ['escalationOrchestration', /^stale/, ['L9', 'L12']],
  ['escalationOrchestration', /summary/, ['L11']],
  ['escalationOrchestration', /./, ['L9']],
  ['taskActionFlow', /Phase 3/, ['L1']],
  ['polling', /./, ['L7', 'L12']],
];

function casesFor(file, name) {
  const stem = basename(file).replace(/\.test\.mjs$/, '');
  if (stem === 'phase3Live') {
    const id = name.match(/^(L\d+)\b/)?.[1];
    return id ? { kind: 'scenario', ids: [id] } : { kind: 'scenario', ids: [] };
  }
  const rule = SUPPORT.find(([candidate, pattern]) => candidate === stem && pattern.test(name));
  return { kind: 'supporting', ids: rule ? rule[2] : ['L12'] };
}

// --- Run ---------------------------------------------------------------------------------------------

const files = readdirSync(testsDir)
  .filter((name) => name.endsWith('.test.mjs'))
  .map((name) => join(testsDir, name));

const results = [];
const stream = run({
  files,
  concurrency: true,
  execArgv: ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', '--disable-warning=ExperimentalWarning'],
});
stream.on('test:pass', (event) => {
  if (event.nesting === 0 && event.details?.type !== 'suite') results.push({ file: event.file, name: event.name, ok: true });
});
stream.on('test:fail', (event) => {
  if (event.nesting !== 0) return;
  const error = event.details?.error;
  const message = String(error?.cause?.message ?? error?.message ?? error ?? 'failed').split('\n').slice(0, 6).join('\n');
  results.push({ file: event.file ?? '(file)', name: event.name, ok: false, message });
});
// Drain the stream (the events above are what we need).
for await (const _ of stream) {
  // nothing
}

// --- Group ---------------------------------------------------------------------------------------------

const byCase = Object.fromEntries(Object.keys(CASES).map((id) => [id, { scenario: [], supporting: [] }]));
for (const result of results) {
  const { kind, ids } = casesFor(result.file, result.name);
  for (const id of ids) byCase[id]?.[kind].push(result);
}
const verdict = (id) => {
  const { scenario, supporting } = byCase[id];
  if (scenario.length === 0) return 'NO TEST';
  return [...scenario, ...supporting].every((result) => result.ok) ? 'PASS' : 'FAIL';
};
const count = (list) => `${list.filter((result) => result.ok).length}/${list.length}`;
const failed = results.filter((result) => !result.ok);
const allPass = failed.length === 0 && Object.keys(CASES).every((id) => verdict(id) === 'PASS');

// --- Print ---------------------------------------------------------------------------------------------

const pad = (text, width) => String(text).padEnd(width);
console.log('\nAveoOps Phase 3: automated live-test report');
console.log(`${results.length} tests run, ${results.length - failed.length} passed, ${failed.length} failed\n`);
console.log(`${pad('Case', 5)} ${pad('Result', 8)} ${pad('Scenario', 9)} ${pad('Unit', 7)} What it checks`);
console.log('-'.repeat(100));
for (const [id, info] of Object.entries(CASES)) {
  const { scenario, supporting } = byCase[id];
  console.log(`${pad(id, 5)} ${pad(verdict(id), 8)} ${pad(count(scenario), 9)} ${pad(count(supporting), 7)} ${info.title}`);
}
if (failed.length > 0) {
  console.log('\nFailures:');
  for (const result of failed) console.log(`  ✖ ${basename(result.file)}: ${result.name}\n    ${result.message.replaceAll('\n', '\n    ')}`);
}
console.log(`\nOverall: ${allPass ? 'PASS' : 'FAIL'}`);

// --- Markdown report ----------------------------------------------------------------------------------------

if (write) {
  const lines = [];
  const now = new Date();
  lines.push('# AveoOps Phase 3: automated test report', '');
  lines.push(
    `Generated ${now.toISOString().slice(0, 16).replace('T', ' ')} UTC by \`npm run test:phase3\` · Node ${process.version} · ` +
      `**${results.length - failed.length}/${results.length} tests passed** · Overall: **${allPass ? 'PASS' : 'FAIL'}**`,
    '',
  );
  lines.push(
    'Every case runs the real AveoOps code (crew actions, Jira trigger, queue consumer, escalation engine, Forge adapter, sweep, page service) against an in-memory Jira site seeded like the live test data (TURN-28, AI505, VT-ABC; first escalation TURN-41). No real site, network or credentials are used. See [PHASE3_TEST_AUTOMATION.md](PHASE3_TEST_AUTOMATION.md) for how it works.',
    '',
  );
  lines.push('| Case | Result | Scenario tests | Unit tests | What it checks | Still needs the live site |', '| --- | --- | --- | --- | --- | --- |');
  for (const [id, info] of Object.entries(CASES)) {
    const { scenario, supporting } = byCase[id];
    lines.push(`| ${id} | **${verdict(id)}** | ${count(scenario)} | ${count(supporting)} | ${info.title} | ${info.live} |`);
  }
  lines.push('', '## Scenario tests', '');
  for (const id of Object.keys(CASES)) {
    for (const result of byCase[id].scenario) lines.push(`- ${result.ok ? '✅' : '❌'} ${result.name}`);
  }
  if (failed.length > 0) {
    lines.push('', '## Failures', '');
    for (const result of failed) lines.push(`- **${basename(result.file)}**: ${result.name}`, '', '  ```', `  ${result.message.replaceAll('\n', '\n  ')}`, '  ```');
  }
  lines.push('', '## Unit tests by file', '', '| File | Passed |', '| --- | --- |');
  const byFile = new Map();
  for (const result of results) {
    const name = basename(result.file);
    byFile.set(name, [...(byFile.get(name) ?? []), result]);
  }
  for (const [name, list] of [...byFile.entries()].sort()) lines.push(`| ${name} | ${count(list)} |`);
  lines.push('');
  writeFileSync(reportPath, lines.join('\n'), 'utf8');
  console.log(`Report written to docs/${basename(reportPath)}`);
}

process.exitCode = allPass ? 0 : 1;
