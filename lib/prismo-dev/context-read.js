const fs = require('fs');
const path = require('path');
const { hash } = require('./waste-signals');
const { record, mode } = require('./intervention-events');

function readPack(root, name = 'architecture-summary.md') {
  if (!/^[a-zA-Z0-9_-]+\.md$/.test(name)) throw new Error('Expected a context-pack filename, not a path');
  const directory = fs.realpathSync(path.join(root, '.prismo'));
  const file = fs.realpathSync(path.join(directory, name));
  if (path.dirname(file) !== directory) throw new Error('Context pack resolves outside the pack directory');
  const receiptPath = path.join(directory, name.replace(/\.md$/, '.receipt.json'));
  const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  const generated = Date.parse(receipt.generated_at);
  if (!Number.isFinite(generated) || Date.now() - generated > (receipt.stale_if_older_than_ms || 86400000)) throw new Error('Context pack is stale; regenerate before using it');
  const text = fs.readFileSync(file, 'utf8');
  if (receipt.content_sha256 && receipt.content_sha256 !== hash(text)) throw new Error('Context pack differs from its receipt');
  record(root, { intervention: 'context', mode: mode('context'), action: 'read', applied: mode('context') === 'on', pack: name, contentHash: hash(text), deliveredBytes: Buffer.byteLength(text), evidence: 'tool-boundary-delivery-not-model-comprehension' });
  return text;
}
module.exports = { readPack };
