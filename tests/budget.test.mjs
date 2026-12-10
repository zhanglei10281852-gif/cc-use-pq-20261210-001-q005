import assert from 'node:assert/strict';
import { test } from 'node:test';
import { adjudicateBudget } from '../src/release/budget.mjs';
import { analyzeCycle } from '../src/trace/cycle.mjs';
import { compareCase } from '../src/release/decision.mjs';
import { loadElf } from '../src/elf/controller.mjs';
import { loadSuite, normalizeSuite } from '../src/contract/suite.mjs';

const { description } = await loadElf('build/throughput-reference.elf');
const byEvent = new Map(description.probes.map((probe) => [probe.event, probe.pc]));

const frame = (pc) =>
  'Trace 0: 0x700000000000 [0000000000000000/' + pc.padStart(16, '0') +
  '/1040c0b3/00000201] p\n';
// Well-formed 16-hex-digit guest PC that matches the trace grammar but is not
// a probe address, so it parses as an executed instruction without an event.
const outsider = '0000000000401200';
function traceFor(events, outsidersBefore = 0, outsidersAfter = 0) {
  return Buffer.from(
    frame(outsider).repeat(outsidersBefore) +
    events.map((event) => frame(byEvent.get(event))).join('') +
    frame(outsider).repeat(outsidersAfter),
  );
}
const golden = ['begin', 'valid', 'optical', 'commit', 'end'];

test('budget counts only instructions attributed to the scan round', () => {
  const capture = {
    trace: traceFor(golden, 50, 30),
    stdout: 'optical\n', exitCode: 0, signal: null, termination: 'complete',
  };
  const analysis = analyzeCycle(description, capture);
  assert.equal(analysis.instructionCount, 85);
  assert.equal(analysis.cycleInstructionCount, 5);
  assert.deepEqual(analysis.rounds, [{
    beginLine: 51, endLine: 55, instructions: 5, complete: true,
  }]);
  assert.equal(adjudicateBudget(analysis, 5).verdict, 'within');
  assert.equal(adjudicateBudget(analysis, 4).verdict, 'over');
});

test('a closed round at exactly the budget limit is within budget', () => {
  const analysis = analyzeCycle(description, {
    trace: traceFor(golden), stdout: 'optical\n', exitCode: 0, signal: null, termination: 'complete',
  });
  assert.equal(adjudicateBudget(analysis, 5).verdict, 'within');
});

test('a truncated trace that already crossed the budget is proven over', () => {
  // Open round: begin, valid, optical, then many non-probe in-round instructions.
  const open = Buffer.concat([
    traceFor(['begin', 'valid', 'optical']),
    Buffer.from(frame(outsider).repeat(997)),
  ]);
  const analysis = analyzeCycle(description, {
    trace: open, stdout: '', exitCode: null, signal: 'SIGKILL', termination: 'trace-limit',
  });
  assert.equal(analysis.state, 'insufficient');
  assert.equal(analysis.rounds[0].complete, false);
  assert.equal(analysis.rounds[0].instructions, 1000);
  const over = adjudicateBudget(analysis, 500);
  assert.equal(over.verdict, 'over');
  assert.match(over.reason, /already executed 1000/);
  const undecided = adjudicateBudget(analysis, 2000);
  assert.equal(undecided.verdict, 'inconclusive');
  assert.match(undecided.reason, /still open/);
});

test('an open round that has not crossed the budget stays inconclusive', () => {
  const analysis = analyzeCycle(description, {
    trace: traceFor(['begin', 'valid', 'optical']),
    stdout: '', exitCode: 71, signal: null, termination: 'guest-error',
  });
  assert.deepEqual(analysis.rounds.map((r) => r.complete), [false]);
  const verdict = adjudicateBudget(analysis, 500);
  assert.equal(verdict.verdict, 'inconclusive');
  assert.equal(verdict.rounds[0].verdict, null);
});

test('no scan-begin observed yields an inconclusive budget, never an over', () => {
  const analysis = analyzeCycle(description, {
    trace: Buffer.from(frame(outsider).repeat(10)),
    stdout: '', exitCode: 71, signal: null, termination: 'guest-error',
  });
  assert.equal(adjudicateBudget(analysis, 1).verdict, 'inconclusive');
});

test('each round is adjudicated on its own instructions, never on another round', () => {
  // Two rounds: a small compliant one, then a large one. Round one's budget
  // cannot be consumed by round two's instructions.
  const firstRound = traceFor(['begin', 'valid', 'optical', 'commit', 'end']);
  const secondRound = Buffer.concat([
    traceFor(['begin', 'valid', 'battery', 'commit']),
    Buffer.from(frame(outsider).repeat(50)),
    traceFor(['end']),
  ]);
  const analysis = analyzeCycle(description, {
    trace: Buffer.concat([firstRound, secondRound]),
    stdout: 'optical\nbattery\n', exitCode: 0, signal: null, termination: 'complete',
  });
  assert.equal(analysis.rounds.length, 2);
  assert.equal(analysis.rounds[0].instructions, 5);
  assert.equal(analysis.rounds[1].instructions, 55);
  const verdict = adjudicateBudget(analysis, 10);
  assert.equal(verdict.verdict, 'over');
  assert.deepEqual(verdict.rounds.map((round) => round.verdict), ['within', 'over']);
  // Startup/shutdown instructions outside any round never enter the totals.
  assert.equal(analysis.rounds.reduce((sum, round) => sum + round.instructions, 0), 60);
});

test('a second open round keeps proven and undecided overspends distinct', () => {
  const firstRound = traceFor(['begin', 'valid', 'optical', 'commit', 'end']);
  const openSecond = Buffer.concat([
    traceFor(['begin', 'valid']),
    Buffer.from(frame(outsider).repeat(30)),
  ]);
  const analysis = analyzeCycle(description, {
    trace: Buffer.concat([firstRound, openSecond]),
    stdout: 'optical\n', exitCode: null, signal: 'SIGKILL', termination: 'trace-limit',
  });
  assert.deepEqual(analysis.rounds.map((round) => round.complete), [true, false]);
  assert.equal(adjudicateBudget(analysis, 20).verdict, 'over');
  const undecided = adjudicateBudget(analysis, 100);
  assert.equal(undecided.verdict, 'inconclusive');
  assert.equal(undecided.rounds[1].verdict, null);
});

test('routing and budget gates are decided independently on the same evidence', () => {
  const reference = analyzeCycle(description, {
    trace: traceFor(golden), stdout: 'optical\n', exitCode: 0, signal: null, termination: 'complete',
  });
  const plan = {
    id: 'case-x',
    reading: { grams: 913, millivolts: 0, reflectance: 700, readable: true },
    expect: { route: 'optical', phase: 'valid', requireSamePath: true, budget: 4 },
  };
  // Candidate routes correctly but spends more in-round instructions.
  const busyTrace = Buffer.concat([
    traceFor(['begin', 'valid', 'optical', 'commit']),
    Buffer.from(frame(outsider).repeat(10)),
    traceFor(['end']),
  ]);
  const busy = analyzeCycle(description, {
    trace: busyTrace, stdout: 'optical\n', exitCode: 0, signal: null, termination: 'complete',
  });
  assert.equal(busy.route, 'optical');
  assert.equal(busy.phase, 'valid');
  const compared = compareCase(plan, reference, busy);
  assert.equal(compared.decision, 'blocked');
  assert.equal(compared.budget.candidate.verdict, 'over');
  assert.ok(compared.reasons.some((r) => r.code === 'instruction-budget'));
  assert.ok(!compared.reasons.some((r) => r.code === 'route' || r.code === 'phase'));
});

test('a truncated candidate proven over budget blocks despite unverifiable routing', () => {
  const reference = analyzeCycle(description, {
    trace: traceFor(golden), stdout: 'optical\n', exitCode: 0, signal: null, termination: 'complete',
  });
  const plan = {
    id: 'case-y',
    reading: { grams: 913, millivolts: 0, reflectance: 700, readable: true },
    expect: { route: 'optical', phase: 'valid', requireSamePath: true, budget: 100 },
  };
  const clipped = Buffer.concat([
    traceFor(['begin', 'valid', 'optical']),
    Buffer.from(frame(outsider).repeat(200)),
  ]);
  const candidate = analyzeCycle(description, {
    trace: clipped, stdout: '', exitCode: null, signal: 'SIGKILL', termination: 'trace-limit',
  });
  assert.equal(candidate.state, 'insufficient');
  assert.equal(candidate.rounds[0].instructions, 203);
  const compared = compareCase(plan, reference, candidate);
  assert.equal(compared.decision, 'blocked');
  assert.equal(compared.budget.candidate.verdict, 'over');
});

test('suite contract accepts an optional per-case instruction budget', async () => {
  const raw = JSON.parse(JSON.stringify((await loadSuite('fixtures/throughput.json'))));
  assert.ok(raw.cases.every((item) => item.expect.budget === 500));
  const reused = normalizeSuite(JSON.parse(JSON.stringify(raw)));
  assert.equal(reused.cases[0].expect.budget, 500);
  const withoutBudget = JSON.parse(JSON.stringify(raw));
  delete withoutBudget.cases[0].expect.budget;
  assert.equal(Object.hasOwn(normalizeSuite(withoutBudget).cases[0].expect, 'budget'), false);
  const bad = JSON.parse(JSON.stringify(raw));
  bad.cases[0].expect.budget = 0;
  assert.throws(() => normalizeSuite(bad), /expect.budget/);
});
