// Paid/quota-consuming pilot. Only run on trusted historical tasks in isolation.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync, execFileSync } = require("node:child_process");
const { cases } = require("./prismo-eval-history");
const repo = path.resolve(__dirname, "..");
const native = process.argv[4] === "--claude-code";
const model = native ? "claude-sonnet-5-5" : "claude-haiku-4-5-20251001";
const output = process.argv[2];
if (!output || process.argv[3] !== "--run") throw Error("Expected a fresh output directory and --run");
fs.mkdirSync(output, { mode: 0o700 });
const git = (...args) => execFileSync("git", args, { cwd: repo, maxBuffer: 32 << 20 });
const run = (cwd, cmd, args, input) => spawnSync(cmd, args, { cwd, input, timeout: 180000, maxBuffer: 8 << 20, encoding: "utf8" });
const selected = [0, 2, 6, 7, 1, 3];
// Behavioral requirements are shared by both arms. No reference patch or grader
// is exposed in the agent snapshot.
const requirements = {
  "claude-paths": "Discover Claude sessions for repository paths containing spaces and dots. Claude project folder encoding replaces each separator, colon, whitespace and dot with a hyphen. Retain legacy folder support and deduplicate sessions.",
  "report-backups": "When optimize switches from frontend scope to unscoped, refresh optimize-report.md including its generated files list. Both timestamps and the Generated Files list are metadata: changes to either must not create backups. Preserve backups for substantive report changes.",
  "firewall-backups": "For non-live firewall runs refresh all generated firewall files without backups, even when the task changes. Keep live-mode protections and unrelated backup behavior unchanged.",
  "loop-prevention": "On command loop denial, estimate 12000 tokens saved for noisy commands such as npm test, npm run build, lint and installs, and 2000 for quiet commands such as git log. Use the same estimate in denial accounting and loop stop records.",
  "context-backups": "When optimize regenerates context summaries and packs after source files change, replace stale generated files without creating backups, including when new backend routes appear. Do not disable backups globally.",
  "context-references": "Exclude generated .prismo artifacts from text reference counts during optimize. Count real source references normally. Reruns with no source changes should not inflate backend summary counts or cause backup churn.",
};
let spend = 0;
for (const [index, number] of selected.entries()) {
  if (index < Number(process.env.PREP_START_PAIR || 0)) continue;
  const [rev, id] = cases[number];
  const task = requirements[id];
  const parent = rev + "^";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prep-pair-"));
  try {
    const archive = git("archive", parent);
    function snapshot(name) {
      const cwd = path.join(root, name);
      fs.mkdirSync(cwd);
      execFileSync("tar", ["-xf", "-"], { cwd, input: archive });
      return cwd;
    }
    const tests = git("diff", "--name-only", parent, rev, "--", "tests/").toString().trim().split("\n");
    function grade(name, patch) {
      const cwd = snapshot(name);
      for (const diff of [git("diff", parent, rev, "--", "tests/"), patch]) {
        if (diff?.length) execFileSync("git", ["apply", "-"], { cwd, input: diff });
      }
      const result = run(cwd, process.execPath, ["--test", "--test-reporter=tap", ...tests]);
      const fails = result.stdout.match(/^# fail (\d+)/m);
      if (!fails || ![0, 1].includes(result.status)) throw Error("grader infrastructure failure");
      return { passed: result.status === 0, failures: Number(fails[1]), tests: Number(result.stdout.match(/^# tests (\d+)/m)?.[1]) };
    }
    if (grade("starter").passed || !grade("reference", git("diff", parent, rev, "--", "lib/")).passed) throw Error(id + " preflight failed");
    console.log(id, "preflight passed");
    for (const arm of index % 2 ? ["prep", "baseline"] : ["baseline", "prep"]) {
      const cwd = snapshot("agent");
      const local = (...args) => execFileSync("git", args, { cwd });
      local("init", "-q");
      local("add", "-f", "lib", "tests", "bin", "package.json");
      if (!tests.every(p => local("ls-files", "--", p).length)) throw Error("Missing starter tests");
      const start = Date.now();
      const prompt = arm === "prep" ? execFileSync(process.execPath, [path.join(__dirname, "prismo.js"), "prep", task], { cwd, encoding: "utf8" }).trimEnd() : task;
      let patch, row;
      if (native) {
        const result = run(cwd, "claude", ["-p", "--restricted", "--strict-mcp-config", "--no-session-persistence",
          "--model", model, "--output-format", "json", "--permission-mode", "acceptEdits",
          "--max-budget-usd", "0.35", "--tools", "Read,Edit,Grep,Glob"],
          prompt + "\nEdit only existing files under lib/. Make the smallest fix. Do not run tests: an independent grader runs them. Finish with one sentence.");
        const ms = Date.now() - start;
        const data = JSON.parse(result.stdout);
        const u = data.usage;
        patch = local("diff", "--", "lib/");
        row = { id, arm, ms, model: Object.keys(data.modelUsage || {}), subtype: data.subtype,
          completed: result.status === 0 && !data.is_error && data.subtype === "success", turns: data.num_turns,
          input: u.input_tokens, output: u.output_tokens, reads: u.cache_read_input_tokens, writes: u.cache_creation_input_tokens,
          costEstimate: data.total_cost_usd, edited: !!patch.length };
        row.tokens = row.input + row.output + row.reads + row.writes;
        if (data.is_error && /usage limit|hour limit|out of usage credits/i.test(String(data.result))) {
          fs.writeFileSync(path.join(output, id + "-" + arm + ".interrupted.json"),
            JSON.stringify({ ...row, interrupted: "quota" }, null, 2));
          throw Error("Quota interrupted pair. After reset, use PREP_START_PAIR=" + index + " with a fresh output directory.");
        }
        if (!row.tokens || !row.model.includes(model)) throw Error("Missing usage or unexpected model");
      } else {
      const ledger = path.join(output, id + "-" + arm + ".jsonl");
      if (spend > 2.4) throw Error("Stopped at pilot cost guard");
      const result = spawnSync(process.execPath, [path.join(__dirname, "prismo-eval-ant.js")], {
        cwd, timeout: 240000, encoding: "utf8", env: { ...process.env, PRISMO_USAGE_LEDGER: ledger,
          PRISMO_TASK_PROMPT: prompt, PRISMO_EVAL_MODEL: model, PRISMO_SHIELD_MODE: "off",
          PRISMO_ANT_MAX_TURNS: "8", PRISMO_ANT_DIAGNOSTIC: "" }
      });
      const ms = Date.now() - start;
      const calls = fs.readFileSync(ledger, "utf8").trim().split("\n").map(line => JSON.parse(line));
      const sum = key => calls.reduce((acc, c) => acc + (c.usage?.[key] ?? 0), 0);
      patch = local("diff", "--", "lib/");
      row = { id, arm, ms, model, completed: result.status === 0, turns: calls.length,
        input: sum("input_tokens"), output: sum("output_tokens"), reads: sum("cache_read_input_tokens"),
        writes: sum("cache_creation_input_tokens"), edited: !!patch.length };
      row.tokens = row.input + row.output + row.reads + row.writes;
      row.costEstimate = (row.input + 5 * row.output + .1 * row.reads + 1.25 * row.writes) / 1e6;
      spend += row.costEstimate;
      if (calls.some(c => !c.final || c.model !== model) || (result.status && !result.stderr.includes("turn limit"))) {
        console.error(result.stderr.slice(0, 180));
        throw Error("incomplete provider coverage");
      }
      }
      row.prepHint = arm === "prep" && prompt !== task ? prompt.slice(task.length).trim() : null;
      Object.assign(row, grade(arm, patch));
      console.log(JSON.stringify(row));
      fs.writeFileSync(path.join(output, id + "-" + arm + ".json"), JSON.stringify(row, null, 2));
      fs.rmSync(cwd, { recursive: true });
    }

  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
