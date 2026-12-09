#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { spawnSync, spawn } = require('child_process');
const { randomUUID } = require('crypto');

function extract(events, model) {
  return events.filter(event => event.type === 'turn.completed' && event.usage).map(event => ({
    provider: 'openai', model, requestId: randomUUID(), final: true,
    source: 'agent-turn-aggregate', requestCoverageKnown: false, usage: event.usage,
  }));
}

async function main() {
  const model = process.env.PRISMO_EVAL_MODEL;
  const ledger = process.env.PRISMO_USAGE_LEDGER;
  if (!model || !ledger || !process.env.PRISMO_TASK_PROMPT) throw new Error('PRISMO_EVAL_MODEL, PRISMO_USAGE_LEDGER and PRISMO_TASK_PROMPT are required');
  if (process.env.PRISMO_ENFORCE_MODE === 'on') throw new Error('Codex adapter does not support Claude pre-tool enforcement');
  const cli = path.join(__dirname, 'prismo.js');
  let prompt = process.env.PRISMO_TASK_PROMPT;
  // Keep wrapper instructions equal across arms; mode determines the returned output.
  if (!process.env.OPENAI_API_KEY) prompt += `\nRun shell commands through: ${JSON.stringify(process.execPath)} ${JSON.stringify(cli)} shield -- <command> <args>. Full captured output remains available through the paths returned by the wrapper.`;
  else prompt += '\nLarge tool outputs may include a local capture path. Read relevant excerpts when needed; do not assume selected diagnostic lines contain all necessary information.';
  if (process.env.PRISMO_CONTEXT_MODE === 'on') {
    const pack = spawnSync(process.execPath, [cli, 'optimize'], { encoding: 'utf8' });
    if (pack.status !== 0) throw new Error('Context generation failed');
    prompt += `\nRead the context pack using ${JSON.stringify(process.execPath)} ${JSON.stringify(cli)} context-read architecture-summary.md before exploring source files. Original files remain available.`;
  }
  const proxy = process.env.OPENAI_API_KEY ? await require('../lib/prismo-dev/provider-proxy').startProxy({ apiKey: process.env.OPENAI_API_KEY, ledgerPath: ledger, model, outputRoot: process.cwd(), shieldMode: process.env.PRISMO_SHIELD_MODE || 'off' }) : null;
  const args = ['exec', '--json', '--ephemeral', '--ignore-user-config', '-s', 'workspace-write', '-m', model];
  if (proxy) args.push('-c', 'model_provider="prismo_eval"', '-c', 'model_providers.prismo_eval.name="Prismo evaluation recorder"', '-c', `model_providers.prismo_eval.base_url=${JSON.stringify(proxy.url)}`, '-c', 'model_providers.prismo_eval.env_key="PRISMO_PROXY_TOKEN"', '-c', 'model_providers.prismo_eval.wire_api="responses"');
  args.push('-');
  let result;
  try {
    result = await new Promise((resolve, reject) => {
      const env = { ...process.env, PRISMO_PROXY_TOKEN: proxy?.token || '' };
      delete env.OPENAI_API_KEY;
      const child = spawn(process.env.PRISMO_CODEX_BINARY || 'codex', args, { env, timeout: Number(process.env.PRISMO_AGENT_TIMEOUT_MS || 300000) });
      let stdout = '', stderr = '';
      child.stdout.on('data', data => { stdout += data; if (stdout.length > 32 * 1024 * 1024) child.kill(); });
      child.stderr.on('data', data => { stderr += data; if (stderr.length > 4 * 1024 * 1024) child.kill(); });
      child.once('error', reject);
      child.once('close', status => resolve({ stdout, stderr, status }));
      child.stdin.on('error', () => {});
      child.stdin.end(prompt);
    });
  } finally { if (proxy) await proxy.close(); }
  const events = (result.stdout || '').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  fs.mkdirSync(path.dirname(ledger), { recursive: true });
  if (!proxy) for (const record of extract(events, model)) fs.appendFileSync(ledger, JSON.stringify(record) + '\n', { mode: 0o600 });
  if (!fs.existsSync(ledger)) fs.appendFileSync(ledger, JSON.stringify({ provider: 'openai', model, requestId: randomUUID(), final: true, source: 'agent-turn-aggregate', requestCoverageKnown: false, usage: null }) + '\n');
  process.stdout.write(result.stdout || '');
  process.stderr.write(result.stderr || '');
  process.exitCode = result.status ?? 1;
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { extract };
