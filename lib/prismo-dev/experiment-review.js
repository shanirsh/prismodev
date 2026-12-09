const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { analyze } = require('./evaluation');
const { verify } = require('./outcome-verification');
const digest = value => crypto.createHash('sha256').update(value).digest('hex');

function review(directory, reviewFile) {
  const manifestText = fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8');
  const manifest = JSON.parse(manifestText);
  const resultsText = fs.readFileSync(path.join(directory, 'results.jsonl'), 'utf8');
  const rows = resultsText.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  const assessment = JSON.parse(fs.readFileSync(reviewFile, 'utf8'));
  const protocolHash = digest(JSON.stringify(manifest));
  const resultsHash = digest(resultsText);
  if (!assessment.reviewer || !assessment.reviewedAt || assessment.protocolHash !== protocolHash || assessment.resultsHash !== resultsHash) throw new Error('Review must identify reviewer, date and exact protocol/results hashes');
  if (!Number.isInteger(assessment.criticalRegressions) || assessment.criticalRegressions < 0) throw new Error('Review needs a nonnegative criticalRegressions count');
  const expected = new Set();
  for (const task of manifest.tasks) for (const arm of manifest.arms) for (let trial = 0; trial < manifest.trials; trial++) expected.add(JSON.stringify([task.id, arm.id, trial]));
  for (const row of rows) {
    const key = JSON.stringify([row.taskId, row.arm, row.trial]);
    if (!expected.delete(key)) throw new Error('Unexpected or duplicate result');
  }
  if (expected.size) throw new Error('Incomplete experiment; missing assigned trials');
  const report = analyze(rows, manifest.seed);
  Object.assign(report, { protocolHash, resultsHash, powerPlan: manifest.powerPlan || null, heldOut: manifest.heldOut === true && rows.every(row => row.taskPreflight === true), criticalRegressions: assessment.criticalRegressions, review: assessment });
  report.policyReview = verify(report, manifest.gates);
  report.note = 'Human attestation is recorded, not independently authenticated. Gate eligibility is not automatic policy deployment.';
  return report;
}
module.exports = { review, digest };
