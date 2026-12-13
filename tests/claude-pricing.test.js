const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { calculateClaudeCost } = require("../lib/prismo-dev-scan");

const key = (model) => calculateClaudeCost({}, model).pricingKey;

test("Claude models map to their own list prices", () => {
  const cases = {
    "claude-opus-5-5": "opus-5.5", "claude-opus-5-5[1m]": "opus-5.5", "claude-opus-5": "opus-5",
    "claude-opus-4-6": "opus-4.6", "claude-opus-4-5-20251101": "opus-4.5", "claude-opus-4-1-20250805": "opus-4.1",
    "claude-opus-4-20250514": "opus-4", "claude-3-opus-20240229": "opus-3",
    "claude-fable-5": "fable-5", "claude-fable-5-2": "fable-5.2",
    "claude-sonnet-5-5": "sonnet-5.5", "claude-sonnet-4-6": "sonnet-4.6", "claude-sonnet-4-20250514": "sonnet-4",
    "claude-3-7-sonnet-20250219": "sonnet-3.7", "us.anthropic.claude-sonnet-4-5-20250929-v1:0": "sonnet-4.5",
    "claude-haiku-5-5": "haiku-5.5", "claude-haiku-4-5-20251001": "haiku-4.5", "claude-3-5-haiku-20241022": "haiku-3.5", "claude-3-haiku-20240307": "haiku-3",
    // Unknown versions use the newest known price in that major version, then family.
    "claude-opus-4-9": "opus-4.8", "claude-opus-9": "opus-5.5", opus: "opus-5.5",
    "": "sonnet-4", "some-other-model": "sonnet-4",
  };
  for (const [model, expected] of Object.entries(cases)) assert.equal(key(model), expected, model);
});

test("cost uses current prices and the 1-hour cache write rate", () => {
  const million = 1_000_000;
  const cost = calculateClaudeCost({ inputTokens: million, outputTokens: million, cacheCreationTokens: 2 * million, cacheCreation1hTokens: million, cacheReadTokens: million }, "claude-opus-5-5");
  assert.equal(cost.input, 4);
  assert.equal(cost.output, 20);
  assert.equal(cost.cacheWrite, 5 + 8);
  assert.ok(Math.abs(cost.cacheRead - 0.2) < 1e-9);
});

test("repeated log snapshots count 1-hour cache writes once", () => {
  const { spawnSync } = require("node:child_process");
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "prismo-pricing-")));
  try {
    const repo = path.join(home, "repo"); fs.mkdirSync(repo);
    const logs = path.join(home, ".claude", "projects", repo.replace(/[^a-zA-Z0-9]/g, "-"));
    fs.mkdirSync(logs, { recursive: true });
    const row = { type: "assistant", requestId: "r", cwd: repo, timestamp: "2026-12-13T00:00:00Z", message: { id: "m", role: "assistant", model: "claude-opus-5-5", content: [],
      usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1_000_000, cache_creation: { ephemeral_1h_input_tokens: 1_000_000, ephemeral_5m_input_tokens: 0 } } } };
    fs.writeFileSync(path.join(logs, "s.jsonl"), `${JSON.stringify(row)}\n${JSON.stringify(row)}\n`);
    const result = spawnSync(process.execPath, [path.join(__dirname, "..", "bin", "prismo.js"), "cc", "--json"], { cwd: repo, env: { ...process.env, HOME: home }, encoding: "utf8" });
    const session = JSON.parse(result.stdout).sessions[0];
    assert.equal(session.cost.cacheWrite, 8);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
