const fs = require("fs");
const path = require("path");

function terms(text, stem = true) {
  return new Set(text.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()
    .split(/[^a-z0-9]+/).filter(t => t.length > 1 && !/^(the|and|for|fix|add|to|in|on|with|test|tests|update|change|file|files|when|only|from|without|using|instead|keep|avoid|while|other|through|that|are|this|not)$/.test(t))
    .map(t => stem && /^(references?|refs?)$/.test(t) ? "ref" :
      stem && t.length > 4 && !/(ss|us|is)$/.test(t) ? t.replace(/s$/, "") : t));
}

// Index declarations and test names locally. Only paths and line numbers leave the scanner.
function bestAnchor(root, name, query, test, phrases, symbols) {
  const file = path.resolve(root, name);
  try {
    if (!file.startsWith(root + path.sep) || fs.realpathSync(file) !== file || !fs.statSync(file).isFile()) return null;
    const lines = fs.readFileSync(file, "utf8").split("\n");
    let best = null;
    for (let i = 0; i < lines.length; i++) {
      const match = test ? lines[i].match(/^\s*(?:test|it|describe)\s*\(\s*["'\x60]([^"'\x60]+)/) :
        lines[i].match(/^\s*(?:export\s+)?(?:async\s+)?(?:function|def|class|func|fn|const|let)\s+(\w+)/);
      if (!match) continue;
      const words = terms(match[1]);
      const hits = [...words].filter(t => query.has(t)).length;
      // A generic early declaration often ties a more specific implementation.
      // Break ties with nearby matching identifiers.
      const symbol = !test && symbols.has(match[1]) ? match[1] : null;
      if (!hits && !symbol) continue;
      const nearby = terms(lines.slice(i, i + 12).join(" ").slice(0, 1800));
      const support = [...nearby].filter(t => query.has(t)).length;
      const compound = !test && hits >= 2 && words.size === hits &&
        phrases.includes(" " + [...words].join(" ") + " ");
      const score = hits * 4 + Math.min(5, support) + (compound ? 5 : 0) + (symbol ? 100 : 0);
      if (!best || score > best.score) best = { hits, line: i + 1, score, words, compound, symbol };
    }
    return best;
  } catch {
    return null;
  }
}

module.exports = function prepare(task, ctx, scope, blocked) {
  const query = terms(task);
  const symbols = new Set();
  for (const match of task.matchAll(/\b[A-Za-z_]\w*\b/g)) {
    const id = match[0];
    const after = task.slice(match.index + id.length);
    const before = task.slice(0, match.index);
    if (/^\s*\(/.test(after) || /\w\.$/.test(before) ||
        (/[\x60'"]$/.test(before) && /^[\x60'"]/.test(after)) ||
        /(?:[a-z][A-Z]|[a-z]_[a-z])/.test(id)) symbols.add(id);
  }
  const phrases = " " + task.split(/[^a-z0-9]+/i).flatMap(word => [...terms(word)]).join(" ") + " ";
  const exact = terms(task, false);
  const excluded = new Set(blocked.map(item => item.replace(/\/\*\*$/, "")));
  const ranked = [];
  let budget = 12 * 1024 * 1024;
  for (const file of ctx.scan.files) {
    const name = file.path;
    if (file.kind === "binary" || !/\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|swift|vue|svelte|css|html|php|cs|cpp|c|h)$/i.test(name)) continue;
    if (/[\x00-\x1f\x7f]|\.min\.|\.generated\./i.test(name) || excluded.has(name)) continue;
    const parts = name.split("/");
    if (parts.some(part => part.startsWith(".") || excluded.has(part) || /^(vendor|generated|secrets?|credentials)$/i.test(part))) continue;
    const base = terms(path.basename(name, path.extname(name)), false);
    const tokens = terms(name.slice(0, -path.extname(name).length), false);
    let score = 0;
    for (const term of exact) score += base.has(term) ? 4 : tokens.has(term) ? 2 : 0;
    const test = /(^|[./_-])(tests?|spec|__tests__)([./_-]|$)/i.test(name);
    let anchor;
    if (file.size > 0 && file.size <= Math.min(256 * 1024, budget)) {
      budget -= file.size;
      anchor = bestAnchor(ctx.root, name, query, test, phrases, symbols);
    }
    const pathMatch = score > 0;
    if (anchor && (score || anchor.hits >= 2 || query.size === 1)) {
      score += anchor.hits * 3 + (anchor.compound && pathMatch ? 7 : 0);
    }
    if (anchor?.symbol) score += 30;
    if (!score) continue;
    if (tokens.has(scope)) score++;
    // Don't point at a generic declaration that merely repeats the filename.
    const specific = anchor && [...anchor.words].some(word => query.has(word) && !base.has(word));
    const minHits = query.size > 8 && !specific ? 3 : 2;
    ranked.push({ name, score, test, pathMatch, symbol: anchor?.symbol,
      line: anchor?.symbol || anchor?.hits >= minHits ? anchor.line : undefined });
  }
  ranked.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  const lines = {};
  function pick(test, limit) {
    const candidates = ranked.filter(item => item.test === test);
    const items = candidates.filter(item => item.score >= candidates[0].score * 0.65 &&
      (item.pathMatch || item.score >= 6 || item === candidates[0]));
    return items.slice(0, limit).map(item => {
      if (item.line) lines[item.name] = item.line;
      return item.name;
    });
  }
  const sources = ranked.filter(item => !item.test);
  const both = /\bboth\b/i.test(task) && sources[0]?.symbol &&
    sources[0].symbol === sources[1]?.symbol && sources[0].symbol !== sources[2]?.symbol;
  const files = pick(false, both ? 2 : 1);
  const tests = pick(true, 1);
  const locate = name => lines[name] ? name + ":" + lines[name] : name;
  const pack = [scope + "-context", scope + "-summary", "architecture-summary"]
    .find(id => [".md", ".receipt.json"].every(ext => fs.existsSync(path.join(ctx.root, ".prismo", id + ext))));
  const contextPack = pack ? pack + ".md" : null;
  const confident = both || sources.length && sources[0].score >= 6 &&
    (!sources[1] || sources[0].score >= sources[1].score * 1.2);
  const prompt = confident && !task.includes(files[0])
    ? task + "\nSource hint: " + files.map(locate).join(", ") : task;
  return { task, scope, files, tests, lines, contextPack, prompt };
};
