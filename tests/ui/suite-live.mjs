// Live voice: a call through the fake GPT-Live (the way in Codex uses), with real WebRTC
// between the page and a second peer the test plays; requests go to the fake engine.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
let fails = 0;
const check = (name, ok, extra = '') => { if (!ok) fails++; console.log(ok ? 'ok  ' : 'FAIL', name, ok ? '' : extra); };
const fake = `http://127.0.0.1:${process.env.ENGINE_PORT}`;
const state = async () => (await fetch(`${fake}/live-test/state`)).json();
const send = (...events) => fetch(`${fake}/live-test/send`, { method: 'POST', body: JSON.stringify({ events }) });
const liveLog = () => {
  try { return readFileSync(join(dirname(process.env.FAKE_GH_OUT), 'live.log'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; }
};
const config = () => readFileSync(join(process.env.XDG_CONFIG_HOME, 'review-master', 'config.toml'), 'utf8');
const token = JSON.parse(readFileSync(join(process.env.CODEX_HOME, 'auth.json'), 'utf8')).tokens.access_token;
const delegation = (id, text) => ({ type: 'delegation.created', item: { type: 'delegation', target: 'client', id, content: [{ type: 'input_text', text }] } });

export default async page => {
  const q = (fn, ...a) => page.eval(fn, ...a);
  await page.waitFor(() => document.querySelectorAll('section.file table.code-table').length >= 3);

  // ── settings: the Voice dialog's live section picks the sign-in and the voice
  await q(() => document.querySelector('#voice-chip').click());
  await page.waitFor(() => document.querySelector('.voice-box'));
  const voiceSel = 'select[aria-label="Live voice"]';
  const dlg = await q(sel => ({ signIn: document.querySelector('input[name="live-sign-in"]:checked').value, voice: document.querySelector(sel).value }), voiceSel);
  check('live defaults: the Codex sign-in and its voice', dlg.signIn === 'codex' && dlg.voice === 'sol', JSON.stringify(dlg));
  await q(() => document.querySelector('input[name="live-sign-in"][value="openai"]').click());
  const api = await q(sel => ({ voice: document.querySelector(sel).value, key: !document.querySelector('.voice-box input[aria-label="OpenAI API key"]').closest('div').hidden }), voiceSel);
  check('an API key sign-in offers its own voices and the key field', api.voice === 'marin' && api.key, JSON.stringify(api));
  await q(sel => { document.querySelector('input[name="live-sign-in"][value="codex"]').click(); document.querySelector(sel).value = 'juniper'; }, voiceSel);
  await q(() => [...document.querySelectorAll('.voice-box .btn')].find(b => b.textContent === 'Save').click());
  await page.waitFor(() => !document.querySelector('.voice-box'));
  check('the live voice is saved', /live_voice = "juniper"/.test(config()), config());

  // ── a selected line gives "this" a meaning
  await q(() => { const sec = [...document.querySelectorAll('section.file')].find(s => s.querySelector('.file-head').textContent.includes('cache.rs')); sec.querySelector('tr[data-new="17"] td.ln').scrollIntoView({ block: 'center' }); });
  const pt = await q(() => { const sec = [...document.querySelectorAll('section.file')].find(s => s.querySelector('.file-head').textContent.includes('cache.rs')); const b = sec.querySelector('tr[data-new="17"]').cells[1].getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; });
  await page.click(pt.x, pt.y);
  check('line 17 selected', await q(() => S.sel && S.sel.line === 17));

  // ── the call: review-master signals it; this page also plays GPT-Live's end of the audio
  await q(() => document.querySelector('#btn-live').click());
  const answered = await q(async fake => {
    for (let i = 0; i < 100; i++) {
      const r = await fetch(`${fake}/live-test/offer`);
      if (r.status === 200) {
        const { sdp } = await r.json();
        const pc = window.__gptLive = new RTCPeerConnection();
        const ctx = new AudioContext();
        const tone = ctx.createOscillator();
        const out = ctx.createMediaStreamDestination();
        tone.connect(out);
        tone.start();
        for (const t of out.stream.getTracks()) pc.addTrack(t, out.stream);
        await pc.setRemoteDescription({ type: 'offer', sdp });
        await pc.setLocalDescription(await pc.createAnswer());
        await new Promise(ok => {
          pc.onicegatheringstatechange = () => pc.iceGatheringState === 'complete' && ok();
          if (pc.iceGatheringState === 'complete') ok();
          setTimeout(ok, 3000);
        });
        await fetch(`${fake}/live-test/answer`, { method: 'POST', body: JSON.stringify({ sdp: pc.localDescription.sdp }) });
        return true;
      }
      await new Promise(ok => setTimeout(ok, 100));
    }
    return false;
  }, fake);
  check('the call was signaled with the page\'s offer', answered);
  await page.waitFor(() => S.live && S.live.phase === 'listening', 15000);
  await page.waitFor(() => S.live.pc.connectionState === 'connected', 10000);
  check('the audio connects (WebRTC)', true);
  const s1 = await state();
  const sig = s1.signal || {};
  check('signaled as Codex does, with Codex\'s ChatGPT sign-in',
    sig.authorization === `Bearer ${token}` && sig.alpha === 'quicksilver=v2' && sig.originator === 'Codex Desktop' && sig.account === 'acct_test' &&
    /^Codex Desktop\/\d+\.\d+\.\d+$/.test(sig.agent) && sig.query === '?intent=quicksilver&architecture=avas' && sig.sdp, JSON.stringify(sig));
  check('the session: GPT-Live for Codex, the chosen voice, client delegation',
    sig.session && sig.session.model === 'gpt-live-1.1-codex' && sig.session.audio.output.voice === 'juniper' && sig.session.delegation.type === 'client' && /review engine/.test(sig.session.instructions), JSON.stringify(sig.session));
  check('the control socket is the call\'s, with the same sign-in', s1.open && s1.ws.path === '/v1/live/rtc_test1' && s1.ws.authorization === `Bearer ${token}`, JSON.stringify(s1.ws));

  // ── the conversation is written into Chat, which opens on it
  await page.waitFor(() => S.drawer === 'chat' && S.chat.threadId === S.live.thread && document.querySelector('#convo-head').textContent.includes('Voice conversation'), 5000);
  check('Chat opens on the call\'s conversation', true);
  const messages = () => q(() => [...document.querySelectorAll('#messages > .msg')].map(m => `${m.className.replace('msg ', '')}: ${m.innerText.replace(/\s+/g, ' ').trim()}`));

  // ── the reviewer speaks: turns show while spoken, and are written in when done
  await send(
    { type: 'input_transcript.added', item: { text: 'Leave a nit' } },
    { type: 'input_transcript.added', item: { text: 'Leave a nit comment here' } },
    { type: 'output_transcript.added', item: { text: 'Sure, one' } },
  );
  await page.waitFor(() => document.querySelector('#messages .msg.voice.partial'), 5000);
  const partial = await messages();
  check('turns being spoken show in Chat', JSON.stringify(partial) === JSON.stringify(['user partial: Leave a nit comment here', 'voice partial: Sure, one']), JSON.stringify(partial));
  await send(
    { type: 'turn.done', turn: { role: 'user', transcript: 'Leave a nit comment here.' } },
    { type: 'output_transcript.added', item: { text: 'Sure, one moment.' } },
    { type: 'turn.done', turn: { role: 'assistant', transcript: 'Sure, one moment.' } },
    delegation('item_t1', 'Leave a nit comment on the selected line'),
  );
  // ── GPT-Live delegates with the request's text; the engine answers and acts
  await page.waitFor(() => [...document.querySelectorAll('#messages .msg.assistant')].length === 1, 10000);
  const written = await messages();
  check('Chat: what was said, the request, the answer and what was done', JSON.stringify(written) === JSON.stringify([
    'user: Leave a nit comment here.',
    'voice: Sure, one moment.',
    'note: Asked the engine: Leave a nit comment on the selected line',
    'assistant md: I left a nit on the hit counter. Drafted a nit comment on src/store/cache.rs:17',
  ]), JSON.stringify(written));
  check('the panel shows the latest line', await q(() => document.querySelector('#live-panel .live-line').textContent === 'EngineI left a nit on the hit counter. · Drafted a nit comment on src/store/cache.rs:17'),
    await q(() => document.querySelector('#live-panel').textContent));
  await page.waitFor(() => S.drafts.some(d => d.path === 'src/store/cache.rs' && d.line === 17 && d.severity === 'nit'), 5000);
  check('the engine\'s comment is a draft on the line', true);
  const seen = liveLog()[0] || {};
  check('the engine heard the request with what is on screen and selected',
    seen.first && seen.request === 'Leave a nit comment on the selected line' && seen.selected === 'src/store/cache.rs:17 (RIGHT side of the diff).' && /cache\.rs/.test(seen.onScreen), JSON.stringify(seen));
  const said = (await state()).received.filter(e => e.type === 'delegation.context.append');
  check('the answer goes back to GPT-Live to say', said.length === 1 && said[0].delegation_item_id === 'item_t1' && said[0].content[0].text === 'I left a nit on the hit counter.', JSON.stringify(said));

  // ── a step in the page: the next file, in the same conversation
  const from = await q(() => S.current && S.current.path);
  await send(delegation('item_t2', 'Go to the next file'));
  await page.waitFor(() => [...document.querySelectorAll('#messages .msg.assistant')].length === 2, 10000);
  await page.waitFor(f => S.current && S.current.path !== f, 3000, from);
  check('the page moves to the next file', true);
  check('a follow-up continues the conversation', liveLog().length === 2 && !liveLog()[1].first, JSON.stringify(liveLog()));
  check('Chat lists the voice conversation', await q(() => [...document.querySelectorAll('.thread-anchor')].some(e => e.textContent === 'Voice conversation')));
  await page.shot('live');

  // ── hang up
  await q(() => [...document.querySelectorAll('#live-panel .btn')].find(b => b.textContent === 'Hang up').click());
  await page.waitFor(() => !S.live && document.querySelector('#live-panel').hidden && document.querySelector('#btn-live').textContent === 'Live');
  await page.waitFor(async () => !(await (await fetch('/api/voice')).json()).live.active, 5000);
  check('hanging up closes the session', (await state()).received.some(e => e.type === 'session.close'));

  // ── chat: asked to, the engine drafts review comments
  const draftsBefore = await q(() => S.drafts.length);
  await q(() => document.querySelector('#chat-new').click());
  await q(() => { const ta = document.querySelector('#chat-input'); ta.value = 'Please draft a comment about the hit counter'; ta.dispatchEvent(new Event('input')); document.querySelector('#chat-send').click(); });
  await page.waitFor(n => S.drafts.length === n + 1, 10000, draftsBefore);
  const d = await q(() => S.drafts[S.drafts.length - 1]);
  check('a chat answer drafts the comment it was asked for', d.path === 'src/store/cache.rs' && d.line === 17 && d.severity === 'nit' && d.side === 'RIGHT' && d.body.includes('&mut self'), JSON.stringify(d));
  await page.waitFor(() => [...document.querySelectorAll('#messages .msg.assistant')].pop()?.textContent.includes('Drafted a nit comment on src/store/cache.rs:17'), 5000);
  check('the answer says what was drafted', true);

  // ── chat: the engine shows code — scrolled to and highlighted, and it stays while you type
  await page.waitFor(() => document.querySelector('#chat-send').textContent === 'Send' && !document.querySelector('#chat-send').disabled);
  await q(() => { const ta = document.querySelector('#chat-input'); ta.value = 'Show me the TTL type'; ta.dispatchEvent(new Event('input')); document.querySelector('#chat-send').click(); });
  await page.waitFor(() => S.sel && S.sel.pane.path === 'src/store/ttl.rs', 10000);
  const shown = await q(() => ({ start: S.sel.start, line: S.sel.line, side: S.sel.side, marked: S.sel.marked.length,
    inView: (() => { const r = S.sel.marked[0].getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })() }));
  check('a chat answer shows the code it explains: scrolled to, lines highlighted', shown.start === 3 && shown.line === 6 && shown.side === 'RIGHT' && shown.marked === 4 && shown.inView, JSON.stringify(shown));
  await page.clickSel('#chat-input');
  check('typing the next question keeps the highlight', await q(() => S.sel && S.sel.pane.path === 'src/store/ttl.rs' && S.sel.marked.every(tr => tr.classList.contains('sel'))),
    JSON.stringify(await q(() => S.sel ? { path: S.sel.pane.path, line: S.sel.line, marked: S.sel.marked.length, on: S.sel.marked.filter(tr => tr.classList.contains('sel')).length, snippet: S.sel.snippet } : null)));

  // ── scratch pad: Draw asks for a card; it links to the code, in its text and its diagram
  await page.waitFor(() => !document.querySelector('#chat-draw').disabled);
  await q(() => { window.confirm = () => true; document.querySelector('#chat-new').click(); });
  await q(() => { const ta = document.querySelector('#chat-input'); ta.value = 'How does a lookup count hits?'; ta.dispatchEvent(new Event('input')); document.querySelector('#chat-draw').click(); });
  await page.waitFor(() => [...document.querySelectorAll('#messages .msg.assistant')].pop()?.textContent.includes('on the scratch pad (#1)'), 10000);
  check('while chatting, the pad stays a click away: a link in the answer, a toast',
    await q(() => S.drawer === 'chat' && !!document.querySelector('#messages a.pad-ref[data-card="1"]') && !!document.querySelector('#toasts a.pad-ref') && document.querySelector('#pad-count').textContent === '1'));
  check('the question asked for a drawing', await q(() => [...document.querySelectorAll('#messages .msg.user')].pop().textContent.includes('(Draw it on the scratch pad.)')));
  await q(() => document.querySelector('#messages a.pad-ref').click());
  await page.waitFor(() => S.drawer === 'pad' && document.querySelectorAll('#pad-body .pad-card svg .pad-link').length >= 2, 15000);
  const card = await q(() => {
    const c = document.querySelector('#pad-body .pad-card');
    return { title: c.querySelector('.pad-title').textContent, from: c.querySelector('.pad-from').textContent, textRef: c.querySelector('.pad-doc > p a.code-ref')?.dataset.path,
      nodes: [...c.querySelectorAll('svg .pad-link')].map(n => `${n.dataset.path}:${n.dataset.line}`) };
  });
  check('the card: title, its question, a code link in the text, clickable diagram nodes',
    card.title === 'Cache lookup' && card.from.startsWith('From: How does a lookup count hits?') && card.textRef === 'src/store/cache.rs' &&
    JSON.stringify(card.nodes) === JSON.stringify(['src/store/cache.rs:16', 'src/store/cache.rs:17']), JSON.stringify(card));
  await page.shot('pad');
  await q(() => [...document.querySelectorAll('#pad-body svg .pad-link')].find(n => n.dataset.line === '17').dispatchEvent(new MouseEvent('click', { bubbles: true })));
  await page.waitFor(() => { const s = [...document.querySelectorAll('section.file')].find(x => x.querySelector('.file-head').textContent.includes('cache.rs')); return s && s.querySelector('tr[data-new="17"].flash'); }, 5000);
  check('clicking a diagram node opens its code', true);
  // A follow-up revises the card it is told about, with the pad open.
  await q(() => { const ta = document.querySelector('#chat-input'); ta.value = 'Please redraw it as a sequence'; ta.dispatchEvent(new Event('input')); document.querySelector('#chat-send').click(); });
  await page.waitFor(() => S.pad.cards.length === 1 && S.pad.cards[0].title === 'Lookup sequence', 10000);
  await page.waitFor(() => document.querySelector('#pad-body .pad-title')?.textContent === 'Lookup sequence' && document.querySelector('#pad-body svg'), 10000);
  check('a revision replaces the card', true);
  await q(() => document.querySelector('#pad-wide').click());
  check('Wide gives the pad room, and the diff keeps some', await q(() => document.body.classList.contains('pad-wide') && document.querySelector('#pad-drawer').getBoundingClientRect().width > 600 && document.querySelector('#main').getBoundingClientRect().width >= 470),
    String(await q(() => document.querySelector('#pad-drawer').getBoundingClientRect().width)));
  await q(() => document.querySelector('#pad-body .pad-card .icon-btn').click());
  await page.waitFor(() => !document.querySelector('#pad-body .pad-card') && document.querySelector('#pad-count').hidden, 5000);
  check('a card can be deleted', true);
  if (fails) throw new Error(fails + ' check(s) failed');
};
