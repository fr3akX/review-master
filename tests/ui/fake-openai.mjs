// Fake OpenAI-compatible server: serves models `fake` and `fake-2`, answers every chat
// completion with a JSON answer and records each request's `model effort` (effort `-`
// when absent) next to $FAKE_GH_OUT. `/audio/transcriptions` answers "dictated words"
// and records the form it got (model, prompt, the WAV's format) in voice.log there.
import http from 'node:http';
import { appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const port = +process.argv[2] || 8765;
const requestLog = process.env.FAKE_GH_OUT && join(dirname(process.env.FAKE_GH_OUT), 'requests.log');
const voiceLog = process.env.FAKE_GH_OUT && join(dirname(process.env.FAKE_GH_OUT), 'voice.log');

// multipart/form-data → { field: value } (latin1, so binary file bytes survive).
function formFields(buf, contentType) {
  const boundary = (/boundary=([^;]+)/.exec(contentType || '') || [])[1];
  const fields = {};
  for (const part of buf.toString('latin1').split(`--${boundary}`)) {
    const name = (/name="([^"]+)"/.exec(part) || [])[1];
    const at = part.indexOf('\r\n\r\n');
    if (name && at >= 0) fields[name] = part.slice(at + 4, part.lastIndexOf('\r\n'));
  }
  return fields;
}

http.createServer((req, res) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', async () => {
    res.setHeader('Content-Type', 'application/json');
    const raw = Buffer.concat(chunks);
    if (req.url.endsWith('/audio/transcriptions')) {
      const f = formFields(raw, req.headers['content-type']);
      const wav = f.file || '';
      const u32 = at => [0, 1, 2, 3].reduce((n, i) => n + (wav.charCodeAt(at + i) << (8 * i)), 0);
      const entry = { model: f.model, prompt: f.prompt || null, wav: wav.startsWith('RIFF') && wav.slice(8, 12) === 'WAVE', rate: u32(24), bytes: wav.length };
      if (voiceLog) appendFileSync(voiceLog, JSON.stringify(entry) + '\n');
      return res.end(JSON.stringify({ text: ' dictated words' }));
    }
    const body = raw.toString('utf8');
    if (req.url.endsWith('/models')) return res.end(JSON.stringify({ data: [{ id: 'fake' }, { id: 'fake-2' }] }));
    const j = JSON.parse(body || '{}');
    if (requestLog) appendFileSync(requestLog, `${j.model} ${j.reasoning_effort ?? '-'}\n`);
    const last = [...(j.messages || [])].reverse().find(m => m.role === 'user');
    const text = String(last && last.content || '');
    const isSummary = text.includes('Write the summary a reviewer');
    const isFlows = text.includes('Map the flows this change affects');
    if (/slow/i.test(text.split('Question:').pop())) await new Promise(r => setTimeout(r, 60000));
    else await new Promise(r => setTimeout(r, isSummary || isFlows ? 300 : 600));
    const step = (path, line, end_line, kind, title, change = '') => ({ path, line, end_line, kind, title, detail: `${title}, in detail.`, change });
    const answer = isFlows
      ? { flows: [{ name: 'Handle a key request', description: 'A request with a key reads the cache; a missing key is now a 422.', steps: [
        step('src/api/handler.py', 4, 5, 'entry', 'Request arrives'),
        step('src/api/handler.py', 6, 7, 'branch', 'Missing key is rejected', 'Now 422 with a hint instead of 400.'),
        step('src/store/cache.rs', 16, 18, 'call', 'Cache lookup counts a hit', '`get` takes `&mut self` and counts hits.'),
        step('src/math.js', 1, 3, 'transform', 'Clamps the value'),
        step('src/nowhere.rs', 1, 2, 'return', 'A step the model made up'),
      ] }] }
      : isSummary
        ? { summary: '## Why the change\nCache entries can now expire and hits are counted.\n## Special things to note\n- `get` takes `&mut self` now, see `src/store/cache.rs:16`.\n## Change outline\n```\nsrc/store/ttl.rs   new Ttl type\nsrc/store/cache.rs hit counter\n```\n' }
        : { answer: 'It counts hits in `src/store/cache.rs:17` and the TTL lives in `src/store/ttl.rs:3-6`.\n\n```rust\nself.hits += 1;\n```' };
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(answer) } }], usage: {} }));
  });
}).listen(port, '127.0.0.1', () => console.log('fake openai on ' + port));
