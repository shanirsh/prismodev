module.exports = function createShield(deps) {
  const {
    fs,
    path,
    estimateTokens,
    formatBytes,
    color,
  } = deps;
  const { spawnSync } = require("child_process");

const SHIELD_SCHEMA_VERSION = 1;

function nowId() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
// A passing test is never interesting, even when its name mentions an error.
const PASSED = /^\s*(?:[✔✓√]|ok \d+|PASS\b|\[PASS\]|--- PASS)|\bPASSED\b\s*(?:\[\s*\d+%\])?\s*$/;
const TOTALS = [
  /^\s*(?:ℹ|#)\s*(?:tests|suites|pass|fail|cancelled|skipped|todo)\s+\d+/i,
  /^\s*(?:Tests?|Test Suites|Test Files|Snapshots|Assertions)\s*:?\s+.*\d+\s+(?:passed|failed|total|skipped)/i,
  /^\s*(?:=+\s*)?\d+ (?:passed|failed|errors?)\b.*(?:in [\d.]+\s*m?s|\d+ (?:passed|failed|skipped|warnings?))/i,
  /^\s*test result:/i,
  /^\s*Found \d+ (?:errors?|warnings?)/i,
  /^\s*✖ \d+ problems?/i,
  /^\s*BUILD (?:SUCCESS|SUCCESSFUL|FAILED|FAILURE)\b/,
];
const NONE = /\b(?:0|no) (?:errors?|failed|failures?|warnings?|vulnerabilities)\b/i;
const ERRORS = /\b(?:errors?|failed|failures?|exception|traceback|fatal|panic|segmentation fault|assert\w*|not found|cannot find|denied|unauthorized|forbidden|timed? ?out)\b|^\s*[✖✗×]|^not ok|\w+Error\b|\bERR!/i;
const WARNINGS = /\b(?:warn|warning|deprecated)\b/i;
const DETAIL_LINES = 6;

function pickInterestingLines(text, limit = 24) {
  const counts = new Map();
  const lines = [];
  for (const raw of String(text || "").replace(ANSI, "").split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const seen = counts.get(raw) || 0;
    counts.set(raw, seen + 1);
    if (!seen) lines.push(raw);
  }
  const totals = new Set();
  const errors = new Set();
  const warnings = new Set();
  let detail = 0;
  lines.forEach((line, index) => {
    if (TOTALS.some((pattern) => pattern.test(line))) { totals.add(index); detail = 0; }
    else if (PASSED.test(line)) detail = 0;
    else if (ERRORS.test(line) && !NONE.test(line)) { errors.add(index); detail = DETAIL_LINES; }
    // Indented lines under a failure usually hold the assertion and location.
    else if (detail > 0 && /^\s/.test(line)) { errors.add(index); detail -= 1; }
    else {
      detail = 0;
      if (WARNINGS.test(line) && !NONE.test(line)) warnings.add(index);
    }
  });
  const keptTotals = [...totals].slice(-8);
  const room = limit - keptTotals.length;
  const kept = [...errors].slice(0, room);
  kept.push(...[...warnings].slice(0, room - kept.length));
  const show = (index) => {
    const line = lines[index];
    const count = counts.get(line);
    return `${line.slice(0, 500)}${count > 1 ? ` (repeated ${count} times)` : ""}`;
  };
  if (!kept.length && !keptTotals.length) {
    return lines.map((_, index) => index).slice(-Math.min(limit, 12)).map(show);
  }
  return [...kept.sort((a, b) => a - b), ...keptTotals].map(show);
}

function summarizeOutput(stdout, stderr) {
  const stdoutText = String(stdout || "");
  const stderrText = String(stderr || "");
  const combined = [stderrText, stdoutText].filter(Boolean).join("\n");
  const totalBytes = Buffer.byteLength(stdoutText) + Buffer.byteLength(stderrText);
  const totalTokens = estimateTokens(combined);
  return {
    stdoutBytes: Buffer.byteLength(stdoutText),
    stderrBytes: Buffer.byteLength(stderrText),
    totalBytes,
    estimatedTokens: totalTokens,
    interestingLines: pickInterestingLines(combined),
  };
}

function renderStoredReadCommand(pathValue) {
  return `sed -n '1,160p' ${JSON.stringify(pathValue)}`;
}

function shieldRoot(root) {
  return path.join(root, ".prismo", "shield");
}

function shieldDbPath(root) {
  return path.join(shieldRoot(root), "shield.sqlite");
}

function indexPath(root) {
  return path.join(shieldRoot(root), "index.jsonl");
}

function sqlString(value) {
  return `'${String(value == null ? "" : value).replace(/'/g, "''")}'`;
}

function sqliteAvailable() {
  const result = spawnSync("sqlite3", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return result.status === 0;
}

function sqliteExec(dbPath, sql, json = false) {
  const args = json ? ["-json", dbPath, sql] : [dbPath, sql];
  const result = spawnSync("sqlite3", args, { encoding: "utf8", maxBuffer: 20 * 1024 * 1024 });
  if (result.status !== 0) {
    throw new Error((result.stderr || result.error?.message || "sqlite3 failed").trim());
  }
  if (!json) return null;
  const out = String(result.stdout || "").trim();
  return out ? JSON.parse(out) : [];
}

function ensureSqliteIndex(root) {
  if (!sqliteAvailable()) return { available: false, reason: "sqlite3-not-found" };
  ensureDir(shieldRoot(root));
  const dbPath = shieldDbPath(root);
  sqliteExec(dbPath, `
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS shield_runs (
      id TEXT PRIMARY KEY,
      command TEXT NOT NULL,
      cwd TEXT NOT NULL,
      exit_code INTEGER NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      stdout_path TEXT NOT NULL,
      stderr_path TEXT NOT NULL,
      total_bytes INTEGER NOT NULL,
      estimated_tokens INTEGER NOT NULL,
      summary_json TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS shield_output USING fts5(
      run_id UNINDEXED,
      command,
      stream UNINDEXED,
      content,
      tokenize='unicode61'
    );
  `);
  return { available: true, path: path.relative(root, dbPath).replace(/\\/g, "/") };
}

function indexShieldRun(root, payload, stdout, stderr) {
  const sqlite = ensureSqliteIndex(root);
  if (!sqlite.available) return { mode: "jsonl", sqlite };
  const dbPath = shieldDbPath(root);
  const runId = path.basename(payload.stored.directory);
  sqliteExec(dbPath, `
    INSERT OR REPLACE INTO shield_runs (
      id, command, cwd, exit_code, started_at, finished_at, duration_ms,
      stdout_path, stderr_path, total_bytes, estimated_tokens, summary_json
    ) VALUES (
      ${sqlString(runId)},
      ${sqlString(payload.command)},
      ${sqlString(payload.cwd)},
      ${Number(payload.exitCode || 0)},
      ${sqlString(payload.startedAt)},
      ${sqlString(payload.finishedAt)},
      ${Number(payload.durationMs || 0)},
      ${sqlString(payload.stored.stdout)},
      ${sqlString(payload.stored.stderr)},
      ${Number(payload.output.totalBytes || 0)},
      ${Number(payload.output.estimatedTokens || 0)},
      ${sqlString(JSON.stringify(payload))}
    );
    DELETE FROM shield_output WHERE run_id = ${sqlString(runId)};
    INSERT INTO shield_output (run_id, command, stream, content)
      VALUES (${sqlString(runId)}, ${sqlString(payload.command)}, 'stdout', ${sqlString(stdout)});
    INSERT INTO shield_output (run_id, command, stream, content)
      VALUES (${sqlString(runId)}, ${sqlString(payload.command)}, 'stderr', ${sqlString(stderr)});
  `);
  return { mode: "sqlite-fts5", sqlite };
}

function readJsonlIndex(root) {
  const filePath = indexPath(root);
  if (!fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function readStoredText(root, relPath) {
  const fullPath = path.join(root, relPath);
  try {
    return fs.readFileSync(fullPath, "utf8");
  } catch {
    return "";
  }
}

function fallbackSearch(root, query, limit = 10) {
  const needle = String(query || "").toLowerCase();
  if (!needle) return [];
  const rows = readJsonlIndex(root).reverse();
  const results = [];
  for (const row of rows) {
    for (const stream of ["stderr", "stdout"]) {
      const relPath = row.stored?.[stream];
      const text = readStoredText(root, relPath || "");
      const lower = text.toLowerCase();
      const index = lower.indexOf(needle);
      if (index < 0) continue;
      const start = Math.max(0, index - 180);
      const end = Math.min(text.length, index + needle.length + 320);
      results.push({
        runId: path.basename(row.stored.directory),
        command: row.command,
        stream,
        path: relPath,
        exitCode: row.exitCode,
        finishedAt: row.finishedAt,
        snippet: text.slice(start, end).replace(/\s+/g, " ").trim(),
      });
      if (results.length >= limit) return results;
    }
  }
  return results;
}

function runShieldSearch(rootDir = process.cwd(), query = "", options = {}) {
  const root = path.resolve(rootDir);
  const limit = options.limit || 10;
  if (!String(query || "").trim()) throw new Error("No search query provided. Use: prismo shield search \"error text\"");
  const sqlite = ensureSqliteIndex(root);
  if (sqlite.available && fs.existsSync(shieldDbPath(root))) {
    try {
      const phrase = `"${String(query).replace(/"/g, '""')}"`;
      const rows = sqliteExec(shieldDbPath(root), `
        SELECT
          shield_output.run_id AS runId,
          shield_output.command AS command,
          shield_output.stream AS stream,
          CASE shield_output.stream
            WHEN 'stderr' THEN shield_runs.stderr_path
            ELSE shield_runs.stdout_path
          END AS path,
          shield_runs.exit_code AS exitCode,
          shield_runs.finished_at AS finishedAt,
          snippet(shield_output, 3, '[', ']', ' ... ', 24) AS snippet
        FROM shield_output
        JOIN shield_runs ON shield_runs.id = shield_output.run_id
        WHERE shield_output MATCH ${sqlString(phrase)}
        ORDER BY rank
        LIMIT ${Number(limit)};
      `, true);
      return { query, mode: "sqlite-fts5", results: rows };
    } catch {
      // FTS queries can reject punctuation-heavy input; fall back to JSONL/plain text scan.
    }
  }
  return { query, mode: "jsonl-fallback", results: fallbackSearch(root, query, limit) };
}

function runShieldLast(rootDir = process.cwd(), options = {}) {
  const root = path.resolve(rootDir);
  const limit = options.limit || 5;
  return {
    mode: fs.existsSync(shieldDbPath(root)) ? "sqlite-fts5" : "jsonl-fallback",
    runs: readJsonlIndex(root).reverse().slice(0, limit),
  };
}

function runShield(rootDir = process.cwd(), commandArgs = [], options = {}) {
  const root = path.resolve(rootDir);
  const interventions = require('./intervention-events');
  const mode = interventions.mode('shield');
  if (!commandArgs.length) {
    throw new Error("No command provided. Use: prismo shield -- npm test");
  }

  const startedAt = new Date();
  const id = nowId();
  const runsDir = path.join(root, ".prismo", "shield", "runs", id);
  ensureDir(runsDir);

  const command = commandArgs[0];
  const args = commandArgs.slice(1);
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: options.maxBuffer || 30 * 1024 * 1024,
    shell: false,
    env: process.env,
  });

  const finishedAt = new Date();
  const stdout = result.stdout || "";
  const stderr = result.stderr || "";
  const stdoutPath = path.join(runsDir, "stdout.txt");
  const stderrPath = path.join(runsDir, "stderr.txt");
  const summary = summarizeOutput(stdout, stderr);
  fs.writeFileSync(stdoutPath, stdout, "utf8");
  fs.writeFileSync(stderrPath, stderr, "utf8");

  const payload = {
    mode,
    rawOutput: mode === 'on' ? null : [stdout, stderr].filter(Boolean).join('\n'),
    schemaVersion: 1,
    command: commandArgs.join(" "),
    cwd: root,
    exitCode: typeof result.status === "number" ? result.status : 1,
    signal: result.signal || null,
    error: result.error ? result.error.message : null,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    output: summary,
    stored: {
      stdout: path.relative(root, stdoutPath).replace(/\\/g, "/"),
      stderr: path.relative(root, stderrPath).replace(/\\/g, "/"),
      directory: path.relative(root, runsDir).replace(/\\/g, "/"),
    },
    next: [
      "Feed the summary to the agent first; inspect full output only if needed.",
      `Read stdout: ${renderStoredReadCommand(path.relative(root, stdoutPath).replace(/\\/g, "/"))}`,
      `Read stderr: ${renderStoredReadCommand(path.relative(root, stderrPath).replace(/\\/g, "/"))}`,
    ],
  };
  fs.writeFileSync(path.join(runsDir, "summary.json"), JSON.stringify(payload, null, 2), "utf8");
  fs.mkdirSync(path.join(root, ".prismo", "shield"), { recursive: true });
  fs.appendFileSync(path.join(root, ".prismo", "shield", "index.jsonl"), `${JSON.stringify(payload)}\n`, "utf8");
  payload.index = indexShieldRun(root, payload, stdout, stderr);
  // Small output can come back larger than it went in; that is not shielding.
  const raw = [stdout, stderr].filter(Boolean).join('\n');
  const rendered = options.format === 'json' ? JSON.stringify({ ...payload, mode: 'on', rawOutput: null }, null, 2) : renderShieldSummary(payload);
  const renderedBytes = Buffer.byteLength(rendered);
  const smaller = renderedBytes < summary.totalBytes;
  interventions.record(root, { intervention: 'shield', mode, applied: mode === 'on' && smaller, wouldApply: smaller, boundary: 'command-wrapper', rawBytes: summary.totalBytes, deliveredBytes: mode === 'on' && (smaller || options.format === 'json') ? renderedBytes : summary.totalBytes, summaryBytes: Buffer.byteLength(summary.interestingLines.join('\n')), estimatedTokens: summary.estimatedTokens, evidence: 'output-size-not-provider-savings' });
  fs.writeFileSync(path.join(runsDir, "summary.json"), JSON.stringify(payload, null, 2), "utf8");
  if (mode === 'on' && !smaller && options.format !== 'json' && !result.error) payload.rawOutput = raw;
  return payload;
}

function renderShieldSummary(result) {
  const seconds = (result.durationMs / 1000).toFixed(1);
  const lines = [
    `${color("Prismo Shield", "bold")}: ${result.command}`,
    `Exit ${color(String(result.exitCode), result.exitCode === 0 ? "green" : "red")} in ${seconds}s`,
  ];
  if (result.error) lines.push(`Error: ${result.error}`);
  lines.push("", ...result.output.interestingLines, "");
  lines.push(`Full output (~${result.output.estimatedTokens.toLocaleString()} tokens, estimated) is in:`);
  if (result.output.stdoutBytes) lines.push(result.stored.stdout);
  if (result.output.stderrBytes) lines.push(result.stored.stderr);
  return lines.join("\n");
}

function renderShieldTerminal(result) {
  // rawOutput is set when Shield is off, or when a summary would not be shorter.
  return result.rawOutput == null ? renderShieldSummary(result) : result.rawOutput.replace(/\n$/, "");
}

function renderShieldSearchTerminal(result) {
  const lines = [];
  lines.push("");
  lines.push(color("Prismo Shield Search", "bold"));
  lines.push("");
  lines.push(`Query: ${result.query}`);
  lines.push(`Index: ${result.mode}`);
  lines.push(`Results: ${result.results.length}`);
  lines.push("");
  if (!result.results.length) {
    lines.push("No matching shield output found.");
    return lines.join("\n");
  }
  result.results.forEach((item, index) => {
    lines.push(`${index + 1}. ${item.path} (${item.stream}, exit ${item.exitCode})`);
    lines.push(`   ${item.command}`);
    lines.push(`   ${String(item.snippet || "").slice(0, 700)}`);
  });
  lines.push("");
  lines.push("Next:");
  lines.push("Use the stored path above only if the snippet is not enough.");
  return lines.join("\n");
}

function renderShieldLastTerminal(result) {
  const lines = [];
  lines.push("");
  lines.push(color("Prismo Shield Last", "bold"));
  lines.push("");
  lines.push(`Index: ${result.mode}`);
  if (!result.runs.length) {
    lines.push("No shield runs found.");
    return lines.join("\n");
  }
  result.runs.forEach((run, index) => {
    lines.push(`${index + 1}. ${run.finishedAt}  exit ${run.exitCode}  ${run.command}`);
    lines.push(`   ${run.stored.directory}/summary.json`);
    lines.push(`   ${formatBytes(run.output.totalBytes)} (~${run.output.estimatedTokens.toLocaleString()} estimated raw-output tokens; not measured savings)`);
  });
  return lines.join("\n");
}

  return {
    summarizeOutput,
    renderShieldLastTerminal,
    renderShieldSearchTerminal,
    renderShieldTerminal,
    runShieldLast,
    runShieldSearch,
    runShield,
  };
};
