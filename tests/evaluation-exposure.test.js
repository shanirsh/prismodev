const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { run, analyze } = require('../lib/prismo-dev/evaluation');
const { verify } = require('../lib/prismo-dev/outcome-verification');
const antAdapter = path.join(__dirname, '..', 'bin', 'prismo-eval-ant.js');
const cli = path.join(__dirname, '..', 'bin', 'prismo.js');
const eventsModule = path.join(__dirname, '..', 'lib', 'prismo-dev', 'intervention-events.js');

function temp(callback) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'prismo-exposure-')));
  try { return callback(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

// Runs one offline trial per arm; `body` is the agent's JavaScript.
function trial(root, treatment, body, files = {}) {
  const repo = path.join(root, 'repo'); fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q', repo]);
  for (const [name, text] of Object.entries({ 'answer.txt': 'wrong', ...files })) {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), text);
  }
  execFileSync('git', ['add', '-f', '.'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture'], { cwd: repo });
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  const output = path.join(root, 'results');
  const report = run({ id: 'exposure', synthetic: true, seed: 1, trials: 1,
    arms: [{ id: 'baseline' }, { id: 'treatment', ...treatment }],
    tasks: [{ id: 'task', repo, commit, timeoutMs: 20000,
      agent: [process.execPath, '-e', `${body}\nrequire('fs').writeFileSync('answer.txt','correct');`],
      grade: [process.execPath, '-e', "process.exit(require('fs').readFileSync('answer.txt','utf8')==='correct'?0:1)"] }],
  }, output);
  const rows = fs.readFileSync(path.join(output, 'results.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return { report, output, row: rows.find(row => row.arm === 'treatment'), baseline: rows.find(row => row.arm === 'baseline') };
}

// Drives the real ant adapter with a stubbed provider inside the agent process.
const antAgent = (bytes, failSecond = false) => `
  const { run } = require(${JSON.stringify(antAdapter)});
  let turn = 0;
  try {
    run({ root: require('fs').realpathSync(process.cwd()), ledger: process.env.PRISMO_USAGE_LEDGER, prompt: 'p', model: 'm',
      mode: process.env.PRISMO_SHIELD_MODE, execute: () => 'x'.repeat(${bytes}), request: () => {
        const base = { model: 'm', usage: { input_tokens: 1, output_tokens: 1 } };
        if (++turn === 1) return { ...base, stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't', name: 'read_file', input: {} }] };
        if (${failSecond}) throw new Error('request never arrived');
        return { ...base, stop_reason: 'end_turn', content: [] };
      } });
  } catch {}`;
const shieldCommand = bytes => `
  require('child_process').execFileSync(process.execPath, [${JSON.stringify(cli)}, 'shield', '--', process.execPath, '-e', 'console.log("y".repeat(99)+"\\\\n".repeat(1)+"z".repeat(${bytes}))']);`;
const recordEvents = (...events) => `
  const { record } = require(${JSON.stringify(eventsModule)});
  for (const event of ${JSON.stringify(events)}) record(process.cwd(), event);`;

test('Shield on with below-threshold output stays assigned but is not applied', () => temp(root => {
  const { report, row } = trial(root, { shield: 'on' }, antAgent(500));
  assert.equal(row.error, undefined);
  assert.equal(row.exposure.shield.mode, 'on');
  assert.equal(row.exposure.shield.status, 'not-triggered');
  assert.equal(row.treatmentObserved, false);
  assert.equal(report.arms.treatment.attempts, 1);
  assert.equal(report.arms.treatment.exposedAttempts, 0);
  assert.ok(report.policyReview.treatment.reasons.includes('treatment-exposure-not-established'));
}));

test('a real Shield transform that reaches the provider counts as delivered', () => temp(root => {
  const { report, row } = trial(root, { shield: 'on' }, antAgent(120000));
  assert.deepEqual(row.exposure.shield, { mode: 'on', status: 'delivered', applicable: 1, wouldApply: 0, applied: 1, delivered: 1 });
  assert.equal(row.treatmentObserved, true);
  assert.equal(report.arms.treatment.exposedAttempts, 1);
}));

test('a transformed output whose request fails is applied but not delivered', () => temp(root => {
  const { row } = trial(root, { shield: 'on' }, antAgent(120000, true));
  assert.equal(row.exposure.shield.status, 'applied-not-delivered');
  assert.equal(row.exposure.shield.applied, 1);
  assert.equal(row.treatmentObserved, false);
}));

test('shadow Shield records what would apply without claiming treatment', () => temp(root => {
  const { row } = trial(root, { shield: 'shadow' }, antAgent(120000));
  assert.equal(row.exposure.shield.status, 'would-apply');
  assert.equal(row.exposure.shield.wouldApply, 1);
  assert.equal(row.exposure.shield.applied, 0);
  assert.equal(row.treatmentObserved, false);
}));

test('the shield command applies only when it returns less than the raw output', () => {
  temp(root => {
    const { row } = trial(root, { shield: 'on' }, shieldCommand(5));
    assert.equal(row.exposure.shield.status, 'not-applied');
    assert.equal(row.exposure.shield.applicable, 1);
    assert.equal(row.treatmentObserved, false);
  });
  temp(root => {
    const body = `require('child_process').execFileSync(process.execPath, [${JSON.stringify(cli)}, 'shield', '--', process.execPath, '-e', 'for(let i=0;i<3000;i++)console.log("diagnostic")']);`;
    const { row } = trial(root, { shield: 'on' }, body);
    assert.equal(row.exposure.shield.status, 'delivered');
    assert.ok(row.interventions[0].deliveredBytes < row.interventions[0].rawBytes);
  });
});

test('an untreated baseline reports exposure as not applicable', () => temp(root => {
  const { report, baseline, output } = trial(root, { shield: 'on' }, antAgent(120000));
  assert.equal(baseline.treatmentObserved, null);
  assert.equal(baseline.exposure.shield.status, 'not-assigned');
  assert.equal(report.arms.baseline.treatmentObserved, null);
  // The cloud schema requires booleans, so the upload never says null.
  const upload = require('../lib/prismo-dev/experiment-upload').payload(output);
  assert.equal(upload.arms.baseline.treatmentObserved, false);
  assert.equal(upload.arms.treatment.treatmentObserved, true);
}));

test('generated context packs need a delivered read', () => {
  const generated = { intervention: 'context', mode: 'on', applied: true };
  temp(root => {
    const { row } = trial(root, { context: 'on' }, recordEvents(generated));
    assert.equal(row.exposure.context.status, 'not-triggered');
    assert.equal(row.treatmentObserved, false);
  });
  temp(root => {
    const { row } = trial(root, { context: 'on' }, recordEvents(generated, { ...generated, action: 'read' }));
    assert.equal(row.exposure.context.status, 'delivered');
    assert.equal(row.treatmentObserved, true);
  });
});

test('a combined arm needs every assigned control to be delivered', () => temp(root => {
  const { row } = trial(root, { shield: 'on', enforce: 'on' }, recordEvents({ intervention: 'file-block', mode: 'on', applied: true }));
  assert.equal(row.exposure.enforce.status, 'delivered');
  assert.equal(row.exposure.shield.status, 'not-triggered');
  assert.equal(row.treatmentObserved, false);
}));

test('events committed to the task repository are not evidence for this run', () => temp(root => {
  const stale = JSON.stringify({ intervention: 'shield', mode: 'on', applied: true, experimentId: 'another-run' }) + '\n';
  const { row } = trial(root, { shield: 'on' }, '', { '.prismo/interventions.jsonl': stale });
  assert.equal(row.error, undefined);
  assert.equal(row.exposure.shield.status, 'not-triggered');
  assert.equal(row.treatmentObserved, false);
}));

test('older results stay readable but their exposure is held as unverified', () => {
  const rows = ['baseline', 'shield'].map(arm => ({ taskId: 't', arm, trial: 0, success: true, cost: 1, coverage: 1, treatmentObserved: true }));
  const report = analyze(rows);
  assert.equal(report.arms.shield.treatmentObserved, true);
  assert.equal(report.arms.shield.exposedAttempts, null);
  assert.ok(verify(report).shield.reasons.includes('legacy-exposure-evidence'));
});

test('the proxy confirms delivery only after a successful provider response', async () => {
  const { startProxy } = require('../lib/prismo-dev/provider-proxy');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prismo-exposure-proxy-'));
  let status = 500;
  const proxy = await startProxy({ ledgerPath: path.join(root, 'usage.jsonl'), apiKey: 'k', model: 'fixture', outputRoot: root, shieldMode: 'on',
    fetchImpl: async () => new Response(JSON.stringify({ model: 'fixture', usage: { input_tokens: 1, output_tokens: 1 } }), { status, headers: { 'content-type': 'application/json' } }) });
  const send = () => fetch(proxy.url + '/responses', { method: 'POST', headers: { authorization: `Bearer ${proxy.token}` },
    body: JSON.stringify({ model: 'fixture', input: [{ type: 'function_call_output', call_id: 'c', output: 'line\n'.repeat(30000) }] }) }).then(r => r.text());
  const delivered = () => fs.readFileSync(path.join(root, '.prismo', 'interventions.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(e => e.action === 'delivered').length;
  try {
    await send(); assert.equal(delivered(), 0);
    status = 200;
    await send(); assert.equal(delivered(), 1);
    await send(); assert.equal(delivered(), 1);
  } finally { await proxy.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
