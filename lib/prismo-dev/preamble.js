// Prismo Preamble: measure the fixed context Claude Code sends before any work
// (system prompt, tools, MCP servers, claude.ai connectors, plugins, skills,
// CLAUDE.md, memory) and show what each layer costs per session.
//
// Measurement is by ablation: the same one-word prompt is sent with layers
// switched off, and the difference in prompt tokens is that layer's size.
// Each probe is a real Claude Code request on the user's own login, so
// measuring is opt-in (--measure). Nothing here edits global settings.
const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawnSync } = require("child_process");
const { CLAUDE_PRICING } = require("./constants");

const PROBE_PROMPT = "Reply with the single word ok.";
const PROBE_MODEL = "claude-haiku-5-5";
const CONNECTORS_OFF = { ENABLE_CLAUDEAI_MCP_SERVERS: "false" };

// Each probe removes one more layer than the one before it.
const PROBES = [
  { key: "full", flags: [], env: {} },
  { key: "noConnectors", flags: [], env: CONNECTORS_OFF },
  { key: "noMcp", flags: ["--strict-mcp-config"], env: CONNECTORS_OFF },
  { key: "noUserSetup", flags: ["--strict-mcp-config", "--setting-sources", "project"], env: CONNECTORS_OFF },
  { key: "core", flags: ["--strict-mcp-config", "--setting-sources", "project", "--tools", "Bash,Read,Edit"], env: CONNECTORS_OFF },
];

const LAYERS = [
  { key: "connectors", label: "claude.ai connectors", from: "full", to: "noConnectors" },
  { key: "mcp", label: "Plugin and user MCP servers", from: "noConnectors", to: "noMcp" },
  { key: "userSetup", label: "Plugins, skills, CLAUDE.md, memory", from: "noMcp", to: "noUserSetup" },
  { key: "tools", label: "Built-in tools beyond Bash/Read/Edit", from: "noUserSetup", to: "core" },
  { key: "core", label: "Claude Code core prompt", from: "core", to: null },
];

function contextTokens(usage) {
  return (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
}

function runProbe(root, probe, options = {}) {
  const binary = options.claudeBinary || process.env.PRISMO_CLAUDE_BINARY || "claude";
  const args = ["-p", PROBE_PROMPT, "--output-format", "json", "--model", options.model || PROBE_MODEL,
    "--no-session-persistence", ...probe.flags];
  const result = spawnSync(binary, args, {
    cwd: root, encoding: "utf8", timeout: options.timeoutMs || 180000, maxBuffer: 10 * 1024 * 1024,
    env: { ...process.env, ...probe.env },
  });
  if (result.error) throw new Error(`Could not run ${binary}: ${result.error.message}`);
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new Error(`Claude Code returned no JSON for the ${probe.key} probe: ${(result.stderr || result.stdout || "").slice(-300)}`);
  }
  if (parsed.is_error) throw new Error(`Claude Code reported an error for the ${probe.key} probe: ${String(parsed.result).slice(0, 300)}`);
  return contextTokens(parsed.usage || {});
}

// Cost of carrying `tokens` of fixed context through one session of
// `requests` model calls. Claude Code caches with a 1-hour TTL (written at 2x
// input). Cold: written once, then read on each later call. Warm: another
// session in the last hour already wrote the same prefix, so every call reads.
function sessionCost(tokens, pricing, requests, warm = false) {
  const write = warm ? pricing.cacheRead : 2 * pricing.input;
  const perMillion = write + Math.max(0, requests - 1) * pricing.cacheRead;
  return (tokens / 1e6) * perMillion;
}

function measure(root, options = {}) {
  const probe = options.probe || ((p) => runProbe(root, p, options));
  const sizes = {};
  for (const p of PROBES) sizes[p.key] = probe(p);
  const layers = LAYERS.map((layer) => ({
    key: layer.key,
    label: layer.label,
    tokens: layer.to ? Math.max(0, sizes[layer.from] - sizes[layer.to]) : sizes[layer.from],
  }));
  return { sizes, layers, total: sizes.full };
}

function report(measurement, options = {}) {
  const modelKey = options.pricingKey || "sonnet-5.5";
  const pricing = CLAUDE_PRICING[modelKey];
  if (!pricing) throw new Error(`Unknown pricing key ${modelKey}`);
  const requests = options.requests || 10;
  const sessionsPerMonth = options.sessionsPerMonth || null;
  const removable = measurement.layers
    .filter((l) => l.key === "connectors" || l.key === "mcp")
    .reduce((sum, l) => sum + l.tokens, 0);
  const perSession = sessionCost(measurement.total, pricing, requests);
  const removablePerSession = sessionCost(removable, pricing, requests);
  const perSessionWarm = sessionCost(measurement.total, pricing, requests, true);
  const removablePerSessionWarm = sessionCost(removable, pricing, requests, true);
  return {
    schemaVersion: 1,
    model: pricing.name,
    requestsPerSession: requests,
    totalTokens: measurement.total,
    layers: measurement.layers.map((l) => ({ ...l, costPerSession: sessionCost(l.tokens, pricing, requests) })),
    costPerSession: perSession,
    costPerSessionWarm: perSessionWarm,
    removableTokens: removable,
    removableCostPerSession: removablePerSession,
    removableCostPerSessionWarm: removablePerSessionWarm,
    sessionsPerMonth,
    removableCostPerMonth: sessionsPerMonth ? removablePerSession * sessionsPerMonth : null,
    removableCostPerMonthWarm: sessionsPerMonth ? removablePerSessionWarm * sessionsPerMonth : null,
    note: "Fixed context is sent on every request. A cold session writes it to the 1-hour cache at 2x input; a session within an hour of another reads it instead. Estimates use list prices; on a subscription it uses plan limits instead of dollars.",
  };
}

// Enabled plugins from the user's settings, for the repo-local switch-off.
function enabledPlugins(homeDir = os.homedir()) {
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(homeDir, ".claude", "settings.json"), "utf8"));
    return Object.entries(settings.enabledPlugins || {}).filter(([, on]) => on).map(([name]) => name);
  } catch {
    return [];
  }
}

// Turn plugins off for this repo only, in the uncommitted local settings file.
function disablePlugins(root, plugins) {
  const file = path.join(root, ".claude", "settings.local.json");
  let settings = {};
  if (fs.existsSync(file)) {
    settings = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.copyFileSync(file, `${file}.prismo-backup`);
  }
  settings.enabledPlugins = { ...(settings.enabledPlugins || {}) };
  for (const plugin of plugins) settings.enabledPlugins[plugin] = false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
  return file;
}

function money(value) {
  if (value == null) return "n/a";
  return value < 0.01 ? `$${value.toFixed(4)}` : `$${value.toFixed(2)}`;
}

function renderReport(r, extra = {}) {
  const lines = [
    "Prismo Preamble",
    "",
    `Fixed context before any work: ${r.totalTokens.toLocaleString("en-US")} tokens`,
    `Cost per session on ${r.model} (${r.requestsPerSession} requests): about ${money(r.costPerSession)} cold, ${money(r.costPerSessionWarm)} with a warm cache`,
    "",
  ];
  for (const layer of r.layers) {
    lines.push(`  ${layer.label.padEnd(40)} ${String(layer.tokens.toLocaleString("en-US")).padStart(8)}  ${money(layer.costPerSession)}`);
  }
  lines.push("");
  if (r.removableTokens > 0) {
    lines.push(`MCP servers and connectors: ${r.removableTokens.toLocaleString("en-US")} tokens, ${money(r.removableCostPerSessionWarm)}-${money(r.removableCostPerSession)} per session.`);
    if (r.removableCostPerMonth != null) lines.push(`At ${r.sessionsPerMonth} sessions a month: ${money(r.removableCostPerMonthWarm)}-${money(r.removableCostPerMonth)} a month.`);
    lines.push("If this repo doesn't need them:");
    const connectors = r.layers.find((l) => l.key === "connectors");
    if (connectors && connectors.tokens > 0) {
      lines.push("  - Start Claude Code without claude.ai connectors: ENABLE_CLAUDEAI_MCP_SERVERS=false claude");
    }
    if (extra.plugins && extra.plugins.length) {
      lines.push(`  - Turn plugins off for this repo only: prismo preamble --disable-plugins ${extra.plugins.join(",")}`);
    }
    lines.push("  - Turn a user MCP server off for this repo: run /mcp in Claude Code and disable it.");
  } else {
    lines.push("No MCP servers or connectors are adding fixed context here.");
  }
  lines.push("", r.note);
  return lines.join("\n");
}

module.exports = { PROBES, LAYERS, measure, report, renderReport, sessionCost, enabledPlugins, disablePlugins, contextTokens };
