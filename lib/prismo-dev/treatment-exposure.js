// Turns intervention events into per-trial exposure. Assignment (what the arm
// configured) is always kept; only a change that reached the agent or provider
// counts as observed treatment. This is exposure evidence, not benefit.
const CONTROLS = {
  shield: ['shield'],
  enforce: ['enforce', 'file-block', 'loop-stop'],
  context: ['context'],
};

function controlExposure(name, mode, events) {
  const empty = { mode, status: 'not-assigned', applicable: 0, wouldApply: 0, applied: 0, delivered: 0 };
  if (mode === 'off') return empty;
  const matching = events.filter(event => CONTROLS[name].includes(event.intervention) && event.mode === mode);
  const confirmed = new Set(matching.filter(event => event.action === 'delivered').map(event => event.outputKey));
  // Writing a context pack is not delivery; only a validated read is.
  const decisions = matching.filter(event => event.action !== 'delivered' && (name !== 'context' || event.action === 'read'));
  const applied = mode === 'on' ? decisions.filter(event => event.applied === true) : [];
  const wouldApply = mode === 'shadow' ? decisions.filter(event => event.wouldApply !== false) : [];
  // Provider-request transforms happen before sending, so they need confirmation.
  const delivered = applied.filter(event => event.boundary !== 'provider-request' || (event.outputKey && confirmed.has(event.outputKey)));
  const status = delivered.length ? 'delivered' : applied.length ? 'applied-not-delivered'
    : wouldApply.length ? 'would-apply' : decisions.length ? 'not-applied' : 'not-triggered';
  return { mode, status, applicable: decisions.length, wouldApply: wouldApply.length, applied: applied.length, delivered: delivered.length };
}

function assess(arm, events) {
  const exposure = Object.fromEntries(Object.keys(CONTROLS).map(name => [name, controlExposure(name, arm[name] || 'off', events)]));
  const assigned = Object.values(exposure).filter(control => control.mode !== 'off');
  // null means no treatment was assigned (baseline), not that one went unobserved.
  return { exposure, treatmentObserved: assigned.length ? assigned.every(control => control.status === 'delivered') : null };
}
module.exports = { assess };
