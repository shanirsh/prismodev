#!/usr/bin/env node
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');

function usageRecords(result) {
  return Object.entries(result?.modelUsage || {}).map(([model, usage]) => ({
    provider: 'anthropic', requestId: randomUUID(), model, final: true,
    source: 'agent-session-aggregate', requestCoverageKnown: false,
    reportedSessionModelCost: Number.isFinite(usage.costUSD) ? usage.costUSD : null,
    usage: {
      input_tokens: usage.inputTokens,
      output_tokens: usage.outputTokens,
      cache_read_input_tokens: usage.cacheReadInputTokens,
      cache_creation_input_tokens: usage.cacheCreationInputTokens,
    },
  }));
}

function main(env = process.env) {
  const { ANTHROPIC_API_KEY: key, PRISMO_EVAL_MODEL: model,
    PRISMO_USAGE_LEDGER: ledger, PRISMO_TASK_PROMPT: task } = env;
  const budget = Number(env.PRISMO_CLAUDE_ATTEMPT_USD);
  if (!key?.trim() || !model || !ledger || !task || !Number.isFinite(budget) || budget <= 0) {
    throw new Error('Claude evaluation requires ANTHROPIC_API_KEY, model, ledger, task and positive PRISMO_CLAUDE_ATTEMPT_USD');
  }
  if (['PRISMO_ENFORCE_MODE', 'PRISMO_CONTEXT_MODE'].some(k => env[k] && env[k] !== 'off')) {
    throw new Error('Claude evaluation currently supports shielding only');
  }
  const config = fs.mkdtempSync(path.join(os.tmpdir(), 'prismo-claude-'));
  try {
    const launcher = path.join(__dirname, 'prismo.js');
    const quote = value => "'" + value.replace(/'/g, "'\\''") + "'";
    const prompt = task + '\nRun shell commands through: ' +
      [process.execPath, launcher, 'shield', '--'].map(quote).join(' ') +
      ' <command> <args>. Read captured output excerpts when necessary.';
    const childEnv = Object.fromEntries(Object.entries(env).filter(([k]) =>
      ['PATH', 'HOME', 'USER', 'TMPDIR', 'LANG', 'PRISMO_SHIELD_MODE',
        'PRISMO_EXPERIMENT_ID', 'PRISMO_TRIAL'].includes(k)));
    Object.assign(childEnv, { ANTHROPIC_API_KEY: key, CLAUDE_CONFIG_DIR: config });
    const child = spawnSync(env.PRISMO_CLAUDE_BINARY || 'claude', [
      '--print', '--output-format', 'json', '--model', model, '--max-budget-usd', String(budget),
      '--permission-mode', 'acceptEdits', '--allowedTools', 'Bash',
      '--setting-sources', 'user', '--strict-mcp-config', '--no-session-persistence',
    ], { env: childEnv, input: prompt, encoding: 'utf8', timeout: 300000, maxBuffer: 8 * 1024 * 1024 });
    let result;
    try { result = JSON.parse(child.stdout); } catch { /* No final usage result. */ }
    const records = usageRecords(result);
    if (!records.length) records.push({
      provider: 'anthropic', requestId: randomUUID(), model, final: false,
      source: 'agent-session-aggregate', requestCoverageKnown: false, usage: null,
    });
    fs.appendFileSync(ledger, records.map(record => JSON.stringify(record)).join('\n') + '\n', { mode: 0o600 });
    console.log(JSON.stringify({ subtype: result?.subtype, models: records.map(record => record.model),
      reportedSessionCost: Number.isFinite(result?.total_cost_usd) ? result.total_cost_usd : null }));
    if (child.error) throw new Error(`Claude CLI failed: ${child.error.code || 'unknown error'}`);
    return child.status === 0 && result?.subtype === 'success' && !result.is_error ? 0 : 1;
  } finally {
    fs.rmSync(config, { recursive: true, force: true });
  }
}

if (require.main === module) {
  try { process.exitCode = main(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { main, usageRecords };
