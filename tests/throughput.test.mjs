import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { Archive } from '../src/evidence/archive.mjs';
import { assess } from '../src/release/assess.mjs';
import { review } from '../src/evidence/review.mjs';
import { compareReports } from '../src/release/history.mjs';

const suitePath = 'fixtures/throughput.json';
const referencePath = 'build/throughput-reference.elf';
const rolloutPath = 'build/throughput-rollout.elf';
const busyPath = 'build/throughput-busy.elf';
const haltPath = 'build/throughput-halt.elf';
const reflective = 'reflective';

async function workspace(t) {
  const path = await mkdtemp(join(tmpdir(), 'sortline-throughput-'));
  t.after(() => rm(path, { force: true, recursive: true }));
  return path;
}

function budgetOf(report, caseId, role) {
  const item = report.cases.find((entry) => entry.id === caseId);
  return item.budget[role];
}

test('a busy round is proven over the instruction budget even from a 64 KiB tail-less trace', async (t) => {
  const root = await workspace(t);
  const archive = new Archive(join(root, 'evidence'));
  const request = { archive, suitePath, referencePath, candidatePath: busyPath };

  const full = await assess(request);
  assert.equal(full.report.summary.decision, 'blocked');
  assert.deepEqual(full.report.summary.budget, {
    budgeted: 5, within: 4, over: 1, inconclusive: 0,
  });
  const fullCase = full.report.cases.find((entry) => entry.id === reflective);
  assert.equal(fullCase.budget.candidate.verdict, 'over');
  assert.equal(fullCase.budget.candidate.rounds[0].complete, true);
  assert.ok(fullCase.budget.candidate.rounds[0].instructions > 500);
  // Routing was actually fine: only the budget gate blocked this case.
  assert.deepEqual(fullCase.reasons.map((reason) => reason.code), ['instruction-budget']);

  const clipped = await assess({ ...request, limits: { traceBytes: 64 * 1024 } });
  assert.equal(clipped.report.summary.decision, 'blocked');
  assert.deepEqual(clipped.report.summary.budget, {
    budgeted: 5, within: 4, over: 1, inconclusive: 0,
  });
  const clipCase = clipped.report.cases.find((entry) => entry.id === reflective);
  const candidate = clipCase.candidate;
  assert.equal(candidate.capture.traceBytes, 64 * 1024);
  assert.equal(candidate.capture.termination, 'trace-limit');
  assert.equal(candidate.analysis.state, 'insufficient');
  assert.equal(candidate.analysis.rounds[0].complete, false);
  assert.ok(candidate.analysis.rounds[0].instructions > 500);
  assert.equal(clipCase.budget.candidate.verdict, 'over');
  // Routing evidence is missing, but the budget gate independently blocks.
  assert.ok(clipCase.reasons.some((reason) => reason.code === 'unverified-observation'));
  assert.ok(clipCase.reasons.some((reason) => reason.code === 'instruction-budget'));

  const replayed = await review(archive, clipped.report.id);
  const replayedCase = replayed.results.find((entry) => entry.id === reflective);
  assert.equal(replayedCase.disposition, 'blocked');
  assert.deepEqual(replayedCase.budget, { budget: 500, reference: 'within', candidate: 'over' });
});

test('a short open round below budget is separately reported as inconclusive', async (t) => {
  const root = await workspace(t);
  const archive = new Archive(join(root, 'evidence'));
  const request = { archive, suitePath, referencePath, candidatePath: haltPath };

  const full = await assess(request);
  assert.equal(full.report.summary.decision, 'inconclusive');
  assert.deepEqual(full.report.summary.budget, {
    budgeted: 5, within: 4, over: 0, inconclusive: 1,
  });
  const item = full.report.cases.find((entry) => entry.id === reflective);
  assert.equal(item.budget.candidate.verdict, 'inconclusive');
  assert.equal(item.budget.candidate.rounds[0].complete, false);
  assert.ok(item.budget.candidate.rounds[0].instructions < 500);
  assert.equal(item.candidate.capture.termination, 'guest-error');
  assert.equal(item.candidate.capture.exitCode, 71);

  const clipped = await assess({ ...request, limits: { traceBytes: 64 * 1024 } });
  assert.equal(clipped.report.summary.decision, 'inconclusive');
  const clipItem = clipped.report.cases.find((entry) => entry.id === reflective);
  assert.equal(clipItem.budget.candidate.verdict, 'inconclusive');
  const replayed = await review(archive, clipped.report.id);
  assert.equal(replayed.results.find((entry) => entry.id === reflective).budget.candidate, 'inconclusive');
});

test('routing and budget gates stay independent: a phase fault blocks while budget stays within', async (t) => {
  const root = await workspace(t);
  const archive = new Archive(join(root, 'evidence'));
  const report = (await assess({ archive, suitePath, referencePath, candidatePath: rolloutPath })).report;
  assert.equal(report.summary.decision, 'blocked');
  assert.deepEqual(report.summary.budget, {
    budgeted: 5, within: 5, over: 0, inconclusive: 0,
  });
  const item = report.cases.find((entry) => entry.id === reflective);
  assert.equal(item.budget.candidate.verdict, 'within');
  assert.ok(item.reasons.some((reason) => reason.code === 'phase'));
});

test('budget adjudication and replay of five short cases finish inside the time budget', async (t) => {
  const root = await workspace(t);
  const archive = new Archive(join(root, 'evidence'));
  const request = { archive, suitePath, referencePath, candidatePath: busyPath };
  const started = performance.now();
  const created = await assess(request);
  const replayed = await review(archive, created.report.id);
  const elapsed = performance.now() - started;
  assert.equal(replayed.status, 'verified');
  assert.ok(elapsed < 30000, 'budget assessment plus replay took ' + elapsed + ' ms');
});

test('budget changes across candidate rollouts are visible in report comparison', async (t) => {
  const root = await workspace(t);
  const archive = new Archive(join(root, 'evidence'));
  const busy = await assess({ archive, suitePath, referencePath, candidatePath: busyPath });
  const clean = await assess({ archive, suitePath, referencePath, candidatePath: referencePath });
  const diff = await compareReports(archive, busy.report.id, clean.report.id);
  const changed = diff.cases.find((entry) => entry.id === reflective);
  assert.ok(changed.changes.includes('rounds'));
  assert.equal(changed.transition, 'cleared');
});
