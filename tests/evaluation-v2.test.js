const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { reconcile, normalize } = require('../lib/prismo-dev/usage-ledger');
const { detect, calibrate } = require('../lib/prismo-dev/waste-signals');
const { run, analyze, isPinnedClaudeModel } = require('../lib/prismo-dev/evaluation');

test('provider-metered pilot rejects incomplete launch configuration before creating artifacts', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prismo-launch-'));
  const output = path.join(root, 'output');
  const modulePath = require.resolve('../lib/prismo-dev/evaluation');
  const code = `
    const assert = require('node:assert/strict');
    const { run } = require(${JSON.stringify(modulePath)});
    const manifest = {
      id: 'pilot', requireOpenAIAccounting: true, seed: 1, trials: 1,
      arms: [{ id: 'baseline' }],
      tasks: [{ id: 'task', repo: 'unused', commit: 'a'.repeat(40),
        timeoutMs: 100, agent: ['unused'], grade: ['unused'] }],
    };
    const output = process.argv[1];
    assert.throws(() => run(manifest, output), /OPENAI_API_KEY/);
    process.env.OPENAI_API_KEY = 'not-a-real-key';
    assert.throws(() => run(manifest, output), /dated model snapshot/);
    manifest.model = 'fixture-2026-01-01';
    assert.throws(() => run(manifest, output), /versioned rate card/);
  `;
  try {
    execFileSync(process.execPath, ['-e', code, output], {
      env: { ...process.env, OPENAI_API_KEY: '', PRISMO_EVAL_MODEL: '' },
    });
    assert.equal(fs.existsSync(output), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('native shielding preserves baseline and raw retrieval, transforms treatment deterministically', () => {
  const { transform } = require('../lib/prismo-dev/native-shield');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prismo-native-'));
  try {
    const payload = { input: [{ type: 'function_call_output', call_id: 'c', output: 'diagnostic line\n'.repeat(10000) }] };
    assert.deepEqual(transform(payload, root, 'off'), payload);
    const seen = new Set();
    const first = transform(payload, root, 'on', seen);
    assert.ok(first.input[0].output.length < payload.input[0].output.length);
    assert.deepEqual(transform(payload, root, 'on', seen), first);
    const stored = fs.readdirSync(path.join(root, '.prismo', 'shield', 'native'));
    assert.equal(fs.readFileSync(path.join(root, '.prismo', 'shield', 'native', stored[0]), 'utf8'), payload.input[0].output);
    const events = fs.readFileSync(path.join(root, '.prismo', 'interventions.jsonl'), 'utf8').trim().split('\n');
    assert.equal(events.length, 2);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('ablation design includes baseline, singles, bundle and leave-one-out arms', () => {
  const { arms, design } = require('../lib/prismo-dev/experiment-design');
  const matrix = arms();
  assert.equal(matrix.length, 8);
  assert.equal(new Set(matrix.map(arm => JSON.stringify([arm.shield, arm.enforce, arm.context]))).size, 8);
  assert.equal(matrix.find(arm => arm.id === 'without-context').context, 'off');
  assert.equal(design({ tasks: Array(24).fill({}), trials: 3 }, 'shield-pilot').plannedAttempts, 144);
});

test('tool evidence counts paired reads, not prose path mentions', () => {
  const { collect } = require('../lib/prismo-dev/tool-evidence');
  const rows = [{ message: { content: [{ type: 'text', text: 'a.js a.js a.js' }] } }];
  for (const id of ['a', 'b']) {
    rows.push({ message: { content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: 'a.js', offset: 1, limit: 4 } }] } });
    rows.push({ message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'unchanged' }] } });
  }
  const result = collect(rows);
  assert.equal(result.events.length, 2);
  assert.equal(result.signals.length, 1);
  assert.equal(result.signals[0].signal, 'unchanged-repeated-read');
  assert.equal(JSON.stringify(result.events).includes('unchanged'), false);
});

test('authenticated provider proxy forwards requests and records usage', async () => {
  const { startProxy } = require('../lib/prismo-dev/provider-proxy');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prismo-proxy-'));
  const ledgerPath = path.join(root, 'usage.jsonl');
  let calls = 0;
  const proxy = await startProxy({ ledgerPath, apiKey: 'secret-key', model: 'fixture', fetchImpl: async (url, options) => {
    calls++;
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(options.headers.authorization, 'Bearer secret-key');
    return new Response(JSON.stringify({ model: 'fixture', usage: { input_tokens: 12, output_tokens: 3 } }), { headers: { 'content-type': 'application/json' } });
  } });
  try {
    assert.equal((await fetch(proxy.url + '/responses', { method: 'POST' })).status, 401);
    const response = await fetch(proxy.url + '/responses', { method: 'POST', headers: { authorization: `Bearer ${proxy.token}` }, body: JSON.stringify({ model: 'fixture', input: 'PRIVATE' }) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).usage.input_tokens, 12);
    assert.equal(calls, 1);
    const raw = fs.readFileSync(ledgerPath, 'utf8');
    assert.equal(raw.includes('PRIVATE'), false);
    assert.equal(raw.includes('secret-key'), false);
    assert.equal(reconcile(raw.trim().split('\n').map(JSON.parse)).coverage, 1);
  } finally { await proxy.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('Codex aggregates cannot masquerade as request-level coverage', () => {
  const { extract } = require('../bin/prismo-eval-codex');
  const events = extract([{ type: 'turn.completed', usage: { input_tokens: 20, output_tokens: 3 } }], 'fixture');
  assert.equal(reconcile(events).coverage, 0);
});

test('stream usage survives split frames and rejects missing completion', async () => {
  const { consumeUsageStream } = require('../lib/prismo-dev/usage-stream');
  async function* chunks(text) { for (const byte of Buffer.from(text)) yield Uint8Array.of(byte); }
  const text = 'data: {"usage":{"input_tokens":10}}\r\n\r\ndata: {"usage":{"output_tokens":3}}\n\ndata: [DONE]\n\n';
  const result = await consumeUsageStream(chunks(text), event => event);
  assert.deepEqual(result.usage, { input_tokens: 10, output_tokens: 3 });
  await assert.rejects(consumeUsageStream(chunks('data: {}\n\n'), event => event), /Truncated/);
});

test('provider recorder accounts for failed attempts without leaking payloads', async () => {
  const { recordRequest } = require('../lib/prismo-dev/provider-recorder');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prismo-recorder-'));
  const ledgerPath = path.join(root, 'usage.jsonl');
  try {
    const args = { provider: 'openai', model: 'fixture', ledgerPath, request: { url: 'https://unused.invalid', options: { body: 'SECRET-PROMPT' } }, extractUsage: body => body };
    await recordRequest({ ...args, fetchImpl: async () => ({ status: 200, headers: new Map(), json: async () => ({ model: 'fixture', usage: { input_tokens: 10, output_tokens: 2 } }) }) });
    await assert.rejects(recordRequest({ ...args, fetchImpl: async () => { throw new Error('connection failed'); } }));
    const raw = fs.readFileSync(ledgerPath, 'utf8');
    assert.equal(raw.includes('SECRET-PROMPT'), false);
    const report = reconcile(raw.trim().split('\n').map(JSON.parse));
    assert.equal(report.requests.length, 2);
    assert.equal(report.coverage, .5);
    assert.equal(report.cost, null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('ledger replaces snapshots, keeps cache categories disjoint, refuses unknown costs', () => {
  const base = { provider: 'anthropic', requestId: 'r', model: 'm', usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 20, cache_creation_input_tokens: 3 } };
  const result = reconcile([base, { ...base, final: true, usage: { ...base.usage, output_tokens: 9 } }]);
  assert.equal(result.requests.length, 1);
  assert.equal(result.totals.uncachedInput, 10);
  assert.equal(result.totals.output, 9);
  assert.equal(result.cost, null);
  assert.equal(result.coverage, 1);
  assert.equal(normalize({ provider: 'openai', usage: { input_tokens: 100, output_tokens: 30, input_tokens_details: { cached_tokens: 80 }, output_tokens_details: { reasoning_tokens: 20 } } }).uncachedInput, 20);
  assert.equal(reconcile([{ ...base, requestId: null }]).coverage, 0);
});

test('signals distinguish unchanged reads from changed contents and report calibration without savings', () => {
  const events = [{ id: '1', type: 'read', path: 'a', range: '1:20', contentHash: 'a' }, { id: '2', type: 'read', path: 'a', range: '1:20', contentHash: 'b' }, { id: '3', type: 'read', path: 'a', range: '1:20', contentHash: 'b' }];
  assert.deepEqual(detect(events).map(e => e.eventId), ['3']);
  const report = calibrate([{ taskId: 't', reviewer: 'r', flagged: true, unnecessary: false }]);
  assert.equal(report.precision, 0);
  assert.equal(report.evidence, 'human-labels-not-causal-savings');
});

test('runner executes paired synthetic tasks and independently grades patches', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prismo-v2-test-'));
  try {
    const repo = path.join(root, 'repo'); fs.mkdirSync(repo);
    execFileSync('git', ['init', '-q', repo]);
    fs.writeFileSync(path.join(repo, 'answer.txt'), 'wrong');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture'], { cwd: repo });
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    const manifest = { id: 'synthetic-smoke', synthetic: true, seed: 42, trials: 2, arms: [{ id: 'baseline' }, { id: 'shield', shield: 'on' }], tasks: [{ id: 'repair', repo, commit, timeoutMs: 5000, agent: [process.execPath, '-e', "require('fs').writeFileSync('answer.txt', 'correct')"], grade: [process.execPath, '-e', "process.exit(require('fs').readFileSync('answer.txt','utf8') === 'correct' ? 0 : 1)"] }] };
    const result = run(manifest, path.join(root, 'results'));
    assert.equal(result.arms.baseline.successes, 2);
    assert.equal(result.arms.shield.successes, 2);
    assert.equal(result.synthetic, true);
    assert.equal(result.validatedSavings, null);
    assert.equal(result.arms.shield.costPerSuccess, null);
    const upload = require('../lib/prismo-dev/experiment-upload').payload(path.join(root, 'results'));
    assert.equal(upload.synthetic, true);
    assert.equal(upload.arms.baseline.attempts, 2);
    assert.equal(upload.arms.baseline.totalCost, null);
    assert.equal(JSON.stringify(upload).includes('answer.txt'), false);
    assert.equal(Object.hasOwn(upload, 'validatedSavings'), false);
    assert.throws(() => run(manifest, path.join(root, 'results')), /fresh output/);
    const protectedManifest = { ...manifest, trials: 1, tasks: manifest.tasks.map(task => ({ ...task, protectedPaths: ['answer.txt'], agent: [process.execPath, '-e', `const fs=require('fs'); fs.writeFileSync('answer.txt','correct'); fs.writeFileSync(process.env.PRISMO_USAGE_LEDGER,JSON.stringify({provider:'openai',requestId:'fixture',final:true,usage:{input_tokens:1,output_tokens:1},billedCost:7})+'\\n');`] })) };
    const rejected = run(protectedManifest, path.join(root, 'protected-results'));
    assert.equal(rejected.arms.baseline.successes, 0);
    assert.equal(rejected.arms.shield.successes, 0);
    assert.equal(rejected.arms.baseline.totalCost, 7);
    assert.equal(rejected.arms.shield.totalCost, 7);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('failed attempts are charged in cost per successful task', () => {
  const rows = [{ taskId: 't', arm: 'baseline', success: true, cost: 2, coverage: 1 }, { taskId: 't', arm: 'baseline', success: false, cost: 4, coverage: 1 }];
  assert.equal(analyze(rows).arms.baseline.costPerSuccess, 6);
});

test('contradictory finalized counters invalidate accounting', () => {
  const base = { provider: 'openai', requestId: 'r', final: true, usage: { input_tokens: 10, output_tokens: 2 } };
  const result = reconcile([base, { ...base, usage: { input_tokens: 20, output_tokens: 2 } }]);
  assert.equal(result.coverage, 0);
  assert.equal(result.cost, null);
  assert.equal(result.warnings.length, 1);
});

test('context delivery validates receipt and records reads, not just generation', () => {
  const { readPack } = require('../lib/prismo-dev/context-read');
  const { hash } = require('../lib/prismo-dev/waste-signals');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prismo-pack-'));
  try {
    const dir = path.join(root, '.prismo'); fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'architecture-summary.md'), 'pack');
    fs.writeFileSync(path.join(dir, 'architecture-summary.receipt.json'), JSON.stringify({ generated_at: new Date().toISOString(), content_sha256: hash('pack') }));
    assert.equal(readPack(root), 'pack');
    const event = JSON.parse(fs.readFileSync(path.join(dir, 'interventions.jsonl'), 'utf8').trim());
    assert.equal(event.action, 'read');
    assert.equal(event.validatedSavings, null);
    fs.writeFileSync(path.join(dir, 'architecture-summary.md'), 'tampered');
    assert.throws(() => readPack(root), /differs/);
    assert.throws(() => readPack(root, '../outside.md'), /filename/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('experiment review binds exact artifacts and rejects missing trials', () => {
  const { review, digest } = require('../lib/prismo-dev/experiment-review');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prismo-review-'));
  try {
    const manifest = { tasks: [{ id: 't' }], arms: [{ id: 'baseline' }, { id: 'shield' }], trials: 1, seed: 1 };
    const rows = [{ taskId: 't', arm: 'baseline', trial: 0, success: true, synthetic: true }, { taskId: 't', arm: 'shield', trial: 0, success: true, synthetic: true }];
    const results = rows.map(row => JSON.stringify(row)).join('\n') + '\n';
    fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(manifest));
    fs.writeFileSync(path.join(root, 'results.jsonl'), results);
    const reviewFile = path.join(root, 'review.json');
    const assessment = { reviewer: 'fixture', reviewedAt: '2026-11-14', protocolHash: digest(JSON.stringify(manifest)), resultsHash: digest(results), criticalRegressions: 0 };
    fs.writeFileSync(reviewFile, JSON.stringify(assessment));
    assert.equal(review(root, reviewFile).policyReview.shield.status, 'hold');
    const incomplete = JSON.stringify(rows[0]) + '\n';
    fs.writeFileSync(path.join(root, 'results.jsonl'), incomplete);
    assert.throws(() => review(root, reviewFile), /hashes/);
    fs.writeFileSync(reviewFile, JSON.stringify({ ...assessment, resultsHash: digest(incomplete) }));
    assert.throws(() => review(root, reviewFile), /missing assigned trials/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Claude pilots accept pinned model IDs with or without dates and reject aliases', () => {
  for (const id of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2', 'claude-opus-4-5-20251101']) {
    assert.equal(isPinnedClaudeModel(id), true, id);
  }
  for (const id of ['claude-opus-4-5-latest', 'claude-3-7-sonnet-latest', 'gpt-5', 'opus', '', undefined, 'claude-', 'claude-opus 5', 'claude-Opus-5']) {
    assert.equal(isPinnedClaudeModel(id), false, String(id));
  }
});

test('ant pilot rejects alias models before running trials', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prismo-ant-model-'));
  try {
    const manifest = {
      id: 'ant', antAccounting: true, seed: 1, trials: 1, model: 'claude-opus-4-5-latest',
      arms: [{ id: 'baseline' }],
      tasks: [{ id: 'task', repo: 'unused', commit: 'a'.repeat(40), timeoutMs: 100, agent: ['unused'], grade: ['unused'] }],
    };
    assert.throws(() => run(manifest, path.join(root, 'out')), /pinned Claude model ID/);
    assert.equal(fs.existsSync(path.join(root, 'out')), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
