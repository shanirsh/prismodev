// Offline retrieval replay. No agent, provider, or code from the snapshot is run.
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { cases } = require("./prismo-eval-history");
const cli = path.join(__dirname, "prismo.js");
const git = (...args) => execFileSync("git", args, { cwd: path.dirname(__dirname), maxBuffer: 32 << 20 });

const rows = cases.map(([revision, id, task]) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "prep-replay-"));
  try {
    const parent = revision + "^";
    execFileSync("tar", ["-xf", "-"], { cwd, input: git("archive", parent, "lib", "bin", "tests", "package.json") });
    const brief = JSON.parse(execFileSync(process.execPath, [cli, "prep", task, "--json"], { cwd, encoding: "utf8" }));
    const changed = git("diff", "--name-only", parent, revision, "--", "lib", "tests").toString().trim().split("\n");
    const sources = changed.filter(p => p.startsWith("lib/"));
    const tests = changed.filter(p => p.startsWith("tests/"));
    const picks = [...brief.files, ...brief.tests];
    const hunks = sources.flatMap(file => {
      const diff = git("diff", "--unified=0", parent, revision, "--", file).toString();
      return [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? /gm)].map(([, start, size]) => {
        const line = brief.lines?.[file];
        const visible = !line || (+start >= line - 10 && +start + Math.max(1, +(size ?? 1)) - 1 <= line + 50);
        return { file, picked: picks.includes(file), visible: picks.includes(file) && visible };
      });
    });
    const reads = picks.map(p => fs.readFileSync(path.join(cwd, p), "utf8"));
    const ranges = reads.map((text, i) => {
      const line = brief.lines?.[picks[i]];
      return line ? text.split("\n").slice(Math.max(0, line - 11), line + 50).join("\n") : text;
    });
    return {
      id, reopen: picks.map(p => hunks.some(h => h.file === p && !h.visible)),
      hunks: hunks.length, fullHits: hunks.filter(h => h.picked).length, rangeHits: hunks.filter(h => h.visible).length,
      first: sources.includes(brief.files[0]), sourceHits: sources.filter(p => picks.includes(p)).length,
      sources: sources.length, testHits: tests.filter(p => picks.includes(p)).length, tests: tests.length,
      complete: changed.every(p => picks.includes(p)), picks,
      texts: [task, brief.prompt, ...reads, ...ranges],
    };
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
const counts = rows.map(row => JSON.parse(execFileSync("python3", ["-c", [
  "import tiktoken, sys, json",
  "enc = tiktoken.get_encoding('o200k_base')",
  "print(json.dumps([len(enc.encode_ordinary(s)) for s in json.load(sys.stdin)]))",
].join("\n")], { input: JSON.stringify(row.texts), timeout: 7000 })));
for (const [i, row] of rows.entries()) {
  delete row.texts;
  const [taskTokens, promptTokens, ...reads] = counts[i];
  const sum = tokens => tokens.reduce((n, x) => n + x, promptTokens);
  row.retryTokens = sum(reads.filter((_, i) => i >= row.picks.length || row.reopen[i]));
  Object.assign(row, { taskTokens, promptTokens, readAllTokens: sum(reads.slice(0, row.picks.length)), rangeTokens: sum(reads.slice(row.picks.length)) });
}
const totals = {};
for (const key of ["first", "sourceHits", "sources", "testHits", "tests", "complete", "hunks", "fullHits", "rangeHits", "taskTokens", "promptTokens", "readAllTokens", "rangeTokens", "retryTokens"]) {
  totals[key] = rows.reduce((sum, r) => sum + Number(r[key]), 0);
}
console.log(JSON.stringify({ tokenizer: "o200k_base", rows, totals }, null, 2));
