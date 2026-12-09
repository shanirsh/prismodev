module.exports = function createContextOptimize(deps) {
  const crypto = require("crypto");
  const { spawnSync } = require("child_process");
  const {
    fs,
    path,
    NPX_COMMAND,
    PACKAGE_VERSION,
    estimateTokens,
    scanRepo,
    safeReadJson,
    readIfText,
    formatBytes,
    color,
  } = deps;

  const {
    detectBackendPaths,
    detectEntrypoints,
    detectFrameworks,
    detectFrontendPaths,
    getGitActivity,
    hasPath,
    isNonSourcePath,
    topLevelDirectories,
    topLoadBearing,
  } = require("./context-detect")({ fs, path, safeReadJson, readIfText, formatBytes });


function createOptimizeContext(rootDir = process.cwd(), scope = null) {
  const scan = scanRepo(rootDir);
  const root = scan.root;
  const frameworks = detectFrameworks(root, scan);
  const folders = topLevelDirectories(root);
  const entrypoints = detectEntrypoints(scan);
  const backend = detectBackendPaths(scan);
  const frontend = detectFrontendPaths(scan);
  const backendDetected = folders.includes("backend") ||
    frameworks.some((name) => ["FastAPI", "Django", "Flask"].includes(name)) ||
    Boolean(backend.api.length || backend.services.length || backend.db.length || backend.auth.length);
  const frontendDetected = folders.includes("frontend") ||
    frameworks.some((name) => ["Next.js", "React", "Vite", "Vue", "Svelte", "SvelteKit", "Solid", "Astro", "Nuxt"].includes(name)) ||
    Boolean(frontend.app.length || frontend.components.length || frontend.apiClient.length || frontend.state.length);
  const warnings = [];
  if (scan.exposedLargeFiles.length) warnings.push(`${scan.exposedLargeFiles.length} exposed large file(s) may bloat AI context.`);
  if (!scan.hasClaudeIgnore) warnings.push(".claudeignore is missing.");
  if (scan.exposedHighRiskDirs.length) warnings.push(`${scan.exposedHighRiskDirs.length} generated/cache directories may be visible.`);

  const suggestions = [
    "Use .prismo/architecture-summary.md as first-pass repo context instead of asking agents to explore broadly.",
    "Keep CLAUDE.md and AGENTS.md concise; link to generated summaries when deeper context is needed.",
    "Use scoped context packs for focused work, especially frontend/backend/auth tasks.",
    "Keep generated files, logs, coverage, build output, and lockfiles out of coding-agent context.",
  ];

  return {
    root,
    scope,
    scan,
    frameworks,
    folders,
    entrypoints,
    backendDetected,
    frontendDetected,
    backend,
    frontend,
    gitActivity: getGitActivity(root),
    warnings,
    suggestions,
    estimatedContextReduction: scan.avoidableWaste,
    generatedAt: new Date().toISOString(),
  };
}

function mdList(items, empty = "None detected.") {
  if (!items || !items.length) return `- ${empty}`;
  return items.map((item) => `- \`${item}\``).join("\n");
}


function inferGaps(ctx) {
  const gaps = [];
  if (ctx.backendDetected && !ctx.backend.api.length) {
    gaps.push("No conventional backend API layout detected; review root-level Python files or custom service modules for FastAPI/APIRouter usage.");
  }
  if (ctx.backendDetected && !ctx.backend.services.length) {
    gaps.push("No conventional service directory detected; backend services may use flat files or project-specific naming.");
  }
  if (ctx.frontendDetected && !ctx.frontend.app.length) {
    gaps.push("No conventional frontend routing surface detected; Vite/React routes may live in App.tsx or custom tab components.");
  }
  return gaps;
}

function summarizeRiskyDirectories(dirs) {
  const groups = new Map();
  for (const dir of dirs || []) {
    const normalized = dir.path.replace(/\\/g, "/");
    const parts = normalized.split("/");
    let key = `${normalized}/`;
    if (parts.includes("__pycache__")) {
      const before = parts.slice(0, parts.indexOf("__pycache__"));
      const prefix = before.length ? `${before[0]}/**` : "**";
      key = `${prefix}/__pycache__/`;
    } else if (parts.includes("node_modules")) {
      key = `${parts.slice(0, parts.indexOf("node_modules") + 1).join("/")}/**`;
    } else if (parts.length > 2) {
      key = `${parts.slice(0, 2).join("/")}/**/${parts[parts.length - 1]}/`;
    }
    const existing = groups.get(key) || { key, count: 0, exposed: 0, ignored: 0, examples: [] };
    existing.count += 1;
    if (dir.exposed) existing.exposed += 1;
    else existing.ignored += 1;
    if (existing.examples.length < 2) existing.examples.push(`${normalized}/`);
    groups.set(key, existing);
  }
  return Array.from(groups.values())
    .sort((a, b) => b.exposed - a.exposed || b.count - a.count)
    .slice(0, 25)
    .map((group) => {
      const state = group.exposed ? `${group.exposed} exposed` : `${group.ignored} ignored`;
      const example = group.examples[0] && group.examples[0] !== group.key ? `; e.g. ${group.examples[0]}` : "";
      return `${group.key} (${group.count} director${group.count === 1 ? "y" : "ies"}, ${state}${example})`;
    });
}

function proseList(items, empty = "none detected") {
  return items && items.length ? items.join(", ") : empty;
}

function sha256(value) {
  return `sha256:${crypto.createHash("sha256").update(String(value)).digest("hex")}`;
}

function gitValue(root, args) {
  try {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return result.status === 0 ? result.stdout.trim() || null : null;
  } catch {
    return null;
  }
}

function workingTreeDirty(root) {
  try {
    const result = spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    if (result.status !== 0) return null;
    return result.stdout.trim().length > 0;
  } catch {
    return null;
  }
}

function repoRef(root) {
  const branch = gitValue(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const commit = gitValue(root, ["rev-parse", "--short=12", "HEAD"]);
  // A pack derived from uncommitted files has a different staleness boundary
  // than one derived from a clean commit, so record the working-tree state.
  // null when this is not a git repo.
  const inRepo = Boolean(branch || commit);
  return {
    branch,
    commit,
    working_tree_dirty: inRepo ? workingTreeDirty(root) : null,
  };
}

// Directory roots that are intentionally kept out of context grounding (they
// map to the receipt's omitted_classes). Used to separate roots that actually
// grounded the pack from roots that were merely present and avoided.
const EXCLUDED_ROOT_DIRS = new Set([
  "node_modules", "vendor", ".venv", "venv",
  "dist", "build", "out", "target", ".next", ".nuxt", ".output", ".svelte-kit",
  "coverage", ".nyc_output",
  "logs", "log",
  ".cache", "__pycache__", ".git",
]);

function isExcludedRoot(root) {
  return String(root || "").split("/").some((seg) => EXCLUDED_ROOT_DIRS.has(seg.toLowerCase()));
}

function isContextPackFile(name) {
  return name === "architecture-summary.md" ||
    name === "backend-summary.md" ||
    name === "frontend-summary.md" ||
    name.endsWith("-context.md");
}

function rootsFromPaths(paths) {
  return Array.from(new Set((paths || [])
    .map((p) => String(p || "").replace(/\\/g, "/").split("/").filter(Boolean).slice(0, 2).join("/"))
    .filter(Boolean)))
    .sort();
}

function sourceRootsForPack(ctx, name) {
  if (name === "backend-summary.md") {
    return rootsFromPaths([
      ...ctx.backend.api,
      ...ctx.backend.services,
      ...ctx.backend.models,
      ...ctx.backend.db,
      ...ctx.backend.auth,
      ...ctx.backend.config,
    ]);
  }
  if (name === "frontend-summary.md") {
    return rootsFromPaths([
      ...ctx.frontend.app,
      ...ctx.frontend.components,
      ...ctx.frontend.apiClient,
      ...ctx.frontend.state,
      ...ctx.frontend.styling,
    ]);
  }
  if (name.endsWith("-context.md")) {
    return rootsFromPaths(scopedRelevantFiles(ctx, name.replace(/-context\.md$/, "")));
  }
  return ctx.folders.slice(0, 30);
}

function matchingSourceFiles(ctx, roots) {
  if (!roots || !roots.length) return ctx.scan.files.slice(0, 250);
  return ctx.scan.files.filter((file) => roots.some((root) => file.path === root || file.path.startsWith(`${root}/`)));
}

function renderPackReceipt(ctx, name, contents) {
  const packPath = `.prismo/${name}`;
  const packId = name.replace(/\.md$/, "");
  const candidateRoots = sourceRootsForPack(ctx, name);
  // Separate roots that actually grounded the pack from roots that were present
  // but deliberately kept out (build output, logs, vendored deps). Without this,
  // a later reader could assume the pack was grounded in e.g. dist/ or logs/.
  const includedSourceRoots = candidateRoots.filter((root) => !isExcludedRoot(root));
  const excludedRoots = candidateRoots.filter((root) => isExcludedRoot(root));
  const sourceFiles = matchingSourceFiles(ctx, includedSourceRoots)
    .filter((file) => file.kind !== "binary")
    .map((file) => ({
      path: file.path,
      size: file.size,
      kind: file.kind,
      tokens: file.tokens,
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
  return JSON.stringify({
    schema_version: 1,
    content_sha256: sha256(contents),
    pack_id: packId,
    pack_path: packPath,
    receipt_path: `.prismo/${packId}.receipt.json`,
    generated_at: ctx.generatedAt,
    prismo_version: PACKAGE_VERSION,
    repo_ref: repoRef(ctx.root),
    target_agents: ["claude-code", "cursor", "codex", "mcp"],
    included_source_roots: includedSourceRoots,
    excluded_roots: excludedRoots,
    source_globs_digest: sha256(JSON.stringify({
      pack_id: packId,
      source_roots: includedSourceRoots,
      files: sourceFiles,
    })),
    omitted_classes: ["lockfiles", "build-output", "large-logs", "coverage", "dependency-vendor", "binary-media"],
    token_budget: 12000,
    estimated_pack_tokens: estimateTokens(contents),
    stale_if_older_than_ms: 86400000,
    verify_command: `${NPX_COMMAND} optimize${ctx.scope ? ` ${ctx.scope}` : ""}`,
  }, null, 2) + "\n";
}

function renderArchitectureSummary(ctx) {
  const apiLayer = ctx.backend.api.slice(0, 6);
  const dbLayer = ctx.backend.db.slice(0, 6);
  const frontendLayer = ctx.frontend.app.slice(0, 6);
  const gaps = inferGaps(ctx);
  const readOrder = [
    "- Start here.",
    ctx.backendDetected ? "- For backend work, read `.prismo/backend-summary.md` next." : null,
    ctx.frontendDetected ? "- For frontend work, read `.prismo/frontend-summary.md` next." : null,
    "- Then inspect only the files directly relevant to the task.",
    "- Avoid broad recursive reads unless the task truly needs a repo-wide audit.",
  ].filter(Boolean);
  return [
    "# Architecture Summary",
    "",
    "Use this file as the first repo-context attachment for Claude Code, Codex, Cursor, and similar tools. It is intentionally concise so agents do not have to rediscover the project from scratch.",
    "",
    "## Detected Frameworks",
    "",
    mdList(ctx.frameworks, "No common framework markers detected."),
    "",
    "## Major Folders",
    "",
    mdList(ctx.folders),
    "",
    "## Likely Architecture",
    "",
    `- Frontend detected: ${ctx.frontendDetected ? "yes" : "no"}`,
    `- Backend detected: ${ctx.backendDetected ? "yes" : "no"}`,
    `- API layer likely lives in: ${apiLayer.map((p) => `\`${p}\``).join(", ") || "not detected"}`,
    `- Database/migration layer likely lives in: ${dbLayer.map((p) => `\`${p}\``).join(", ") || "not detected"}`,
    `- Frontend routes/app surface likely lives in: ${frontendLayer.map((p) => `\`${p}\``).join(", ") || "not detected"}`,
    "",
    "## Recommended Read Order",
    "",
    readOrder.join("\n"),
    "",
    "## Key Entrypoints",
    "",
    mdList(ctx.entrypoints),
    "",
    "## Context Risks",
    "",
    ctx.warnings.length ? ctx.warnings.map((warning) => `- ${warning}`).join("\n") : "- No major local context risks detected.",
    "",
    "## Detection Gaps",
    "",
    gaps.length ? gaps.map((gap) => `- ${gap}`).join("\n") : "- No major architecture-detection gaps surfaced.",
    "",
    "## AI Workflow Notes",
    "",
    "- Prefer this summary before broad repo reads.",
    "- Use scoped context files for focused tasks.",
    "- Avoid generated folders, caches, logs, coverage output, and large analysis files.",
    "",
  ].join("\n");
}

function renderBackendSummary(ctx) {
  const backendCandidates = topLoadBearing(ctx.root, ctx.scan.files.filter((file) => file.path.endsWith(".py") && !isNonSourcePath(file.path)), ctx.scan.files, ctx.gitActivity, 8);
  return [
    "# Backend Summary",
    "",
    "Only reasonably inferable backend structure is listed here.",
    "",
    "## API / Router Files",
    "",
    mdList(ctx.backend.api),
    "",
    "## Services / Application Logic",
    "",
    mdList(ctx.backend.services),
    "",
    "## Models / Schemas",
    "",
    mdList(ctx.backend.models),
    "",
    "## Database / Migration Layer",
    "",
    mdList(ctx.backend.db),
    "",
    "## Auth-Related Paths",
    "",
    mdList(ctx.backend.auth),
    "",
    "## Config / Environment Hints",
    "",
    mdList(ctx.backend.config),
    "",
    "## Load-Bearing Candidates",
    "",
    mdList(backendCandidates, "No Python source candidates detected."),
    "",
    "## Detection Notes",
    "",
    ctx.backend.api.length || ctx.backend.services.length
      ? "- Backend paths were inferred from conventional directories plus root-level Python/FastAPI/service filename signals."
      : "- No conventional backend paths were detected; inspect root-level Python modules and custom service naming manually.",
    "",
  ].join("\n");
}

function renderFrontendSummary(ctx) {
  const frontendCandidates = topLoadBearing(ctx.root, ctx.scan.files.filter((file) => /\.(tsx?|jsx?|mjs|cjs|vue|svelte)$/.test(file.path) && /(^|\/)(frontend|src|app|pages|routes|components|ui|hooks|composables|stores)\//.test(file.path)), ctx.scan.files, ctx.gitActivity, 8);
  return [
    "# Frontend Summary",
    "",
    "Only reasonably inferable frontend structure is listed here.",
    "",
    "## App / Routing Surface",
    "",
    mdList(ctx.frontend.app),
    "",
    "## Components",
    "",
    mdList(ctx.frontend.components),
    "",
    "## API Clients / Data Hooks",
    "",
    mdList(ctx.frontend.apiClient),
    "",
    "## State / Providers",
    "",
    mdList(ctx.frontend.state),
    "",
    "## Styling",
    "",
    mdList(ctx.frontend.styling),
    "",
    "## Load-Bearing Candidates",
    "",
    mdList(frontendCandidates, "No frontend source candidates detected."),
    "",
  ].join("\n");
}

function renderRecommendedClaude(ctx) {
  const commands = [];
  const importantPaths = [
    "- `.prismo/architecture-summary.md`",
    ctx.backendDetected ? "- `.prismo/backend-summary.md`" : null,
    ctx.frontendDetected ? "- `.prismo/frontend-summary.md`" : null,
  ].filter(Boolean);
  if (hasPath(ctx.scan, (rel) => rel === "package.json")) {
    commands.push("npm run scan");
    commands.push("npm run test:scan");
  }
  if (hasPath(ctx.scan, (rel) => rel === "frontend/package.json")) commands.push("cd frontend && npm run test");
  if (hasPath(ctx.scan, (rel) => rel === "backend/pytest.ini" || rel.startsWith("backend/tests/"))) commands.push("cd backend && pytest");
  return [
    "# CLAUDE.md Boilerplate",
    "",
    "Do not overwrite an existing curated CLAUDE.md with this file. Use it as a diff/reference for missing compact-context guidance only.",
    "",
    "Keep context small. Start with `.prismo/architecture-summary.md`; use scoped `.prismo/*-summary.md` files only when relevant.",
    "",
    "## Commands",
    "",
    ...(commands.length ? commands.map((cmd) => `- \`${cmd}\``) : ["- Check package-specific scripts before running tests."]),
    "",
    "## Architecture",
    "",
    `- Frameworks: ${ctx.frameworks.join(", ") || "not detected"}.`,
    `- Backend: ${ctx.backendDetected ? "see `.prismo/backend-summary.md`" : "not detected"}.`,
    `- Frontend: ${ctx.frontendDetected ? "see `.prismo/frontend-summary.md`" : "not detected"}.`,
    `- Entrypoints: ${proseList(ctx.entrypoints)}.`,
    "",
    "## Rules",
    "",
    "- Do not read generated folders, logs, coverage reports, build output, or lockfiles unless explicitly needed.",
    "- Prefer existing project patterns and narrow edits.",
    "- Use focused context packs for auth/frontend/backend tasks.",
    "- Keep long implementation notes out of persistent instructions.",
    "- Summarize any extra files opened before making broad changes.",
    "",
    "## Important Paths",
    "",
    importantPaths.join("\n"),
    "",
  ].join("\n");
}

function renderRecommendedAgents(ctx) {
  return [
    "# AGENTS.md Boilerplate",
    "",
    "Do not overwrite an existing curated AGENTS.md with this file. Use it as a diff/reference for missing compact-context guidance only.",
    "",
    "Use `.prismo/architecture-summary.md` first to avoid repeated broad repo exploration. Keep this file durable and short; task-specific details belong in the prompt or scoped context files.",
    "",
    "## Repo Structure",
    "",
    mdList(ctx.folders),
    "",
    "## Conventions",
    "",
    "- Keep changes scoped and follow nearby patterns.",
    "- Use generated `.prismo/*-summary.md` files as compact context.",
    "- Do not load generated artifacts, logs, coverage, caches, binary/media files, or lockfiles by default.",
    "- For focused work, request or attach the relevant scoped context pack.",
    "- Prefer small file reads and targeted searches before opening large documents.",
    "- Call out uncertainty instead of inferring architecture that is not present in the repo.",
    "",
    "## Suggested Workflow",
    "",
    "1. Read `.prismo/architecture-summary.md`.",
    "2. Read the scoped context file for the task, if one exists.",
    "3. Inspect only relevant source files.",
    "4. Run the narrowest useful tests.",
    "",
    "## Important Paths",
    "",
    mdList([".prismo/architecture-summary.md", ".prismo/recommended-.claudeignore", ".prismo/optimize-report.md"]),
    "",
  ].join("\n");
}

function renderGitignoreAdditions(ctx) {
  const additions = [
    ".prismo/*.bak",
    "logs/",
    "test-results/",
    "playwright-report/",
    "*.tmp",
    "*.bak",
  ];
  for (const file of ctx.scan.exposedLargeFiles) {
    if (file.size >= 1024 * 1024) additions.push(file.path);
  }
  return Array.from(new Set(additions)).join("\n") + "\n";
}

function renderOptimizeReport(ctx, generatedFiles) {
  return [
    "# Prismo Optimize Report",
    "",
    "## Executive Summary",
    "",
    `- Estimated context reduction: ${ctx.estimatedContextReduction}`,
    `- Frameworks detected: ${ctx.frameworks.join(", ") || "none"}`,
    `- Generated at: ${ctx.generatedAt}`,
    "",
    "## AI Context Risk Areas",
    "",
    ctx.warnings.length ? ctx.warnings.map((warning) => `- ${warning}`).join("\n") : "- No major local context risks detected.",
    "",
    "## Token-Heavy Directories",
    "",
    mdList(summarizeRiskyDirectories(ctx.scan.highRiskDirs)),
    "",
    "## Optimization Suggestions",
    "",
    ctx.suggestions.map((suggestion, index) => `${index + 1}. ${suggestion}`).join("\n"),
    "",
    "## Generated Files",
    "",
    mdList(generatedFiles),
    "",
    "## Workflow Improvements",
    "",
    "- Start Claude Code/Codex with architecture-summary.md instead of asking for a broad repo scan.",
    "- Use frontend/backend/auth context packs for scoped tasks.",
    "- Keep persistent instruction files under roughly 500 tokens.",
    "- Avoid pasting giant logs directly into AI coding sessions.",
    "",
  ].join("\n");
}

function normalizeOptimizeReportForCompare(contents) {
  return contents
    .replace(/^- Generated at: .+$/m, "- Generated at: <timestamp>")
    .replace(/## Generated Files\n\n(?:- `[^`]+`\n?)+/m, "## Generated Files\n\n- <generated-files>\n");
}

function writeOptimizeReport(root, relPath, contents) {
  const fullPath = path.join(root, relPath);
  try {
    if (fs.existsSync(fullPath)) {
      const existing = fs.readFileSync(fullPath, "utf8");
      if (existing === contents) {
        return { path: relPath, backupPath: null, unchanged: true };
      }
      if (normalizeOptimizeReportForCompare(existing) === normalizeOptimizeReportForCompare(contents)) {
        fs.writeFileSync(fullPath, contents, "utf8");
        return { path: relPath, backupPath: null, metadataOnly: true };
      }
    }
  } catch {}
  return writeOptimizeGeneratedFile(root, relPath, contents);
}

function writeOptimizeGeneratedFile(root, relPath, contents) {
  const fullPath = path.join(root, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  const existed = fs.existsSync(fullPath);
  try {
    if (existed && fs.readFileSync(fullPath, "utf8") === contents) {
      return { path: relPath, backupPath: null, unchanged: true };
    }
  } catch {}
  fs.writeFileSync(fullPath, contents, "utf8");
  return { path: relPath, backupPath: null, replaced: existed };
}

function scopedRelevantFiles(ctx, scope) {
  const scopeLower = scope.toLowerCase();
  return ctx.scan.files
    .filter((file) => {
      const rel = file.path.toLowerCase();
      if (scopeLower === "frontend") return rel.includes("frontend/") || rel.includes("src/app/") || rel.includes("src/components/");
      if (scopeLower === "backend") return rel.includes("backend/") || rel.includes("app/modules/") || rel.includes("app/shared/");
      if (scopeLower === "auth") return rel.includes("auth") || rel.includes("supabase") || rel.includes("login") || rel.includes("signup");
      return rel.includes(scopeLower);
    })
    .filter((file) => file.kind !== "binary")
    .slice(0, 60)
    .map((file) => file.path);
}

function renderScopedContext(ctx, scope) {
  const relevant = scopedRelevantFiles(ctx, scope);

  return [
    `# ${scope.charAt(0).toUpperCase()}${scope.slice(1)} Context`,
    "",
    "Use this as a focused context pack for AI coding workflows.",
    "",
    "## Relevant Files",
    "",
    mdList(relevant),
    "",
    "## Notes",
    "",
    "- This file is generated from deterministic path heuristics.",
    "- Verify flow details in source before making behavioral changes.",
    "- Keep follow-up context narrow; do not attach generated files or logs unless needed.",
    "- If this context pack is too broad, search within the listed files before opening all of them.",
    "",
  ].join("\n");
}

function getContextFileForScope(ctx, scope) {
  if (!scope) return ".prismo/architecture-summary.md";
  const normalized = scope.toLowerCase();
  if (normalized === "frontend") return ".prismo/frontend-context.md";
  if (normalized === "backend") return ".prismo/backend-context.md";
  if (normalized === "auth") return ".prismo/auth-context.md";
  return `.prismo/${normalized}-context.md`;
}

function renderStarterPrompt(ctx, scope = null) {
  const contextFile = getContextFileForScope(ctx, scope);
  const supporting = [];
  if (!scope) {
    if (ctx.backendDetected) supporting.push(".prismo/backend-summary.md");
    if (ctx.frontendDetected) supporting.push(".prismo/frontend-summary.md");
  } else if (scope === "frontend") {
    supporting.push(".prismo/frontend-summary.md");
  } else if (scope === "backend") {
    supporting.push(".prismo/backend-summary.md");
  } else if (scope === "auth") {
    supporting.push(".prismo/architecture-summary.md");
  }

  const lines = [
    "Use Prismo's compact repo context before exploring files.",
    `Start with ${contextFile}.`,
  ];
  if (supporting.length) lines.push(`Also use ${supporting.join(" and ")} if needed.`);
  lines.push("Only inspect files directly relevant to the task.");
  lines.push("Do not read generated folders, logs, coverage reports, node_modules, .next, dist, build, cache folders, lockfiles, or large analysis files unless I explicitly ask.");
  lines.push("Before editing, summarize the small set of files you actually inspected and why.");
  return lines.join(" ");
}

function renderContextCommand(ctx, scope = null) {
  const label = scope ? `${scope.charAt(0).toUpperCase()}${scope.slice(1)} Context Prompt` : "Project Context Prompt";
  const contextFile = getContextFileForScope(ctx, scope);
  const existing = fs.existsSync(path.join(ctx.root, contextFile));
  return [
    `# Prismo ${label}`,
    "",
    renderStarterPrompt(ctx, scope),
    "",
    "## Context Files",
    "",
    `- ${contextFile}${existing ? "" : " (run `prismo optimize" + (scope ? ` ${scope}` : "") + "` to generate)"}`,
    !scope && ctx.backendDetected ? "- .prismo/backend-summary.md" : "",
    !scope && ctx.frontendDetected ? "- .prismo/frontend-summary.md" : "",
    scope === "frontend" ? "- .prismo/frontend-summary.md" : "",
    scope === "backend" ? "- .prismo/backend-summary.md" : "",
    "",
    "## Copy/Paste Task Wrapper",
    "",
    "```text",
    `${renderStarterPrompt(ctx, scope)}\n\nTask: <describe the change here>`,
    "```",
    "",
  ].filter(Boolean).join("\n");
}


function getOptimizePendingFiles(ctx) {
  const pending = [
    ["architecture-summary.md", renderArchitectureSummary(ctx)],
    ["recommended-CLAUDE.boilerplate.md", renderRecommendedClaude(ctx)],
    ["recommended-AGENTS.boilerplate.md", renderRecommendedAgents(ctx)],
    ["recommended-.claudeignore", `${ctx.scan.recommendedClaudeIgnore.join("\n")}\n`],
    ["recommended-.cursorignore", `${ctx.scan.recommendedCursorIgnore.join("\n")}\n`],
    ["recommended-.gitignore-additions", renderGitignoreAdditions(ctx)],
  ];
  if (ctx.backendDetected) pending.push(["backend-summary.md", renderBackendSummary(ctx)]);
  if (ctx.frontendDetected) pending.push(["frontend-summary.md", renderFrontendSummary(ctx)]);
  if (ctx.scope) pending.push([`${ctx.scope.toLowerCase()}-context.md`, renderScopedContext(ctx, ctx.scope)]);
  return pending;
}

function runOptimize(rootDir = process.cwd(), options = {}) {
  const interventions = require('./intervention-events');
  const mode = interventions.mode('context');
  if (!options.dryRun) interventions.record(rootDir, { intervention: 'context', mode, applied: mode === 'on', evidence: 'pack-generation-not-consumption' });
  if (mode !== 'on') options = { ...options, dryRun: true };
  const ctx = createOptimizeContext(rootDir, options.scope || null);
  const generated = [];
  const pending = getOptimizePendingFiles(ctx);

  if (options.dryRun) {
    const generatedFiles = pending.flatMap(([name]) => {
      const files = [path.join(".prismo", name)];
      if (isContextPackFile(name)) files.push(path.join(".prismo", `${name.replace(/\.md$/, "")}.receipt.json`));
      return files;
    });
    generatedFiles.push(".prismo/optimize-report.md");
    return {
      root: ctx.root,
      scope: ctx.scope,
      frameworks: ctx.frameworks,
      generatedFiles,
      warnings: ctx.warnings,
      riskScore: ctx.scan.score,
      estimatedContextReduction: ctx.estimatedContextReduction,
      optimizationSuggestions: ctx.suggestions,
      starterPrompt: renderStarterPrompt(ctx, ctx.scope),
      generatedAt: ctx.generatedAt,
      dryRun: true,
    };
  }

  for (const [name, contents] of pending) {
    const written = writeOptimizeGeneratedFile(ctx.root, path.join(".prismo", name), contents);
    generated.push(written.path);
    if (isContextPackFile(name)) {
      const receipt = renderPackReceipt(ctx, name, contents);
      const receiptName = `${name.replace(/\.md$/, "")}.receipt.json`;
      const writtenReceipt = writeOptimizeGeneratedFile(ctx.root, path.join(".prismo", receiptName), receipt);
      generated.push(writtenReceipt.path);
    }
  }
  const report = renderOptimizeReport(ctx, [...generated, ".prismo/optimize-report.md"]);
  const writtenReport = writeOptimizeReport(ctx.root, path.join(".prismo", "optimize-report.md"), report);
  generated.push(writtenReport.path);

  return {
    root: ctx.root,
    scope: ctx.scope,
    frameworks: ctx.frameworks,
    generatedFiles: generated,
    warnings: ctx.warnings,
    riskScore: ctx.scan.score,
    estimatedContextReduction: ctx.estimatedContextReduction,
    optimizationSuggestions: ctx.suggestions,
    starterPrompt: renderStarterPrompt(ctx, ctx.scope),
    generatedAt: ctx.generatedAt,
  };
}

function renderOptimizeTerminal(result) {
  const lines = [];
  lines.push("");
  lines.push(color("Prismo Optimize", "bold"));
  lines.push("");
  lines.push("Detected:");
  if (result.frameworks.length) result.frameworks.forEach((name) => lines.push(`- ${name}`));
  else lines.push("- No common framework markers detected");
  lines.push("");
  lines.push("Generated:");
  result.generatedFiles.forEach((file) => lines.push(`- [ok] ${file}`));
  lines.push("");
  lines.push("Optimization Opportunities:");
  if (result.warnings.length) result.warnings.forEach((warning) => lines.push(`- ${warning}`));
  else lines.push("- Use generated context packs to reduce repeated repo exploration");
  result.optimizationSuggestions.slice(0, 4).forEach((suggestion) => lines.push(`- ${suggestion}`));
  lines.push("");
  lines.push(`Estimated Context Reduction: ${result.estimatedContextReduction}`);
  lines.push("");
  lines.push("Next Command:");
  lines.push(`${NPX_COMMAND} context${result.scope ? ` ${result.scope}` : ""}`);
  lines.push("");
  lines.push("Starter Prompt:");
  lines.push(result.starterPrompt);
  lines.push("");
  lines.push("Files are recommendations/templates only. No CLAUDE.md, AGENTS.md, .gitignore, .claudeignore, or .cursorignore files were overwritten.");
  return lines.join("\n");
}


  return {
    createOptimizeContext,
    detectFrameworks,
    getContextFileForScope,
    renderContextCommand,
    renderOptimizeTerminal,
    renderStarterPrompt,
    runOptimize,
  };
};
