// Per-scan instruction budget adjudication.
//
// The budget is a property of the observed scan round: only guest instructions
// that executed between the scan-begin probe and the scan-end probe of the same
// round may spend it. Startup instructions, shutdown instructions and other
// rounds never count against a round. This module is intentionally pure so an
// archived acceptance can rebuild the same verdict from the raw trace.

// A round whose tail is missing can still be proven over budget: once the
// instructions already attributed to that round are above the limit, no later
// observation can lower the count. Everything else with an open round stays
// inconclusive until a scan-end probe closes it.
export function adjudicateBudget(analysis, budget) {
  if (!Number.isSafeInteger(budget) || budget <= 0) {
    throw new Error('budget must be a positive safe integer');
  }
  const rounds = analysis.rounds ?? [];
  if (rounds.length === 0) {
    return {
      verdict: 'inconclusive',
      budget,
      rounds: [],
      reason: 'scan-begin was never observed',
      crossing: null,
    };
  }
  const reviewed = [];
  for (const [index, round] of rounds.entries()) {
    const record = {
      round: index + 1,
      instructions: round.instructions,
      beginLine: round.beginLine,
      endLine: round.endLine,
      complete: round.complete,
      verdict: round.complete ? (round.instructions <= budget ? 'within' : 'over') : null,
    };
    if (!round.complete && round.instructions > budget) record.verdict = 'over';
    reviewed.push(record);
  }
  const over = reviewed.find((round) => round.verdict === 'over');
  if (over) {
    return {
      verdict: 'over',
      budget,
      rounds: reviewed,
      reason: over.complete
        ? 'round ' + over.round + ' executed ' + over.instructions +
          ' instructions against a budget of ' + budget
        : 'round ' + over.round + ' already executed ' + over.instructions +
          ' instructions before the trace ended; budget is ' + budget,
      crossing: { round: over.round, beginLine: over.beginLine, endLine: over.endLine },
    };
  }
  const open = reviewed.find((round) => !round.complete);
  if (open) {
    return {
      verdict: 'inconclusive',
      budget,
      rounds: reviewed,
      reason: 'round ' + open.round + ' is still open after ' +
        open.instructions + ' instructions; its scan-end was not observed',
      crossing: null,
    };
  }
  return {
    verdict: 'within',
    budget,
    rounds: reviewed,
    reason: 'all observed rounds stayed within ' + budget + ' instructions',
    crossing: null,
  };
}

export function hasBudget(contract) {
  return Number.isSafeInteger(contract?.budget);
}
