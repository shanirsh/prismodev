const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const cli = path.resolve(__dirname, '../bin/prismo.js');
for (const command of ['eval', 'eval-design', 'eval-review', 'eval-upload', 'calibrate', 'context-read']) {
  for (const flag of ['--help', '-h']) {
    test(`${command} ${flag} does not execute the command`, () => {
      const result = spawnSync(process.execPath, [cli, command, 'nonexistent-input', flag], {
        encoding: 'utf8', timeout: 10000,
      });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, new RegExp(`Usage: prismo ${command} `));
      assert.doesNotMatch(result.stdout, /Unknown command/);
    });
  }
}
