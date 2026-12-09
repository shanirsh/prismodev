// Incremental SSE framing: chunks may split UTF-8 codepoints or CRLF boundaries.
async function consumeUsageStream(body, extractUsage, onEvent = () => {}) {
  const decoder = new TextDecoder();
  let buffer = '';
  let measured = null;
  let terminal = false;
  const parse = async block => {
    const data = block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
    if (!data) return;
    if (data === '[DONE]') { terminal = true; return; }
    const event = JSON.parse(data);
    await onEvent(event);
    const usage = extractUsage(event);
    if (usage) measured = { ...measured, ...usage, usage: { ...measured?.usage, ...usage.usage } };
    if (['message_stop', 'response.completed'].includes(event.type)) terminal = true;
    if (event.type === 'error' || event.type === 'response.failed') throw new Error('Provider stream failed');
  };
  for await (const chunk of body) {
    buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let boundary;
    while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
      await parse(buffer.slice(0, boundary.index));
      buffer = buffer.slice(boundary.index + boundary[0].length);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) await parse(buffer);
  if (!terminal) throw new Error('Truncated provider stream: no completion event');
  return measured;
}
module.exports = { consumeUsageStream };
