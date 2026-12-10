import { sha256 } from '../contract/suite.mjs';
import { adjudicateBudget, hasBudget } from './budget.mjs';

export const decisionSchema = 2;
const severity = Object.freeze(['approved', 'inconclusive', 'blocked']);

function note(side, code, expected = null, observed = null) {
  return { side, code, expected, observed };
}

function sideCriteria(side, trace, contract) {
  if (trace.state !== 'verified') {
    return { verified: false, mismatches: [], reasons: [
      note(side, 'unverified-observation', 'verified cycle', trace.issueCounts),
    ] };
  }
  const mismatches = [];
  if (trace.phase !== contract.phase) {
    mismatches.push(note(side, 'phase', contract.phase, trace.phase));
  }
  if (trace.route !== contract.route) {
    mismatches.push(note(side, 'route', contract.route, trace.route));
  }
  return { verified: true, mismatches, reasons: [] };
}

// Routing and budget are independent gates sharing the same raw evidence.
// Budget verdicts are computed from per-round instruction attribution, so an
// open (truncated) round can still be proven over budget and must never be
// silently folded into the routing decision.
function sideBudget(side, trace, contract) {
  if (!hasBudget(contract)) return null;
  const verdict = adjudicateBudget(trace, contract.budget);
  return {
    side,
    budget: contract.budget,
    verdict: verdict.verdict,
    reason: verdict.reason,
    rounds: verdict.rounds,
    crossing: verdict.crossing,
  };
}

export function compareCase(casePlan, reference, candidate) {
  const contract = casePlan.expect;
  const control = sideCriteria('reference', reference, contract);
  const rollout = sideCriteria('candidate', candidate, contract);
  const reasons = [...control.reasons, ...control.mismatches, ...rollout.reasons, ...rollout.mismatches];
  let pathChanged = null;
  if (control.verified && rollout.verified) {
    pathChanged = reference.path.length !== candidate.path.length ||
      reference.path.some((event, index) => event !== candidate.path[index]);
    if (pathChanged && contract.requireSamePath) {
      reasons.push(note('comparison', 'path-changed', reference.path, candidate.path));
    }
  }

  const referenceBudget = sideBudget('reference', reference, contract);
  const candidateBudget = sideBudget('candidate', candidate, contract);
  const budget = referenceBudget || candidateBudget
    ? { reference: referenceBudget, candidate: candidateBudget }
    : null;
  if (budget) {
    for (const side of [referenceBudget, candidateBudget]) {
      if (side?.verdict === 'over') {
        reasons.push(note(side.side, 'instruction-budget', side.budget, side.rounds));
      }
    }
  }

  let decision = 'approved';
  // A proven budget overrun is independently actionable: it blocks even when
  // the truncated trace cannot confirm routing. Inconclusive only covers
  // observations that remain genuinely undecidable.
  const candidateBlocked = rollout.mismatches.length > 0 ||
    (control.mismatches.length === 0 && pathChanged && contract.requireSamePath) ||
    candidateBudget?.verdict === 'over';
  const referenceOver = referenceBudget?.verdict === 'over';
  const referenceUnverified = !control.verified || control.mismatches.length > 0 ||
    referenceBudget?.verdict === 'inconclusive';
  const candidateUnverified = !rollout.verified || candidateBudget?.verdict === 'inconclusive';
  if (candidateBlocked || referenceOver) {
    decision = 'blocked';
  } else if (referenceUnverified || candidateUnverified) {
    decision = 'inconclusive';
  }
  return { id: casePlan.id, decision, pathChanged, reasons, budget };
}

export function summarizeCases(comparisons) {
  if (comparisons.length === 0) throw new Error('cannot summarize an empty suite');
  const counts = { approved: 0, inconclusive: 0, blocked: 0 };
  const affected = [];
  const observedRoutes = new Map();
  const budgetCounts = { within: 0, over: 0, inconclusive: 0 };
  let budgeted = 0;
  for (const item of comparisons) {
    if (!Object.hasOwn(counts, item.decision)) throw new Error('unknown decision ' + item.decision);
    counts[item.decision] += 1;
    if (item.decision !== 'approved') affected.push(item.id);
    if (item.candidate.analysis.state === 'verified') {
      const route = item.candidate.analysis.route;
      observedRoutes.set(route, (observedRoutes.get(route) ?? 0) + 1);
    }
    if (item.budget?.candidate) {
      budgeted += 1;
      budgetCounts[item.budget.candidate.verdict] += 1;
    }
  }
  const summary = {
    decision: [...severity].reverse().find((value) => counts[value] > 0),
    total: comparisons.length,
    counts,
    affected,
    observedRoutes: Object.fromEntries([...observedRoutes].sort(([a], [b]) => a.localeCompare(b))),
  };
  if (budgeted > 0) summary.budget = { budgeted, ...budgetCounts };
  return summary;
}

export function evidenceKey({ suiteHash, reference, candidate, emulator, limits }) {
  const identity = {
    decisionSchema,
    suiteHash,
    reference: reference.sha256,
    candidate: candidate.sha256,
    emulator,
    limits,
  };
  return sha256(JSON.stringify(identity));
}

export function makeReport(plan, cases, createdAt) {
  const summary = summarizeCases(cases);
  return {
    schema: decisionSchema,
    id: plan.id,
    createdAt,
    suite: plan.suite,
    suiteHash: plan.suiteHash,
    emulator: plan.emulator,
    limits: plan.limits,
    controllers: { reference: plan.reference, candidate: plan.candidate },
    summary,
    cases,
  };
}

