#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { transform, confirmDelivered } = require('../lib/prismo-dev/native-shield');

const string = { type: 'string' };
const tool = (name, description, properties, required = Object.keys(properties)) => ({
  name, description, input_schema: { type: 'object', properties, required, additionalProperties: false },
});
const tools = [
  tool('list_files', 'List tracked repository files.', {}),
  tool('search_source', 'Find literal text in tracked JavaScript source or test files. Returns matching paths and line numbers.', {
    query: string, path: string,
  }, ['query']),
  tool('read_file', 'Read a file excerpt by one-based line number, at most 500 lines. Can also read captured output using its path relative to the checkout.', {
    path: string, start: { type: 'integer', minimum: 1 }, lines: { type: 'integer', minimum: 1, maximum: 500 },
  }),
  tool('replace_text', 'Replace exactly one occurrence in an existing source file under lib/.', {
    path: string, old: string, replacement: string,
  }),
  tool('run_tests', 'Run the trusted checkout Node tests. Optionally pass one specific tests/*.test.js path.', { path: string }, []),
];
const diagnosticTool = tool('pilot_diagnostic', 'Retrieve the synthetic reproduction trace for this smoke test.', {});

function toolExecutor(root) {
  const env = Object.fromEntries(['PATH', 'LANG', 'TMPDIR'].filter(k => process.env[k]).map(k => [k, process.env[k]]));
  const exec = (command, args) => {
    const result = spawnSync(command, args, { cwd: root, env, encoding: 'utf8', timeout: 45000, maxBuffer: 1024 * 1024 });
    return { status: result.status, text: [result.stdout, result.stderr, result.error?.code].filter(Boolean).join('\n') };
  };
  const tracked = new Set(exec('git', ['ls-files', '-z']).text.split('\0'));
  const readPath = name => {
    if (typeof name !== 'string' || path.isAbsolute(name) || name.split('/').includes('..')) throw new Error('Use a checkout-relative path');
    if (!tracked.has(name) && !/^\.prismo\/shield\/native\/[a-f0-9]+\.txt$/.test(name)) throw new Error('File is not tracked or a shield capture');
    const target = fs.realpathSync(path.join(root, name));
    if (!target.startsWith(root + path.sep)) throw new Error('File is outside checkout');
    return target;
  };
  return (name, input) => {
    if (name === 'list_files') return [...tracked].filter(Boolean).join('\n');
    if (name === 'search_source') {
      if (typeof input.query !== 'string' || !input.query.trim() || input.query.length > 150) throw new Error('Enter a literal search term of 1-150 characters');
      const candidates = input.path === undefined ?
        [...tracked].filter(name => /^(lib|tests)\/.*\.js$/.test(name)) : [input.path];
      const matches = [];
      for (const file of candidates) {
        if (!/^(lib|tests)\/.*\.js$/.test(file)) throw new Error('Search only JavaScript under lib/ or tests/');
        const target = readPath(file);
        if (fs.statSync(target).size > 1024 * 1024) continue;
        for (const [i, line] of fs.readFileSync(target, 'utf8').split('\n').entries()) {
          const column = line.indexOf(input.query);
          if (column < 0) continue;
          matches.push(`${file}:${i + 1}: ${line.slice(Math.max(0, column - 70), column + 170)}`);
          if (matches.length === 30) return matches.join('\n') + '\n[30 match limit]';
        }
      }
      return matches.join('\n') || 'No matches';
    }
    if (name === 'read_file') {
      if (!Number.isInteger(input.start) || input.start < 1 || !Number.isInteger(input.lines) || input.lines < 1 || input.lines > 500) throw new Error('Invalid line range');
      const target = readPath(input.path);
      if (fs.statSync(target).size > 1024 * 1024) throw new Error('File exceeds read limit');
      return fs.readFileSync(target, 'utf8').split('\n').slice(input.start - 1, input.start - 1 + input.lines).join('\n');
    }
    if (name === 'replace_text') {
      if (!input.path?.startsWith('lib/') || !input.old || typeof input.replacement !== 'string' || input.old === input.replacement) throw new Error('Expected a nonempty source change under lib/');
      const target = readPath(input.path);
      if (!target.startsWith(path.join(root, 'lib') + path.sep)) throw new Error('Edit is outside lib/');
      const data = fs.readFileSync(target, 'utf8');
      const index = data.indexOf(input.old);
      if (index < 0 || index !== data.lastIndexOf(input.old)) throw new Error('Old text must match exactly once');
      fs.writeFileSync(target, data.slice(0, index) + input.replacement + data.slice(index + input.old.length));
      return 'Edit applied';
    }
    if (name === 'run_tests') {
      const name = input.path;
      if (name !== undefined && (!/^tests\/[a-z0-9-]+\.test\.js$/i.test(name) || !tracked.has(name))) throw new Error('Expected a tracked test path');
      const args = name ? [name] : [...tracked].filter(p => /^tests\/[a-z0-9-]+\.test\.js$/i.test(p));
      if (!args.length) throw new Error('No trusted tests found');
      const result = exec(process.execPath, ['--test', '--test-reporter=tap', ...args]);
      return `Exit: ${result.status}\n${result.text}`;
    }
    throw new Error('Unknown tool');
  };
}

function antRequest({ model, messages, maxTokens, diagnostic, finalTurn }) {
  // Forced tool_choice ("tool"/"any") is rejected by current Claude models, so the
  // diagnostic is seeded into the conversation instead of forced.
  const body = JSON.stringify({
    model, messages, tools: diagnostic ? [...tools, diagnosticTool] : tools, max_tokens: maxTokens,
    ...(finalTurn ? { tool_choice: { type: 'none' } } : {}),
  });
  if (Buffer.byteLength(body) > 240000) throw new Error('Request exceeds pilot byte limit');
  const result = spawnSync(process.env.PRISMO_ANT_BINARY || 'ant', ['--format', 'json', 'messages', 'create'], {
    input: body, encoding: 'utf8', timeout: 30000, maxBuffer: 4 * 1024 * 1024, cwd: osHome(),
  });
  if (result.status !== 0) {
    // Surface ant's own reason (credentials masked) instead of a generic hint.
    const detail = String(result.stderr || result.stdout || '').replace(/sk-ant-[A-Za-z0-9_-]+/g, '[redacted]').trim().slice(0, 400);
    throw new Error(`ant request failed (${result.error?.code || result.status}); check login and model access${detail ? ': ' + detail : ''}`);
  }
  return JSON.parse(result.stdout);
}

function osHome() { return require('node:os').homedir(); }

function run({ root, ledger, prompt, model, mode, request = antRequest, execute = toolExecutor(root), maxTurns = 6, diagnostic = '', trace = () => {} }) {
  const messages = [{ role: 'user', content: prompt +
    '\nMake the smallest source fix. Use targeted reads and tests. Once the patch is ready for grading, stop calling tools and briefly report what changed. An independent grader runs after you finish.' }];
  const seen = new Set();
  const pending = [];
  let appliedEdits = 0;
  const deliver = (call, turn) => {
    let output, is_error = false;
    try {
      if (call.name === diagnosticTool.name && diagnostic) {
        if (turn !== 0) throw new Error('Diagnostic already delivered; use the previous result or its capture path');
        output = diagnostic;
      } else output = execute(call.name, call.input);
    }
    catch (error) { output = error.message; is_error = true; }
    if (!is_error && call.name === 'replace_text') appliedEdits++;
    const bounded = Buffer.byteLength(output) > 150000 ? Buffer.from(output).subarray(0, 150000).toString() + '\n[tool output capped]' : output;
    const result = transform({ input: [{ type: 'function_call_output', call_id: call.id, output: bounded }] }, root, mode, seen, pending);
    // Normalize the generated capture link only, never the original tool output.
    const delivered = result.input[0].output;
    const content = delivered === bounded ? bounded :
      delivered.replace('\nFull output: ' + root + path.sep, '\nFull output: ');
    trace({ turn, type: 'tool',
      name: [...tools, diagnosticTool].some(tool => tool.name === call.name) ? call.name : 'unknown',
      failed: is_error, rawBytes: Buffer.byteLength(output), deliveredBytes: Buffer.byteLength(content) });
    return { type: 'tool_result', tool_use_id: call.id, content, is_error };
  };
  if (diagnostic) {
    // Deterministic first-step delivery through the same shielding path as any tool result.
    const call = { type: 'tool_use', id: 'toolu_prismo_diagnostic', name: diagnosticTool.name, input: {} };
    messages.push({ role: 'assistant', content: [call] });
    messages.push({ role: 'user', content: [deliver(call, 0)] });
  }
  for (let i = 0; i < maxTurns; i++) {
    const requestId = randomUUID();
    const started = performance.now();
    let response;
    try {
      response = request({ model, messages, maxTokens: 1800, diagnostic, finalTurn: i === maxTurns - 1 });
    } finally {
      fs.appendFileSync(ledger, JSON.stringify({
        provider: 'anthropic', requestId, responseId: response?.id, model: response?.model || model,
        final: Boolean(response?.usage), usage: response?.usage || null,
        source: 'ant-cli-response', requestCoverageKnown: false,
        durationMs: performance.now() - started,
      }) + '\n', { mode: 0o600 });
    }
    confirmDelivered(root, mode, seen, pending);
    if (response.model !== model) throw new Error('Provider resolved an unexpected model');
    trace({ turn: i + 1, type: 'response', stopReason: response.stop_reason });
    if (response.stop_reason === 'end_turn') return 0;
    const calls = response.content?.filter(block => block.type === 'tool_use') || [];
    if (response.stop_reason !== 'tool_use' || !calls.length || calls.length > 4 || i === maxTurns - 1) break;
    messages.push({ role: 'assistant', content: response.content });
    messages.push({ role: 'user', content: calls.map(call => deliver(call, i + 1)) });
    if (i >= 2 && i < maxTurns - 2) messages.at(-1).content.push({
      type: 'text', text: `Tool rounds remaining: ${maxTurns - i - 2}. Successful source edits: ${appliedEdits}. ` +
        (appliedEdits ? 'Verify your change with a targeted test.' :
          'No patch has been applied. Once you have localized the issue, use replace_text to implement the fix. Passing starter tests alone does not fix the reported bug.'),
    });
    if (i === maxTurns - 2) messages.at(-1).content.push({
      type: 'text', text: 'This is your last response. Do not call more tools; report the patch status now.',
    });
  }
  throw new Error('Agent did not complete within the pilot turn limit');
}

if (require.main === module) {
  try {
    const { PRISMO_USAGE_LEDGER: ledger, PRISMO_TASK_PROMPT: prompt, PRISMO_EVAL_MODEL: model,
      PRISMO_SHIELD_MODE: mode = 'off' } = process.env;
    if (!ledger || !prompt || !model) throw new Error('Run this adapter through its evaluation manifest');
    const diagnostic = process.env.PRISMO_ANT_DIAGNOSTIC === 'claude-paths' ?
      'FAIL: Claude sessions are missing for repository paths with spaces or dots. Inspect lib/prismo-dev/usage-sessions.js.\n' +
      'TRACE session scan: unchanged directory entry\n'.repeat(2400) : '';
    const traceFile = path.join(path.dirname(ledger), 'tool-trace.jsonl');
    const trace = event => fs.appendFileSync(traceFile, JSON.stringify(event) + '\n', { mode: 0o600 });
    const maxTurns = Number(process.env.PRISMO_ANT_MAX_TURNS || (diagnostic ? 12 : 6));
    if (!Number.isInteger(maxTurns) || maxTurns < 2 || maxTurns > 12) throw new Error('Invalid ant turn limit');
    process.exitCode = run({ root: fs.realpathSync(process.cwd()), ledger, prompt, model, mode,
      diagnostic, maxTurns, trace });
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { run, toolExecutor };
