const fs = require('fs');

function number(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function normalize(event) {
  const u = event.usage || {};
  const input = number(u.input_tokens ?? u.prompt_tokens);
  const output = number(u.output_tokens ?? u.completion_tokens);
  const anthropic = event.provider === 'anthropic';
  const read = number(anthropic ? u.cache_read_input_tokens ?? 0 : u.input_tokens_details?.cached_tokens ?? u.prompt_tokens_details?.cached_tokens ?? u.cached_input_tokens ?? 0);
  const write = number(anthropic ? u.cache_creation_input_tokens ?? 0 : 0);
  return {
    ...event, schemaVersion: 2,
    source: event.source || 'provider-response',
    uncachedInput: input === null || read === null ? null : anthropic ? input : Math.max(0, input - read),
    cacheRead: read, cacheWrite: write, output,
    reasoning: number(u.output_tokens_details?.reasoning_tokens),
    complete: input !== null && output !== null && read !== null && write !== null && (anthropic || read <= input),
  };
}

function reconcile(events, rates = {}) {
  const requests = new Map();
  const warnings = [];
  for (const [index, event] of events.entries()) {
    const key = event.requestId ? `${event.provider}:${event.requestId}` : `unidentified:${index}`;
    if (!event.requestId) warnings.push('Missing request identity; coverage cannot be certified');
    const previous = requests.get(key);
    if (previous?.conflicting) continue;
    if (previous?.final && !event.final) continue;
    if (previous?.final && event.final && JSON.stringify(previous.usage) !== JSON.stringify(event.usage)) {
      warnings.push(`Conflicting finalized usage for ${key}`);
      requests.set(key, { ...normalize(event), complete: false, conflicting: true });
      continue;
    }
    requests.set(key, normalize(event));
  }
  let cost = 0;
  let priced = 0;
  const totals = { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  for (const request of requests.values()) {
    if (!request.complete) continue;
    for (const key of Object.keys(totals)) totals[key] += request[key];
    const rate = rates[request.model];
    if (number(request.billedCost) !== null) { cost += request.billedCost; priced++; }
    else if (rate?.version && Object.keys(totals).every(key => number(rate[key]) !== null)) {
      cost += Object.keys(totals).reduce((sum, key) => sum + request[key] * rate[key] / 1e6, 0);
      priced++;
    }
  }
  const records = [...requests.values()];
  return { schemaVersion: 2, requests: records, totals, warnings,
    coverage: records.length ? records.filter(r => r.complete && r.requestId && r.final && r.requestCoverageKnown !== false).length / records.length : 0,
    cost: priced === records.length && records.length ? cost : null,
    costBasis: !records.length || priced !== records.length ? 'unknown' : records.every(r => number(r.billedCost) !== null) ? 'provider-billed' : records.some(r => number(r.billedCost) !== null) ? 'mixed-billed-and-rate-card' : 'versioned-rate-card',
  };
}

function readLedger(file, rates) {
  return reconcile(fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)), rates);
}
module.exports = { normalize, reconcile, readLedger };
