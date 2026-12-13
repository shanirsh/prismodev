const fs = require('fs');
const path = require('path');
const { hash } = require('./waste-signals');
const { record } = require('./intervention-events');
const { estimateTokens } = require('./utils');
const { summarizeOutput } = require('./shield')({ fs, path, estimateTokens });

function transform(payload, root, mode = 'off', seen = new Set(), pending = []) {
  if (!['off', 'shadow', 'on'].includes(mode)) throw new Error('Invalid native shield mode');
  if (!Array.isArray(payload.input)) return payload;
  return { ...payload, input: payload.input.map(item => {
    if (item.type !== 'function_call_output' || typeof item.output !== 'string') return item;
    const rawBytes = Buffer.byteLength(item.output);
    if (rawBytes < 100000) return item;
    const key = hash(`${item.call_id || ''}:${item.output}`);
    const directory = path.join(root, '.prismo', 'shield', 'native');
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, `${key}.txt`);
    if (!fs.existsSync(file)) fs.writeFileSync(file, item.output, { mode: 0o600, flag: 'wx' });
    const summary = summarizeOutput(item.output, '').interestingLines.join('\n');
    const output = `Prismo captured ${rawBytes} bytes of tool output. Selected diagnostic lines:\n${summary}\nFull output: ${file}\nRead relevant excerpts from the stored file when needed.`;
    const smaller = Buffer.byteLength(output) < rawBytes;
    const applied = mode === 'on' && smaller;
    if (!seen.has(key)) {
      record(root, { intervention: 'shield', mode, applied, wouldApply: smaller, outputKey: key, boundary: 'provider-request', policyVersion: 'native-shield-v1', rawBytes, deliveredBytes: applied ? Buffer.byteLength(output) : rawBytes, evidence: 'tool-boundary-bytes-not-provider-savings' });
      seen.add(key);
    }
    if (applied && !seen.has(`delivered:${key}`)) pending.push(key);
    return applied ? { ...item, output } : item;
  }) };
}
// Call once the provider has answered the request that carried the transforms.
function confirmDelivered(root, mode, seen, pending) {
  for (const key of pending.splice(0)) {
    if (seen.has(`delivered:${key}`)) continue;
    seen.add(`delivered:${key}`);
    record(root, { intervention: 'shield', action: 'delivered', mode, outputKey: key, boundary: 'provider-request', evidence: 'provider-responded-not-savings' });
  }
}
module.exports = { transform, confirmDelivered };
