const crypto = require('crypto');
const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');

function detect(events) {
  const reads = new Set();
  const failures = new Map();
  return events.flatMap(event => {
    const signals = [];
    if (event.type === 'read' && event.contentHash && event.path && event.range) {
      const key = JSON.stringify([event.path, event.range, event.contentHash]);
      if (reads.has(key)) signals.push('unchanged-repeated-read');
      reads.add(key);
    }
    if (event.type === 'command' && event.workspaceHash && event.outputHash) {
      const key = JSON.stringify([event.command, event.cwd, event.workspaceHash, event.outputHash]);
      const count = event.exitCode === 0 ? 0 : (failures.get(key) || 0) + 1;
      failures.set(key, count);
      if (count >= 3) signals.push('unchanged-failing-command');
    }
    if (event.outputBytes >= 100000) signals.push('large-tool-output');
    return signals.map(signal => ({ eventId: event.id, signal, calibration: 'uncalibrated', estimatedSavings: null }));
  });
}

function calibrate(labels) {
  const counts = { truePositive: 0, falsePositive: 0, trueNegative: 0, falseNegative: 0 };
  for (const row of labels) {
    if (typeof row.flagged !== 'boolean' || typeof row.unnecessary !== 'boolean' || !row.reviewer || !row.taskId) throw new Error('Labels need taskId, reviewer and boolean flagged/unnecessary');
    counts[row.flagged ? row.unnecessary ? 'truePositive' : 'falsePositive' : row.unnecessary ? 'falseNegative' : 'trueNegative']++;
  }
  const ratio = (a, b) => b ? a / b : null;
  return { ...counts, precision: ratio(counts.truePositive, counts.truePositive + counts.falsePositive), recall: ratio(counts.truePositive, counts.truePositive + counts.falseNegative), evidence: 'human-labels-not-causal-savings', samples: labels.length };
}
module.exports = { detect, calibrate, hash };
