// Fake Claude Code session for the UI tests: starts `review-master --mcp` the way
// Claude Code does (stdio MCP), opens a local review with the `open_review` tool, and
// answers the review UI's channel events like a session would:
//   chat "…fix…"        edits src/math.js, then replies what changed
//   chat "…permission…" asks for a permission (relayed to the page), waits for the
//                       verdict, replies with it
//   other chat          a plain answer
//   summary / flows     schema-valid results
// Everything it receives is logged to $FAKE_GH_OUT's directory, harness.log.
// usage: node fake-claude.mjs <review-master> <demo dir> [review-master args…]
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const [bin, demo, ...extra] = process.argv.slice(2);
const log = join(dirname(process.env.FAKE_GH_OUT), 'harness.log');
const note = line => appendFileSync(log, line + '\n');
const rm = spawn(bin, ['--mcp', ...extra], { cwd: demo, stdio: ['pipe', 'pipe', 'inherit'] });
rm.on('exit', code => { note(`exit ${code}`); process.exit(0); });
process.on('SIGTERM', () => { rm.kill(); process.exit(0); });

let next = 1;
const waiting = new Map();
const send = msg => rm.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
const call = (method, params) => new Promise(ok => { const id = next++; waiting.set(id, ok); send({ id, method, params }); });
const tool = async (name, args) => {
  const r = await call('tools/call', { name, arguments: args });
  const text = r.result.content.map(c => c.text).join('');
  if (r.result.isError) note(`tool-error ${name}: ${text}`);
  return text;
};
let verdict = null; // resolves when the page answers a permission prompt

createInterface({ input: rm.stdout }).on('line', async line => {
  const msg = JSON.parse(line);
  if (msg.id && waiting.has(msg.id)) {
    waiting.get(msg.id)(msg);
    waiting.delete(msg.id);
    return;
  }
  if (msg.method === 'notifications/claude/channel/permission') {
    note(`verdict ${msg.params.request_id} ${msg.params.behavior}`);
    if (verdict) verdict(msg.params.behavior);
    return;
  }
  if (msg.method !== 'notifications/claude/channel') return;
  const { content, meta } = msg.params;
  note(`event ${meta.kind} ${meta.request_id}`);
  const id = meta.request_id;
  if (meta.kind === 'summary') {
    await tool('reply', { request_id: id, result: { summary: '## Why the change\nSession summary: entries expire.\n## Special things to note\n- None.\n## Change outline\n```\nsrc/store/ttl.rs new\n```\n' } });
  } else if (meta.kind === 'flows') {
    await tool('reply', { request_id: id, result: { flows: [] } });
  } else if (meta.kind === 'chat') {
    const question = (/(?:^|\n)(?:Question|Follow-up question from the reviewer): (.*)/.exec(content) || [, ''])[1];
    if (/fix/i.test(question)) {
      await tool('progress', { request_id: id, text: 'editing src/math.js' });
      const file = join(demo, 'src/math.js');
      writeFileSync(file, readFileSync(file, 'utf8') + '\nexport const fixed = true;\n');
      await tool('reply', { request_id: id, answer: 'Changed `src/math.js:13`: added `fixed`.' });
    } else if (/permission/i.test(question)) {
      const answered = new Promise(ok => { verdict = ok; });
      send({ method: 'notifications/claude/channel/permission_request', params: { request_id: 'fkexy', tool_name: 'Edit', description: 'Edit src/math.js', input_preview: '{"file_path": "src/math.js"}' } });
      const behavior = await answered;
      await tool('reply', { request_id: id, answer: `The reviewer answered: ${behavior}.` });
    } else {
      // A wrong shape first: review-master must refuse it, then take the right one.
      await tool('reply', { request_id: id, result: { nope: 1 } });
      await tool('reply', { request_id: id, answer: 'Session answer: it counts hits in `src/store/cache.rs:17`.' });
    }
  }
});

const init = await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-claude', version: '0' } });
note(`initialized ${JSON.stringify(init.result.capabilities.experimental)}`);
send({ method: 'notifications/initialized' });
note(`open ${await tool('open_review', { local: true })}`);
