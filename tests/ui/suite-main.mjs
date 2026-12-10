import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
let fails = 0;
const check = (name, ok, extra = '') => { if (!ok) fails++; console.log(ok ? 'ok  ' : 'FAIL', name, ok ? '' : extra); };
export default async page => {
  const q = (fn, ...a) => page.eval(fn, ...a);
  await page.waitFor(() => document.querySelectorAll('section.file table.code-table').length >= 3);
  await page.waitFor(() => document.querySelector('.card.remote'));
  await q(() => { window.confirm = () => true; });

  // ── load state
  const st = await q(() => ({
    files: document.querySelectorAll('section.file').length,
    viewed: document.querySelector('#viewed-count').textContent,
    remote: document.querySelector('#remote-count').textContent,
    remoteHidden: document.querySelector('#remote-toggle').hidden,
    cards: document.querySelectorAll('.card.remote').length,
  }));
  check('8 files', st.files === 8, JSON.stringify(st));
  check('viewed counter', st.viewed === '0/8 viewed', st.viewed);
  check('PR comments pill', st.remote === 'PR comments · 3' && !st.remoteHidden, JSON.stringify(st));
  check('Focus mode is only for local reviews', await q(() => document.querySelector('#btn-focus').hidden));

  // ── intraline marks in handler.py
  const marks = await q(() => [...[...document.querySelectorAll('section.file')].find(s => s.querySelector('.file-head').textContent.includes('handler.py'))
    .querySelectorAll('mark.intra')].map(m => `${m.closest('tr').className.replace('ln-row ', '')}:${m.textContent}`));
  check('word-level marks', marks.includes('del:400') && marks.includes('add:422') && marks.includes('add:"hint"') && !marks.some(m => m.includes('return')), JSON.stringify(marks));

  // ── PR comment threads placement
  const remote = await q(() => [...document.querySelectorAll('.card.remote')].filter(c => c.offsetParent).map(c => ({
    file: c.closest('section.file').querySelector('.file-head .path').textContent,
    comments: c.querySelectorAll('.remote-comment').length,
    inNotes: !!c.closest('.file-notes'), outdated: c.classList.contains('outdated'),
    prevRow: c.closest('tr') ? [c.closest('tr').previousElementSibling.dataset.old, c.closest('tr').previousElementSibling.dataset.new] : null,
    hasRef: !!c.querySelector('a.code-ref'),
  })));
  const cache = remote.find(r => r.file.includes('cache.rs'));
  check('thread with reply on cache.rs:16 RIGHT', cache && cache.comments === 2 && cache.prevRow[1] === '16' && cache.hasRef, JSON.stringify(cache));
  const handler = remote.find(r => r.file.includes('handler.py'));
  check('LEFT thread on handler.py old line 7', handler && handler.prevRow[0] === '7' && handler.prevRow[1] == null, JSON.stringify(handler));
  const ttl = remote.find(r => r.file.includes('ttl.rs'));
  check('outdated thread in notes', ttl && ttl.inNotes && ttl.outdated, JSON.stringify(ttl));
  await page.shot('top');

  // ── Markdown renders by default: GFM, Mermaid, repository images, sanitized; Diff switches
  await page.waitFor(() => document.querySelector('section.file .md-doc .md-block'));
  const mdState = await q(() => {
    const s = document.querySelector('section.file');
    const d = s.querySelector('.md-doc');
    const text = el => el.textContent.replace(/^Comment/, '').trim();
    return {
      path: s.querySelector('.file-head .path').textContent, view: s.querySelector('.md-toggle .btn.on').textContent, table: !!s.querySelector('.file-body table.code-table'),
      h2: [...d.querySelectorAll('h2')].map(text), cells: [...d.querySelectorAll('td')].map(text),
      changed: [...d.querySelectorAll('.md-changed')].map(text), removed: [...d.querySelectorAll('.md-removed')].map(text),
      link: d.querySelector('a.code-ref') && d.querySelector('a.code-ref').dataset.path,
      anchor: d.querySelector('a[data-anchor]') && d.querySelector('a[data-anchor]').dataset.anchor,
      img: d.querySelector('img') && d.querySelector('img').getAttribute('src'),
      unsafe: d.querySelectorAll('script, [onerror]').length, xss: window.__xss ?? null,
    };
  });
  check('Markdown file rendered by default', mdState.path.includes('guide.md') && mdState.view === 'Rendered' && !mdState.table, JSON.stringify(mdState));
  check('GFM heading and table', mdState.h2.includes('TTL') && mdState.cells.includes('60 s'), JSON.stringify(mdState));
  check('added blocks marked, removed text shown', mdState.changed.some(t => t.startsWith('A demo service. See')) && mdState.removed.some(t => t.includes('The cache never expires entries.')), JSON.stringify(mdState));
  check('repository links and anchors', mdState.link === 'src/api/handler.py' && mdState.anchor === 'ttl', JSON.stringify(mdState));
  check('raw HTML sanitized', mdState.unsafe === 0 && mdState.xss === null, JSON.stringify(mdState));
  check('images come from the checkout', mdState.img === '/api/image?path=docs%2Flogo.svg', mdState.img);
  await page.waitFor(() => { const i = document.querySelector('.md-doc img'); return i && i.complete && i.naturalWidth === 40; }, 8000);
  await page.waitFor(() => document.querySelector('.mermaid-box svg') || document.querySelector('.mermaid-error'), 20000);
  check('Mermaid diagram drawn', await q(() => !!document.querySelector('.mermaid-box svg') && [...document.querySelectorAll('.mermaid-box svg text, .mermaid-box svg .nodeLabel')].some(t => t.textContent.includes('fresh?'))),
    await q(() => (document.querySelector('.mermaid-box') || {}).textContent));
  await page.shot('markdown');
  await q(() => document.querySelector('.md-changed .md-comment').click());
  await page.waitFor(() => document.querySelector('section.file .file-body table tr.sel'));
  check('a block\'s Comment selects its lines in the diff', await q(() => {
    const s = document.querySelector('section.file');
    return s.querySelector('.md-toggle .btn.on').textContent === 'Diff' && [...s.querySelectorAll('tr.sel')].map(t => t.dataset.new).join() === '3' && !!document.querySelector('.popover:not([hidden])');
  }), await q(() => [...document.querySelectorAll('tr.sel')].map(t => t.dataset.new).join()));
  await page.key('Escape', { vk: 27 });
  await q(() => [...document.querySelectorAll('section.file .md-toggle .btn')].find(b => b.textContent === 'Rendered').click());
  await page.waitFor(() => document.querySelector('section.file .md-doc'));
  await q(() => [...document.querySelectorAll('section.file .md-toggle .btn')].find(b => b.textContent === 'Diff').click());
  check('Diff shows the line diff', await q(() => !!document.querySelector('section.file .file-body table.code-table') && !document.querySelector('section.file .md-doc')));

  // ── viewed via checkbox
  await page.clickSel('section.file .viewed-toggle input');
  let v = await q(() => ({ collapsed: document.querySelector('section.file').classList.contains('collapsed'), count: document.querySelector('#viewed-count').textContent, nav: document.querySelectorAll('#file-list li.viewed').length, bodyShown: !!document.querySelector('section.file .file-body').offsetParent }));
  check('viewed collapses + counts', v.collapsed && v.count === '1/8 viewed' && v.nav === 1 && !v.bodyShown, JSON.stringify(v));

  // ── keyboard: j/k, v, x, n/p, ?, /
  const cur = () => q(() => document.querySelector('#file-list li.active .file-item').title);
  const first = await cur();
  await page.key('j');
  const second = await cur();
  check('j moves to next file', first === 'docs/guide.md' && second === 'src/api/handler.py', `${first} → ${second}`);
  await page.key('k');
  check('k moves back', (await cur()) === 'docs/guide.md', await cur());
  await page.key('j'); await page.key('v');
  v = await q(() => document.querySelector('#viewed-count').textContent);
  check('v marks current viewed', v === '2/8 viewed', v);
  await page.key('v');
  v = await q(() => [document.querySelector('#viewed-count').textContent, document.querySelectorAll('section.file.collapsed').length]);
  check('v again unmarks + expands', v[0] === '1/8 viewed' && v[1] === 1, JSON.stringify(v));
  await page.key('x');
  check('x collapses', (await q(() => document.querySelectorAll('section.file.collapsed').length)) === 2);
  await page.key('x');
  check('x expands', (await q(() => document.querySelectorAll('section.file.collapsed').length)) === 1);
  await page.key('n');
  let ch = await q(() => { const t = document.querySelector('tr.flash'); return t ? [t.closest('section.file').querySelector('.file-head .path').textContent, t.dataset.old || null, t.dataset.new || null] : null; });
  check('n lands on first change of handler.py', ch && ch[0].includes('handler.py') && ch[1] === '7', JSON.stringify(ch));
  await page.key('n');
  ch = await q(() => { const all = [...document.querySelectorAll('tr.flash')]; const t = all[all.length - 1]; return [t.dataset.new]; });
  await page.key('n'); await page.key('p');
  const ch2 = await q(() => window.getComputedStyle(document.body).display);
  check('n/p do not throw', !!ch2);
  await page.key('?', { code: 'Slash' });
  check('? opens help', await q(() => !!document.querySelector('.modal .help-table')));
  await page.shot('help');
  await page.key('Escape', { vk: 27 });
  check('Esc closes help', await q(() => !document.querySelector('.modal')));
  await page.key('/', { code: 'Slash' });
  check('/ focuses filter', await q(() => document.activeElement.id === 'file-filter'));
  await q(() => { const f = document.querySelector('#file-filter'); f.value = 'store rs'; f.dispatchEvent(new Event('input')); });
  let tree = await q(() => [...document.querySelectorAll('#file-list .file-item')].map(b => b.title));
  check('filter narrows tree', JSON.stringify(tree) === JSON.stringify(['src/store/cache.rs', 'src/store/ttl.rs']), JSON.stringify(tree));
  await page.key('Enter', { vk: 13 });
  await page.sleep(200);
  check('Enter jumps to first match', (await cur()) === 'src/store/cache.rs', await cur());
  await q(() => { const f = document.querySelector('#file-filter'); f.focus(); f.value = 'zzz'; f.dispatchEvent(new Event('input')); });
  check('no match message', await q(() => document.querySelector('#file-list').textContent.includes('No files match')));
  await page.key('Escape', { vk: 27 });
  tree = await q(() => document.querySelectorAll('#file-list .file-item').length);
  check('Esc clears filter', tree === 8 && await q(() => document.querySelector('#file-filter').value === ''), String(tree));

  // ── comment: click line number → Comment → save
  await q(() => { const sec = [...document.querySelectorAll('section.file')].find(s => s.querySelector('.file-head').textContent.includes('cache.rs')); sec.querySelector('tr[data-new="17"] td.ln').scrollIntoView({ block: 'center' }); });
  const pt = await q(() => { const sec = [...document.querySelectorAll('section.file')].find(s => s.querySelector('.file-head').textContent.includes('cache.rs')); const b = sec.querySelector('tr[data-new="17"]').cells[1].getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; });
  await page.click(pt.x, pt.y);
  check('popover shown', await q(() => { const p = document.querySelector('.popover'); return p && !p.hidden; }));
  await q(() => document.querySelector('.popover .btn.primary').click());
  await page.waitFor(() => document.querySelector('.composer textarea'));
  await q(() => { const ta = document.querySelector('.composer textarea'); ta.value = 'Counting hits on every read makes `get` take `&mut self`.'; ta.dispatchEvent(new Event('input')); });
  await q(() => document.querySelector('.composer .btn.primary').click());
  await page.waitFor(() => document.querySelector('.card.draft'));
  check('draft saved + badge', await q(() => document.querySelector('#draft-count').textContent === '1'));

  // ── chat: Ask from popover, answer, then slow + Stop
  await page.click(pt.x, pt.y);
  await q(() => [...document.querySelectorAll('.popover .btn')].find(b => b.textContent === 'Ask').click());
  await q(() => { const ta = document.querySelector('#chat-input'); ta.value = 'What does this do?'; ta.dispatchEvent(new Event('input')); document.querySelector('#chat-send').click(); });
  await page.waitFor(() => document.querySelector('#chat-send').textContent === 'Stop', 3000);
  check('send becomes Stop while running', true);
  await page.waitFor(() => document.querySelector('.msg.assistant'), 8000);
  check('answer rendered with code refs', await q(() => document.querySelectorAll('.msg.assistant a.code-ref').length === 2 && document.querySelector('#chat-send').textContent === 'Send'));
  await q(() => { const ta = document.querySelector('#chat-input'); ta.value = 'slow please'; ta.dispatchEvent(new Event('input')); document.querySelector('#chat-send').click(); });
  await page.waitFor(() => document.querySelector('#chat-send').textContent === 'Stop', 3000);
  await page.sleep(500);
  await q(() => document.querySelector('#chat-send').click());
  await page.waitFor(() => document.querySelector('.msg.note'), 5000);
  check('Stop cancels the turn', await q(() => document.querySelector('.msg.note').textContent.includes('Stopped') && document.querySelector('#chat-send').textContent === 'Send' && !document.querySelector('.msg.error')));
  await page.shot('chat');

  // ── hidden context: long.txt has gaps of 1 (top), 38 (middle) and 7 (bottom) lines
  await q(() => document.querySelector('#chat-drawer [data-close]').click());
  await q(() => document.querySelector('#file-list .file-item[title="src/long.txt"]').click());
  await page.waitFor(() => window.longSec || (window.longSec = [...document.querySelectorAll('section.file')].find(s => s.querySelector('.file-head').textContent.includes('long.txt') && s.querySelector('tr.hunk'))));
  const gaps = () => q(() => [...window.longSec.querySelectorAll('tr.hunk')].map(tr => `${tr.dataset.kind}:${tr.dataset.from}-${tr.dataset.to}:${[...tr.querySelectorAll('.gap-btn')].map(b => b.dataset.expand).join('')}`));
  const nums = () => q(() => [...window.longSec.querySelectorAll('tr.ln-row')].filter(r => r.dataset.new).map(r => +r.dataset.new));
  const rising = list => list.every((n, i) => i === 0 || n === list[i - 1] + 1);
  check('gap rows', JSON.stringify(await gaps()) === JSON.stringify(['first:1-1:all', 'mid:9-46:downup', 'tail:54-60:all']), JSON.stringify(await gaps()));
  await q(() => window.longSec.querySelector('tr.hunk[data-kind="mid"] [data-expand="up"]').click());
  await page.waitFor(() => window.longSec.querySelector('tr[data-new="27"]'));
  check('↑ reveals 20 lines above the hunk', JSON.stringify(await gaps()) === JSON.stringify(['first:1-1:all', 'mid:9-26:all', 'tail:54-60:all']), JSON.stringify(await gaps()));
  let ctx = await q(() => { const r = window.longSec.querySelector('tr[data-new="27"]'); return [r.dataset.old, r.cells[3].textContent, r.previousElementSibling.classList.contains('hunk')]; });
  check('revealed line is right and sits below the header', ctx[0] === '27' && ctx[1] === 'line 27 of the long file' && ctx[2], JSON.stringify(ctx));
  await q(() => window.longSec.querySelector('tr.hunk[data-kind="mid"] .link-btn').click());
  await page.waitFor(() => window.longSec.querySelector('tr[data-new="9"]'));
  await q(() => window.longSec.querySelector('tr.hunk[data-kind="tail"] [data-expand="all"]').click());
  await page.waitFor(() => window.longSec.querySelector('tr[data-new="60"]'));
  await q(() => window.longSec.querySelector('tr.hunk[data-kind="first"] [data-expand="all"]').click());
  await page.waitFor(() => window.longSec.querySelector('tr[data-new="1"]'));
  const all = await nums();
  check('whole file revealed in order', all.length === 60 && all[0] === 1 && rising(all) && (await gaps()).length === 0, `${all.length} ${JSON.stringify(await gaps())}`);
  // cache.rs: old and new numbers differ by 2 between its hunks; ↓ grows from the hunk above
  await q(() => document.querySelector('#file-list .file-item[title="src/store/cache.rs"]').click());
  await q(() => { window.cacheSec = [...document.querySelectorAll('section.file')].find(s => s.querySelector('.file-head').textContent.includes('cache.rs')); window.cacheSec.querySelector('tr.hunk[data-kind="mid"] [data-expand="all"]').click(); });
  await page.waitFor(() => window.cacheSec.querySelector('tr[data-new="38"]'));
  ctx = await q(() => { const r = window.cacheSec.querySelector('tr[data-new="38"]'); return [r.dataset.old, r.cells[3].textContent.trim(), !!window.cacheSec.querySelector('tr.fold-bar')]; });
  check('old numbers follow the offset', ctx[0] === '36' && ctx[1] === 'let mut c = Cache::new(2);' && ctx[2], JSON.stringify(ctx));
  await page.shot('expanded');

  // ── reply in a PR thread: the box survives re-renders, the reply shows up in the thread
  await q(() => [...window.cacheSec.querySelectorAll('.card.remote .link-btn')].find(b => b.textContent === 'Reply').click());
  await page.waitFor(() => window.cacheSec.querySelector('.reply-box textarea'));
  await q(() => { const ta = window.cacheSec.querySelector('.reply-box textarea'); ta.value = 'AtomicU64 sounds right.'; ta.dispatchEvent(new Event('input')); });
  await q(() => document.querySelector('#show-remote').click());
  await q(() => document.querySelector('#show-remote').click());
  check('reply text survives re-render', await q(() => window.cacheSec.querySelector('.reply-box textarea').value === 'AtomicU64 sounds right.'));
  await q(() => window.cacheSec.querySelector('.reply-box .btn.primary').click());
  await page.waitFor(() => window.cacheSec.querySelectorAll('.card.remote .remote-comment').length === 3, 5000);
  check('reply posted and listed', await q(() => !window.cacheSec.querySelector('.reply-box') && window.cacheSec.querySelectorAll('.card.remote .remote-comment')[2].textContent.includes('AtomicU64 sounds right.')));

  // ── imported LLM findings: pasted Markdown lands on the cited lines
  await q(() => document.activeElement.blur());
  await page.key('f');
  await page.waitFor(() => document.querySelector('.findings-paste'));
  await q(() => {
    const ta = document.querySelector('.findings-paste');
    ta.value = '# Review\n## [major] Hit counter is not thread-safe (src/store/cache.rs:17)\n`hits` is a plain u64.\n\n' +
      '## Nits\n- `handler.py:7` — Prefer a constant for 422.\n- src/long.txt:30 — Odd wording.\n- nowhere.rs:3 — Ghost.\n\n' +
      '## Summary\nLooks fine overall, see src/store/ttl.rs:1.\n';
    ta.dispatchEvent(new Event('input'));
    [...document.querySelectorAll('#findings-body .btn')].find(b => b.textContent === 'Import pasted').click();
  });
  await page.waitFor(() => document.querySelectorAll('section.file .card.finding').length === 3);
  const fnd = await q(() => ({
    notice: document.querySelector('.findings-notice').textContent,
    rows: document.querySelectorAll('#findings-body .finding-row').length,
    ghost: [...document.querySelectorAll('#findings-body .finding-row')].some(r => r.textContent.includes('nowhere.rs') && r.querySelector('.warn-line')),
    cacheRow: (() => { const c = window.cacheSec.querySelector('.card.finding'); return c && [c.closest('tr').previousElementSibling.dataset.new, c.querySelector('.sev').textContent, c.querySelector('.card-title').textContent]; })(),
    badge: document.querySelector('#findings-badge').textContent,
    nav: document.querySelector('#file-list .file-item[title="src/store/cache.rs"] .nav-findings').textContent,
  }));
  check('findings import notice', fnd.notice.includes('4 findings') && fnd.notice.includes('Summary'), fnd.notice);
  check('findings listed, unplaced one flagged', fnd.rows === 4 && fnd.ghost, JSON.stringify(fnd));
  check('finding card on its line', JSON.stringify(fnd.cacheRow) === JSON.stringify(['17', 'major', 'Hit counter is not thread-safe']), JSON.stringify(fnd.cacheRow));
  check('finding counts', fnd.badge === '4' && fnd.nav === '⚑1', JSON.stringify(fnd));
  await page.shot('findings');
  await q(() => [...window.cacheSec.querySelectorAll('.card.finding .link-btn')].find(b => b.textContent === 'Draft').click());
  await page.waitFor(() => window.cacheSec.querySelector('.composer textarea'));
  check('draft prefilled from the finding', await q(() => window.cacheSec.querySelector('.composer textarea').value.startsWith('**Hit counter is not thread-safe**') && window.cacheSec.querySelector('.composer select').value === 'major'));
  await q(() => window.cacheSec.querySelector('.composer .btn.primary').click());
  await page.waitFor(() => !window.cacheSec.querySelector('.card.finding') && document.querySelector('#draft-count').textContent === '2');
  check('drafted finding leaves the code', await q(() => document.querySelectorAll('section.file .card.finding').length === 2 && document.querySelector('#findings-badge').textContent === '3'));
  await q(() => [...document.querySelectorAll('section.file .card.finding .link-btn')].find(b => b.textContent === 'Dismiss').click());
  await page.waitFor(() => document.querySelectorAll('section.file .card.finding').length === 1);
  check('dismissed finding leaves the code', true);
  await q(() => document.querySelector('#findings-drawer [data-close]').click());

  // ── flows: generate, walk through diff and viewer steps, leave
  await q(() => [...document.querySelectorAll('#flows-card .btn')].find(b => b.textContent === 'Map flows').click());
  await page.waitFor(() => document.querySelector('#flows-card .flow'), 8000);
  const flow = await q(() => ({ name: document.querySelector('.flow-name').textContent, meta: document.querySelector('.flow-head .dim').textContent, dots: document.querySelectorAll('.flow-steps .changed-dot').length }));
  check('flow listed with changed steps', flow.name === 'Handle a key request' && flow.meta === '5 steps · 2 on changed lines' && flow.dots === 2, JSON.stringify(flow));
  await q(() => [...document.querySelectorAll('#flows-card .btn')].find(b => b.textContent.includes('Walk')).click());
  const walkAt = () => q(() => ({
    bar: document.querySelector('#walk-bar').hidden ? null : document.querySelector('.walk-count').textContent,
    hl: [...document.querySelectorAll('tr.walk-hl')].map(tr => `${tr.closest('section.file') ? 'diff' : 'viewer'}:${tr.dataset.new}`),
    note: !!document.querySelector('tr.walk-note .walk-note-box'),
    warn: document.querySelector('#walk-bar .warn-text') ? document.querySelector('#walk-bar .warn-text').textContent : null,
  }));
  await page.waitFor(() => document.querySelector('tr.walk-hl'));
  let w = await walkAt();
  check('walk step 1 in the diff', w.bar === '1/5' && JSON.stringify(w.hl) === '["diff:4","diff:5"]' && w.note, JSON.stringify(w));
  await page.key(']', { code: 'BracketRight', vk: 221 });
  await page.waitFor(() => document.querySelector('.walk-count').textContent === '2/5' && document.querySelector('tr.walk-hl[data-new="7"]'));
  await page.key(']', { code: 'BracketRight', vk: 221 });
  await page.waitFor(() => document.querySelector('.walk-count').textContent === '3/5' && document.querySelector('tr.walk-hl'));
  w = await walkAt();
  check('walk step 3 in cache.rs', JSON.stringify(w.hl) === '["diff:16","diff:17","diff:18"]' && !!(await q(() => document.querySelector('tr.walk-note .walk-change'))), JSON.stringify(w));
  await page.key(']', { code: 'BracketRight', vk: 221 });
  await page.waitFor(() => document.querySelector('.walk-count').textContent === '4/5' && !document.querySelector('#viewer').hidden && document.querySelector('#viewer tr.walk-hl'));
  w = await walkAt();
  check('lines outside the diff walk in the viewer', JSON.stringify(w.hl) === '["viewer:1","viewer:2","viewer:3"]', JSON.stringify(w));
  await page.shot('walk');
  await page.key(']', { code: 'BracketRight', vk: 221 });
  await page.waitFor(() => document.querySelector('.walk-count').textContent === '5/5');
  w = await walkAt();
  check('unverified step says why', w.warn && w.warn.includes('does not exist') && !w.hl.length, JSON.stringify(w));
  await page.key('Escape', { vk: 27 });
  check('Esc leaves the walk, keeps the viewer', await q(() => document.querySelector('#walk-bar').hidden && !document.querySelector('tr.walk-hl') && !document.querySelector('#viewer').hidden));

  // ── viewer navigation: pattern outline, symbol popup without a server, history
  await q(() => document.querySelector('#viewer .outline-btn').click());
  await page.waitFor(() => document.querySelector('.outline-pop .outline-item'));
  const ol = await q(() => ({ names: [...document.querySelectorAll('.outline-pop .outline-name')].map(e => e.textContent), foot: document.querySelector('.outline-foot').textContent, chip: document.querySelector('#viewer .lsp-chip').textContent }));
  check('pattern outline', JSON.stringify(ol.names) === '["clamp","sum"]' && ol.foot === '2 symbols · name patterns' && ol.chip === 'text search', JSON.stringify(ol));
  await q(() => [...document.querySelectorAll('.outline-pop .outline-item')][1].click());
  check('outline jump is recorded', await q(() => !document.querySelector('#viewer .nav-btn[aria-label="Back"]').disabled));
  const sym = await q(() => { const td = document.querySelector('#viewer tr[data-new="5"] td.code'); const n = [...td.querySelectorAll('*'), td].flatMap(e => [...e.childNodes]).find(x => x.nodeType === 3 && x.textContent.includes('sum')); const r = document.createRange(); r.setStart(n, n.textContent.indexOf('sum') + 1); r.setEnd(n, n.textContent.indexOf('sum') + 2); const b = r.getBoundingClientRect(); return { x: b.x + 1, y: b.y + b.height / 2 }; });
  await page.click(sym.x, sym.y, { modifiers: 1 });
  await page.waitFor(() => document.querySelector('.sym-popup .loc-file')).catch(async e => { console.log('DEBUG', JSON.stringify(sym), await q(() => (document.querySelector('.sym-popup') || {}).outerHTML || 'no popup')); throw e; });
  check('Alt-click: grouped text matches', await q(() => document.querySelector('.sym-popup .sym-section').textContent.startsWith('Text matches') && document.querySelector('.sym-popup .loc-file').textContent.includes('src/math.js')));
  await page.key('Escape', { vk: 27 });
  await page.key('ArrowLeft', { modifiers: 1, vk: 37 });
  await page.sleep(200);
  check('Alt+← steps back, forward becomes possible', await q(() => !document.querySelector('#viewer').hidden && !document.querySelector('#viewer .nav-btn[aria-label="Forward"]').disabled));
  await page.key('ArrowLeft', { modifiers: 1, vk: 37 });
  await page.sleep(200);
  check('Alt+← again returns to the diff where the walk started', await q(() => document.querySelector('#viewer').hidden));
  await page.key('Escape', { vk: 27 });

  // ── engine dialog: switch model and effort for the next turns; sign in to an engine
  const requests = () => readFileSync(join(dirname(process.env.FAKE_GH_OUT), 'requests.log'), 'utf8').trim().split('\n');
  check('model fake, no effort by default', requests().every(r => r === 'fake -'), requests().join(','));
  const box = '.engine-box';
  const openDialog = async () => {
    await q(() => document.querySelector('#engine-chip').click());
    await page.waitFor(() => document.querySelector('.engine-row[data-kind="openai"] .engine-note.ok') && [...document.querySelectorAll('.engine-box select option')].some(o => o.value === 'fake-2'));
  };
  await openDialog();
  check('the engine in use is selected', await q(() => document.querySelector('.engine-row.on').dataset.kind === 'openai' && !!document.querySelector('.engine-row.on .engine-inuse')));
  check('the server is shown', await q(sel => document.querySelector(`${sel} input[aria-label="OpenAI-compatible server URL"]`).value.endsWith('/v1'), box));
  const levels = await q(() => [...document.querySelectorAll('.engine-box .effort-item')].map(b => b.textContent));
  check('openai effort levels offered', JSON.stringify(levels) === '["default","none","minimal","low","medium","high"]', JSON.stringify(levels));

  check('codex needs signing in', await q(() => document.querySelector('.engine-row[data-kind="codex"] .engine-note.warn').textContent === 'not signed in'));
  await q(() => [...document.querySelectorAll('.engine-row[data-kind="codex"] .btn')].find(b => b.textContent === 'Sign in').click());
  await page.waitFor(() => document.querySelector('.engine-login .engine-link'));
  check('sign-in shows the link to open', await q(() => document.querySelector('.engine-login .engine-link').href === 'https://auth.example.com/oauth/authorize?client=fake'));
  await q(() => { const i = document.querySelector('.engine-login input'); i.value = 'ok-code'; i.dispatchEvent(new Event('input')); [...document.querySelectorAll('.engine-login .btn')].find(b => b.textContent === 'Send code').click(); });
  await page.waitFor(() => document.querySelector('.engine-login-status.ok') && document.querySelector('.engine-row[data-kind="codex"] .engine-note.ok'), 8000);
  check('the pasted code completes the sign-in', await q(() => document.querySelector('.engine-row[data-kind="codex"] .engine-note').textContent === 'Logged in using ChatGPT'));

  await q(() => document.querySelector('.engine-row[data-kind="openai"]').click());
  await q(() => { const s = document.querySelector('.engine-box select'); s.value = 'fake-2'; s.dispatchEvent(new Event('change')); });
  await q(() => [...document.querySelectorAll('.engine-box .effort-item')].find(b => b.textContent === 'high').click());
  await page.shot('engine');
  await q(() => [...document.querySelectorAll('.engine-box .btn')].find(b => b.textContent === 'Apply').click());
  await page.waitFor(() => !document.querySelector('.engine-box') && document.querySelector('#engine-chip').textContent === 'openai · fake-2 · effort high');
  const config = () => readFileSync(join(process.env.XDG_CONFIG_HOME, 'review-master', 'config.toml'), 'utf8');
  check('applied choice saved to the global config', /^engine = "openai"$/m.test(config()) && /^model = "fake-2"$/m.test(config()) && /^effort = "high"$/m.test(config()), config());
  const sent = requests().length;
  await q(() => document.querySelector('#flows-card .icon-btn[aria-label="Regenerate flows"]').click());
  for (let t = 0; t < 80 && requests().length === sent; t++) await page.sleep(100);
  await page.waitFor(() => !document.querySelector('#flows-card .summary-status') && document.querySelector('#flows-card .flow'), 8000);
  check('the next turn uses the new model and effort', requests().length > sent && requests().slice(sent).every(r => r === 'fake-2 high'), requests().slice(sent).join(','));

  await openDialog();
  await q(() => { const i = document.querySelector('.effort-custom'); i.value = 'two words'; i.dispatchEvent(new Event('input')); });
  await q(() => [...document.querySelectorAll('.engine-box .btn')].find(b => b.textContent === 'Apply').click());
  await page.waitFor(() => document.querySelector('.engine-error').textContent);
  check('a bad level is refused, the dialog stays, nothing saved', await q(() => !!document.querySelector('.engine-box') && document.querySelector('#engine-chip').textContent.endsWith('effort high')) && /^effort = "high"$/m.test(config()));
  await q(() => { const s = document.querySelector('.engine-box select'); s.value = 'fake'; s.dispatchEvent(new Event('change')); });
  await q(() => [...document.querySelectorAll('.engine-box .effort-item')].find(b => b.textContent === 'default').click());
  await q(() => [...document.querySelectorAll('.engine-box .btn')].find(b => b.textContent === 'Apply').click());
  await page.waitFor(() => document.querySelector('#engine-chip').textContent === 'openai · fake');
  check('back to model fake and the engine default effort, saved', /^model = "fake"$/m.test(config()) && !/^effort/m.test(config()), config());

  // ── voice: push-to-talk dictation into a text box, through a Whisper-style endpoint
  const voiceLog = () => {
    try { return readFileSync(join(dirname(process.env.FAKE_GH_OUT), 'voice.log'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; }
  };
  const holdCtrlSpace = async ms => {
    const key = { key: ' ', code: 'Space', modifiers: 2, windowsVirtualKeyCode: 32 };
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key });
    await page.sleep(ms);
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
  };
  await q(() => document.activeElement.blur());
  await page.key('c');
  await page.waitFor(() => document.querySelector('#chat-input'));
  await q(() => { const ta = document.querySelector('#chat-input'); ta.value = 'Please explain'; ta.focus(); ta.setSelectionRange(14, 14); });
  await holdCtrlSpace(300);
  await page.waitFor(() => [...document.querySelectorAll('.toast')].some(t => t.textContent.includes('Dictation is off')));
  check('with dictation off, push-to-talk says where to turn it on', await q(() => document.querySelector('#voice-chip').textContent === 'voice off'));
  const whisperUrl = await q(() => fetch('/api/engines').then(r => r.json()).then(e => e.openai.base_url));
  await q(() => document.querySelector('#voice-chip').click());
  await page.waitFor(() => document.querySelector('.voice-box'));
  await q(u => {
    document.querySelector('input[name="voice-provider"][value="whisper"]').click();
    document.querySelector('.voice-box input[aria-label="Whisper server URL"]').value = u;
  }, whisperUrl);
  await page.shot('voice');
  await q(() => [...document.querySelectorAll('.voice-box .btn')].find(b => b.textContent === 'Save & test').click());
  await page.waitFor(() => (document.querySelector('.voice-result') || {}).textContent?.startsWith('Works') || (document.querySelector('.voice-box .engine-error') || {}).textContent, 8000);
  check('Save & test reaches the Whisper server with a WAV', voiceLog().length === 1 && voiceLog()[0].wav && voiceLog()[0].rate === 16000, JSON.stringify(voiceLog()) + await q(() => document.querySelector('.voice-box').textContent));
  await q(() => document.querySelector('.voice-box .icon-btn[aria-label="Close"]').click());
  check('the voice chip names the provider; the choice is saved', await q(() => document.querySelector('#voice-chip').textContent === 'voice · Whisper') && /\[voice\]\nprovider = "whisper"/.test(config()), config());
  await q(() => { const ta = document.querySelector('#chat-input'); ta.focus(); ta.setSelectionRange(14, 14); });
  await holdCtrlSpace(1500);
  await page.waitFor(() => document.querySelector('#chat-input').value === 'Please explain dictated words', 10000).catch(() => {});
  const dictated = voiceLog().pop() || {};
  check('push-to-talk: 16 kHz WAV out, text before the cursor as the prompt, words in at the cursor',
    await q(() => document.querySelector('#chat-input').value) === 'Please explain dictated words' &&
    dictated.wav && dictated.rate === 16000 && dictated.bytes > 32000 && (dictated.prompt || '').startsWith('Please explain') && dictated.model === 'whisper-1',
    JSON.stringify(dictated) + ' / ' + await q(() => document.querySelector('#chat-input').value));
  await q(() => { document.querySelector('#chat-input').value = ''; });
  await page.key('Escape', { vk: 27 });

  // ── review drawer: body persists across reload
  await q(() => document.activeElement.blur());
  await page.key('r');
  await page.waitFor(() => document.querySelector('.review-summary'));
  await q(() => { const ta = document.querySelector('.review-summary'); ta.value = 'Looks good overall.'; ta.dispatchEvent(new Event('input')); });
  check('unviewed hint', await q(() => document.querySelector('.review-actions .hint').textContent === '7 files not marked viewed'), await q(() => document.querySelector('.review-actions').textContent));
  await page.shot('review');

  await page.goto(page.url);
  await page.waitFor(() => document.querySelectorAll('section.file').length === 8 && document.querySelector('.card.draft'));
  await q(() => { window.confirm = () => true; });
  const re = await q(() => ({ viewed: document.querySelector('#viewed-count').textContent, collapsed: document.querySelectorAll('section.file.collapsed').length, cur: document.querySelector('#file-list li.active .file-item').title }));
  check('reload keeps viewed + position', re.viewed === '1/8 viewed' && re.collapsed === 1 && re.cur === 'src/store/cache.rs', JSON.stringify(re));
  check('reload keeps the Markdown file on Diff', await q(() => document.querySelector('section.file .md-toggle .btn.on').textContent === 'Diff'));
  await page.key('r');
  await page.waitFor(() => document.querySelector('.review-summary'));
  check('reload keeps review summary', await q(() => document.querySelector('.review-summary').value === 'Looks good overall.'));
  await page.key('c');
  await page.waitFor(() => document.querySelector('.thread-row'));
  check('thread listed after reload', await q(() => document.querySelectorAll('.thread-row').length === 1));

  // ── submit, then the form is still usable
  await page.key('r');
  await q(() => document.querySelector('.review-actions .btn.primary').click());
  await page.waitFor(() => document.querySelector('#banner .banner.ok'), 5000);
  const after = await q(() => ({ disabled: document.querySelector('.review-summary').disabled, btn: document.querySelector('.review-actions .btn.primary').disabled, drafts: document.querySelector('#draft-count').hidden, body: document.querySelector('.review-summary').value }));
  check('after submit: form unlocked, drafts cleared', !after.disabled && !after.btn && after.drafts && after.body === '', JSON.stringify(after));

  // ── resizer
  const before = await q(() => document.querySelector('#sidebar').getBoundingClientRect().width);
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: before, y: 400, button: 'left', clickCount: 1 });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: before + 80, y: 400, button: 'left' });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: before + 80, y: 400, button: 'left', clickCount: 1 });
  const afterW = await q(() => document.querySelector('#sidebar').getBoundingClientRect().width);
  check('sidebar resizes', Math.abs(afterW - (before + 80)) < 3, `${before} → ${afterW}`);
  if (fails) throw new Error(fails + ' check(s) failed');
};
