const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { run, toolExecutor } = require('../bin/prismo-eval-ant');
const { readLedger } = require('../lib/prismo-dev/usage-ledger');
const { analyze } = require('../lib/prismo-dev/evaluation');

test('both arms preserve checkout paths in unshielded diagnostic text', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prismo-path-output-'));
  try {
    for (const mode of ['off', 'on']) {
      const text = 'Unexpected source path: ' + path.join(root, 'lib/example.js');
      let turns = 0;
      run({ root, ledger: path.join(root, mode), model: 'fixture', prompt: 'test', mode,
        execute: () => text, request: ({ messages }) => {
          const base = { model: 'fixture', usage: { input_tokens: 1, output_tokens: 1 } };
          if (++turns === 1) return { ...base, stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 't', name: 'read_file', input: {} }] };
          assert.equal(messages.at(-1).content[0].content, text);
          return { ...base, stop_reason: 'end_turn' };
        } });
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('source search is bounded and excludes untracked files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismo-ant-search-'));
  const root = fs.realpathSync(dir);
  try {
    const git = (...args) => execFileSync('git', args, { cwd: root });
    git('init', '-q');
    fs.mkdirSync(path.join(root, 'lib'));
    fs.writeFileSync(path.join(root, 'lib/source.js'), 'needle\n'.repeat(40));
    fs.writeFileSync(path.join(root, 'lib/untracked.js'), 'needle');
    git('add', 'lib/source.js');
    const execute = toolExecutor(root);
    const output = execute('search_source', { query: 'needle' });
    assert.match(output, /lib\/source\.js:30: needle/);
    assert.match(output, /30 match limit/);
    assert.doesNotMatch(output, /untracked|source\.js:31:/);
    assert.throws(() => execute('search_source', { path: 'lib/untracked.js', query: 'needle' }), /not tracked/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('single-pair report separates patch correctness and agent completion', () => {
  const rows = [
    { taskId: 'task', arm: 'baseline', success: false, gradeExitCode: 1, agentExitCode: 1, cost: .4, coverage: 0 },
    { taskId: 'task', arm: 'shield', success: false, gradeExitCode: 0, agentExitCode: 1, cost: .1, coverage: 0 },
  ];
  const report = analyze(rows);
  assert.equal(report.arms.shield.patchesPassed, 1);
  assert.equal(report.arms.shield.agentsCompleted, 0);
  assert.equal(report.arms.shield.recordedUsageCost, .1);
  assert.equal(report.arms.shield.totalCost, null);
  assert.equal(report.comparisons.shield.completionDelta95, null);
});

test('ant adapter records responses and shields tool results only in treatment', () => {
  const raw = 'test output\n'.repeat(9000);
  for (const mode of ['off', 'on']) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prismo-ant-test-'));
    const ledger = path.join(root, 'usage.jsonl');
    try {
      let requests = 0;
      const model = 'claude-fixture';
      const request = ({ messages }) => {
        const usage = { input_tokens: 20, output_tokens: 10, cache_read_input_tokens: 5 };
        const id = `fixture-${++requests}`;
        if (requests === 1) return { id, model, usage, stop_reason: 'tool_use',
          content: [{ type: 'tool_use', name: 'run_tests', id: 'tool-1', input: {} }] };
        const output = messages.at(-1).content[0].content;
        if (mode === 'off') assert.equal(output, raw);
        else {
          assert.match(output, /Prismo captured/);
          const capture = output.match(/Full output: (.+)/)[1];
          assert.equal(fs.readFileSync(path.join(root, capture), 'utf8'), raw);
        }
        return { id, model, usage, stop_reason: 'end_turn', content: [] };
      };
      const trace = [];
      assert.equal(run({ root, ledger, model, mode, prompt: 'fixture', request,
        execute: () => raw, trace: event => trace.push(event) }), 0);
      const event = trace.find(event => event.type === 'tool');
      assert.equal(event.name, 'run_tests');
      assert.equal(event.failed, false);
      assert.equal(event.deliveredBytes < event.rawBytes, mode === 'on');
      assert.doesNotMatch(JSON.stringify(trace), /test output|fixture-/);
      const report = readLedger(ledger);
      assert.equal(report.requests.length, 2);
      assert.equal(report.totals.cacheRead, 10);
      assert.equal(report.coverage, 0);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
});

test('diagnostic is seeded into the first request without forced tool_choice', () => {
  const diagnostic = 'FAIL: fixture\n' + 'TRACE noise\n'.repeat(12000);
  for (const mode of ['off', 'on']) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prismo-ant-diag-'));
    try {
      const bodies = [];
      const bin = path.join(root, 'fake-ant.sh');
      // Records the exact request body ant would send, then answers end_turn.
      fs.writeFileSync(bin, `#!/bin/sh\ncat > "${root}/body-$$.json"\n` +
        `echo '{"id":"m","model":"claude-fixture","stop_reason":"end_turn","content":[],"usage":{"input_tokens":1,"output_tokens":1}}'\n`, { mode: 0o755 });
      const previous = process.env.PRISMO_ANT_BINARY;
      process.env.PRISMO_ANT_BINARY = bin;
      const trace = [];
      try {
        assert.equal(run({ root, ledger: path.join(root, 'usage.jsonl'), model: 'claude-fixture', prompt: 'p', mode,
          diagnostic, maxTurns: 12, execute: () => 'unused', trace: e => trace.push(e) }), 0);
      } finally {
        if (previous === undefined) delete process.env.PRISMO_ANT_BINARY; else process.env.PRISMO_ANT_BINARY = previous;
      }
      for (const f of fs.readdirSync(root).filter(f => f.startsWith('body-'))) bodies.push(JSON.parse(fs.readFileSync(path.join(root, f), 'utf8')));
      assert.equal(bodies.length, 1);
      const [body] = bodies;
      assert.equal(body.tool_choice, undefined);
      assert.ok(body.tools.some(t => t.name === 'pilot_diagnostic'));
      assert.equal(body.messages[1].content[0].name, 'pilot_diagnostic');
      const delivered = body.messages[2].content[0].content;
      if (mode === 'off') assert.equal(delivered, diagnostic);
      else assert.match(delivered, /Prismo captured/);
      const event = trace.find(e => e.type === 'tool');
      assert.equal(event.name, 'pilot_diagnostic');
      assert.equal(event.deliveredBytes < event.rawBytes, mode === 'on');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
});

test('repeat diagnostic calls are refused after seeding', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prismo-ant-diag2-'));
  try {
    let turns = 0;
    run({ root, ledger: path.join(root, 'usage.jsonl'), model: 'm', prompt: 'p', mode: 'off', diagnostic: 'FAIL x',
      execute: () => 'unused', request: ({ messages }) => {
        const base = { model: 'm', usage: { input_tokens: 1, output_tokens: 1 } };
        if (++turns === 1) return { ...base, stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'again', name: 'pilot_diagnostic', input: {} }] };
        const result = messages.at(-1).content[0];
        assert.equal(result.is_error, true);
        assert.match(result.content, /already delivered/);
        return { ...base, stop_reason: 'end_turn' };
      } });
    assert.equal(turns, 2);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
