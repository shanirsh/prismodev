const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const test = require("node:test");
const preamble = require("../lib/prismo-dev/preamble");

const SIZES = { full: 60000, noConnectors: 43000, noMcp: 31000, noUserSetup: 17000, core: 7000 };

test("layers are the differences between successive probes", () => {
  const seen = [];
  const m = preamble.measure("/repo", { probe: (p) => { seen.push(p); return SIZES[p.key]; } });
  assert.deepEqual(seen.map((p) => p.key), ["full", "noConnectors", "noMcp", "noUserSetup", "core"]);
  assert.equal(seen[1].env.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
  assert.ok(seen[2].flags.includes("--strict-mcp-config"));
  assert.deepEqual(Object.fromEntries(m.layers.map((l) => [l.key, l.tokens])),
    { connectors: 17000, mcp: 12000, userSetup: 14000, tools: 10000, core: 7000 });
  assert.equal(m.layers.reduce((s, l) => s + l.tokens, 0), m.total);
});

test("a probe that grows never yields a negative layer", () => {
  const m = preamble.measure("/repo", { probe: (p) => ({ ...SIZES, noMcp: 45000 })[p.key] });
  assert.equal(m.layers.find((l) => l.key === "mcp").tokens, 0);
});

test("cold session writes the 1-hour cache at 2x input; warm session only reads", () => {
  const pricing = { input: 2, cacheWrite: 2.5, cacheRead: 0.1 };
  assert.equal(preamble.sessionCost(1e6, pricing, 1), 4);
  assert.ok(Math.abs(preamble.sessionCost(1e6, pricing, 10) - 4.9) < 1e-9);
  assert.ok(Math.abs(preamble.sessionCost(1e6, pricing, 10, true) - 1.0) < 1e-9);
});

test("report prices removable MCP and connector context, monthly when asked", () => {
  const m = preamble.measure("/repo", { probe: (p) => SIZES[p.key] });
  const r = preamble.report(m, { requests: 10, sessionsPerMonth: 100, pricingKey: "sonnet-5.5" });
  assert.equal(r.removableTokens, 29000);
  assert.ok(Math.abs(r.removableCostPerSession - 0.029 * 4.9) < 1e-9);
  assert.ok(Math.abs(r.removableCostPerSessionWarm - 0.029 * 1.0) < 1e-9);
  assert.ok(Math.abs(r.removableCostPerMonth - 100 * 0.029 * 4.9) < 1e-9);
  const text = preamble.renderReport(r, { plugins: ["vercel@claude-plugins-official"] });
  assert.match(text, /ENABLE_CLAUDEAI_MCP_SERVERS=false claude/);
  assert.match(text, /--disable-plugins vercel@claude-plugins-official/);
});

test("disablePlugins writes repo-local settings, merges and backs up", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prismo-preamble-"));
  fs.mkdirSync(path.join(root, ".claude"));
  const file = path.join(root, ".claude", "settings.local.json");
  fs.writeFileSync(file, JSON.stringify({ permissions: { allow: ["Bash(ls)"] }, enabledPlugins: { "a@m": true } }));
  preamble.disablePlugins(root, ["b@m"]);
  const out = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(out.enabledPlugins, { "a@m": true, "b@m": false });
  assert.deepEqual(out.permissions, { allow: ["Bash(ls)"] });
  assert.ok(fs.existsSync(`${file}.prismo-backup`));
});

test("enabledPlugins reads only plugins switched on", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "prismo-home-"));
  fs.mkdirSync(path.join(home, ".claude"));
  fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "on@m": true, "off@m": false } }));
  assert.deepEqual(preamble.enabledPlugins(home), ["on@m"]);
  assert.deepEqual(preamble.enabledPlugins(path.join(home, "missing")), []);
});
