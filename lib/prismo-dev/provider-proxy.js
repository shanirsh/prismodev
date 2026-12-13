const http = require('http');
const { randomBytes } = require('crypto');
const { recordRequest } = require('./provider-recorder');

async function startProxy({ ledgerPath, apiKey, model, outputRoot, shieldMode = 'off', fetchImpl = globalThis.fetch }) {
  if (!apiKey || !ledgerPath || !model) throw new Error('API key, ledger and model required');
  const token = randomBytes(32).toString('hex');
  const seenOutputs = new Set();
  const server = http.createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end(); return; }
    if (req.method !== 'POST' || req.url !== '/v1/responses') { res.writeHead(404).end(); return; }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 300000);
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });
    try {
      const chunks = []; let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 16 * 1024 * 1024) throw new Error('Request too large');
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks).toString('utf8');
      const payload = JSON.parse(body);
      if (payload.model !== model) { res.writeHead(400).end('Pinned model mismatch'); return; }
      const pending = [];
      const outgoing = outputRoot ? JSON.stringify(require('./native-shield').transform(payload, outputRoot, shieldMode, seenOutputs, pending)) : body;
      const result = await recordRequest({
        provider: 'openai', model, ledgerPath,
        request: { url: 'https://api.openai.com/v1/responses', options: { method: 'POST', headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' }, body: outgoing, signal: controller.signal } },
        fetchImpl,
        extractUsage: event => {
          const response = event.response || event;
          return response.usage ? { model: response.model, usage: response.usage } : null;
        },
        onEvent: async event => {
          if (!res.headersSent) res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          if (!res.write(`data: ${JSON.stringify(event)}\n\n`)) await new Promise((resolve, reject) => {
            res.once('drain', resolve); res.once('close', () => reject(new Error('Client disconnected')));
          });
        },
      });
      if (outputRoot && result.response.status >= 200 && result.response.status < 300) require('./native-shield').confirmDelivered(outputRoot, shieldMode, seenOutputs, pending);
      if (!res.headersSent) { res.writeHead(result.response.status, { 'content-type': 'application/json' }); res.end(JSON.stringify(result.body)); }
      else res.end();
    } catch {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Provider request failed; inspect usage coverage' }));
      else res.destroy();
    } finally { clearTimeout(timer); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { url: `http://127.0.0.1:${server.address().port}/v1`, token, close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }) };
}
module.exports = { startProxy };
