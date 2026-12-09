const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { performance } = require('perf_hooks');

// Wrap each physical HTTP attempt, not a client that silently retries requests.
// Raw bodies, headers, prompts and credentials never enter the usage ledger.
async function recordRequest({ provider, model, ledgerPath, request, extractUsage, onEvent, fetchImpl = globalThis.fetch }) {
  if (!['anthropic', 'openai'].includes(provider)) throw new Error('Unsupported provider');
  if (!ledgerPath || typeof extractUsage !== 'function') throw new Error('ledgerPath and extractUsage are required');
  const attemptId = randomUUID();
  const append = event => {
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.appendFileSync(ledgerPath, JSON.stringify({ provider, model, requestId: attemptId, source: 'provider-response', ...event }) + '\n', { mode: 0o600 });
  };
  append({ final: false, phase: 'started', startedAt: new Date().toISOString() });
  const started = performance.now();
  let headersMs = null;
  try {
    const response = await fetchImpl(request.url, request.options);
    headersMs = performance.now() - started;
    const streaming = response.headers.get('content-type')?.includes('text/event-stream');
    let firstEventMs = null;
    let body = null;
    const measured = streaming
      ? await require('./usage-stream').consumeUsageStream(response.body, extractUsage, async event => {
        if (firstEventMs === null) firstEventMs = performance.now() - started;
        if (onEvent) await onEvent(event);
      })
      : extractUsage(body = await response.json());
    append({ final: true, phase: 'finished', status: response.status, providerRequestId: response.headers.get('request-id') || response.headers.get('x-request-id') || null, model: measured?.model || model, usage: measured?.usage || null, headersMs, firstEventMs, durationMs: performance.now() - started });
    return { response, body };
  } catch (error) {
    append({ final: true, phase: 'failed', headersMs, durationMs: performance.now() - started, usage: null });
    throw error;
  }
}
module.exports = { recordRequest };
