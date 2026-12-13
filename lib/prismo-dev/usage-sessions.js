module.exports = function createUsageSessions(deps) {
  const {
    fs,
    os,
    path,
    GENERATED_ARTIFACT_PATTERNS,
    calculateClaudeCost,
    estimateTokens,
    readIfText,
  } = deps;

  const {
    analyzeCursorSessions,
  } = require("./cursor-sessions")({ fs, os, path, estimateTokens });

  const {
    addUsage,
    collectText,
    extractCommandCandidates,
    extractMentionedPaths,
    incrementMap,
    isGeneratedArtifactPath,
    listFilesRecursive,
    parseJsonl,
    topCountEntries,
    totalUsageTokens,
  } = require("./usage-log-utils")({
    fs,
    path,
    GENERATED_ARTIFACT_PATTERNS,
    readIfText,
  });

function getSessionRisk(tokens, toolTokens) {
  if (tokens >= 200000 || toolTokens >= 75000) return "High";
  if (tokens >= 60000 || toolTokens >= 20000) return "Medium";
  return "Low";
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return null;
}

function findNestedString(value, keys, depth = 0) {
  if (!value || typeof value !== "object" || depth > 5) return null;
  for (const key of keys) {
    const direct = value[key];
    if (typeof direct === "string" && direct.trim()) return direct.trim();
    if (typeof direct === "number" && Number.isFinite(direct)) return String(direct);
  }
  for (const child of Object.values(value)) {
    const found = findNestedString(child, keys, depth + 1);
    if (found) return found;
  }
  return null;
}

function hasNestedFlag(value, keys, depth = 0) {
  if (!value || typeof value !== "object" || depth > 5) return false;
  for (const key of keys) {
    if (value[key] === true) return true;
    if (typeof value[key] === "string" && /^(true|yes|worker|swarm_worker)$/i.test(value[key])) return true;
  }
  return Object.values(value).some((child) => hasNestedFlag(child, keys, depth + 1));
}

function updateRunMetadata(session, row) {
  const parentSessionId = findNestedString(row, [
    "parentSessionId",
    "parent_session_id",
    "parentSessionID",
    "parent_session",
    "leaderSessionId",
    "leader_session_id",
  ]);
  const workerId = findNestedString(row, ["workerId", "worker_id", "swarmWorkerId", "swarm_worker_id"]);
  const toolUseId = firstString(
    findNestedString(row, ["toolUseId", "tool_use_id", "toolUseID"]),
    row.toolUseID,
  );
  const permissionRequestId = findNestedString(row, [
    "permissionRequestId",
    "permission_request_id",
    "permissionId",
    "permission_id",
  ]);
  const explicitRole = findNestedString(row, ["runRole", "run_role", "role", "agentRole", "agent_role"]);
  const isWorker = Boolean(
    parentSessionId ||
    workerId ||
    /^(worker|swarm_worker|subagent|child)$/i.test(explicitRole || "") ||
    hasNestedFlag(row, ["isSwarmWorker", "swarmWorker", "is_worker", "isWorker"]),
  );

  if (isWorker) session.run.role = "worker";
  if (parentSessionId && parentSessionId !== session.sessionId) session.run.parentSessionId = parentSessionId;
  if (workerId) session.run.workerId = workerId;
  if (toolUseId) session.run.toolUseId = toolUseId;
  if (permissionRequestId) session.run.permissionRequestId = permissionRequestId;
}

function analyzeSessionFile(filePath, tool) {
  const rows = parseJsonl(filePath);
  const toolEvidence = require('./tool-evidence').collect(rows);
  const stat = fs.existsSync(filePath) ? fs.statSync(filePath) : null;
  const session = {
    toolEvidence,
    tool,
    filePath,
    sessionId: path.basename(filePath).replace(/\.jsonl$/, ""),
    title: "",
    cwd: "",
    model: "",
    startedAt: null,
    updatedAt: stat ? new Date(stat.mtimeMs).toISOString() : null,
    turns: 0,
    userMessages: 0,
    assistantMessages: 0,
    toolCalls: 0,
    toolResults: 0,
    estimatedInputTokens: 0,
    estimatedOutputTokens: 0,
    estimatedToolTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    exactInputTokens: 0,
    exactOutputTokens: 0,
    exactCacheReadTokens: 0,
    exactCacheCreationTokens: 0,
    exactTotalTokens: 0,
    exactAvailable: false,
    confidence: "estimated",
    largestTextBlobs: [],
    toolNames: {},
    pathMentions: {},
    generatedArtifactMentions: {},
    commandMentions: {},
    failureMentions: 0,
    eventTokenDeltas: [],
    exactTokenTimeline: [],
    run: {
      role: "leader",
      parentSessionId: null,
      workerId: null,
      toolUseId: null,
      permissionRequestId: null,
    },
    accounting: {
      countsTowardTotals: true,
      sourceOfTruth: "session",
      canonicalUsageId: null,
      totalsIncludeChildRuns: null,
    },
  };
  const seenUsage = new Map();
  let codexCumulative = null;

  for (const row of rows) {
    if (tool === "claude-code") updateRunMetadata(session, row);
    const timestamp = row.timestamp || row.payload?.started_at || row.message?.timestamp;
    if (timestamp && !session.startedAt) session.startedAt = timestamp;
    if (timestamp) session.updatedAt = timestamp;
    if (row.cwd && !session.cwd) session.cwd = row.cwd;

    const meta = row.payload?.type === "session_meta" ? row.payload : row.type === "session_meta" ? row.payload : null;
    if (meta) {
      session.sessionId = meta.id || session.sessionId;
      session.cwd = meta.cwd || session.cwd;
      session.model = meta.model || meta.model_slug || session.model;
    }
    if (row.payload?.type === "token_count" && row.payload?.info?.total_token_usage) {
      codexCumulative = row.payload.info.total_token_usage;
      session.exactTokenTimeline.push({
        total: Number(codexCumulative.total_tokens || 0),
        timestamp: timestamp || null,
      });
    }
    if (row.type === "ai-title" && row.aiTitle) session.title = row.aiTitle;

    const msg = row.message || row.payload;
    if (msg?.model && !session.model) session.model = msg.model;
    const role = msg?.role || row.payload?.role;
    const text = collectText(msg);
    const tokens = estimateTokens(text);
    if (tokens > 0) {
      session.largestTextBlobs.push({
        label: row.type || row.payload?.type || "event",
        tokens,
      });
      session.eventTokenDeltas.push({
        label: row.type || row.payload?.type || "event",
        tokens,
        timestamp: timestamp || null,
      });
    }
    for (const mentionedPath of extractMentionedPaths(text, session.cwd)) {
      incrementMap(session.pathMentions, mentionedPath);
      if (isGeneratedArtifactPath(mentionedPath)) incrementMap(session.generatedArtifactMentions, mentionedPath);
    }
    for (const command of extractCommandCandidates(row, text)) {
      incrementMap(session.commandMentions, command);
    }
    if (/\b(error|failed|failure|traceback|exception|exit code|non-zero|tests? failed)\b/i.test(text)) {
      session.failureMentions += 1;
    }
    if (role === "user" || row.type === "user" || row.payload?.role === "user") {
      session.userMessages += 1;
      session.estimatedInputTokens += tokens;
    } else if (role === "assistant" || row.type === "assistant" || row.payload?.role === "assistant") {
      session.assistantMessages += 1;
      session.estimatedOutputTokens += tokens;
    }

    const rowText = JSON.stringify(row);
    const toolUseMatches = rowText.match(/"tool_use"|function_call|"name":"([^"]+)"/g) || [];
    const toolResultMatches = rowText.match(/"tool_result"|function_call_output/g) || [];
    if (toolUseMatches.length) session.toolCalls += toolUseMatches.length;
    if (toolResultMatches.length) {
      session.toolResults += toolResultMatches.length;
      session.estimatedToolTokens += tokens;
    }
    const toolName = row.message?.content?.find?.((item) => item && item.type === "tool_use")?.name || row.payload?.name;
    if (toolName) session.toolNames[toolName] = (session.toolNames[toolName] || 0) + 1;

    const rawUsage = row.message?.usage || row.payload?.usage;
    if (rawUsage) {
      // Flattened so a replaced snapshot can be subtracted field by field.
      const usage = { ...rawUsage, cache_creation_1h_tokens: rawUsage.cache_creation?.ephemeral_1h_input_tokens || 0 };
      const identity = row.requestId || row.message?.id;
      const key = identity || `unidentified:${seenUsage.size}`;
      const previous = seenUsage.get(key);
      if (previous) addUsage(session, Object.fromEntries(Object.entries(previous).map(([name, value]) => [name, -Number(value || 0)])));
      seenUsage.set(key, usage);
      addUsage(session, usage);
    }
  }

  if (codexCumulative) {
    session.exactInputTokens = Number(codexCumulative.input_tokens || 0);
    session.exactOutputTokens = Number(codexCumulative.output_tokens || 0);
    session.exactCacheReadTokens = Number(codexCumulative.cached_input_tokens || 0);
    session.exactTotalTokens = Number(codexCumulative.total_tokens || 0);
    session.exactAvailable = session.exactTotalTokens > 0;
  } else {
    session.exactInputTokens = session.inputTokens || 0;
    session.exactOutputTokens = session.outputTokens || 0;
    session.exactCacheReadTokens = session.cacheReadTokens || 0;
    session.exactCacheCreationTokens = session.cacheCreationTokens || 0;
    session.exactTotalTokens =
      session.exactInputTokens + session.exactOutputTokens + session.exactCacheReadTokens + session.exactCacheCreationTokens;
    session.exactAvailable = session.exactTotalTokens > 0;
  }

  session.turns = Math.max(session.userMessages, session.assistantMessages);
  session.estimatedTotalTokens = session.estimatedInputTokens + session.estimatedOutputTokens + session.estimatedToolTokens;
  session.exactActiveTokens = session.exactAvailable
    ? Math.max(session.exactInputTokens - (tool === "codex" ? session.exactCacheReadTokens : 0), 0) + session.exactOutputTokens + (session.exactCacheCreationTokens || 0)
    : 0;
  session.contextTokens = session.exactAvailable ? session.exactTotalTokens : session.estimatedTotalTokens;
  session.displayTokens = session.exactAvailable ? session.exactActiveTokens : session.estimatedTotalTokens;
  session.confidence = session.exactAvailable ? "exact-local-log" : "estimated-local-log";
  session.contextRisk = getSessionRisk(session.displayTokens, session.estimatedToolTokens);
  if (tool === "claude-code") {
    const isWorker = session.run.role === "worker" && Boolean(session.run.parentSessionId);
    session.accounting = {
      countsTowardTotals: !isWorker,
      sourceOfTruth: isWorker ? "parent-session-rollup" : "claude-code-jsonl",
      canonicalUsageId: isWorker ? session.run.parentSessionId : session.sessionId,
      totalsIncludeChildRuns: isWorker ? null : null,
      coverage: isWorker ? 'unknown-parent-overlap' : 'local-log-unreconciled',
    };
  } else if (tool === "codex") {
    session.accounting = {
      countsTowardTotals: true,
      sourceOfTruth: session.exactAvailable ? "codex-token-count" : "local-estimate",
      canonicalUsageId: session.sessionId,
      totalsIncludeChildRuns: null,
    };
  }
  if (session.exactTokenTimeline.length >= 2) {
    const last = session.exactTokenTimeline[session.exactTokenTimeline.length - 1];
    const prev = session.exactTokenTimeline[session.exactTokenTimeline.length - 2];
    session.recentContextGrowth = Math.max(0, (last.total || 0) - (prev.total || 0));
  } else {
    session.recentContextGrowth = session.eventTokenDeltas.slice(-3).reduce((sum, item) => sum + (item.tokens || 0), 0);
  }
  session.repeatedPathMentions = topCountEntries(session.pathMentions, 5, 4);
  session.generatedArtifacts = topCountEntries(session.generatedArtifactMentions, 5, 1);
  session.repeatedCommands = topCountEntries(session.commandMentions, 5, 3);
  session.loopSuspicion = session.repeatedCommands.length > 0 && (session.failureMentions >= 2 || session.toolResults >= 4 || session.turns >= 12);
  session.loopConfidence = !session.loopSuspicion
    ? "low"
    : session.failureMentions >= 2 && session.repeatedCommands[0]?.count >= 5
      ? "high"
      : "medium";
  session.cost = tool === "claude-code"
    ? calculateClaudeCost({
        inputTokens: session.exactInputTokens,
        outputTokens: session.exactOutputTokens,
        cacheCreationTokens: session.exactCacheCreationTokens,
        cacheCreation1hTokens: session.cacheCreation1hTokens,
        cacheReadTokens: session.exactCacheReadTokens,
      }, session.model)
    : null;
  session.largestTextBlobs = session.largestTextBlobs.sort((a, b) => b.tokens - a.tokens).slice(0, 5);
  return session;
}
function getCodexSessionFiles() {
  const codexHome = process.env.PRISMO_CODEX_HOME || path.join(os.homedir(), ".codex");
  return listFilesRecursive(path.join(codexHome, "sessions"), (file) => file.endsWith(".jsonl"), 200);
}
function getClaudeSessionFiles(cwd = process.cwd()) {
  const claudeHome = process.env.PRISMO_CLAUDE_HOME || path.join(os.homedir(), ".claude");
  const candidates = [cwd];
  try {
    candidates.push(fs.realpathSync(cwd));
  } catch {
    // Keep the original cwd candidate when realpath is unavailable.
  }
  const files = [];
  for (const candidate of Array.from(new Set(candidates))) {
    // Claude Code names a project folder by replacing every path separator,
    // whitespace, and dot in the cwd with "-" (e.g. "/Users/me/Code Projects/app"
    // -> "-Users-me-Code-Projects-app"). Matching only "/\:" missed any path
    // containing a space or dot, silently dropping all Claude Code telemetry.
    const encodings = new Set([
      candidate.replace(/[\/\\:.\s]/g, "-"),
      candidate.replace(/[\/\\:]/g, "-"), // legacy fallback for older folders
    ]);
    for (const safeProject of encodings) {
      const projectDir = path.join(claudeHome, "projects", safeProject);
      files.push(...listFilesRecursive(projectDir, (file) => file.endsWith(".jsonl"), 200));
    }
  }
  return Array.from(new Set(files));
}
function getAllClaudeSessionFiles() {
  const claudeHome = process.env.PRISMO_CLAUDE_HOME || path.join(os.homedir(), ".claude");
  return listFilesRecursive(path.join(claudeHome, "projects"), (file) => file.endsWith(".jsonl"), 1000);
}
function sameResolvedPath(a, b) {
  if (!a || !b) return false;
  try {
    const resolvedA = fs.existsSync(a) ? fs.realpathSync(a) : path.resolve(a);
    const resolvedB = fs.existsSync(b) ? fs.realpathSync(b) : path.resolve(b);
    return resolvedA === resolvedB;
  } catch {
    return false;
  }
}
function safeMtimeMs(filePath) {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
}

function getUsageSummary(options = {}) {
  const tool = options.tool || "all";
  const limit = options.limit || 5;
  const cwd = options.cwd || process.cwd();
  // allRepos: capture the most recent sessions across every repo on this
  // machine (each retains its own cwd for per-repo attribution), so a single
  // always-on connector observes all of the user's agent activity rather than
  // only the one repo it was started in. Cursor is skipped here because it
  // exposes no per-session signal and cannot be attributed per repo.
  const allRepos = Boolean(options.allRepos);
  const sessions = [];
  if (tool === "all" || tool === "codex") {
    if (allRepos) {
      const recent = getCodexSessionFiles()
        .map((file) => ({ file, m: safeMtimeMs(file) }))
        .sort((a, b) => b.m - a.m)
        .slice(0, Math.max(limit, 30));
      for (const { file } of recent) sessions.push(analyzeSessionFile(file, "codex"));
    } else {
      for (const file of getCodexSessionFiles().slice(0, Math.max(limit * 8, 20))) {
        const session = analyzeSessionFile(file, "codex");
        if (!session.cwd || sameResolvedPath(session.cwd, cwd)) sessions.push(session);
        if (sessions.filter((item) => item.tool === "codex").length >= limit) break;
      }
    }
  }
  if (tool === "all" || tool === "claude") {
    const claudeFiles = allRepos
      ? getAllClaudeSessionFiles()
          .map((file) => ({ file, m: safeMtimeMs(file) }))
          .sort((a, b) => b.m - a.m)
          .slice(0, Math.max(limit, 30))
          .map((x) => x.file)
      : getClaudeSessionFiles(cwd).slice(0, limit);
    for (const file of claudeFiles) {
      sessions.push(analyzeSessionFile(file, "claude-code"));
    }
  }
  if (!allRepos && (tool === "all" || tool === "cursor")) {
    try {
      const cursorData = analyzeCursorSessions({ limit, cwd });
      if (cursorData.sessions.length) {
        for (const cursorSession of cursorData.sessions.slice(0, limit)) {
          sessions.push({
            tool: "cursor",
            filePath: null,
            sessionId: cursorSession.sessionId,
            title: cursorSession.title,
            cwd: cwd,
            model: cursorSession.model,
            startedAt: cursorSession.createdAt,
            updatedAt: cursorSession.updatedAt || cursorSession.createdAt,
            turns: 0,
            userMessages: 0,
            assistantMessages: 0,
            toolCalls: 0,
            toolResults: 0,
            estimatedInputTokens: 0,
            estimatedOutputTokens: 0,
            estimatedToolTokens: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            exactInputTokens: 0,
            exactOutputTokens: 0,
            exactCacheReadTokens: 0,
            exactCacheCreationTokens: 0,
            exactTotalTokens: 0,
            exactAvailable: false,
            confidence: "cursor-metadata",
            largestTextBlobs: [],
            toolNames: {},
            pathMentions: {},
            generatedArtifactMentions: {},
            commandMentions: {},
            failureMentions: 0,
            eventTokenDeltas: [],
            exactTokenTimeline: [],
            estimatedTotalTokens: 0,
            exactActiveTokens: 0,
            contextTokens: 0,
            displayTokens: 0,
            contextRisk: "Low",
            recentContextGrowth: 0,
            repeatedPathMentions: [],
            generatedArtifacts: [],
            repeatedCommands: [],
            loopSuspicion: false,
            loopConfidence: "low",
            cost: null,
            cursorMode: cursorSession.mode,
            cursorLinesAdded: cursorSession.linesAdded,
            cursorLinesRemoved: cursorSession.linesRemoved,
          });
        }
      }
    } catch {
      // Cursor data unavailable
    }
  }
  sessions.sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
  const selected = sessions.slice(0, limit);
  const totals = selected.reduce(
    (acc, session) => {
      acc.displayTokens += session.displayTokens || 0;
      acc.contextTokens += session.contextTokens || 0;
      acc.estimatedTokens += session.estimatedTotalTokens || 0;
      acc.exactTokens += session.exactAvailable ? session.exactTotalTokens : 0;
      acc.toolTokens += session.estimatedToolTokens || 0;
      acc.sessions += 1;
      return acc;
    },
    { sessions: 0, displayTokens: 0, contextTokens: 0, estimatedTokens: 0, exactTokens: 0, toolTokens: 0 }
  );
  const sources = Array.from(new Set(selected.map((session) => session.tool).filter(Boolean)));
  return {
    generatedAt: new Date().toISOString(),
    scannedPath: cwd,
    tool,
    tokenBudget: options.tokenBudget || null,
    confidence: selected.every((session) => session.exactAvailable) && selected.length ? "exact-local-log" : "mixed-or-estimated",
    totals,
    sources,
    accountingWarnings: selected.some(session => session.accounting?.coverage === 'unknown-parent-overlap')
      ? ['Worker totals may overlap parent counters; request-level reconciliation is required.'] : [],
    sessions: selected,
  };
}

  return {
    analyzeSessionFile,
    analyzeCursorSessions,
    getAllClaudeSessionFiles,
    getClaudeSessionFiles,
    getCodexSessionFiles,
    getUsageSummary,
  };
};
