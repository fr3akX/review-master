// review-master opened by a (fake) Claude Code session: the session answers chat,
// summary and flows; a requested fix edits the worktree and shows live; with channels,
// permission prompts are answered from the page. FAKE_CLAUDE_MODE=wait: the session
// has no channels and serves the review through wait_for_requests.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
let fails = 0;
const check = (name, ok, extra = '') => { if (!ok) fails++; console.log(ok ? 'ok  ' : 'FAIL', name, ok ? '' : extra); };
export default async page => {
  const q = (fn, ...a) => page.eval(fn, ...a);
  const mode = process.env.FAKE_CLAUDE_MODE || 'channel';
  const harness = () => readFileSync(join(dirname(process.env.FAKE_GH_OUT), `harness-${mode}.log`), 'utf8');
  console.log(`(session ${mode === 'wait' ? 'without channels, serving through wait_for_requests' : 'with channels'})`);
  await page.waitFor(() => document.querySelectorAll('section.file').length >= 8);
  check('opened by the session, which declared the channel', harness().includes('initialized {"claude/channel":{},"claude/channel/permission":{}}') && /open review-master is open at http/.test(harness()), harness());
  check('the session is the engine', await q(() => document.querySelector('#engine-chip').textContent === 'Claude Code session'));
  await page.waitFor(() => document.querySelector('#summary-card .summary-text'), 8000);
  check('summary written by the session', await q(() => document.querySelector('#summary-card .summary-text').textContent.includes('Session summary')));
  const imported = await q(() => fetch('/api/findings').then(r => r.json()));
  check('open_review took the review\'s findings, and the checkout from `repo`', imported.sources.includes('session-review.md') &&
    imported.findings.some(f => f.path === 'src/math.js' && f.line === 13 && f.severity === 'major'), JSON.stringify(imported));

  const ask = async text => {
    const before = await q(() => document.querySelectorAll('.msg.assistant').length);
    await q(t => { const ta = document.querySelector('#chat-input'); ta.value = t; ta.dispatchEvent(new Event('input')); document.querySelector('#chat-send').click(); }, text);
    await page.waitFor(n => document.querySelectorAll('.msg.assistant').length > n, 10000, before);
    return q(() => [...document.querySelectorAll('.msg.assistant')].pop().textContent);
  };
  await page.key('c');
  await page.waitFor(() => document.querySelector('#chat-input'));
  const answer = await ask('What does the cache count?');
  check('chat answered by the session', answer.includes('Session answer'), answer);
  check('a reply in the wrong shape was refused, then the right one taken', harness().includes('tool-error reply: the answer does not match the schema'), harness());
  const drafted = await ask('Please draft a comment on the clamp');
  await page.waitFor(() => S.drafts.some(d => d.path === 'src/math.js' && d.line === 13 && d.severity === 'major'), 5000);
  check('the session drafts the review comment it was asked for', drafted.includes('Drafted a major comment on src/math.js:13'), drafted);
  await page.waitFor(() => S.sel && S.sel.pane.path === 'src/math.js' && S.sel.line === 6, 5000);
  check('the session takes the reviewer to the line, highlighted', true);

  // A fix: the session edits the worktree; the page shows it without reloading.
  await q(() => { window.__samePage = true; });
  const fixed = await ask('Please fix the clamp');
  check('the session says what it changed', fixed.includes('Changed src/math.js:13'), fixed);
  await page.waitFor(() => [...document.querySelectorAll('.toast')].some(t => t.textContent.includes('changed on disk')), 6000);
  check('the edit shows live', await q(() => window.__samePage === true) && await q(() => fetch('/api/diff?path=src/math.js').then(r => r.json()).then(d => JSON.stringify(d).includes('export const fixed'))));
  await page.waitFor(() => document.querySelector('#summary-card .msg.outdated'), 6000);
  check('the summary is marked outdated, not regenerated', harness().split('\n').filter(l => l.startsWith('event summary')).length === 1);

  if (mode === 'wait') {
    check('served without channels: requests came through wait_for_requests', !harness().includes('tool-error wait_for_requests'), harness());
    // Save the review, then Exit: the session hears that the review closed, and with what.
    await q(() => { window.confirm = () => true; document.querySelector('#btn-review').click(); });
    await page.waitFor(() => document.querySelector('.review-actions .btn.primary'));
    await q(() => { const ta = document.querySelector('.review-summary'); ta.value = 'Looks fine.'; ta.dispatchEvent(new Event('input')); document.querySelector('.review-actions .btn.primary').click(); });
    await page.waitFor(() => document.querySelector('#banner .banner.ok'), 5000);
    await q(() => document.querySelector('#btn-exit').click());
    await page.waitFor(() => document.querySelector('.stopped'), 5000);
    const t0 = Date.now();
    while (!harness().includes('closed ') && Date.now() - t0 < 5000) await page.sleep(100);
    check('the session hears the review closed, by whom and with what',
      /closed Review closed by the reviewer \(Exit\): saved the local review \(1 comment\) to .*review-.*\.md\. Stop waiting: the review is over\./.test(harness()), harness());
    if (fails) throw new Error(fails + ' failed');
    return; // Claude Code relays permission prompts only to channels
  }
  // A permission prompt from the session, answered on the page.
  await q(t => { const ta = document.querySelector('#chat-input'); ta.value = t; ta.dispatchEvent(new Event('input')); document.querySelector('#chat-send').click(); }, 'This needs permission');
  await page.waitFor(() => document.querySelector('.permission'), 8000);
  check('the permission prompt shows on the page', await q(() => document.querySelector('.permission').textContent.includes('Claude Code wants to use Edit') && document.querySelector('.permission-preview').textContent.includes('src/math.js')));
  await page.shot('harness');
  await q(() => [...document.querySelectorAll('.permission .btn')].find(b => b.textContent === 'Allow').click());
  await page.waitFor(() => !document.querySelector('.permission') && [...document.querySelectorAll('.msg.assistant')].pop().textContent.includes('answered: allow'), 8000);
  check('Allow reaches the session', harness().includes('verdict fkexy allow'), harness());
  if (fails) throw new Error(fails + ' failed');
};
