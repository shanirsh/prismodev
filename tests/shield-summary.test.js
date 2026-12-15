const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { summarizeOutput } = require("../lib/prismo-dev/shield")({ fs, path, estimateTokens: (text) => Math.ceil(text.length / 4) });

const cli = path.join(__dirname, "..", "bin", "prismo.js");
const lines = (text, stderr = "") => summarizeOutput(text, stderr).interestingLines;

test("passing tests with failure words in their names are not reported", () => {
  const names = ["✔ agent heartbeat failure does not block (3ms)", "✓ returns an error", "ok 3 - handles timeout",
    "PASS src/error.test.ts", "tests/test_a.py::test_error PASSED", "--- PASS: TestFatal (0.00s)"];
  const result = lines([...names, "ℹ tests 190", "ℹ pass 190", "ℹ fail 0"].join("\n"));
  assert.deepEqual(result, ["ℹ tests 190", "ℹ pass 190", "ℹ fail 0"]);
});

test("totals survive even when failures fill the summary", () => {
  const failures = Array.from({ length: 60 }, (_, i) => `✖ case ${i} failed`);
  const result = lines([...failures, "Tests:       60 failed, 130 passed, 190 total"].join("\n"));
  assert.equal(result.length, 24);
  assert.equal(result.at(-1), "Tests:       60 failed, 130 passed, 190 total");
});

test("a failure keeps the detail lines under it", () => {
  const result = lines(["✔ fine", "✖ adds numbers (1ms)", "  AssertionError [ERR_ASSERTION]: values differ", "  3 !== 4", "      at add.test.js:9:10", "✔ also fine"].join("\n"));
  assert.ok(result.includes("✖ adds numbers (1ms)"));
  assert.ok(result.includes("  3 !== 4"));
  assert.ok(result.some((line) => line.includes("add.test.js:9:10")));
  assert.ok(!result.some((line) => line.includes("fine")));
});

test("errors are kept ahead of earlier warnings", () => {
  const warnings = Array.from({ length: 50 }, (_, i) => `warning: unused variable v${i}`);
  const result = lines([...warnings, "src/a.ts(4,2): error TS2322: Type mismatch", "Found 1 error."].join("\n"));
  assert.ok(result.some((line) => line.includes("TS2322")));
  assert.equal(result.at(-1), "Found 1 error.");
});

test("repeated lines collapse with a count and colour codes are removed", () => {
  const result = lines(Array(40).fill("\u001b[33mwarning: peer dependency\u001b[39m").join("\n"));
  assert.deepEqual(result, ["warning: peer dependency (repeated 40 times)"]);
});

test("output with nothing notable falls back to its last lines", () => {
  const result = lines(Array.from({ length: 100 }, (_, i) => `step ${i}`).join("\n"));
  assert.equal(result.length, 12);
  assert.equal(result.at(-1), "step 99");
});

test("the shield command returns small output unchanged and keeps the exit code", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prismo-shield-"));
  try {
    const run = (code) => spawnSync(process.execPath, [cli, "shield", "--", process.execPath, "-e", code], { cwd: root, encoding: "utf8" });
    const small = run("console.log('hello'); process.exit(3)");
    assert.equal(small.stdout.trim(), "hello");
    assert.equal(small.status, 3);
    const large = run("for (let i = 0; i < 3000; i++) console.log('line ' + i); console.log('Tests: 3000 passed')");
    assert.match(large.stdout, /Tests: 3000 passed/);
    assert.match(large.stdout, /stdout\.txt/);
    assert.ok(large.stdout.length < 1200);
    assert.equal(large.status, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
