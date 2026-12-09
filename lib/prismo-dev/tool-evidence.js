const { hash, detect } = require('./waste-signals');

function collect(rows) {
  const calls = new Map();
  const events = [];
  for (const row of rows) {
    const payload = row.message || row.payload || row;
    const blocks = Array.isArray(payload.content) ? payload.content : [payload];
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue;
      if (['tool_use', 'function_call'].includes(block.type)) {
        let input = block.input || block.arguments || {};
        if (typeof input === 'string') { try { input = JSON.parse(input); } catch { continue; } }
        const id = block.id || block.call_id;
        if (id) calls.set(id, { name: block.name, input });
      }
      if (!['tool_result', 'function_call_output'].includes(block.type)) continue;
      const id = block.tool_use_id || block.call_id;
      const call = calls.get(id);
      if (!call) continue;
      const output = block.content ?? block.output ?? '';
      const text = typeof output === 'string' ? output : JSON.stringify(output);
      const event = { id, outputBytes: Buffer.byteLength(text), outputHash: hash(text) };
      if (['Read', 'read_file'].includes(call.name)) {
        event.type = 'read';
        event.path = call.input.file_path || call.input.path;
        event.range = JSON.stringify([call.input.offset ?? call.input.start_line ?? 0, call.input.limit ?? call.input.end_line ?? 'all']);
        event.contentHash = hash(text);
      } else {
        event.type = 'tool-output';
        // Log text alone cannot establish filesystem state or command exit code.
        // Do not promote repeated command strings to confirmed command loops.
      }
      events.push(event);
    }
  }
  return { events, signals: detect(events), calibration: 'uncalibrated', validatedSavings: null };
}
module.exports = { collect };
