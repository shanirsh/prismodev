const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
function mode(name, fallback = 'on') {
  const value = process.env[`PRISMO_${name.toUpperCase()}_MODE`] || fallback;
  if (!['on', 'off', 'shadow'].includes(value)) throw new Error(`Invalid ${name} mode`);
  return value;
}
function record(root, event) {
  const dir = path.join(root, '.prismo');
  fs.mkdirSync(dir, { recursive: true });
  const payload = { schemaVersion: 2, id: crypto.randomUUID(), at: new Date().toISOString(), experimentId: process.env.PRISMO_EXPERIMENT_ID || null, ...event, validatedSavings: null };
  fs.appendFileSync(path.join(dir, 'interventions.jsonl'), JSON.stringify(payload) + '\n', { mode: 0o600 });
  return payload;
}
module.exports = { mode, record };
