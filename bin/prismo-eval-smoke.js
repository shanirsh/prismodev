#!/usr/bin/env node
// Deterministic infrastructure test, explicitly not a model benchmark.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { run } = require('../lib/prismo-dev/evaluation');

function main(output) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prismo-smoke-'));
  const tasks = [];
  try {
    for (let repository = 0; repository < 3; repository++) {
      const repo = path.join(root, `repo-${repository}`); fs.mkdirSync(repo);
      execFileSync('git', ['init', '-q', repo]);
      fs.writeFileSync(path.join(repo, 'answer.txt'), 'broken');
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'synthetic fixture'], { cwd: repo });
      const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
      for (let task = 0; task < 8; task++) tasks.push({ id: `synthetic-${repository}-${task}`, repo, commit, timeoutMs: 10000,
        agent: [process.execPath, '-e', `const fs=require('fs'); const cp=require('child_process'); cp.execFileSync(process.execPath, [${JSON.stringify(path.join(__dirname, 'prismo.js'))}, 'shield', '--', process.execPath, '-e', 'for(let i=0;i<1000;i++)console.log("diagnostic")']); fs.writeFileSync('answer.txt','correct');`],
        grade: [process.execPath, '-e', "process.exit(require('fs').readFileSync('answer.txt','utf8')==='correct'?0:1)"] });
    }
    return run({ id: 'synthetic-infrastructure-smoke', synthetic: true, seed: 301, trials: 3, arms: [{ id: 'baseline', shield: 'off' }, { id: 'shield', shield: 'on' }], tasks }, path.resolve(output));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
if (require.main === module) {
  if (!process.argv[2]) throw new Error('Usage: node bin/prismo-eval-smoke.js output-directory');
  console.log(JSON.stringify(main(process.argv[2]), null, 2));
}
module.exports = { main };
