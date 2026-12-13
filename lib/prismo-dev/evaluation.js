const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { performance } = require('perf_hooks');
const { createHash } = require('crypto');
const { readLedger } = require('./usage-ledger');
const { assess } = require('./treatment-exposure');

function execute(argv, cwd, env, timeout) {
  if (!Array.isArray(argv) || !argv.length || !argv.every(x => typeof x === 'string')) throw new Error('Commands must be nonempty argv arrays');
  const started = performance.now();
  const result = spawnSync(argv[0], argv.slice(1), { cwd, env, timeout, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  return { exitCode: result.status, signal: result.signal, error: result.error?.message || null, stdout: result.stdout || '', stderr: result.stderr || '', durationMs: performance.now() - started };
}
function git(args, cwd) {
  const result = execute(['git', ...args], cwd, process.env, 120000);
  if (result.exitCode !== 0) throw new Error(result.stderr || result.error || 'git failed');
  return result.stdout;
}
function random(seed) {
  let state = seed >>> 0;
  return () => { state += 0x6D2B79F5; let x = state; x = Math.imul(x ^ x >>> 15, x | 1); x ^= x + Math.imul(x ^ x >>> 7, x | 61); return ((x ^ x >>> 14) >>> 0) / 4294967296; };
}
function validate(manifest) {
  if (!manifest.id || !manifest.tasks?.length || !manifest.arms?.length || !Number.isInteger(manifest.seed) || !Number.isInteger(manifest.trials) || manifest.trials < 1) throw new Error('Manifest needs id, tasks, arms, integer seed and positive trials');
  if (!manifest.arms.some(a => a.id === 'baseline')) throw new Error('Baseline arm required');
  for (const arm of manifest.arms) for (const key of ['shield', 'enforce', 'context']) {
    if (arm[key] && !['off', 'shadow', 'on'].includes(arm[key])) throw new Error(`Invalid ${key} mode`);
    if (arm.id === 'baseline' && arm[key] && arm[key] !== 'off') throw new Error('Baseline interventions must be off');
  }
  if (manifest.confirmatory && (!manifest.powerPlan || manifest.heldOut !== true || manifest.tasks.some(task => !task.referencePatch))) throw new Error('Confirmatory trials need a power plan, held-out tasks and reference patches');
  for (const task of manifest.tasks) {
    if (!task.id || !task.repo || !/^[a-f0-9]{40}$/.test(task.commit) || !task.agent?.length || !task.grade?.length || !(task.timeoutMs > 0)) throw new Error('Tasks require id, repo, pinned commit, agent/grade argv and timeoutMs');
    if (manifest.confirmatory && !task.protectedPaths?.length) throw new Error('Confirmatory tasks require protected grader/test paths');
    for (const protectedPath of task.protectedPaths || []) if (!protectedPath || path.isAbsolute(protectedPath) || protectedPath.split(/[\\/]/).includes('..')) throw new Error('Protected paths must be relative repo paths');
  }
  if (new Set(manifest.tasks.map(t => t.id)).size !== manifest.tasks.length || new Set(manifest.arms.map(a => a.id)).size !== manifest.arms.length) throw new Error('Duplicate task or arm IDs');
  return manifest;
}
// Claude model IDs are pinned whether dated (claude-opus-4-5-20251101) or not
// (claude-opus-5-5); only "-latest" aliases move. Adapters also reject any
// response whose resolved model differs from the manifest.
function isPinnedClaudeModel(model) {
  return typeof model === 'string' && /^claude-[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(model) && !/-latest$/.test(model);
}
function run(manifest, outputDir) {
  validate(manifest);
  if (manifest.antAccounting === true) {
    if (manifest.antMaxTurns !== undefined && (!Number.isInteger(manifest.antMaxTurns) ||
      manifest.antMaxTurns < 2 || manifest.antMaxTurns > 12)) throw new Error('antMaxTurns must be an integer from 2 to 12');
    if (manifest.confirmatory || manifest.requireOpenAIAccounting || manifest.claudeSessionAccounting) throw new Error('ant accounting is exploratory only');
    if (!isPinnedClaudeModel(manifest.model)) throw new Error('ant pilot requires a pinned Claude model ID, not an alias');
    if (manifest.antDiagnostic !== undefined && (manifest.antDiagnostic !== 'claude-paths' ||
        manifest.synthetic !== true || manifest.tasks[0]?.id !== 'claude-paths')) {
      throw new Error('The Claude-paths diagnostic requires the matching synthetic ant smoke task');
    }
    const baselineOnly = manifest.arms.length === 1 && manifest.arms[0].id === 'baseline';
    const shieldPair = manifest.arms.length === 2 && manifest.arms.some(arm => arm.id === 'shield' && arm.shield === 'on');
    if (manifest.tasks.length !== 1 || manifest.trials !== 1 || !(baselineOnly || shieldPair) ||
        manifest.arms.some(arm => [arm.enforce, arm.context].some(mode => mode && mode !== 'off'))) {
      throw new Error('ant pilot is limited to one task with baseline alone or paired with shielding');
    }
    if (execute([process.env.PRISMO_ANT_BINARY || 'ant', '--version'], process.cwd(), process.env, 10000).exitCode !== 0) throw new Error('ant CLI is unavailable');
  }
  if (manifest.claudeSessionAccounting === true) {
    if (manifest.requireOpenAIAccounting || manifest.confirmatory) throw new Error('Claude session aggregates are exploratory only');
    if (!process.env.ANTHROPIC_API_KEY?.trim()) throw new Error('Claude pilot requires ANTHROPIC_API_KEY before any trials can start');
    if (!isPinnedClaudeModel(manifest.model)) throw new Error('Claude pilot requires a pinned Claude model ID (not an alias) in manifest.model');
    if (!Number.isFinite(manifest.attemptBudgetUsd) || manifest.attemptBudgetUsd <= 0) throw new Error('Claude pilot requires a positive manifest.attemptBudgetUsd');
    const probe = execute([process.env.PRISMO_CLAUDE_BINARY || 'claude', '--version'], process.cwd(), process.env, 10000);
    if (probe.exitCode !== 0) throw new Error('Claude Code CLI is unavailable; install it or set PRISMO_CLAUDE_BINARY');
  }
  if (manifest.requireOpenAIAccounting === true) {
    if (!process.env.OPENAI_API_KEY?.trim()) throw new Error('Provider-metered pilot requires OPENAI_API_KEY before any trials can start');
    const model = manifest.model;
    if (typeof model !== 'string' || !/-\d{4}-\d{2}-\d{2}$/.test(model)) {
      throw new Error('Provider-metered pilot requires a dated model snapshot in manifest.model');
    }
    if (process.env.PRISMO_EVAL_MODEL && process.env.PRISMO_EVAL_MODEL !== model) {
      throw new Error('PRISMO_EVAL_MODEL conflicts with the frozen manifest model');
    }
    const rate = manifest.rates?.[model];
    if (!rate?.version || !['uncachedInput', 'cacheRead', 'cacheWrite', 'output'].every(
      key => Number.isFinite(rate[key]) && rate[key] >= 0
    ) || rate.uncachedInput <= 0 || rate.output <= 0) {
      throw new Error('Provider-metered pilot requires a versioned rate card for the pinned model');
    }
  }
  outputDir = path.resolve(outputDir);
  fs.mkdirSync(outputDir, { recursive: true });
  const resultPath = path.join(outputDir, 'results.jsonl');
  if (fs.existsSync(resultPath)) throw new Error('Use a fresh output directory; results are immutable');
  fs.writeFileSync(path.join(outputDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  const entrypoints = Object.fromEntries(manifest.tasks.flatMap(task =>
    task.agent.slice(0, 2).filter(file => path.isAbsolute(file) && /\.[cm]?js$/.test(file) &&
      fs.existsSync(file) && fs.statSync(file).isFile()).map(file =>
      [file, createHash('sha256').update(fs.readFileSync(file)).digest('hex')])));
  fs.writeFileSync(path.join(outputDir, 'runner-provenance.json'), JSON.stringify({
    node: process.version,
    evaluation: createHash('sha256').update(fs.readFileSync(__filename)).digest('hex'),
    agentEntrypoints: entrypoints,
  }, null, 2));
  const rng = random(manifest.seed);
  const results = [];
  for (const task of manifest.tasks) for (let trial = 0; trial < manifest.trials; trial++) {
    const arms = manifest.arms.slice();
    for (let i = arms.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [arms[i], arms[j]] = [arms[j], arms[i]]; }
    for (const arm of arms) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismo-eval-'));
      const workspace = path.join(dir, 'agent');
      const grader = path.join(dir, 'grader');
      const artifact = path.join(outputDir, `${results.length}`);
      fs.mkdirSync(artifact);
      const row = { taskId: task.id, arm: arm.id, trial, experimentId: manifest.id, synthetic: manifest.synthetic === true, success: false, cost: null, coverage: 0, durationMs: null };
      try {
        for (const target of [workspace, grader]) {
          git(['clone', '--quiet', '--no-hardlinks', task.repo, target], dir);
          git(['checkout', '--quiet', '--detach', task.commit], target);
        }
        const env = { ...process.env, PRISMO_EXPERIMENT_ID: manifest.id, PRISMO_SHIELD_MODE: arm.shield || 'off', PRISMO_ENFORCE_MODE: arm.enforce || 'off', PRISMO_CONTEXT_MODE: arm.context || 'off', PRISMO_USAGE_LEDGER: path.join(artifact, 'usage.jsonl'), PRISMO_TASK_PROMPT: task.prompt || '', PRISMO_TRIAL: String(trial) };
        if (manifest.requireOpenAIAccounting === true || manifest.antAccounting === true) env.PRISMO_EVAL_MODEL = manifest.model;
        if (manifest.antAccounting === true) env.PRISMO_ANT_DIAGNOSTIC = manifest.antDiagnostic || '';
        if (manifest.antAccounting === true) env.PRISMO_ANT_MAX_TURNS = String(manifest.antMaxTurns ?? (manifest.antDiagnostic ? 12 : 6));
        if (manifest.claudeSessionAccounting === true) {
          env.PRISMO_EVAL_MODEL = manifest.model;
          env.PRISMO_CLAUDE_ATTEMPT_USD = String(manifest.attemptBudgetUsd);
        }
        if (task.setup) for (const target of [workspace, grader]) {
          const setup = execute(task.setup, target, env, task.timeoutMs);
          if (setup.exitCode !== 0) throw new Error('Setup failed: ' + setup.stderr);
        }
        if (task.referencePatch) {
          const starter = execute(task.grade, grader, process.env, task.timeoutMs);
          if (starter.exitCode !== 1) throw new Error('Task preflight requires starter grade exit 1 (not timeout or infrastructure failure)');
          git(['apply', '--binary', path.resolve(task.referencePatch)], grader);
          const reference = execute(task.grade, grader, process.env, task.timeoutMs);
          if (reference.exitCode !== 0) throw new Error('Reference patch failed independent grading');
          git(['apply', '--reverse', '--binary', path.resolve(task.referencePatch)], grader);
          row.taskPreflight = true;
        }
        const agent = execute(task.agent, workspace, env, task.timeoutMs);
        row.durationMs = agent.durationMs;
        row.agentExitCode = agent.exitCode;
        row.agentCompleted = agent.exitCode === null ? null : agent.exitCode === 0;
        fs.writeFileSync(path.join(artifact, 'agent.json'), JSON.stringify(agent));
        git(['add', '-N', '.'], workspace);
        const patch = git(['diff', '--binary', 'HEAD', '--', '.', ':!.prismo'], workspace);
        const patchFile = path.join(artifact, 'patch.diff');
        fs.writeFileSync(patchFile, patch);
        const changed = git(['diff', '--name-only', '-z', 'HEAD'], workspace).split('\0').filter(Boolean);
        if (changed.some(file => (task.protectedPaths || []).some(protectedPath => file === protectedPath || file.startsWith(protectedPath.replace(/\/$/, '') + '/')))) throw new Error('Agent modified protected grading files');
        if (patch) git(['apply', '--binary', patchFile], grader);
        // The grader command is owned by the manifest, not the agent workspace.
        const grade = execute(task.grade, grader, { ...process.env, PRISMO_GRADE_WORKSPACE: grader }, task.timeoutMs);
        fs.writeFileSync(path.join(artifact, 'grade.json'), JSON.stringify(grade));
        row.success = agent.exitCode === 0 && grade.exitCode === 0;
        row.gradeExitCode = grade.exitCode;
        row.patchPassed = grade.exitCode === 0 ? true : grade.exitCode === 1 ? false : null;
        const interventionFile = path.join(workspace, '.prismo', 'interventions.jsonl');
        row.interventions = fs.existsSync(interventionFile) ? fs.readFileSync(interventionFile, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
          // A task repository can carry events from earlier sessions; they are not this run's evidence.
          .filter(event => event.experimentId === manifest.id) : [];
        Object.assign(row, assess(arm, row.interventions));
      } catch (error) { row.error = error.message; }
      finally {
        // Grading/patch errors must not erase the cost of an attempted task.
        try {
          const ledgerPath = path.join(artifact, 'usage.jsonl');
          if (fs.existsSync(ledgerPath)) {
            const ledger = readLedger(ledgerPath, manifest.rates || {});
            row.cost = ledger.cost; row.coverage = ledger.coverage; row.tokens = ledger.totals;
            fs.writeFileSync(path.join(artifact, 'accounting.json'), JSON.stringify(ledger));
          }
        } catch (error) { row.accountingError = error.message; row.cost = null; row.coverage = 0; }
        fs.rmSync(dir, { recursive: true, force: true });
      }
      results.push(row);
      fs.appendFileSync(resultPath, JSON.stringify(row) + '\n');
    }
  }
  const report = analyze(results, manifest.seed);
  report.protocolHash = createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
  report.powerPlan = manifest.powerPlan || null;
  report.heldOut = manifest.heldOut === true && results.every(row => row.taskPreflight === true);
  report.criticalRegressions = null; // Independent review is required after grading.
  report.policyReview = require('./outcome-verification').verify(report, manifest.gates);
  fs.writeFileSync(path.join(outputDir, 'report.json'), JSON.stringify(report, null, 2));
  return report;
}
function summarize(rows) {
  // Rows written before exposure was recorded matched on configured mode alone.
  const exposureRecorded = rows.length > 0 && rows.every(r => r.exposure);
  const untreated = rows.length > 0 && rows.every(r => r.treatmentObserved === null);
  const successes = rows.filter(r => r.success).length;
  const gradeOutcome = row => row.patchPassed ?? (row.gradeExitCode === 0 ? true : row.gradeExitCode === 1 ? false : null);
  const agentOutcome = row => row.agentCompleted ?? (Number.isInteger(row.agentExitCode) ? row.agentExitCode === 0 : null);
  const recordedUsageCost = rows.length && rows.every(r => Number.isFinite(r.cost)) ? rows.reduce((sum, row) => sum + row.cost, 0) : null;
  const measured = rows.length > 0 && rows.every(r => Number.isFinite(r.cost) && r.coverage >= .99);
  const durations = rows.map(r => r.durationMs).filter(Number.isFinite).sort((a,b) => a-b);
  const totalCost = measured ? rows.reduce((sum, row) => sum + row.cost, 0) : null;
  const tokens = Object.fromEntries(['uncachedInput', 'cacheRead', 'cacheWrite', 'output'].map(key => [key, rows.every(row => Number.isFinite(row.tokens?.[key])) ? rows.reduce((sum, row) => sum + row.tokens[key], 0) : null]));
  return { attempts: rows.length, successes, failures: rows.length - successes,
    patchesPassed: rows.filter(row => gradeOutcome(row) === true).length,
    patchesGraded: rows.filter(row => gradeOutcome(row) !== null).length,
    agentsCompleted: rows.filter(row => agentOutcome(row) === true).length,
    agentOutcomesKnown: rows.filter(row => agentOutcome(row) !== null).length,
    totalCost, recordedUsageCost, tokens, p50Ms: durations.length ? durations[Math.ceil(durations.length*.5)-1] : null, treatmentObserved: untreated ? null : rows.every(r => r.treatmentObserved === true),
    exposedAttempts: exposureRecorded ? rows.filter(r => r.treatmentObserved === true).length : null, completionRate: rows.length ? successes / rows.length : 0, costPerSuccess: measured && successes ? totalCost/successes : null, p95Ms: durations.length ? durations[Math.ceil(durations.length*.95)-1] : null, measured };
}
function analyze(rows, seed = 1) {
  const identities = new Set();
  for (const row of rows) {
    if (!row.taskId || !row.arm || typeof row.success !== 'boolean') throw new Error('Invalid trial record');
    if (row.trial !== undefined) {
      const identity = JSON.stringify([row.taskId, row.arm, row.trial]);
      if (identities.has(identity)) throw new Error('Duplicate trial record');
      identities.add(identity);
    }
    if (row.cost !== null && row.cost !== undefined && (!Number.isFinite(row.cost) || row.cost < 0)) throw new Error('Invalid trial cost');
  }
  const arms = Object.fromEntries([...new Set(rows.map(r => r.arm))].map(arm => [arm, summarize(rows.filter(r => r.arm === arm))]));
  const tasks = [...new Set(rows.map(r => r.taskId))];
  const rng = random(seed);
  const comparisons = {};
  for (const arm of Object.keys(arms).filter(a => a !== 'baseline')) {
    const deltas = [], savings = [];
    const paired = tasks.filter(id => ['baseline', arm].every(name => rows.some(row => row.taskId === id && row.arm === name)));
    for (let n = 0; paired.length >= 2 && n < 2000; n++) {
      const sample = paired.flatMap(() => { const id = paired[Math.floor(rng()*paired.length)]; return rows.filter(r => r.taskId === id); });
      const baseline = summarize(sample.filter(r => r.arm === 'baseline'));
      const treatment = summarize(sample.filter(r => r.arm === arm));
      deltas.push(treatment.completionRate-baseline.completionRate);
      if (baseline.costPerSuccess > 0 && treatment.costPerSuccess !== null) savings.push(1-treatment.costPerSuccess/baseline.costPerSuccess);
    }
    const interval = values => { values.sort((a,b)=>a-b); return values.length === 2000 ? [values[49], values[1949]] : null; };
    comparisons[arm] = { pairedTasks: paired.length, completionDelta95: interval(deltas), relativeCostReduction95: interval(savings), status: 'experimental-estimate-not-release-approval' };
  }
  return { schemaVersion: 2, arms, comparisons, independentTasks: tasks.length, synthetic: rows.some(r => r.synthetic), validatedSavings: null, method: 'task-cluster-bootstrap-2000', note: 'Pre-register power, correctness and latency gates; synthetic trials cannot validate provider savings.' };
}
module.exports = { run, analyze, validate, execute, summarize, isPinnedClaudeModel };
