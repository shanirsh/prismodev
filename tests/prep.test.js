const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const cli = path.resolve(__dirname, "../bin/prismo.js");

test("explicit symbols work without path matches and tied definitions require both", t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "prep-id-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = ["one.py", "two.py"].map(name => {
    fs.writeFileSync(path.join(root, name), "def replace(value): pass\n");
    return { path: name, size: 25 };
  });
  const run = (task, candidates) => require("../lib/prismo-dev/prep")(task,
    { root, scan: { files: candidates } }, "general", []).prompt;
  const task = "Fix replace() on empty values";
  assert.match(run(task, files.slice(0, 1)), /one.py:1/);
  assert.equal(run(task, files), task);
  assert.match(run("Fix both implementations of Mapper.replace", files), /one.py:1, two.py:1/);
});

test("prep withholds tied hints and uses nearby evidence to break line ties", t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "prep-tie-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = ["left/session.js", "right/session.js"].map(name => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, "function checkSessionCache() {}" + "\n".repeat(15) +
      "function refreshSessionCache() { expireEntries(); }");
    return { path: name, size: fs.statSync(file).size };
  });
  const task = "fix session cache expire";
  const prepare = require("../lib/prismo-dev/prep");
  const run = files => prepare(task, { root, scan: { files } }, "general", []);
  assert.equal(run(files).prompt, task);
  assert.equal(run(files.slice(0, 1)).prompt, task + "\nSource hint: left/session.js:16");
});

test("prep finds declaration-only matches and points at tests without leaking lines", t => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "prep-symbol-")));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, "engine.js"), "\nfunction retryDelay(privateValue) {}\n");
  fs.writeFileSync(path.join(cwd, "engine.test.js"), "test('retry delay privateValue', () => {});");
  const run = spawnSync(process.execPath, [cli, "prep", "fix retry delays", "--json"], { cwd, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout).lines, { "engine.js": 2, "engine.test.js": 1 });
  assert.doesNotMatch(run.stdout, /privateValue/);
});

test("prep ranks paths without writing packs or echoing source contents", t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "prismo-prep-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const run = (...args) => spawnSync(process.execPath, [cli, "prep", ...args], { cwd, encoding: "utf8" });
  for (const name of ["src/LoginRedirect.ts", "tests/login.test.ts", "dist/login.js", ".env", "vendor/login.ts"]) {
    const file = path.join(cwd, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "private-fixture");
  }
  const before = fs.readdirSync(cwd);
  const result = run("fix", "login", "redirect", "--json");
  assert.equal(result.status, 0, result.stderr);
  const brief = JSON.parse(result.stdout);
  assert.equal(brief.scope, "auth");
  assert.deepEqual(brief.files, ["src/LoginRedirect.ts"]);
  assert.deepEqual(brief.tests, ["tests/login.test.ts"]);
  assert.equal(brief.contextPack, null);
  assert.doesNotMatch(result.stdout, /private-fixture/);
  assert.equal(run("unmatched").stdout.trim(), "unmatched");
  assert.doesNotMatch(brief.prompt, /Run relevant tests|login.test.ts/);
  assert.match(run("--help").stdout, /Usage: prismo prep/);
  assert.notEqual(run("--json").status, 0);
  assert.deepEqual(fs.readdirSync(cwd), before);
  fs.mkdirSync(path.join(cwd, ".prismo"));
  for (const ext of ["md", "receipt.json"]) fs.writeFileSync(path.join(cwd, ".prismo", "auth-context." + ext), "");
  assert.equal(JSON.parse(run("login", "--json").stdout).contextPack, "auth-context.md");
});
