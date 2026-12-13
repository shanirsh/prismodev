const fs = require('fs');
const path = require('path');
const { analyze } = require('./evaluation');
const { digest } = require('./experiment-review');

function payload(directory) {
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
  const text = fs.readFileSync(path.join(directory, 'results.jsonl'), 'utf8');
  const rows = text.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  const report = analyze(rows, manifest.seed);
  const expected = new Set(manifest.tasks.flatMap(task => manifest.arms.flatMap(arm => Array.from({ length: manifest.trials }, (_, trial) => JSON.stringify([task.id, arm.id, trial])))));
  for (const row of rows) if (!expected.delete(JSON.stringify([row.taskId, row.arm, row.trial]))) throw new Error('Unexpected or duplicate trial');
  if (expected.size) throw new Error('Cannot upload an incomplete experiment');
  const keys = ['attempts', 'successes', 'totalCost', 'p50Ms', 'p95Ms', 'measured', 'treatmentObserved'];
  return { protocolHash: digest(JSON.stringify(manifest)), resultsHash: digest(text), synthetic: manifest.synthetic === true || report.synthetic, independentTasks: report.independentTasks,
    arms: Object.fromEntries(Object.entries(report.arms).map(([name, arm]) => [name, Object.fromEntries(keys.map(key => [key, key === 'treatmentObserved' ? arm[key] === true : arm[key]]))])) };
}

async function upload(directory, config, fetchImpl = globalThis.fetch) {
  if (!config?.token || !config.apiUrl) throw new Error('Connect to Prismo Cloud before uploading experiments');
  const url = new URL(config.apiUrl);
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Cloud upload requires HTTPS');
  const response = await fetchImpl(`${config.apiUrl.replace(/\/$/, '')}/v1/dev/experiments`, { method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' }, body: JSON.stringify(payload(directory)), signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`Experiment upload failed (${response.status}); no validation claim was made`);
  return response.json();
}
module.exports = { payload, upload };
