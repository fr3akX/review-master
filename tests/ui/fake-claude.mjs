// Fake Claude Code session for the UI tests: starts `review-master --mcp` the way
// Claude Code does (stdio MCP), opens a local review with the `open_review` tool, and
// answers the review UI's requests like a session would:
//   chat "…fix…"        edits src/math.js, then replies what changed
//   chat "…permission…" asks for a permission (relayed to the page), waits for the
//                       verdict, replies with it
//   other chat          a plain answer
//   summary / flows     schema-valid results
// FAKE_CLAUDE_MODE=wait plays a session without channels (switched off for its
// organization): it ignores channel events and serves through `wait_for_requests`.
// Everything it receives is logged to $FAKE_GH_OUT's directory, harness.log.
// usage: node fake-claude.mjs <review-master> <demo dir> [review-master args…]
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const [bin, demo, ...extra] = process.argv.slice(2);
const log = join(dirname(process.env.FAKE_GH_OUT), `harness-${process.env.FAKE_CLAUDE_MODE || 'channel'}.log`);
const note = line => appendFileSync(log, line + '\n');
// Started outside the repository: open_review's `repo` names the checkout.
const rm = spawn(bin, ['--mcp', ...extra], { cwd: dirname(process.env.FAKE_GH_OUT), stdio: ['pipe', 'pipe', 'inherit'] });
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
const waitMode = process.env.FAKE_CLAUDE_MODE === 'wait';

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
  if (msg.method !== 'notifications/claude/channel' || waitMode) return;
  await answer(msg.params.meta.kind, msg.params.meta.request_id, msg.params.content);
});

async function answer(kind, id, content) {
  note(`event ${kind} ${id}`);
  if (kind === 'summary') {
    await tool('reply', { request_id: id, result: { summary: '## Why the change\nSession summary: entries expire.\n## Special things to note\n- None.\n## Change outline\n```\nsrc/store/ttl.rs new\n```\n' } });
  } else if (kind === 'flows') {
    await tool('reply', { request_id: id, result: { flows: [] } });
  } else if (kind === 'chat') {
    const question = (/(?:^|\n)(?:Question|Follow-up question from the reviewer): (.*)/.exec(content) || [, ''])[1];
    if (/fix/i.test(question)) {
      await tool('progress', { request_id: id, text: 'editing src/math.js' });
      const file = join(demo, 'src/math.js');
      writeFileSync(file, readFileSync(file, 'utf8') + '\nexport const fixed = true;\n');
      await tool('reply', { request_id: id, answer: 'Changed `src/math.js:13`: added `fixed`.' });
    } else if (/draft/i.test(question)) {
      await tool('reply', {
        request_id: id, answer: 'Drafted a major comment on the clamp.',
        comments: [{ path: 'src/math.js', line: 13, start: null, side: 'RIGHT', severity: 'major', body: 'The clamp ignores negative values.' }],
        actions: [{ type: 'open', path: 'src/math.js', line: 6, start: null, side: 'RIGHT' }],
      });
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
}

const init = await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-claude', version: '0' } });
note(`initialized ${JSON.stringify(init.result.capabilities.experimental)}`);
send({ method: 'notifications/initialized' });
// An LLM review handed over at open time, from outside the repository; `repo` names the checkout.
const findings = join(dirname(process.env.FAKE_GH_OUT), 'session-review.md');
writeFileSync(findings, '### [major] Clamp ignores negative values (src/math.js:13)\nThe lower bound is never checked.\n');
note(`open ${await tool('open_review', { local: true, repo: demo, findings: [findings] })}`);
if (waitMode) {
  // Serve the review the way a session without channels does: wait, answer, repeat.
  for (;;) {
    const text = await tool('wait_for_requests', { timeout_seconds: 60 });
    if (text.startsWith('Review closed') || text.startsWith('No review is open')) {
      note(`closed ${text}`);
      break;
    }
    for (const m of text.matchAll(/<request request_id="([^"]+)" kind="([^"]+)">\n([\s\S]*?)\n<\/request>/g)) await answer(m[2], m[1], m[3]);
  }
}
