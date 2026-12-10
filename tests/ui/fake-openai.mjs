// Fake OpenAI-compatible server: serves models `fake` and `fake-2`, answers every chat
// completion with a JSON answer and records each request's `model effort` (effort `-`
// when absent) next to $FAKE_GH_OUT. `/audio/transcriptions` answers "dictated words"
// and records the form it got (model, prompt, the WAV's format) in voice.log there.
//
// It also stands in for GPT-Live as Codex reaches it: `/chatgpt/codex/realtime/calls`
// signals a call, and a WebSocket at `/v1/live/<call>` is its control socket. The SDP
// answer comes from the test page (a second peer there: `/live-test/offer`, then
// `/live-test/answer`), so real WebRTC connects. The suite drives the control socket with
// `/live-test/send` and reads what review-master did with `/live-test/state`.
import http from 'node:http';
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const port = +process.argv[2] || 8765;
const requestLog = process.env.FAKE_GH_OUT && join(dirname(process.env.FAKE_GH_OUT), 'requests.log');
const voiceLog = process.env.FAKE_GH_OUT && join(dirname(process.env.FAKE_GH_OUT), 'voice.log');
const liveLog = process.env.FAKE_GH_OUT && join(dirname(process.env.FAKE_GH_OUT), 'live.log');

// ── fake GPT-Live ──
const live = { offer: null, answered: null, signal: null, ws: null, socket: null, received: [] };

// One unmasked text frame (server to client).
function wsFrame(text) {
  const body = Buffer.from(text);
  let head;
  if (body.length < 126) head = Buffer.from([0x81, body.length]);
  else if (body.length < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x81; head[1] = 126; head.writeUInt16BE(body.length, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(body.length), 2);
  }
  return Buffer.concat([head, body]);
}

// A complete frame at the start of `b` (client frames are masked), or null.
function wsParse(b) {
  if (b.length < 2) return null;
  let len = b[1] & 0x7f;
  let at = 2;
  if (len === 126) { if (b.length < 4) return null; len = b.readUInt16BE(2); at = 4; }
  else if (len === 127) { if (b.length < 10) return null; len = Number(b.readBigUInt64BE(2)); at = 10; }
  const masked = b[1] & 0x80;
  const mask = masked ? b.subarray(at, at + 4) : null;
  if (masked) at += 4;
  if (b.length < at + len) return null;
  const payload = Buffer.from(b.subarray(at, at + len));
  if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
  return { op: b[0] & 0x0f, payload, size: at + len };
}

const liveSend = ev => live.socket && live.socket.write(wsFrame(JSON.stringify(ev)));

function onUpgrade(req, socket) {
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  live.ws = { path: req.url, authorization: req.headers.authorization || null, originator: req.headers.originator || null };
  live.socket = socket;
  let buf = Buffer.alloc(0);
  socket.on('data', d => {
    buf = Buffer.concat([buf, d]);
    for (let f; (f = wsParse(buf));) {
      buf = buf.subarray(f.size);
      if (f.op === 8) { socket.end(Buffer.from([0x88, 0])); live.socket = null; return; }
      if (f.op !== 1) continue;
      const ev = JSON.parse(f.payload.toString('utf8'));
      live.received.push(ev);
      if (ev.type === 'session.close') liveSend({ type: 'session.closed', reason: 'close_requested' });
    }
  });
  socket.on('error', () => {});
  socket.on('close', () => { if (live.socket === socket) live.socket = null; });
  liveSend({ type: 'session.started', session: { id: 'sess_test' } });
}

// The fake GPT-Live's HTTP side; true when it answered.
function liveHttp(req, res, raw) {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/live-test/')) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'content-type');
    if (req.method === 'OPTIONS') return res.writeHead(204).end(), true;
  }
  if (url.pathname === '/chatgpt/codex/realtime/calls') {
    const h = req.headers;
    const body = JSON.parse(raw.toString('utf8'));
    live.signal = {
      query: url.search, authorization: h.authorization, alpha: h['openai-alpha'], originator: h.originator,
      account: h['chatgpt-account-id'], agent: h['user-agent'], session: body.session, sdp: !!body.sdp,
    };
    live.offer = body.sdp;
    const timer = setTimeout(() => { live.answered = null; res.writeHead(504).end('no answer from the test page'); }, 15000);
    live.answered = sdp => {
      clearTimeout(timer);
      live.offer = null;
      res.writeHead(201, { 'Content-Type': 'application/sdp', Location: '/v1/realtime/calls/rtc_test1' }).end(sdp);
    };
    return true;
  }
  if (url.pathname === '/live-test/offer') {
    res.setHeader('Content-Type', 'application/json');
    return res.writeHead(live.offer ? 200 : 204).end(live.offer ? JSON.stringify({ sdp: live.offer }) : undefined), true;
  }
  if (url.pathname === '/live-test/answer') {
    const { sdp } = JSON.parse(raw.toString('utf8'));
    if (live.answered) live.answered(sdp);
    return res.writeHead(live.answered ? 200 : 409).end(), true;
  }
  if (url.pathname === '/live-test/send') {
    for (const ev of JSON.parse(raw.toString('utf8')).events) liveSend(ev);
    return res.writeHead(live.socket ? 200 : 409).end(), true;
  }
  if (url.pathname === '/live-test/state') {
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ signal: live.signal, ws: live.ws, open: !!live.socket, received: live.received })), true;
  }
  return false;
}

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

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', async () => {
    const raw = Buffer.concat(chunks);
    if (liveHttp(req, res, raw)) return;
    res.setHeader('Content-Type', 'application/json');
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
    const isVoice = text.includes('\nSpoken request: ');
    if (/slow/i.test(text.split('Question:').pop())) await new Promise(r => setTimeout(r, 60000));
    else await new Promise(r => setTimeout(r, isSummary || isFlows ? 300 : 600));
    if (isVoice) {
      // A live voice request: what it was told about the screen goes to live.log.
      const request = text.split('\nSpoken request: ').pop().trim();
      const seen = { request, first: text.includes('Changed files:'), onScreen: (/On screen: (.*)/.exec(text) || [])[1] || null, selected: (/Selected: (.*)/.exec(text) || [])[1] || null };
      if (liveLog) appendFileSync(liveLog, JSON.stringify(seen) + '\n');
      const act = (type, extra = {}) => ({ type, path: null, line: null, start: null, side: null, severity: null, body: null, ...extra });
      const voice = /comment/i.test(request)
        ? { spoken: 'I left a nit on the hit counter.', answer: '', actions: [act('comment', { path: 'src/store/cache.rs', line: 17, side: 'RIGHT', severity: 'nit', body: 'Counting hits needs `&mut self` here.' })], pad: [] }
        : /next file/i.test(request)
          ? { spoken: 'On to the next file.', answer: '', actions: [act('next_file')], pad: [] }
          : { spoken: 'It counts cache hits.', answer: 'It counts hits in `src/store/cache.rs:17`.', actions: [], pad: [] };
      return res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(voice) } }], usage: {} }));
    }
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
        : (() => {
          const question = (/(?:^|\n)(?:Question|Follow-up question from the reviewer): (.*)/.exec(text) || [, ''])[1];
          const none = { comments: [], actions: [], pad: [] };
          if (/redraw/i.test(question)) {
            // Revises the card it was told about.
            const card = +((/Scratch pad cards so far: #(\d+)/.exec(text) || [])[1] || 0) || null;
            return { ...none, answer: 'Redrew it as a sequence.', pad: [{ title: 'Lookup sequence', card, markdown: '```mermaid\nsequenceDiagram\n  Caller->>Cache: get(key) src/store/cache.rs:16\n  Cache-->>Caller: value\n```\n' }] };
          }
          if (text.includes('(Draw it on the scratch pad.)')) {
            return { ...none, answer: 'Drew the lookup.', pad: [{ title: 'Cache lookup', card: null,
              markdown: 'A lookup counts a hit, see `src/store/cache.rs:17`.\n\n```mermaid\nflowchart LR\n  A["get() src/store/cache.rs:16"] --> B["count hit src/store/cache.rs:17"]\n  B --> C[return]\n```\n' }] };
          }
          if (/draft/i.test(question)) return { ...none, answer: 'Drafted a nit on the hit counter.', comments: [{ path: 'src/store/cache.rs', line: 17, start: null, side: 'RIGHT', severity: 'nit', body: 'Counting hits makes `get` take `&mut self`.' }] };
          if (/show/i.test(question)) return { ...none, answer: 'Here is the `Ttl` type.', actions: [{ type: 'open', path: 'src/store/ttl.rs', line: 6, start: 3, side: 'RIGHT' }] };
          return { ...none, answer: 'It counts hits in `src/store/cache.rs:17` and the TTL lives in `src/store/ttl.rs:3-6`.\n\n```rust\nself.hits += 1;\n```' };
        })();
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(answer) } }], usage: {} }));
  });
});
server.on('upgrade', onUpgrade);
server.listen(port, '127.0.0.1', () => console.log('fake openai on ' + port));
