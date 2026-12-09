const test = require('node:test');
const assert = require('node:assert/strict');
const { usageRecords } = require('../bin/prismo-eval-claude');
const { reconcile } = require('../lib/prismo-dev/usage-ledger');

test('Claude aggregate preserves separate cache counts without certifying request coverage', () => {
  const records = usageRecords({ modelUsage: { fixture: {
    inputTokens: 10, outputTokens: 20, cacheReadInputTokens: 30,
    cacheCreationInputTokens: 40, costUSD: 0.01,
  } } });
  const report = reconcile(records);
  assert.deepEqual(report.totals, { uncachedInput: 10, output: 20, cacheRead: 30, cacheWrite: 40 });
  assert.equal(report.coverage, 0);
  assert.equal(report.cost, null);
  assert.equal(records[0].reportedSessionModelCost, 0.01);
  assert.deepEqual(usageRecords({ subtype: 'error_max_budget_usd' }), []);
});
