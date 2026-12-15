#!/usr/bin/env node
// Prepare real maintenance tasks without running an agent or contacting a provider.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const repo = path.resolve(__dirname, '..');
const cases = [
  ['64c384f', 'claude-paths', 'Capture Claude sessions for project paths containing spaces or dots without mixing projects.'],
  ['3ff2b75', 'context-backups', 'Avoid backing up generated context packs when only volatile generation metadata changed.'],
  ['fb974e1', 'report-backups', 'Avoid rotating optimize report backups when only generation metadata changed; preserve backups for real changes.'],
  ['a68d76e', 'context-references', 'Keep generated context packs from referring to other generated context artifacts.'],
  ['14b9d52', 'connector-egress', 'Reduce connector egress by skipping unchanged syncs and using a slower background sync cadence.'],
  ['89b3170', 'worker-accounting', 'Report Claude worker usage separately without double-counting parent requests; carry the accounting through sync.'],
  ['122b707', 'firewall-backups', 'Avoid firewall backup churn on identical runs while retaining backups when policy content changes.'],
  ['dbf6f48', 'loop-prevention', 'Base loop prevention estimates on command noisiness instead of a fixed token amount.'],
];

function run(command, args, cwd = repo, input) {
  const result = spawnSync(command, args, { cwd, input, encoding: 'utf8', timeout: 120000 });
  if (result.error) throw result.error;
  return result;
}

function git(args, cwd, input) {
  const result = run('git', args, cwd, input);
  if (result.status !== 0) throw new Error(result.stderr.trim() || `git ${args[0]} failed`);
  return result.stdout.trimEnd();
}

function grade(patch, files) {
  const applied = run('git', ['apply', '--binary', patch], process.cwd());
  if (applied.status !== 0) throw new Error(applied.stderr);
  try {
    const result = run(process.execPath, ['--test', '--test-reporter=tap', ...files], process.cwd());
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    return result.status === 0 ? 0 : result.status === 1 && /# fail [1-9]/.test(result.stdout) ? 1 : 2;
  } finally {
    git(['apply', '--reverse', '--binary', patch], process.cwd());
  }
}

function prepare(output) {
  const claude = process.env.PRISMO_HISTORY_AGENT === 'claude';
  fs.mkdirSync(output);
  const tasks = [];
  for (const [revision, id, prompt] of cases) {
    const commit = git(['rev-parse', `${revision}^`]);
    const files = git(['diff', '--name-only', commit, revision, '--', 'tests/']).split('\n');
    const writePatch = (kind, scope) => {
      const file = path.join(output, `${id}-${kind}.patch`);
      const result = run('git', ['diff', '--binary', commit, revision, '--', scope]);
      if (result.status !== 0 || !result.stdout) throw new Error(`Missing ${kind} patch for ${id}`);
      fs.writeFileSync(file, result.stdout);
      return file;
    };
    const task = {
      id, prompt, repo, commit, timeoutMs: 600000,
      agent: [process.execPath, path.join(__dirname, claude ? 'prismo-eval-claude.js' : 'prismo-eval-codex.js')],
      grade: [process.execPath, __filename, '--grade', writePatch('tests', 'tests/'), ...files],
      referencePatch: writePatch('reference', 'lib/'),
      protectedPaths: ['tests', 'package.json', 'package-lock.json'],
    };
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'prismo-history-'));
    try {
      git(['clone', '--quiet', '--shared', repo, scratch]);
      git(['checkout', '--quiet', '--detach', commit], scratch);
      const check = () => run(task.grade[0], task.grade.slice(1), scratch);
      const starter = check();
      git(['apply', '--binary', task.referencePatch], scratch);
      const reference = check();
      for (const [phase, result] of [['starter', starter], ['reference', reference]]) {
        fs.writeFileSync(path.join(output, `${id}-${phase}.tap`), result.stdout + result.stderr);
      }
      if (starter.status !== 1 || reference.status !== 0) {
        console.error(`${id}: rejected (starter=${starter.status}, reference=${reference.status})`);
      } else {
        tasks.push(task);
        console.log(`${id}: starter fails, reference passes`);
      }
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }
  if (tasks.length !== cases.length) throw new Error('Pilot manifest withheld: not all graders passed preflight');
  fs.writeFileSync(path.join(output, 'manifest.json'), JSON.stringify({
    id: claude ? 'prismo-historical-claude-shield-pilot' : 'prismo-historical-shield-pilot',
    seed: 198301, trials: 3, synthetic: false,
    ...(claude ? { claudeSessionAccounting: true } : { requireOpenAIAccounting: true }),
    arms: [
      { id: 'baseline', shield: 'off', enforce: 'off', context: 'off' },
      { id: 'shield', shield: 'on', enforce: 'off', context: 'off' },
    ],
    tasks,
  }, null, 2) + '\n');
  console.log('Prepared 48 planned attempts; no model calls were made.');
}

module.exports = { cases };
if (require.main === module) try {
  const [arg, ...rest] = process.argv.slice(2);
  if (arg === '--grade') process.exitCode = grade(rest[0], rest.slice(1));
  else if (arg && rest.length === 0) prepare(path.resolve(arg));
  else throw new Error('Usage: node bin/prismo-eval-history.js fresh-output-directory');
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
