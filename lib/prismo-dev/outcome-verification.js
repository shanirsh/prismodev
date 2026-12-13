function verify(report, policy = {}) {
  const gates = { minTasks: 24, minCostReduction: .1, correctnessMargin: .03, maxLatencyRatio: 1.1, ...policy };
  const result = {};
  for (const [arm, comparison] of Object.entries(report.comparisons || {})) {
    const baseline = report.arms.baseline;
    const treatment = report.arms[arm];
    const reasons = [];
    if (report.synthetic) reasons.push('synthetic-data');
    if (!treatment.treatmentObserved) reasons.push('treatment-exposure-not-established');
    if (treatment.exposedAttempts === null) reasons.push('legacy-exposure-evidence');
    if (!report.powerPlan || !report.heldOut || !report.protocolHash) reasons.push('missing-preregistered-confirmatory-protocol');
    if (report.independentTasks < gates.minTasks) reasons.push('insufficient-independent-tasks');
    if (!baseline.measured || !treatment.measured) reasons.push('incomplete-accounting');
    if (!(comparison.completionDelta95?.[0] > -gates.correctnessMargin)) reasons.push('correctness-not-established');
    if (!(comparison.relativeCostReduction95?.[0] > 0) || !(baseline.costPerSuccess > 0) || treatment.costPerSuccess === null || 1-treatment.costPerSuccess/baseline.costPerSuccess < gates.minCostReduction) reasons.push('efficiency-not-established');
    if (!(baseline.p95Ms > 0) || treatment.p95Ms === null || treatment.p95Ms/baseline.p95Ms > gates.maxLatencyRatio) reasons.push('latency-guardrail');
    if (report.criticalRegressions !== 0) reasons.push('critical-regression-review-required');
    result[arm] = { status: reasons.length ? 'hold' : 'eligible-for-review', reasons, gates, validatedSavings: null };
  }
  return result;
}
module.exports = { verify };
