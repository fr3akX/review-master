'use strict';
// review-master browser UI. Vanilla JS against the /api contract served by the
// local backend; no framework, no build step, no external requests.

// ───────────────────────────── constants & state ─────────────────────────────

const SEVERITIES = ['blocker', 'major', 'minor', 'nit'];
const EVENTS = [
  { value: 'comment', label: 'Comment', hint: 'General feedback without explicit approval.' },
  { value: 'approve', label: 'Approve', hint: 'Approve merging these changes.' },
  { value: 'request_changes', label: 'Request changes', hint: 'Feedback that must be addressed before merging.' },
];
const STATUS_LETTER = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R' };
const MARK = { add: '+', del: '−', ctx: '' };
const HL_LINE_LIMIT = 8000; // files with more lines than this are shown unhighlighted
const POLL_MS = 700;
const MOD = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'; // key shown in hints

// File extension (or hljs alias) → highlight.js language name.
const LANGS = {
  rs: 'rust', py: 'python', pyi: 'python', ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript', go: 'go', java: 'java',
  kt: 'kotlin', kts: 'kotlin', scala: 'scala', sc: 'scala', sbt: 'scala', groovy: 'groovy', gradle: 'gradle',
  c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp', hxx: 'cpp', cs: 'csharp',
  rb: 'ruby', php: 'php', swift: 'swift', m: 'objectivec', mm: 'objectivec', lua: 'lua', pl: 'perl', r: 'r',
  md: 'markdown', markdown: 'markdown', toml: 'ini', ini: 'ini', cfg: 'ini', yaml: 'yaml', yml: 'yaml',
  json: 'json', jsonc: 'json', sh: 'bash', bash: 'bash', zsh: 'bash', sql: 'sql', proto: 'protobuf',
  xml: 'xml', html: 'xml', htm: 'xml', svg: 'xml', vue: 'xml', css: 'css', scss: 'scss', less: 'less',
  graphql: 'graphql', gql: 'graphql', diff: 'diff', patch: 'diff', ps1: 'powershell', mk: 'makefile',
  dockerfile: 'dockerfile', makefile: 'makefile',
};

const S = {
  info: null,
  files: new Map(), // path → FileState
  order: [], // FileState[] in PR order
  drafts: [],
  threads: [],
  current: null, // FileState highlighted in the sidebar
  collapsed: new Set(), // sidebar directory paths that are folded
  sources: new Map(), // path → /api/source response (file viewer cache)
  viewer: null, // { path, fs, pane } while the file viewer is open
  sel: null, // { pane, side, from, start, line, marked, snippet }
  dragging: false,
  pop: null, // { el, label, comment }
  scope: { tests: false, dirs: new Set(), extra: new Set() }, // exclusion controls (see "review scope")
  excluded: new Set(), // changed-file paths excluded from the review (server state)
  allPaths: new Set(), // every changed path, in scope or excluded
  inlineTests: new Set(), // changed Rust files with #[cfg(test)] modules (the tests toggle folds them)
  fileCache: new Map(), // path → FileState, reused across scope changes
  scopeChain: Promise.resolve(), // serializes POST /api/scope
  scopePop: null, // open "N excluded" restore popover
  engineDlg: null, // open engine dialog (engine, model, effort, sign-in)
  voice: { settings: null, rec: null, dlg: null }, // dictation: provider settings, the recording in progress, the open Voice dialog
  live: null, // the live voice conversation: { phase, pc, stream, audio, captions, requests, muted, voice }
  focus: false, // focus mode: follow edits on disk (local reviews)
  edited: new Map(), // path → [[side, line]] the last edit touched (focus mode marks them)
  pad: { cards: [], els: new Map(), wide: false }, // scratch pad: cards, their rendered elements by id, wide drawer
  io: null, // IntersectionObserver that lazily loads diffs
  sym: null, // { el } — open symbol (LSP) popup
  foldOverrides: new Map(), // "path|foldKey" → open: per-fold choices since the last tests-toggle flip (persisted)
  foldCache: new Map(), // path → Promise<ranges> from /api/folds
  summary: { text: null, stale: false, act: null, running: false, error: null, loadFailed: false, collapsed: false, jobId: null }, // PR summary card; stale: written for an earlier state of a local change
  lspWarm: new Set(), // paths whose language server was asked to start
  findings: { list: [], sources: [], show: true, showAll: false, notice: null, paste: '' }, // imported LLM review findings
  flows: { list: null, stale: false, act: null, running: false, error: null, collapsed: false, jobId: null }, // PR flows card
  events: null, // EventSource for live updates (GET /api/events)
  walk: null, // { flow, fi, index, playing, timer, marks, note } while walking a flow
  composers: new Map(), // key → { key, path, akey, el, ta, inViewer }
  exiting: false, // the server was told to stop
  viewed: new Map(), // path → file sig it was marked viewed at (persisted per PR)
  mdDiff: null, // Markdown paths the reviewer switched to the line diff (persisted per PR; rendered is the default)
  filter: '', // sidebar file filter
  remote: { threads: [], show: true, error: null }, // review comments already on the PR
  replies: new Map(), // thread root comment id → { el, ta }: reply boxes being written
  lastChange: null, // row the n/p change navigation last landed on
  help: null, // open shortcuts dialog
  drawer: null, // 'chat' | 'review' | null
  chat: { threadId: null, anchor: null, snippet: null, thread: null, jobs: new Map(), stopId: null }, // jobs: threadId → ChatJob; stopId: job the send button would stop
  review: { body: '', event: 'comment', submitting: false, list: null, saved: null }, // saved: Markdown of the last saved local review
};

// ───────────────────────────── small helpers ─────────────────────────────

const $ = (sel, root = document) => root.querySelector(sel);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = s => String(s).replace(/[&<>"']/g, c => ESC[c]);

// Element factory: h('div', {class, onclick, html, ...attrs}, ...children).
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el[k] = true;
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) {
    if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  }
  return el;
}

function toast(msg, kind = 'info', ms = 6000) {
  if (S.exiting) return; // the server is gone: requests still in flight fail quietly
  const t = h('div', { class: `toast ${kind}`, role: 'status', onclick: () => t.remove() }, msg);
  $('#toasts').append(t);
  setTimeout(() => t.classList.add('out'), ms);
  setTimeout(() => t.remove(), ms + 400);
}

// Every API failure is toasted once here; the thrown error is marked so the
// global unhandledrejection handler does not toast it again.
// quiet: no toast (callers that show the failure themselves, e.g. LSP lookups).
async function api(method, url, body, quiet = false) {
  const init = { method, headers: {} };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(url, init);
  } catch (e) {
    throw failed(`Network error (${method} ${url}): ${e.message}`, quiet);
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) throw failed((data && data.error) || `${method} ${url} failed: HTTP ${res.status}`, quiet);
  return data;
}
function failed(msg, quiet = false) {
  if (!quiet) toast(msg, 'error');
  const e = new Error(msg);
  e.toasted = true;
  return e;
}
const get = url => api('GET', url);
const post = (url, body) => api('POST', url, body);
const qpath = path => encodeURIComponent(path);

// Shared job poller (chat turns, PR summary): streams progress lines, resolves with result.
// quiet: poll failures are not toasted (the caller shows them).
async function pollJob(id, onProgress, quiet = false) {
  let since = 0;
  for (;;) {
    const j = await api('GET', `/api/job/${id}?since=${since}`, undefined, quiet);
    if (j.progress && j.progress.length) onProgress(j.progress);
    since = j.next;
    if (j.done) {
      if (j.error) throw new Error(j.error);
      return j.result || {};
    }
    await sleep(POLL_MS);
  }
}

// localStorage that never throws (private windows, blocked site data).
function loadPref(key, fallback) {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? 'null');
    return v ?? fallback;
  } catch {
    return fallback;
  }
}
function savePref(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage unavailable */
  }
}

function relTime(iso) {
  const t = Date.parse(iso);
  if (!t) return '';
  const mins = Math.max(0, Math.round((Date.now() - t) / 60000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  if (mins < 60 * 24) return `${Math.round(mins / 60)}h ago`;
  if (mins < 60 * 24 * 30) return `${Math.round(mins / 1440)}d ago`;
  return new Date(t).toLocaleDateString();
}

function lineLabel({ side, start, line }) {
  const range = start != null && start !== line ? `L${start}–${line}` : `L${line}`;
  return side === 'LEFT' ? `${range} (old)` : range;
}
const anchorText = a => (a ? `${a.path}:${lineLabel({ side: a.side, start: a.start, line: a.line })}` : 'Whole PR');
const anchorKey = (side, line) => `${side || 'RIGHT'}:${line}`;

function splitPath(path) {
  const i = path.lastIndexOf('/');
  return i < 0 ? ['', path] : [path.slice(0, i + 1), path.slice(i + 1)];
}
function pathLabel(path) {
  const [dir, base] = splitPath(path);
  return h('span', { class: 'path' }, dir && h('span', { class: 'dir' }, dir), h('span', { class: 'base' }, base));
}
const statusBadge = status => h('span', { class: `status st-${status}`, title: status }, STATUS_LETTER[status] || '?');
const counts = f => h('span', { class: 'counts' }, h('span', { class: 'plus' }, `+${f.additions}`), h('span', { class: 'minus' }, `−${f.deletions}`));
const sevPill = sev => h('span', { class: `sev sev-${sev}` }, sev);

function flash(el) {
  el.classList.remove('flash');
  void el.offsetWidth; // restart the animation
  el.classList.add('flash');
}

// Textareas grow with content; CSS field-sizing handles it where supported.
function autosize(ta) {
  if (window.CSS && CSS.supports('field-sizing', 'content')) return;
  const fit = () => {
    ta.style.height = 'auto';
    ta.style.height = `${ta.scrollHeight + 2}px`;
  };
  ta.addEventListener('input', fit);
  requestAnimationFrame(fit);
}

function onCtrlEnter(ta, fn) {
  ta.addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      fn();
    }
  });
}

// ───────────────────────────── syntax highlighting ─────────────────────────────

function hlLang(name) {
  if (!name || !window.hljs) return null;
  const n = LANGS[name.toLowerCase()] || name.toLowerCase();
  return hljs.getLanguage(n) ? n : null;
}

function langForPath(path) {
  const base = splitPath(path)[1].toLowerCase();
  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return hlLang('dockerfile');
  if (base === 'makefile' || base === 'gnumakefile') return hlLang('makefile');
  const dot = base.lastIndexOf('.');
  return dot > 0 ? hlLang(base.slice(dot + 1)) : null;
}

function hlCode(code, lang) {
  if (!lang) return esc(code);
  try {
    return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
  } catch {
    return esc(code);
  }
}

// Highlight a whole text once and split into per-line HTML, closing spans at
// each newline and reopening them on the next line so multi-line tokens stay intact.
function hlLines(lines, lang) {
  if (!lang) return lines.map(esc);
  try {
    const out = splitHighlighted(hljs.highlight(lines.join('\n'), { language: lang, ignoreIllegals: true }).value);
    if (out.length === lines.length) return out;
  } catch {
    /* fall through */
  }
  return lines.map(esc);
}

function splitHighlighted(html) {
  const out = [];
  const open = [];
  let cur = '';
  const re = /(<span[^>]*>)|(<\/span>)|(\n)|([^<\n]+)/g;
  let m;
  while ((m = re.exec(html))) {
    if (m[1]) {
      open.push(m[1]);
      cur += m[1];
    } else if (m[2]) {
      open.pop();
      cur += m[2];
    } else if (m[3]) {
      out.push(cur + '</span>'.repeat(open.length));
      cur = open.join('');
    } else cur += m[4];
  }
  out.push(cur);
  return out;
}

// ───────────────────────────── markdown ─────────────────────────────
// Minimal and safe: everything is HTML-escaped; only the constructs below are emitted.

const BLOCK_START = /^\s*(```|~~~|>|#{1,6}\s|[-*+]\s|\d+[.)]\s)/;
const LIST_ITEM = /^\s*([-*+]|\d+[.)])\s+(.*)$/;

// headings: false renders "# x" lines as plain paragraphs (LSP hover text).
function md(src, { headings = true } = {}) {
  const lines = String(src ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    let m;
    if ((m = line.match(/^\s*(```+|~~~+)\s*([\w+#.-]*)/))) {
      const fence = m[1];
      const body = [];
      i++;
      while (i < lines.length && !lines[i].trimStart().startsWith(fence)) body.push(lines[i++]);
      i++; // closing fence
      out.push(`<pre class="md-code"><code>${hlCode(body.join('\n'), hlLang(m[2]))}</code></pre>`);
    } else if (!line.trim()) {
      i++;
    } else if ((m = line.match(/^(#{1,6})\s+(.*)$/))) {
      const lvl = Math.min(m[1].length, 3) + 2; // # → h3 … keeps headings modest inside cards
      out.push(headings ? `<h${lvl}>${inline(m[2])}</h${lvl}>` : `<p>${inline(m[2])}</p>`);
      i++;
    } else if (/^\s*>/.test(line)) {
      const quote = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) quote.push(lines[i++].replace(/^\s*> ?/, ''));
      out.push(`<blockquote>${md(quote.join('\n'), { headings })}</blockquote>`);
    } else if ((m = line.match(LIST_ITEM))) {
      const ordered = /\d/.test(m[1]);
      const items = [];
      while (i < lines.length) {
        const it = lines[i].match(LIST_ITEM);
        if (it && /\d/.test(it[1]) === ordered) items.push(it[2]);
        else if (items.length && /^\s{2,}\S/.test(lines[i])) items[items.length - 1] += ` ${lines[i].trim()}`;
        else break;
        i++;
      }
      const tag = ordered ? 'ol' : 'ul';
      out.push(`<${tag}>${items.map(t => `<li>${inline(t)}</li>`).join('')}</${tag}>`);
    } else {
      const para = [];
      do para.push(lines[i++]);
      while (i < lines.length && lines[i].trim() && !BLOCK_START.test(lines[i]));
      out.push(`<p>${para.map(inline).join('<br>')}</p>`);
    }
  }
  return out.join('');
}

// Code references like `src/a.rs:12` or `main.go:3-9`: a path with a directory or an
// extension, then :N or :N-M. Matched on already-escaped text.
const CODE_REF = /(?<![\w/.-])((?:[\w.-]+\/)+[\w.-]+|[\w.-]*\w\.[A-Za-z]\w*):(\d+)(?:[-–](\d+))?(?!\w)/g;
const linkRefs = (html, wrap = x => x) => html.replace(CODE_REF, (m, path, a, b) =>
  wrap(`<a class="code-ref" href="#" data-path="${path}" data-line="${a}"${b ? ` data-end="${b}"` : ''} title="Open ${path}">${m}</a>`));

function inline(text) {
  const slots = [];
  const keep = html => `\u0000${slots.push(html) - 1}\u0000`;
  let s = String(text).replace(/`([^`]+)`/g, (_, code) => keep(`<code>${linkRefs(esc(code))}</code>`));
  s = esc(s).replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, t, url) =>
    keep(`<a href="${url}" target="_blank" rel="noopener noreferrer">${t}</a>`));
  s = linkRefs(s, keep)
    .replace(/\*\*(?=\S)(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^\w*])\*(?=[^\s*])([^*]*?[^\s*])?\*(?![\w*])/g, (all, pre, body) =>
      (body === undefined ? all : `${pre}<em>${body}</em>`));
  // Slots can nest (a code span inside link text), so restore until stable.
  for (let n = 0; n < 3 && s.includes('\u0000'); n++) s = s.replace(/\u0000(\d+)\u0000/g, (_, k) => slots[k]);
  return s;
}

// ───────────────────────────── header, banner, sidebar ─────────────────────────────

function renderHeader() {
  const { pr, mode, branch, head, engine } = S.info;
  const title = $('#pr-title');
  const meta = $('#pr-meta');
  if (pr) {
    title.replaceChildren(
      h('a', { href: pr.url, target: '_blank', rel: 'noopener noreferrer' }, pr.title),
      h('span', { class: 'pr-number' }, ` ${pr.number_label}`),
    );
    const state = pr.merged ? 'merged' : pr.draft ? 'draft' : String(pr.state || '').toLowerCase();
    meta.replaceChildren(
      h('span', { class: `state state-${state}` }, state),
      h('span', {}, h('strong', {}, pr.author), ' wants ', h('code', {}, pr.base_ref), ' ← ', h('code', {}, pr.head_ref)),
    );
    document.title = `${pr.number_label} ${pr.title} · review-master`;
  } else {
    const { base, dirty } = S.info;
    title.replaceChildren(h('span', {}, `Local review · ${branch}`));
    meta.replaceChildren(
      h('span', { class: 'state state-local' }, mode),
      h('span', {}, h('code', {}, branch), ' @ ', h('code', {}, String(head || '').slice(0, 10)),
        base === 'HEAD' ? ' · uncommitted changes' : [' against ', h('code', {}, base || 'the default branch'), dirty ? ' + uncommitted' : '']),
      h('button', {
        id: 'btn-reload', class: 'btn small', type: 'button', title: 'Re-read the local changes after editing files (drafts and chats stay)',
        onclick: e => reloadChanges(e.currentTarget),
      }, 'Reload changes'),
    );
    document.title = `${branch} · review-master`;
  }
  renderEngineChip();
}

// Local review: re-read the worktree now (it is also watched; this is for the impatient).
async function reloadChanges(btn) {
  btn.disabled = true;
  btn.textContent = 'Reading…';
  let r;
  try {
    r = await post('/api/refresh');
  } catch {
    r = null;
  }
  btn.disabled = false;
  btn.textContent = 'Reload changes';
  if (r && r.changed) {
    if (!S.events || S.events.readyState !== EventSource.OPEN) await applyChange(r.event); // else the event stream brings it
  } else if (r) {
    toast('No changes since the last read', 'info', 3000);
  }
}

// ───────────── live updates ─────────────
// The server pushes events (GET /api/events): `change` when a local review's worktree
// moved — only the files whose diff changed are rebuilt, the rest of the page stays —
// and `permission` prompts from a Claude Code session.

function connectEvents() {
  if (!window.EventSource) return;
  S.events = new EventSource('/api/events');
  S.events.onmessage = e => {
    let ev;
    try {
      ev = JSON.parse(e.data);
    } catch {
      return;
    }
    if (ev.type === 'change') applyChange(ev);
    else if (ev.type === 'permission') addPermission(ev.prompt);
    else if (ev.type === 'permission-done') dropPermission(ev.request_id);
    else if (ev.type.startsWith('live-')) liveEvent(ev);
    else if (ev.type === 'pad') padEvent(ev).catch(() => {});
    else if (ev.type === 'stopped') S.events.close();
  };
}

// ───────────── permission prompts ─────────────
// When review-master was opened by Claude Code, the session's tool approvals (Edit,
// Write, Bash, …) also show here; the terminal dialog stays open too, and the first
// answer wins.

const permissionPrompts = new Map(); // request_id → prompt

async function loadPermissions() {
  let r;
  try {
    r = await api('GET', '/api/permissions', undefined, true);
  } catch {
    return;
  }
  for (const p of r.prompts || []) permissionPrompts.set(p.request_id, p);
  renderPermissions();
}

function addPermission(p) {
  if (!p || !p.request_id) return;
  permissionPrompts.set(p.request_id, p);
  renderPermissions();
}

function dropPermission(id) {
  permissionPrompts.delete(id);
  renderPermissions();
}

async function answerPermission(id, allow) {
  try {
    await post('/api/permission', { request_id: id, allow });
  } catch {
    dropPermission(id); // answered in the terminal already
  }
}

function renderPermissions() {
  const box = $('#permissions');
  box.hidden = !permissionPrompts.size;
  box.replaceChildren(...[...permissionPrompts.values()].map(p => h('div', { class: 'permission', role: 'alertdialog', 'aria-label': `Claude Code wants to use ${p.tool_name}` },
    h('div', { class: 'permission-head' },
      h('strong', {}, `Claude Code wants to use ${p.tool_name}`),
      h('span', { class: 'spacer' }),
      h('button', { class: 'icon-btn', title: 'Hide (answer in the terminal)', 'aria-label': 'Hide', onclick: () => dropPermission(p.request_id) }, '×')),
    p.description && h('div', { class: 'permission-desc' }, p.description),
    p.input_preview && h('pre', { class: 'permission-preview' }, p.input_preview),
    h('div', { class: 'permission-actions' },
      h('span', { class: 'hint' }, 'Also asked in the terminal; the first answer counts.'),
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn small danger', onclick: () => answerPermission(p.request_id, false) }, 'Deny'),
      h('button', { class: 'btn small primary', onclick: () => answerPermission(p.request_id, true) }, 'Allow')))));
}

// ───────────── voice: dictation ─────────────
// Hold Ctrl+Space in a text box to talk; on release the recording (16 kHz mono WAV,
// made here so no server needs ffmpeg) goes to the configured speech-to-text provider
// (a local Whisper server or OpenAI) and the text lands at the cursor, as if typed.

const VOICE_RATE = 16000;
const VOICE_MAX_MS = 5 * 60 * 1000;
const VOICE_TAP = `class Tap extends AudioWorkletProcessor {
  process(inputs) { const ch = inputs[0] && inputs[0][0]; if (ch) this.port.postMessage(ch.slice(0)); return true; }
}
registerProcessor('rm-voice-tap', Tap);`;

const voiceLabel = s => (!s || !s.provider ? 'voice off' : s.provider === 'openai' ? 'voice · OpenAI' : 'voice · Whisper');

async function loadVoice() {
  try {
    S.voice.settings = await api('GET', '/api/voice', undefined, true);
  } catch {
    return;
  }
  renderVoiceChip();
}

function renderVoiceChip() {
  $('#voice-chip').textContent = voiceLabel(S.voice.settings);
}

// Text fields dictation can write into.
const dictatable = el => el instanceof HTMLElement && !el.disabled && !el.readOnly &&
  (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && ['text', 'search', ''].includes(el.getAttribute('type') || '')));

function voicePill(text) {
  const pill = $('#voice-pill');
  pill.hidden = !text;
  pill.textContent = text || '';
}

function onVoiceKeyDown(e) {
  if (e.code !== 'Space' || !e.ctrlKey || e.metaKey || e.altKey) return;
  if (!dictatable(e.target)) return;
  e.preventDefault();
  if (e.repeat || S.voice.rec) return;
  if (!S.voice.settings || !S.voice.settings.provider) {
    toast('Dictation is off: click the voice chip in the header to choose a speech-to-text provider.', 'info', 6000);
    return;
  }
  startDictation(e.target);
}

function onVoiceKeyUp(e) {
  if (S.voice.rec && (e.code === 'Space' || e.key === 'Control')) {
    e.preventDefault();
    finishDictation();
  }
}

async function startDictation(target) {
  const rec = { target, start: target.selectionStart ?? target.value.length, end: target.selectionEnd ?? target.value.length, chunks: [], stopped: false };
  S.voice.rec = rec;
  voicePill('● Listening… release Ctrl+Space to transcribe');
  try {
    rec.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
    rec.ctx = new AudioContext();
    const url = URL.createObjectURL(new Blob([VOICE_TAP], { type: 'application/javascript' }));
    await rec.ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    const tap = new AudioWorkletNode(rec.ctx, 'rm-voice-tap');
    tap.port.onmessage = ev => rec.chunks.push(ev.data);
    const mute = rec.ctx.createGain();
    mute.gain.value = 0; // the graph has to reach the output to run; nothing is heard
    rec.ctx.createMediaStreamSource(rec.stream).connect(tap);
    tap.connect(mute).connect(rec.ctx.destination);
    rec.limit = setTimeout(finishDictation, VOICE_MAX_MS);
  } catch (err) {
    stopRecording(rec);
    S.voice.rec = null;
    voicePill(null);
    toast(`Cannot record: ${err.message || err.name}. Allow the microphone for this page.`, 'error', 8000);
    return;
  }
  if (rec.stopped) finishDictation(); // released while the microphone was starting
}

function stopRecording(rec) {
  clearTimeout(rec.limit);
  if (rec.stream) rec.stream.getTracks().forEach(t => t.stop());
  if (rec.ctx) rec.ctx.close().catch(() => {});
}

async function finishDictation() {
  const rec = S.voice.rec;
  if (!rec) return;
  if (!rec.ctx) {
    rec.stopped = true; // still starting: finish once it runs
    return;
  }
  S.voice.rec = null;
  stopRecording(rec);
  const samples = rec.chunks.reduce((n, c) => n + c.length, 0);
  if (samples < rec.ctx.sampleRate * 0.3) {
    voicePill(null);
    toast('Hold Ctrl+Space while you speak, then release.', 'info', 3000);
    return;
  }
  voicePill('Transcribing…');
  const wav = encodeWav(resample(rec.chunks, samples, rec.ctx.sampleRate, VOICE_RATE), VOICE_RATE);
  const before = rec.target.value.slice(0, rec.start);
  const prompt = [before.slice(-600), S.current && S.current.path].filter(Boolean).join('\n');
  let text;
  try {
    const res = await fetch(`/api/voice/transcribe?prompt=${encodeURIComponent(prompt)}`, { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wav });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    text = (data.text || '').trim();
  } catch (err) {
    voicePill(null);
    toast(`Transcription failed: ${err.message}`, 'error', 10000);
    return;
  }
  voicePill(null);
  if (!text) {
    toast('Nothing was heard.', 'info', 3000);
    return;
  }
  insertDictation(rec, text);
}

// The text at the cursor (replacing what was selected), spaced from its neighbours.
function insertDictation(rec, text) {
  const el = rec.target;
  const value = el.value;
  const start = Math.min(rec.start, value.length);
  const end = Math.min(rec.end, value.length);
  const lead = start > 0 && !/\s/.test(value[start - 1]) ? ' ' : '';
  const trail = end < value.length && !/\s/.test(value[end]) ? ' ' : '';
  const piece = lead + text + trail;
  el.value = value.slice(0, start) + piece + value.slice(end);
  const caret = start + piece.length - trail.length;
  el.focus();
  el.setSelectionRange(caret, caret);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

// Mono float chunks at `from` Hz → one Float32Array at `to` Hz (linear interpolation).
function resample(chunks, total, from, to) {
  const input = new Float32Array(total);
  let at = 0;
  for (const c of chunks) {
    input.set(c, at);
    at += c.length;
  }
  if (from === to) return input;
  const out = new Float32Array(Math.floor(total * to / from));
  const step = from / to;
  for (let i = 0; i < out.length; i++) {
    const pos = i * step;
    const j = Math.floor(pos);
    const k = Math.min(j + 1, total - 1);
    out[i] = input[j] + (input[k] - input[j]) * (pos - j);
  }
  return out;
}

// 16-bit PCM mono WAV.
function encodeWav(samples, rate) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const text = (off, s) => [...s].forEach((ch, i) => v.setUint8(off + i, ch.charCodeAt(0)));
  text(0, 'RIFF');
  v.setUint32(4, 36 + samples.length * 2, true);
  text(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  text(36, 'data');
  v.setUint32(40, samples.length * 2, true);
  samples.forEach((s, i) => v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, s)) * 0x7fff, true));
  return new Blob([buf], { type: 'audio/wav' });
}

function closeVoiceDialog() {
  if (!S.voice.dlg) return;
  S.voice.dlg.el.remove();
  S.voice.dlg = null;
}

function toggleVoiceDialog() {
  if (S.voice.dlg) return closeVoiceDialog();
  const s = S.voice.settings || { defaults: {} };
  const lv = s.live || { voices: {}, default_voices: {} };
  const d = S.voice.dlg = { provider: s.provider || null, live: lv.sign_in || 'codex' };
  const field = (label, input) => h('label', { class: 'engine-field voice-field' }, h('span', { class: 'engine-label' }, label), input);
  d.url = h('input', { class: 'engine-input', type: 'text', spellcheck: 'false', 'aria-label': 'Whisper server URL', placeholder: s.defaults.whisper_url || '' });
  d.url.value = s.url || '';
  d.model = h('input', { class: 'engine-input', type: 'text', spellcheck: 'false', 'aria-label': 'Model' });
  d.model.value = s.model || '';
  d.key = h('input', { class: 'engine-input', type: 'password', autocomplete: 'off', 'aria-label': 'OpenAI API key' });
  d.key.placeholder = s.openai_key ? `using ${s.openai_key} (leave empty to keep)` : 'sk-… (needed: no key found)';
  d.result = h('div', { class: 'hint voice-result' });
  d.error = h('div', { class: 'engine-error', role: 'alert' });
  const radio = (value, label, note) => h('label', { class: 'radio' },
    h('input', { type: 'radio', name: 'voice-provider', value: value || 'off', checked: d.provider === value, onchange: () => { d.provider = value; renderVoiceFields(); } }),
    h('span', { class: 'radio-text' }, h('strong', {}, label), h('span', { class: 'dim' }, note)));
  d.whisperBox = h('div', {}, field('Server', d.url),
    h('div', { class: 'hint' }, 'A Whisper server you run, OpenAI-compatible: whisper.cpp\'s ',
      h('code', {}, 'whisper-server -m ggml-base.en.bin --port 8080 --inference-path /v1/audio/transcriptions'), '. Audio stays on this machine.'));
  d.openaiBox = h('div', {}, field('API key', d.key), h('div', { class: 'hint' }, 'Audio is sent to OpenAI.'));
  d.voiceSel = h('select', { class: 'engine-input', 'aria-label': 'Live voice' });
  const fillVoices = keep => {
    const list = lv.voices[d.live] || [];
    d.voiceSel.replaceChildren(...list.map(v => h('option', { value: v }, v[0].toUpperCase() + v.slice(1))));
    d.voiceSel.value = list.includes(keep) ? keep : lv.default_voices[d.live];
  };
  fillVoices(lv.voice);
  const liveRadio = (value, label, note) => h('label', { class: 'radio' },
    h('input', { type: 'radio', name: 'live-sign-in', value, checked: d.live === value, onchange: () => { d.live = value; fillVoices(d.voiceSel.value); renderVoiceFields(); } }),
    h('span', { class: 'radio-text' }, h('strong', {}, label), h('span', { class: 'dim' }, note)));
  const liveBox = h('div', { class: 'voice-section' },
    h('h3', {}, 'Live conversation'),
    h('div', { class: 'hint' }, 'Click ', h('strong', {}, 'Live'), ' in the header and talk. GPT-Live hands what you ask to the engine and reads its answers aloud; the engine can also leave draft comments, open files and mark them viewed.'),
    h('div', { class: 'radios' },
      liveRadio('codex', 'Codex sign-in', 'your ChatGPT plan, the way Codex uses it (codex login)'),
      liveRadio('openai', 'OpenAI API key', 'gpt-live-1.1, billed per minute')),
    field('Voice', d.voiceSel));
  d.modelBox = field('Model', d.model);
  const renderVoiceFields = () => {
    d.whisperBox.hidden = d.provider !== 'whisper';
    d.openaiBox.hidden = d.provider !== 'openai' && d.live !== 'openai';
    d.modelBox.hidden = !d.provider;
    d.model.placeholder = d.provider === 'openai' ? s.defaults.openai_model || '' : 'the one the server loaded';
  };
  d.save = h('button', { class: 'btn primary', type: 'button', onclick: () => saveVoice(false) }, 'Save');
  d.test = h('button', { class: 'btn', type: 'button', onclick: () => saveVoice(true) }, 'Save & test');
  d.el = h('div', { class: 'modal', onclick: e => { if (e.target === d.el) closeVoiceDialog(); } },
    h('div', { class: 'modal-box voice-box', role: 'dialog', 'aria-label': 'Voice' },
      h('div', { class: 'drawer-head' }, h('h2', {}, 'Voice'), h('span', { class: 'spacer' }),
        h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: closeVoiceDialog }, '×')),
      h('div', { class: 'engine-body' },
        h('h3', {}, 'Dictation'),
        h('div', { class: 'hint' }, 'Hold ', h('kbd', {}, 'Ctrl'), '+', h('kbd', {}, 'Space'), ' in a text box, speak, release — the text goes in at the cursor.'),
        h('div', { class: 'radios' },
          radio(null, 'Off', ''),
          radio('whisper', 'Local Whisper', 'a Whisper server on this machine'),
          radio('openai', 'OpenAI', 'gpt-transcribe')),
        d.whisperBox, d.modelBox, liveBox, d.openaiBox, d.result, d.error,
        h('div', { class: 'engine-actions' }, h('span', { class: 'spacer' }),
          h('button', { class: 'btn', type: 'button', onclick: closeVoiceDialog }, 'Cancel'), d.test, d.save))));
  renderVoiceFields();
  document.body.append(d.el);
}

async function saveVoice(test) {
  const d = S.voice.dlg;
  const body = { provider: d.provider, url: d.url.value.trim() || null, model: d.model.value.trim() || null, live: d.live, live_voice: d.voiceSel.value };
  if (d.key.value.trim()) body.api_key = d.key.value.trim();
  d.error.textContent = '';
  d.result.textContent = '';
  let r;
  try {
    r = await api('POST', '/api/voice', body, true);
  } catch (e) {
    d.error.textContent = e.message;
    return;
  }
  S.voice.settings = r;
  renderVoiceChip();
  if (r.save_error) toast(`Voice settings apply now, but were not saved: ${r.save_error}`, 'warn', 8000);
  if (!test) {
    closeVoiceDialog();
    toast(r.provider ? `${voiceLabel(r)} — hold Ctrl+Space in a text box to dictate` : 'Dictation off', 'ok', 4000);
    return;
  }
  if (!r.provider) return closeVoiceDialog();
  d.result.textContent = 'Testing…';
  try {
    await api('POST', '/api/voice/test', undefined, true);
    d.result.textContent = 'Works: the provider transcribed a test recording.';
  } catch (e) {
    d.result.textContent = '';
    d.error.textContent = e.message;
  }
}

// ───────────── voice: live conversation ─────────────
// A spoken conversation through GPT-Live. This page holds the audio (a WebRTC peer:
// microphone and speaker); review-master signals the call, hands what is asked to the
// engine and relays the conversation here as live-* events: captions, requests, answers
// and the steps the engine took. Draft comments are saved by the server; opening files,
// moving between them and marking them viewed happen here. What is on screen goes to the
// server, so "this function" means what the reviewer is looking at.

function renderLiveButton() {
  const b = $('#btn-live');
  b.classList.toggle('on', !!S.live);
  b.textContent = S.live ? '● Live' : 'Live';
  b.title = S.live ? 'Hang up the live conversation' : 'Talk about the change: a live voice conversation (GPT-Live) whose requests go to the engine';
}

const toggleLive = () => (S.live ? stopLive() : startLive());

// Resolves once ICE gathering is complete, or after `ms`: the offer then carries the
// candidates, as GPT-Live expects.
const iceGathered = (pc, ms) => new Promise(resolve => {
  if (pc.iceGatheringState === 'complete') return resolve();
  const done = () => {
    clearTimeout(timer);
    pc.removeEventListener('icegatheringstatechange', check);
    resolve();
  };
  const check = () => pc.iceGatheringState === 'complete' && done();
  const timer = setTimeout(done, ms);
  pc.addEventListener('icegatheringstatechange', check);
});

async function startLive() {
  const L = S.live = { phase: 'connecting', thread: null, last: null, partial: {}, requests: new Map(), muted: false, voice: null, lastView: null, viewTimer: null };
  renderLive();
  try {
    L.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    if (S.live !== L) return closePeer(L);
    L.pc = new RTCPeerConnection();
    L.audio = new Audio();
    L.audio.autoplay = true;
    L.pc.ontrack = e => { L.audio.srcObject = e.streams[0] || new MediaStream([e.track]); };
    for (const t of L.stream.getAudioTracks()) L.pc.addTrack(t, L.stream);
    L.dc = L.pc.createDataChannel('oai-events');
    L.pc.addEventListener('connectionstatechange', () => {
      if (S.live === L && ['failed', 'closed'].includes(L.pc.connectionState)) endLive('the audio connection dropped');
    });
    await L.pc.setLocalDescription(await L.pc.createOffer());
    await iceGathered(L.pc, 3000);
    const r = await api('POST', '/api/live/start', { sdp: L.pc.localDescription.sdp }, true);
    if (S.live !== L) {
      fetch('/api/live/stop', { method: 'POST' }).catch(() => {}); // hung up while it connected
      return closePeer(L);
    }
    await L.pc.setRemoteDescription({ type: 'answer', sdp: r.sdp });
    Object.assign(L, { phase: 'listening', voice: r.voice, thread: r.thread });
    refreshThreads().catch(() => {});
    openThread(r.thread); // the conversation is written into Chat as it happens
    for (const [type, fn, capture] of LIVE_LISTENERS) document.addEventListener(type, fn, capture);
    sendLiveView();
    renderLive();
  } catch (err) {
    if (S.live === L) endLive(err.message || String(err));
    else closePeer(L);
  }
}

function closePeer(L) {
  clearTimeout(L.viewTimer);
  if (L.pc) L.pc.close();
  if (L.stream) L.stream.getTracks().forEach(t => t.stop());
  if (L.audio) L.audio.srcObject = null;
}

function endLive(error) {
  const L = S.live;
  if (!L) return;
  S.live = null;
  for (const [type, fn, capture] of LIVE_LISTENERS) document.removeEventListener(type, fn, capture);
  closePeer(L);
  renderLive();
  if (error) toast(`Live conversation ended: ${error}`, 'error', 10000);
}

function stopLive() {
  fetch('/api/live/stop', { method: 'POST' }).catch(() => {});
  endLive(null);
}

function toggleLiveMute() {
  const L = S.live;
  if (!L || !L.stream) return;
  L.muted = !L.muted;
  L.stream.getAudioTracks().forEach(t => { t.enabled = !L.muted; });
  renderLive();
}

// Chat shows the call's conversation.
const liveShown = L => S.drawer === 'chat' && L.thread != null && S.chat.threadId === L.thread;

// The conversation as the server has written it (finished turns, requests, answers).
function reloadLiveThread(L) {
  if (liveShown(L)) reloadThread(L.thread).catch(() => {});
}

function liveEvent(ev) {
  const L = S.live;
  if (ev.type === 'live-end') return L && L.phase !== 'connecting' && endLive(ev.error || null);
  if (!L) return;
  if (ev.type === 'live-transcript') {
    L.last = { kind: ev.role, who: ev.role === 'user' ? 'You' : 'Voice', text: ev.text };
    if (ev.done) {
      delete L.partial[ev.role];
      reloadLiveThread(L);
    } else {
      L.partial[ev.role] = ev.text;
      if (liveShown(L)) renderConvo();
    }
  } else if (ev.type === 'live-request') {
    L.requests.set(ev.id, { text: ev.text, done: false });
    L.last = { kind: 'request', who: 'Engine', text: `working on: ${ev.text}` };
    setTimeout(() => reloadLiveThread(L), 1500); // written once the engine takes it up
  } else if (ev.type === 'live-answer') {
    const r = L.requests.get(ev.id);
    if (r) r.done = true;
    if (ev.error) {
      L.last = { kind: 'error', who: 'Engine', text: ev.error };
    } else {
      const notes = (ev.actions || []).map(a => a.note || a.error).filter(Boolean);
      L.last = { kind: 'answer', who: 'Engine', text: [ev.spoken, ...notes].join(' · ') };
      runPageActions(ev.actions || []);
    }
    refreshThreads().catch(() => {});
    reloadLiveThread(L);
  } else if (ev.type === 'live-notice') {
    toast(ev.text, 'warn', 8000);
  }
  renderLive();
}

// Show lines the engine pointed at: scrolled to and selected, so they stay highlighted
// (and "this" in the next question means them) until the reviewer selects elsewhere.
async function showLines(path, side, line, start = null) {
  side = side || 'RIGHT';
  const from = start ?? line;
  await revealLine(path, side, from, start != null ? line : null);
  const pane = S.viewer && S.viewer.path === path ? S.viewer.pane : S.files.get(path)?.pane;
  const viewerSide = S.viewer && S.viewer.path === path ? 'RIGHT' : side; // the file viewer shows the head
  if (pane && pane.rows.get(anchorKey(viewerSide, from))) setSel(pane, viewerSide, from, line);
}

// The engine's steps that happen in the page (voice actions, chat answers); comments are
// drafts the server saved.
async function runPageActions(actions) {
  let drafted = false;
  for (const a of actions) {
    if (a.error) continue;
    if (a.type === 'comment') drafted = true;
    else if (a.type === 'open') {
      navPush();
      if (a.line) await showLines(a.path, a.side, a.line, a.start ?? null);
      else if (S.files.has(a.path)) jumpToFile(S.files.get(a.path));
      else await openViewer(a.path);
    } else if (a.type === 'next_file' || a.type === 'previous_file') {
      stepFile(a.type === 'next_file' ? 1 : -1);
    } else if (a.type === 'viewed') {
      const fs = a.path ? S.files.get(a.path) : S.current;
      if (fs) setViewed(fs, true);
    }
  }
  if (drafted) await refreshDrafts().catch(() => {});
  scheduleLiveView();
}

function renderLive() {
  renderLiveButton();
  const box = $('#live-panel');
  const L = S.live;
  box.hidden = !L;
  if (!L) return box.replaceChildren();
  const working = [...L.requests.values()].some(r => !r.done);
  const phase = L.phase === 'connecting' ? 'Connecting…' : L.muted ? 'Muted' : working ? 'The engine is working…' : 'Listening';
  const line = L.last
    ? h('div', { class: `live-line live-${L.last.kind}` }, h('span', { class: 'live-who' }, L.last.who), h('span', { class: 'live-text' }, L.last.text))
    : h('div', { class: 'live-line dim' }, L.phase === 'connecting' ? 'Starting the call…' : 'Say something: ask about the change, or ask for a comment.');
  box.replaceChildren(
    h('div', { class: 'live-head' },
      h('span', { class: `live-dot${L.phase === 'connecting' ? ' connecting' : working ? ' working' : ''}` }),
      h('strong', {}, 'Live'),
      h('span', { class: 'dim' }, phase),
      L.voice && h('span', { class: 'dim' }, `· ${L.voice}`),
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn small', type: 'button', disabled: L.thread == null, title: 'The conversation, written into Chat', onclick: () => openThread(L.thread) }, 'Chat'),
      h('button', { class: 'btn small', type: 'button', disabled: L.phase === 'connecting', onclick: toggleLiveMute }, L.muted ? 'Unmute' : 'Mute'),
      h('button', { class: 'btn small danger', type: 'button', onclick: stopLive }, 'Hang up')),
    line);
}

// What is on screen, for the engine: the file in view (diff or viewer), the lines
// showing, and the selection.
function liveView() {
  const fs = S.current;
  const pane = S.viewer ? S.viewer.pane : fs && fs.pane;
  const path = S.viewer ? S.viewer.path : fs ? fs.path : null;
  let first = null;
  let last = null;
  if (pane) {
    for (const [key, tr] of pane.rows) {
      if (!key.startsWith('RIGHT:') || !tr.isConnected) continue;
      const r = tr.getBoundingClientRect();
      if (r.height === 0 || r.bottom < 0 || r.top > innerHeight) continue;
      const n = Number(key.slice(6));
      if (first == null || n < first) first = n;
      if (last == null || n > last) last = n;
    }
  }
  const s = S.sel;
  const selection = s && s.pane ? { path: s.pane.path, side: s.side, start: s.start, line: s.line, snippet: s.snippet } : null;
  return { path, viewer: !!S.viewer, first, last, selection };
}

function sendLiveView() {
  const L = S.live;
  if (!L || L.phase === 'connecting') return;
  const body = JSON.stringify(liveView());
  if (body === L.lastView) return;
  L.lastView = body;
  fetch('/api/live/view', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }).catch(() => {});
}

function scheduleLiveView() {
  const L = S.live;
  if (!L) return;
  clearTimeout(L.viewTimer);
  L.viewTimer = setTimeout(sendLiveView, 300);
}

// Whatever moves the view while a call runs: scrolling (any scroller), selecting, clicks, keys.
const LIVE_LISTENERS = [['scroll', scheduleLiveView, true], ['selectionchange', scheduleLiveView, false], ['mouseup', scheduleLiveView, false], ['keyup', scheduleLiveView, false]];

async function applyChange(ev) {
  let info;
  try {
    info = await api('GET', '/api/info', undefined, true);
  } catch {
    return;
  }
  const removed = new Set(ev.removed || []);
  const touched = new Set([...(ev.changed || []), ...removed]);
  Object.assign(S.info, { head: info.head, dirty: info.dirty, base: info.base, files: info.files, excluded: info.excluded, skipped: info.skipped });
  renderHeader();
  S.excluded = new Set(info.excluded || []);
  S.allPaths = new Set([...info.files.map(f => f.path), ...S.excluded]);
  if (S.sel && touched.has(S.sel.pane.path)) clearSel();
  const viewerPath = S.viewer && touched.has(S.viewer.path) ? S.viewer.path : null;
  if (viewerPath) closeViewer();
  // Changed files start over (diff, panes, rendered Markdown); the rest keep their state.
  for (const p of touched) {
    const fs = S.fileCache.get(p);
    if (fs && S.io) S.io.unobserve(fs.section);
    S.fileCache.delete(p);
    S.foldCache.delete(p); // #[cfg(test)] ranges moved with the edit
  }
  reconcileScope();
  renderScope(info.files.filter(f => !S.excluded.has(f.path)));
  for (const p of ev.changed || []) {
    const fs = S.files.get(p);
    if (fs) flash(fs.head);
  }
  if (viewerPath && !removed.has(viewerPath)) openViewer(viewerPath);
  refreshDrafts().catch(() => {});
  // Summary and flows written for the earlier change say so; nothing regenerates by itself.
  if (S.summary.text && !S.summary.running) loadSummary();
  if (S.flows.list && !S.flows.running) loadFlows();
  const n = touched.size;
  if (n) toast(`${plural(n, 'file')} changed on disk: ${[...touched].slice(0, 3).join(', ')}${n > 3 ? ', …' : ''}`, 'info', 3500);
  if (S.focus) followEdits(ev).catch(() => {});
}

// ───────────── focus mode ─────────────
// A local review updates as files change on disk; in focus mode the page follows those
// edits (a coding agent's, the Claude Code session's, yours): it goes to the first lines
// an edit touched and marks them all, until the next edit.

const focusKey = () => `review-master:focus:${prId()}`;

function renderFocusButton() {
  const b = $('#btn-focus');
  b.hidden = S.info.mode !== 'local';
  b.classList.toggle('on', S.focus);
  b.setAttribute('aria-pressed', String(S.focus));
  b.title = S.focus
    ? 'Focus mode on: the page follows edits on disk and marks the changed lines (click to stop following)'
    : 'Focus mode: follow edits on disk as they happen (a coding agent\'s, the Claude Code session\'s), scrolled to and marked';
}

function toggleFocus() {
  S.focus = !S.focus;
  savePref(focusKey(), S.focus);
  if (!S.focus) clearEditMarks();
  renderFocusButton();
  toast(S.focus ? 'Focus mode: following edits as they land' : 'Focus mode off', 'info', 2500);
}

function clearEditMarks() {
  S.edited = new Map();
  for (const tr of document.querySelectorAll('tr.edited')) tr.classList.remove('edited');
}

// Mark the lines the last edit touched in a pane (also when its diff loads later).
function markEdits(pane) {
  for (const [side, line] of S.edited.get(pane.path) || []) {
    const tr = pane.rows.get(anchorKey(side, line));
    if (tr) tr.classList.add('edited');
  }
}

async function followEdits(ev) {
  const edits = ev.edits || {};
  const changed = (ev.changed || []).filter(p => S.files.has(p));
  clearEditMarks();
  S.edited = new Map(changed.filter(p => (edits[p] || []).length).map(p => [p, edits[p]]));
  const target = changed.find(p => S.edited.has(p)) ?? changed[0];
  if (!target) return;
  closeViewer(); // the diff shows what changed
  const first = (edits[target] || [])[0];
  if (!first) return jumpToFile(S.files.get(target)); // only took changes back
  await revealLine(target, first[0], first[1]);
  const pane = S.files.get(target)?.pane;
  if (pane) markEdits(pane);
}

// ───────────── scratch pad ─────────────
// Cards the engine draws, from chat answers and voice requests: Markdown through marked
// and DOMPurify, ```mermaid diagrams, and `path:line` citations that open the code — in the
// text and in diagram labels (a node citing code is clickable). Newest first.

const PAD_WIDE_KEY = 'review-master:pad-wide';

async function loadPad() {
  try {
    S.pad.cards = (await api('GET', '/api/pad', undefined, true)) || [];
  } catch {
    return;
  }
  const n = S.pad.cards.length;
  $('#pad-count').hidden = !n;
  $('#pad-count').textContent = String(n);
  renderPad();
}

// Cards were drawn (or deleted): show a new one, unless the reviewer is in another drawer
// (the chat, a call): then it is a click away.
async function padEvent(ev) {
  await loadPad();
  const id = (ev.cards || [])[0];
  const card = id != null && S.pad.cards.find(c => c.id === id);
  if (!card) return;
  if (!S.drawer || S.drawer === 'pad') return openPadCard(id);
  toast(h('span', {}, `Drew \u201c${card.title}\u201d on the scratch pad · `,
    h('a', { href: '#', class: 'pad-ref', 'data-card': String(id) }, 'Show')), 'ok', 8000);
}

function openPadCard(id) {
  if (S.drawer !== 'pad') openDrawer('pad');
  const entry = S.pad.els.get(id);
  if (!entry) return;
  entry.el.scrollIntoView({ block: 'start' });
  flash(entry.el);
}

function applyPadWide() {
  document.body.classList.toggle('pad-wide', S.drawer === 'pad' && S.pad.wide);
  const b = $('#pad-wide');
  b.classList.toggle('on', S.pad.wide);
  b.textContent = S.pad.wide ? 'Narrow' : 'Wide';
}

function togglePadWide() {
  S.pad.wide = !S.pad.wide;
  savePref(PAD_WIDE_KEY, S.pad.wide);
  applyPadWide();
}

function renderPad() {
  if (S.drawer !== 'pad') return;
  const body = $('#pad-body');
  if (!S.pad.cards.length) {
    S.pad.els = new Map();
    body.replaceChildren(h('div', { class: 'empty' },
      'Nothing drawn yet. Ask in the chat to draw or visualize something — a flow, a call sequence, how the parts relate — or use Draw there: the engine puts it here, linked to the code.'));
    return;
  }
  // Cards keep their drawn diagrams until they change.
  const els = new Map();
  const nodes = [...S.pad.cards].reverse().map(c => {
    let entry = S.pad.els.get(c.id);
    if (!entry || entry.updated !== c.updated || entry.markdown !== c.markdown || entry.title !== c.title) {
      entry = { updated: c.updated, markdown: c.markdown, title: c.title, el: padCardEl(c) };
    }
    els.set(c.id, entry);
    return entry.el;
  });
  S.pad.els = els;
  body.replaceChildren(...nodes);
  drawMermaid(body).then(() => linkDiagrams(body)).catch(() => {});
}

function padCardEl(c) {
  const html = window.marked && window.DOMPurify ? DOMPurify.sanitize(mdHtml(c.markdown), MD_SANITIZE) : md(c.markdown);
  const doc = h('div', { class: 'md-doc pad-doc', html });
  prepCodeBlocks(doc);
  for (const a of doc.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href');
    const m = /^\.?\/?((?:[\w.-]+\/)*[\w.-]+\.\w+)(?::(\d+)(?:-(\d+))?)?$/.exec(href);
    if (m) {
      Object.assign(a.dataset, { path: m[1], line: m[2] || '1' }, m[3] ? { end: m[3] } : {});
      a.className = 'code-ref';
      a.href = '#';
    } else {
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    }
  }
  linkTextRefs(doc);
  const when = new Date(c.updated * 1000);
  return h('article', { class: 'pad-card', 'data-card': String(c.id) },
    h('div', { class: 'pad-head' },
      h('span', { class: 'pad-num' }, `#${c.id}`),
      h('h3', { class: 'pad-title' }, c.title),
      h('span', { class: 'spacer' }),
      h('span', { class: 'dim', title: when.toLocaleString() }, relTime(when.toISOString())),
      h('button', { class: 'icon-btn', title: 'Delete this card', 'aria-label': `Delete ${c.title}`, onclick: () => deletePadCard(c) }, '×')),
    c.question && h('button', {
      class: 'link-btn pad-from', disabled: c.thread == null, title: 'Open the conversation in Chat',
      onclick: () => openThread(c.thread),
    }, `From: ${c.question}`),
    doc);
}

async function deletePadCard(c) {
  if (!confirm(`Delete \u201c${c.title}\u201d from the scratch pad?`)) return;
  await api('DELETE', `/api/pad/${c.id}`).catch(() => {});
  await loadPad();
}

// `path:line` citations in a rendered card's text (code spans included, code blocks and
// links not) become links to the code.
function linkTextRefs(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: n => (n.parentElement.closest('a, pre, .mermaid-box') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const texts = [];
  for (let n; (n = walker.nextNode());) texts.push(n);
  for (const t of texts) {
    const s = t.nodeValue;
    const re = new RegExp(CODE_REF.source, 'g');
    const parts = [];
    let at = 0;
    for (let m; (m = re.exec(s));) {
      if (m.index > at) parts.push(document.createTextNode(s.slice(at, m.index)));
      const a = h('a', { class: 'code-ref', href: '#', title: `Open ${m[1]}` }, m[0]);
      Object.assign(a.dataset, { path: m[1], line: m[2] }, m[3] ? { end: m[3] } : {});
      parts.push(a);
      at = m.index + m[0].length;
    }
    if (!parts.length) continue;
    if (at < s.length) parts.push(document.createTextNode(s.slice(at)));
    t.replaceWith(...parts);
  }
}

// In drawn diagrams, a node, group or label whose text cites `path:line` opens that code.
function linkDiagrams(root) {
  // A label's lines (<br/>) are separate text nodes: joined with spaces, a citation on its
  // own line does not run into the line before.
  const labelText = el => {
    const parts = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n; (n = walker.nextNode());) parts.push(n.nodeValue);
    return parts.join(' ');
  };
  for (const svg of root.querySelectorAll('.mermaid-box[data-drawn="ok"] svg:not([data-linked])')) {
    svg.dataset.linked = '1';
    const linked = [];
    for (const el of svg.querySelectorAll('g.node, g.cluster, g.edgeLabel, text, .noteText, .messageText')) {
      if (linked.some(l => l.contains(el))) continue;
      const m = new RegExp(CODE_REF.source).exec(labelText(el));
      if (!m) continue;
      linked.push(el);
      el.classList.add('pad-link');
      Object.assign(el.dataset, { path: m[1], line: m[2] }, m[3] ? { end: m[3] } : {});
      el.setAttribute('role', 'link');
      el.setAttribute('tabindex', '0');
      const tip = document.createElementNS('http://www.w3.org/2000/svg', 'title');
      tip.textContent = `Open ${m[0]}`;
      el.prepend(tip);
    }
  }
}

function onPadClick(e) {
  const node = e.target instanceof Element && e.target.closest('.pad-link');
  if (!node || (e.type === 'keydown' && e.key !== 'Enter')) return;
  e.preventDefault();
  openCodeRef(node.dataset.path, +node.dataset.line, node.dataset.end ? +node.dataset.end : null);
}

// Draw: the question goes as usual, asking for the answer on the scratch pad.
function drawChat() {
  const input = $('#chat-input');
  if (!input.value.trim()) {
    input.focus();
    toast('Say what to draw, e.g. "the request flow through the cache"', 'info', 4000);
    return;
  }
  input.value = `${input.value.trim()}\n\n(Draw it on the scratch pad.)`;
  sendChat();
}

// ───────────── engine dialog ─────────────
// Engine, model and reasoning effort for the next turns of this run (chat, summary,
// flows; running turns keep theirs), the OpenAI-compatible server, and the engines'
// own sign-in. Inputs are built once per opening, so polling never eats typing.

function renderEngineChip() {
  const e = S.info.engine;
  const label = e && e.kind === 'session' ? 'Claude Code session' : e && e.kind;
  $('#engine-chip').textContent = e ? [label, e.model, e.effort && `effort ${e.effort}`].filter(Boolean).join(' · ') : 'no engine';
}

function closeEngineDialog() {
  const d = S.engineDlg;
  if (!d) return;
  clearTimeout(d.loginTimer);
  d.el.remove();
  S.engineDlg = null;
}

function toggleEngineDialog() {
  if (S.engineDlg) return closeEngineDialog();
  const cur = S.info.engine || {};
  const d = S.engineDlg = {
    sel: cur.kind || 'codex', model: cur.model || '', effort: cur.effort || null,
    state: null, models: new Map(), loginTimer: null,
  };
  const input = (attrs, oninput) => {
    const el = h('input', { type: 'text', spellcheck: 'false', autocomplete: 'off', ...attrs });
    el.addEventListener('input', () => oninput(el.value));
    return el;
  };
  d.list = h('div', { class: 'engine-list', role: 'radiogroup', 'aria-label': 'Engine' });
  d.url = input({ class: 'engine-input', 'aria-label': 'OpenAI-compatible server URL', placeholder: 'https://api.openai.com/v1' }, () => {});
  d.key = input({ class: 'engine-input', type: 'password', 'aria-label': 'API key' }, () => {});
  d.openai = h('div', { class: 'engine-field engine-openai' },
    h('label', {}, 'Server', d.url),
    h('label', {}, 'API key', d.key),
    h('button', { class: 'btn small', type: 'button', onclick: () => loadModels('openai') }, 'List models'));
  d.modelSel = h('select', { class: 'engine-input', 'aria-label': 'Model' });
  d.modelSel.addEventListener('change', () => { d.model = d.modelSel.value; d.modelText.value = d.model; renderEfforts(); });
  d.modelText = input({ class: 'engine-input', 'aria-label': 'Model name', placeholder: 'or type a model name' }, v => {
    d.model = v.trim();
    renderModels();
  });
  d.modelText.value = d.model;
  d.modelNote = h('div', { class: 'hint' });
  d.efforts = h('div', { class: 'effort-list' });
  d.effortText = input({ class: 'effort-custom', 'aria-label': 'Other effort level', placeholder: 'other level' }, v => {
    d.effort = v.trim() || null;
    renderEfforts(false);
  });
  d.login = h('div', { class: 'engine-login' });
  d.code = input({ class: 'engine-input', 'aria-label': 'Code from the sign-in page', placeholder: 'Paste a code the page shows, if asked' }, () => {});
  d.code.addEventListener('keydown', ev => { if (ev.key === 'Enter') sendLoginCode(); });
  d.error = h('div', { class: 'engine-error', role: 'alert' });
  d.apply = h('button', { class: 'btn primary', type: 'button', onclick: applyEngine }, 'Apply');
  d.el = h('div', { class: 'modal', onclick: e => { if (e.target === d.el) closeEngineDialog(); } },
    h('div', { class: 'modal-box engine-box', role: 'dialog', 'aria-label': 'Engine' },
      h('div', { class: 'drawer-head' }, h('h2', {}, 'Engine'), h('span', { class: 'spacer' }),
        h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: closeEngineDialog }, '×')),
      h('div', { class: 'engine-body' },
        d.list,
        d.login,
        d.openai,
        h('div', { class: 'engine-field' }, h('span', { class: 'engine-label' }, 'Model'), d.modelSel, d.modelText),
        d.modelNote,
        h('div', { class: 'engine-field' }, h('span', { class: 'engine-label' }, 'Effort'), d.efforts, d.effortText),
        h('div', { class: 'hint' }, 'Applies to the next chat, summary and flows turns; running ones finish on their engine. A chat continued on another engine gets the conversation so far.'),
        d.error,
        h('div', { class: 'engine-actions' },
          h('span', { class: 'hint' }, 'Also saved as the default for later runs.'),
          h('span', { class: 'spacer' }),
          h('button', { class: 'btn', type: 'button', onclick: closeEngineDialog }, 'Cancel'),
          d.apply))));
  document.body.append(d.el);
  renderEngineDialog();
  refreshEngines();
}

async function refreshEngines() {
  const d = S.engineDlg;
  if (!d) return;
  try {
    d.state = await api('GET', '/api/engines', undefined, true);
  } catch (e) {
    if (S.engineDlg === d) d.error.textContent = e.message;
    return;
  }
  if (S.engineDlg !== d) return;
  if (!d.url.value) d.url.value = d.state.openai.base_url;
  d.key.placeholder = d.state.openai.has_key ? 'a key is set (leave empty to keep it)' : 'none (local servers rarely need one)';
  renderEngineDialog();
  if (!d.models.has(d.sel)) loadModels(d.sel);
  if (d.state.login && d.state.login.running) pollLogin();
}

function engineState(kind) {
  const d = S.engineDlg;
  return d.state && d.state.engines.find(e => e.kind === kind);
}

function renderEngineDialog() {
  const d = S.engineDlg;
  if (!d) return;
  const kinds = d.state ? d.state.engines : ['codex', 'claude', 'anthropic', 'openai'].map(kind => ({ kind }));
  d.list.replaceChildren(...kinds.map(e => {
    const inUse = S.info.engine && S.info.engine.kind === e.kind;
    const status = e.note == null ? h('span', { class: 'engine-note' }, 'checking…')
      : h('span', { class: `engine-note ${e.ready ? 'ok' : 'warn'}` }, e.note);
    const signIn = e.can_login && h('button', {
      class: 'btn small', type: 'button', onclick: ev => { ev.stopPropagation(); startLogin(e.kind); },
    }, e.ready ? 'Sign in again' : 'Sign in');
    return h('div', {
      class: `engine-row${d.sel === e.kind ? ' on' : ''}`, role: 'radio', tabindex: '0', 'data-kind': e.kind,
      'aria-checked': String(d.sel === e.kind), onclick: () => selectEngine(e.kind),
      onkeydown: ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); selectEngine(e.kind); } },
    },
    h('div', { class: 'engine-row-head' }, h('strong', {}, e.kind), inUse && h('span', { class: 'engine-inuse' }, 'in use'), status, h('span', { class: 'spacer' }), signIn),
    e.describe && h('div', { class: 'engine-desc' }, e.describe));
  }));
  d.openai.hidden = d.sel !== 'openai';
  renderModels();
  renderLogin();
}

function selectEngine(kind) {
  const d = S.engineDlg;
  if (d.sel === kind) return;
  const cur = S.info.engine || {};
  d.sel = kind;
  d.model = kind === cur.kind ? cur.model || '' : '';
  d.effort = kind === cur.kind ? cur.effort || null : null;
  d.modelText.value = d.model;
  d.error.textContent = '';
  renderEngineDialog();
  if (!d.models.has(kind)) loadModels(kind);
}

async function loadModels(kind) {
  const d = S.engineDlg;
  const body = { kind };
  if (kind === 'openai') {
    body.openai_base_url = d.url.value.trim() || null;
    if (d.key.value.trim()) body.openai_api_key = d.key.value.trim();
  }
  d.models.set(kind, { loading: true });
  renderModels();
  let entry;
  try {
    entry = { list: (await api('POST', '/api/models', body, true)).models || [] };
  } catch (e) {
    entry = { error: e.message };
  }
  if (S.engineDlg !== d) return;
  d.models.set(kind, entry);
  // A server with exactly one model: that is the one.
  if (d.sel === kind && !d.model && entry.list && entry.list.length === 1 && kind === 'openai') {
    d.model = entry.list[0].id;
    d.modelText.value = d.model;
  }
  renderModels();
}

// The model the selection resolves to (the engine's default when none is chosen).
function chosenModel() {
  const d = S.engineDlg;
  const entry = d.models.get(d.sel);
  const list = (entry && entry.list) || [];
  return list.find(m => m.id === d.model) || (!d.model && list.find(m => m.default)) || null;
}

function renderModels() {
  const d = S.engineDlg;
  if (!d) return;
  const entry = d.models.get(d.sel) || {};
  const list = entry.list || [];
  const opts = [h('option', { value: '' }, 'engine default')];
  for (const m of list) opts.push(h('option', { value: m.id }, m.label ? `${m.id} — ${m.label}` : m.id));
  if (d.model && !list.some(m => m.id === d.model)) opts.push(h('option', { value: d.model }, d.model));
  d.modelSel.replaceChildren(...opts);
  d.modelSel.value = d.model;
  d.modelNote.textContent = entry.loading ? 'Loading models…' : entry.error ? `Cannot list models: ${entry.error}` : '';
  renderEfforts();
}

function renderEfforts(syncText = true) {
  const d = S.engineDlg;
  const m = chosenModel();
  const engine = engineState(d.sel);
  const levels = [...(m && m.efforts && m.efforts.length ? m.efforts : (engine && engine.effort_levels) || [])];
  const choice = value => h('button', {
    class: `effort-item${(d.effort || null) === value ? ' on' : ''}`, type: 'button',
    title: value ? `Reason with effort ${value}` : 'The engine\'s own default',
    onclick: () => { d.effort = value; d.effortText.value = ''; renderEfforts(); },
  }, value || 'default');
  d.efforts.replaceChildren(choice(null), ...levels.map(choice));
  if (syncText) d.effortText.value = d.effort && !levels.includes(d.effort) ? d.effort : '';
}

function renderLogin() {
  const d = S.engineDlg;
  const run = d.state && d.state.login;
  if (!run || run.kind !== d.sel) {
    d.login.hidden = true;
    return;
  }
  d.login.hidden = false;
  const status = run.running ? `Signing in to ${run.kind}: finish in the browser.`
    : run.ok ? `Signed in to ${run.kind}.` : `Sign-in did not finish: ${run.error || 'failed'}`;
  const kids = [h('div', { class: `engine-login-status ${run.running ? '' : run.ok ? 'ok' : 'warn'}` }, status)];
  for (const url of run.links || []) {
    kids.push(h('a', { class: 'engine-link', href: url, target: '_blank', rel: 'noopener noreferrer' }, url));
  }
  if (run.lines && run.lines.length) kids.push(h('pre', { class: 'engine-login-out' }, run.lines.slice(-12).join('\n')));
  if (run.running) {
    kids.push(h('div', { class: 'engine-field' }, d.code,
      h('button', { class: 'btn small', type: 'button', onclick: sendLoginCode }, 'Send code'),
      h('button', { class: 'btn small', type: 'button', onclick: cancelLogin }, 'Cancel')));
  }
  // Keep the code box (and what is typed in it) across polls.
  const focused = document.activeElement === d.code;
  d.login.replaceChildren(...kids);
  if (focused) d.code.focus();
}

async function startLogin(kind) {
  const d = S.engineDlg;
  if (d.sel !== kind) selectEngine(kind);
  let r;
  try {
    r = await post('/api/login', { kind });
  } catch {
    return;
  }
  if (S.engineDlg !== d) return;
  d.state.login = r.login;
  d.code.value = '';
  renderLogin();
  pollLogin();
}

function pollLogin() {
  const d = S.engineDlg;
  clearTimeout(d.loginTimer);
  d.loginTimer = setTimeout(async () => {
    if (S.engineDlg !== d) return;
    let r;
    try {
      r = await api('GET', '/api/login', undefined, true);
    } catch {
      return pollLogin();
    }
    if (S.engineDlg !== d) return;
    d.state.login = r.login;
    renderLogin();
    if (r.login && r.login.running) pollLogin();
    else refreshEngines(); // signed in (or not): the status changed
  }, 1000);
}

async function sendLoginCode() {
  const d = S.engineDlg;
  const text = d.code.value.trim();
  if (!text) return;
  try {
    await post('/api/login/input', { text });
  } catch {
    return;
  }
  d.code.value = '';
}

async function cancelLogin() {
  try {
    await post('/api/login/cancel');
  } catch {
    return;
  }
  pollLogin();
}

async function applyEngine() {
  const d = S.engineDlg;
  const body = { kind: d.sel, model: d.model || null, effort: d.effort || null };
  if (d.sel === 'openai') {
    body.openai_base_url = d.url.value.trim() || null;
    if (d.key.value.trim()) body.openai_api_key = d.key.value.trim();
  }
  d.apply.disabled = true;
  d.apply.textContent = 'Starting…';
  d.error.textContent = '';
  let r;
  try {
    r = await api('POST', '/api/engine', body, true);
  } catch (e) {
    if (S.engineDlg !== d) return;
    d.error.textContent = e.message;
    d.apply.disabled = false;
    d.apply.textContent = 'Apply';
    return;
  }
  const { saved, save_error: saveError, ...engine } = r;
  S.info.engine = engine;
  renderEngineChip();
  closeEngineDialog();
  const what = [engine.kind === 'session' ? 'Claude Code session' : engine.kind, engine.model, engine.effort && `effort ${engine.effort}`].filter(Boolean).join(' · ');
  if (saveError) toast(`${what} for the next turns, but not saved as the default: ${saveError}`, 'warn', 9000);
  else toast(`${what} for the next turns${saved ? `, saved to ${saved}` : ''}`, 'ok', 3000);
}

function submittedNode() {
  const url = S.info.submitted;
  const local = S.info.mode === 'local';
  return h('div', { class: 'banner ok' },
    h('strong', {}, local ? 'Review saved' : 'Review submitted'), ' — ',
    /^https?:\/\//.test(url) ? h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, url) : h('code', {}, url),
    local && ' ',
    local && h('button', { class: 'link-btn', onclick: () => copyText(url, 'the path') }, 'Copy path'),
    local && S.review.saved && ' · ',
    local && S.review.saved && h('button', { class: 'link-btn', onclick: () => copyText(S.review.saved, 'the review') }, 'Copy Markdown'));
}

function copyText(text, what) {
  navigator.clipboard.writeText(text).then(() => toast(`Copied ${what}`, 'ok', 2000), () => toast(`Could not copy ${what}`, 'warn'));
}

function renderBanner() {
  const b = $('#banner');
  b.hidden = !S.info.submitted;
  b.replaceChildren(S.info.submitted ? submittedNode() : '');
}

// Review badge counts drafts that will be submitted (not those on excluded files).
function renderDraftCounts() {
  const n = S.drafts.filter(d => !S.excluded.has(d.path)).length;
  const badge = $('#draft-count');
  badge.textContent = n;
  badge.hidden = n === 0;
  const per = new Map();
  for (const d of S.drafts) per.set(d.path, (per.get(d.path) || 0) + 1);
  for (const fs of S.order) {
    const c = per.get(fs.path) || 0;
    fs.navBadge.textContent = c;
    fs.navBadge.hidden = c === 0;
  }
}

// ───────────── viewed files ─────────────
// A file is viewed while its diff is the one that was marked (the server's `sig`);
// a mark left on a since-changed diff shows as "changed since viewed". Viewed files
// collapse. Kept per PR in localStorage.

const viewedKey = () => `review-master:viewed:${prId()}`;
const isViewed = fs => S.viewed.get(fs.path) === fs.file.sig;
const viewedStale = fs => S.viewed.has(fs.path) && !isViewed(fs);

function setViewed(fs, on) {
  if (on) S.viewed.set(fs.path, fs.file.sig);
  else S.viewed.delete(fs.path);
  savePref(viewedKey(), Object.fromEntries(S.viewed));
  setCollapsed(fs, on);
  renderViewed();
}

// Collapsing a file whose header is stuck to the top would leave the reader
// somewhere below it; keep the header in place instead.
function setCollapsed(fs, collapsed) {
  const stuck = fs.section.isConnected && fs.section.getBoundingClientRect().top < $('#main').getBoundingClientRect().top;
  fs.collapsed = collapsed;
  fs.section.classList.toggle('collapsed', collapsed);
  fs.fold.setAttribute('aria-expanded', String(!collapsed));
  if (collapsed && stuck) fs.section.scrollIntoView({ block: 'start' });
  if (!collapsed) ensureLoaded(fs).catch(() => {});
}

function renderViewed() {
  let n = 0;
  for (const fs of S.order) {
    const on = isViewed(fs);
    if (on) n++;
    fs.viewedBox.checked = on;
    fs.nav.classList.toggle('viewed', on);
    fs.staleTag.hidden = !viewedStale(fs);
  }
  const total = S.order.length;
  $('#viewed-count').textContent = total ? `${n}/${total} viewed` : '';
  $('#viewed-bar').style.width = total ? `${(100 * n) / total}%` : '0';
  $('#viewed-progress').classList.toggle('done', total > 0 && n === total);
}

// ───────────── review scope: excluded files ─────────────
// Excluding takes changed files out of the review on the server (POST /api/scope):
// no sections or tree rows, not in chat context, drafts on them are not submitted.
// The server owns the excluded set; locally we only remember which controls
// (tests toggle, excluded directories) produced it, and re-derive them on load.

const TEST_DIRS = new Set(['tests', 'test', '__tests__', 'testdata', 'testing', 'spec', 'fixtures']);
const TEST_BASE = /(^test_.+\..+$)|(^.+_tests?\..+$)|(^.+_spec\..+$)|(^.+\.(test|spec)\..+$)|(^conftest\.py$)/;
// JVM test classes by name (ScalaTest/specs2/MUnit/JUnit conventions); sbt keeps integration tests in src/it.
const JVM_TEST = /^[A-Z]\w*(Spec|Suite|Test|Tests|IT)\.(scala|sc|java|kt|kts|groovy)$/;
const COPY_ICON = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true">' +
  '<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2"/></svg>';
const EYE_OFF = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true">' +
  '<path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8s-2.4 4.5-6.5 4.5S1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/><path d="M2.5 13.5l11-11"/></svg>';

function isTestPath(path) {
  const parts = path.toLowerCase().split('/');
  const base = parts.pop();
  return parts.some(p => TEST_DIRS.has(p)) || TEST_BASE.test(base) || JVM_TEST.test(splitPath(path)[1]) || /(^|\/)src\/it\//.test(path);
}

const underDir = (path, dir) => path.startsWith(dir);
const pathsUnder = dir => [...S.allPaths].filter(p => underDir(p, dir));
const testPaths = () => [...S.allPaths].filter(isTestPath);
const coveredByControls = p => (S.scope.tests && isTestPath(p)) || [...S.scope.dirs].some(d => underDir(p, d));

const prId = () => (S.info.pr ? `${S.info.pr.owner}/${S.info.pr.repo}${S.info.pr.number_label}` : `local:${S.info.branch}`);
// GitHub or GitLab; `kind` is "PR" / "MR" for short labels.
// Where a draft the diff cannot anchor ends up.
const unanchoredTo = () => forge().gitlab ? 'the review body' : 'a comment on its whole file';

const forge = () => {
  const pr = S.info && S.info.pr;
  const gitlab = !!pr && pr.forge === 'gitlab';
  return { gitlab, name: pr ? pr.forge_name : 'GitHub', noun: pr ? pr.noun : 'pull request', kind: gitlab ? 'MR' : 'PR' };
};

function scopePrefKey() {
  return `review-master:scope:${prId()}`;
}

function saveScopePrefs() {
  try {
    localStorage.setItem(scopePrefKey(), JSON.stringify({ tests: S.scope.tests, dirs: [...S.scope.dirs] }));
  } catch {
    /* storage unavailable: controls fall back to single-file entries on reload */
  }
}

// Re-derives the controls from the server's excluded set: a remembered control
// holds only while everything it covers is still excluded; the rest are single files.
function reconcileScope() {
  let prefs = {};
  try {
    prefs = JSON.parse(localStorage.getItem(scopePrefKey()) || '{}') || {};
  } catch {
    prefs = {};
  }
  const allOut = paths => paths.length > 0 && paths.every(p => S.excluded.has(p));
  // With no test files the toggle only folds inline test modules: nothing to check on the server.
  const tests = testPaths();
  S.scope.tests = !!prefs.tests && (tests.length === 0 || allOut(tests));
  const dirs = Array.isArray(prefs.dirs) ? prefs.dirs : [];
  S.scope.dirs = new Set(dirs.filter(d => typeof d === 'string' && allOut(pathsUnder(d))));
  S.scope.extra = new Set([...S.excluded].filter(p => !coveredByControls(p)));
}

function computeExcluded() {
  const out = new Set(S.scope.extra);
  if (S.scope.tests) for (const p of testPaths()) out.add(p);
  for (const d of S.scope.dirs) for (const p of pathsUnder(d)) out.add(p);
  return [...out].sort();
}

// Applies a control mutation on the server (one request at a time) and re-renders
// from the returned file list; reverts the controls when the request fails.
function changeScope(mutate, message = null) {
  const run = S.scopeChain.then(async () => {
    const prev = { tests: S.scope.tests, dirs: new Set(S.scope.dirs), extra: new Set(S.scope.extra) };
    mutate();
    let r;
    try {
      r = await post('/api/scope', { excluded: computeExcluded() });
    } catch {
      Object.assign(S.scope, prev);
      renderScopeControls();
      return false;
    }
    S.excluded = new Set(r.excluded || []);
    for (const f of r.files || []) S.allPaths.add(f.path);
    for (const p of S.excluded) S.allPaths.add(p);
    S.scope.extra = new Set([...S.scope.extra].filter(p => S.excluded.has(p)));
    saveScopePrefs();
    renderScope(r.files || []);
    if (prev.tests !== S.scope.tests) resetTestFolds();
    if (message) toast(typeof message === 'function' ? message() : message, 'info');
    return true;
  });
  S.scopeChain = run.catch(() => false);
  return run;
}

const setExcludeTests = on => changeScope(() => { S.scope.tests = on; });
const restoreBranch = dir => changeScope(() => S.scope.dirs.delete(dir), `Restored ${dir}`);
const restoreFile = path => changeScope(() => S.scope.extra.delete(path), `Restored ${path}`);
const excludeFile = path => changeScope(() => S.scope.extra.add(path));
const restoreAll = () => changeScope(() => {
  S.scope.tests = false;
  S.scope.dirs.clear();
  S.scope.extra.clear();
}, 'Restored all excluded files');

function excludeBranch(dir) {
  return changeScope(() => {
    for (const d of [...S.scope.dirs]) if (d.startsWith(dir)) S.scope.dirs.delete(d); // subsumed by the new one
    S.scope.dirs.add(dir);
  });
}

// A jump into an excluded file first brings it back: its excluded directory, the
// tests toggle, or the file itself. Resolves false when the restore failed.
function ensureInScope(path) {
  if (!S.excluded.has(path)) return Promise.resolve(true);
  const what = [];
  return changeScope(() => {
    for (const d of [...S.scope.dirs]) {
      if (underDir(path, d)) {
        S.scope.dirs.delete(d);
        what.push(d);
      }
    }
    if (S.scope.tests && isTestPath(path)) {
      S.scope.tests = false;
      what.push('test files');
    }
    if (S.scope.extra.delete(path) || !what.length) what.push(path);
  }, () => `Restored ${what.join(', ')}`);
}

function renderScopeControls() {
  const nTests = testPaths().length;
  const nInline = S.inlineTests.size;
  $('#hide-tests').checked = S.scope.tests;
  $('#test-count').textContent = nTests ? `Exclude tests · ${nTests}` : `Fold tests · ${nInline}`;
  $('#test-toggle').title = [
    nTests && 'Exclude test files from the review (drafts on them won\'t be submitted)',
    nInline && `fold the #[cfg(test)] modules in ${plural(nInline, 'file')}`,
  ].filter(Boolean).join('; ');
  $('#test-toggle').hidden = nTests + nInline === 0;
  if (S.scopePop) renderScopePop();
}

function toggleScopePop() {
  if (S.scopePop) return closeScopePop();
  S.scopePop = h('div', { class: 'scope-pop' });
  $('#sidebar .side-head').append(S.scopePop);
  renderScopePop();
}

function closeScopePop() {
  if (!S.scopePop) return;
  S.scopePop.remove();
  S.scopePop = null;
}

function renderScopePop() {
  const row = (label, restore) => h('li', {},
    h('span', { class: 'scope-label', title: label }, label),
    h('button', { class: 'icon-btn', title: 'Restore to the review', 'aria-label': `Restore ${label}`, onclick: restore }, '✕'));
  const rows = [];
  if (S.scope.tests && testPaths().length) rows.push(row(`Tests (${testPaths().length})`, () => setExcludeTests(false)));
  for (const d of [...S.scope.dirs].sort()) rows.push(row(`${d} (${pathsUnder(d).length})`, () => restoreBranch(d)));
  for (const p of [...S.scope.extra].sort()) rows.push(row(p, () => restoreFile(p)));
  if (!rows.length) return closeScopePop();
  S.scopePop.replaceChildren(
    h('div', { class: 'scope-pop-title' }, 'Excluded from review'),
    h('ul', {}, rows),
    h('button', { class: 'btn small', onclick: restoreAll }, 'Show all'));
}

// Directory tree of the files in review: { dirs: Map(name → node), files: [fs] }.
function fileTree(list) {
  const root = { dirs: new Map(), files: [] };
  for (const fs of list) {
    let node = root;
    for (const part of fs.path.split('/').slice(0, -1)) {
      if (!node.dirs.has(part)) node.dirs.set(part, { dirs: new Map(), files: [] });
      node = node.dirs.get(part);
    }
    node.files.push(fs);
  }
  return root;
}

// Shared by the sidebar and the main column so both list files in the same order.
const sortedDirs = node => [...node.dirs].sort((a, b) => a[0].localeCompare(b[0]));
const sortedFiles = node => [...node.files].sort((a, b) => a.path.localeCompare(b.path));

// Depth-first file order of the tree: directories first, then files.
function treeOrder(node, out = []) {
  for (const [, child] of sortedDirs(node)) treeOrder(child, out);
  out.push(...sortedFiles(node));
  return out;
}

// Files the sidebar filter keeps: every space-separated term must occur in the path.
function filteredFiles() {
  const terms = S.filter.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return S.order;
  return S.order.filter(fs => terms.every(t => fs.path.toLowerCase().includes(t)));
}

function buildSidebar() {
  const add = S.order.reduce((n, fs) => n + fs.file.additions, 0);
  const del = S.order.reduce((n, fs) => n + fs.file.deletions, 0);
  const out = S.excluded.size;
  $('#file-summary').replaceChildren(plural(S.order.length, 'file'), ' ', counts({ additions: add, deletions: del }),
    ...(out ? [' · ', h('button', { class: 'link-btn scope-link', title: 'Excluded files', onclick: toggleScopePop }, `${out} excluded`)] : []));
  const shown = filteredFiles();
  $('#file-list').replaceChildren(...(shown.length || !S.order.length
    ? treeItems(fileTree(shown), '')
    : [h('li', { class: 'empty' }, 'No files match the filter.')]));
}

// Sidebar tree items: directories first (single-child chains compressed into one
// row, e.g. "src/block_meta/"), then files; folding state lives in S.collapsed.
function treeItems(node, prefix) {
  const items = [];
  for (const [name, child] of sortedDirs(node)) {
    let label = `${name}/`;
    let dir = child;
    while (dir.dirs.size === 1 && !dir.files.length) {
      const [[next, sub]] = dir.dirs;
      label += `${next}/`;
      dir = sub;
    }
    const path = prefix + label;
    const li = h('li', { class: `tree-dir${S.collapsed.has(path) && !S.filter ? ' collapsed' : ''}` });
    const toggle = () => {
      const closed = !S.collapsed.delete(path);
      if (closed) S.collapsed.add(path);
      li.classList.toggle('collapsed', closed);
    };
    li.append(
      h('div', { class: 'dir-line' },
        h('button', { class: 'dir-row', title: path, onclick: toggle }, h('span', { class: 'chevron' }, '▾'), h('span', { class: 'dir-name' }, label)),
        h('button', { class: 'row-hide', title: 'Exclude from review', 'aria-label': `Exclude ${path} from the review`, onclick: () => excludeBranch(path), html: EYE_OFF })),
      h('ul', { class: 'tree' }, treeItems(dir, path)));
    items.push(li);
  }
  for (const fs of sortedFiles(node)) items.push(fs.nav);
  return items;
}

const posKey = () => `review-master:pos:${prId()}`;

function setCurrent(fs) {
  if (!fs || S.current === fs) return;
  if (S.current) S.current.nav.classList.remove('active');
  S.current = fs;
  try {
    sessionStorage.setItem(posKey(), fs.path); // a reload comes back to this file
  } catch {
    /* storage unavailable */
  }
  fs.nav.classList.add('active');
  fs.nav.scrollIntoView({ block: 'nearest' });
}

// Highlights the last file section whose top has reached the top of the main column
// (a small margin only: a collapsed file is 40px tall and must still be told apart).
function trackCurrent() {
  const top = $('#main').getBoundingClientRect().top + 10;
  let cur = null;
  for (const fs of S.order) {
    if (cur && fs.section.getBoundingClientRect().top > top) break;
    cur = fs;
  }
  setCurrent(cur);
}

function jumpToFile(fs) {
  closeViewer();
  fs.section.scrollIntoView({ block: 'start' });
  setCurrent(fs);
  ensureLoaded(fs).catch(() => {});
}

// ───────────────────────────── file sections ─────────────────────────────

function makeBox() {
  const remote = h('div', { class: 'box-drafts' });
  const findings = h('div', { class: 'box-drafts' });
  const drafts = h('div', { class: 'box-drafts' });
  const chips = h('div', { class: 'box-chips' });
  const composers = h('div', { class: 'box-composers' });
  return { root: h('div', { class: 'annot-box' }, remote, findings, drafts, chips, composers), remote, findings, drafts, chips, composers };
}
const boxEmpty = b => !b.remote.childElementCount && !b.findings.childElementCount && !b.drafts.childElementCount &&
  !b.chips.childElementCount && !b.composers.childElementCount;

// Box for comments whose anchor row is not part of the rendered table.
function makeNotes() {
  const b = makeBox();
  b.root.classList.add('file-notes');
  b.root.prepend(h('div', { class: 'notes-title' }, 'Comments on lines not shown in this view'));
  b.root.hidden = true;
  return b;
}

const fileTitle = f => (f.status === 'renamed' && f.old_path
  ? h('span', { class: 'rename' }, pathLabel(f.old_path), h('span', { class: 'arrow' }, ' → '), pathLabel(f.path))
  : pathLabel(f.path));

function makeFileState(f) {
  const fs = { file: f, path: f.path, idx: 0, diff: null, pane: null, loading: null, collapsed: false };
  fs.navBadge = h('span', { class: 'nav-drafts', title: 'your drafts', hidden: true });
  fs.navRemote = h('span', { class: 'nav-remote', title: `comment threads on the ${forge().noun}`, hidden: true });
  fs.navFindings = h('span', { class: 'nav-findings', title: 'open LLM findings', hidden: true });
  fs.nav = h('li', {},
    h('div', { class: 'file-line' },
      h('button', { class: 'file-item', title: f.path, onclick: () => jumpToFile(fs) },
        statusBadge(f.status), h('span', { class: 'path' }, h('span', { class: 'base' }, splitPath(f.path)[1])),
        h('span', { class: 'nav-check', title: 'viewed', 'aria-hidden': 'true' }, '✓'),
        fs.navFindings, fs.navRemote, fs.navBadge, counts(f)),
      h('button', { class: 'row-hide', title: 'Exclude from review', 'aria-label': `Exclude ${f.path} from the review`, onclick: () => excludeFile(f.path), html: EYE_OFF })));
  const deleted = f.status === 'deleted';
  const full = h('button', {
    class: 'btn small', disabled: deleted,
    title: deleted ? 'File was deleted; only the diff is available' : 'Open the whole file at HEAD',
    onclick: () => openViewer(f.path),
  }, 'Full file');
  fs.fold = h('button', {
    class: 'icon-btn file-fold', title: 'Collapse or expand (x)', 'aria-label': `Collapse or expand ${f.path}`, 'aria-expanded': 'true',
    onclick: () => setCollapsed(fs, !fs.collapsed),
  }, h('span', { class: 'chevron' }, '▾'));
  fs.viewedBox = h('input', { type: 'checkbox', onchange: () => setViewed(fs, fs.viewedBox.checked) });
  fs.staleTag = h('span', { class: 'tag tag-excluded', title: 'This diff is not the one you marked as viewed', hidden: true }, 'changed since viewed');
  const copy = h('button', {
    class: 'icon-btn copy-path', title: 'Copy path', 'aria-label': `Copy path ${f.path}`,
    onclick: () => navigator.clipboard.writeText(f.path).then(() => toast(`Copied ${f.path}`, 'ok', 2000), () => toast('Could not copy the path', 'warn')),
    html: COPY_ICON,
  });
  fs.head = h('div', { class: 'file-head' }, fs.fold, statusBadge(f.status), fileTitle(f), copy, counts(f), fs.staleTag, h('span', { class: 'spacer' }),
    isMdFile(f) && mdToggle(fs),
    h('label', { class: 'pill-toggle viewed-toggle', title: 'Mark as viewed and collapse (v)' }, fs.viewedBox, 'Viewed'), full);
  fs.notes = makeNotes();
  fs.body = h('div', { class: 'file-body' }, h('div', { class: 'placeholder' }, 'Loading…'));
  fs.section = h('section', { class: 'file' }, fs.head, fs.notes.root, fs.body);
  return fs;
}

// (Re)builds sections and the tree for the files in review scope, both in tree order;
// file states (loaded diffs, panes) are reused when a file comes back into scope.
function renderScope(files) {
  S.inlineTests = new Set(files.filter(f => f.inline_tests).map(f => f.path));
  closeSym();
  if (S.viewer && S.excluded.has(S.viewer.path)) closeViewer();
  if (S.sel && S.excluded.has(S.sel.pane.path)) clearSel();
  S.files = new Map();
  for (const f of files) {
    let fs = S.fileCache.get(f.path);
    if (!fs) {
      fs = makeFileState(f);
      S.fileCache.set(f.path, fs);
      if (isViewed(fs)) setCollapsed(fs, true);
    }
    S.files.set(f.path, fs);
  }
  S.order = treeOrder(fileTree(S.files.values()));
  S.order.forEach((fs, idx) => {
    fs.idx = idx;
    fs.section.dataset.idx = idx;
  });
  const wrap = $('#sections');
  if (S.order.length) wrap.replaceChildren(...S.order.map(fs => fs.section));
  else wrap.replaceChildren(h('div', { class: 'empty big' }, S.excluded.size ? 'All changed files are excluded from the review.' : 'No changed files.'));
  for (const fs of S.order) if (!fs.pane) S.io.observe(fs.section);
  if (S.current && !S.files.has(S.current.path)) {
    S.current.nav.classList.remove('active');
    S.current = null;
  }
  buildSidebar();
  renderScopeControls();
  renderViewed();
  renderDraftCounts();
  renderFindingControls();
  renderAllAnnotations();
  renderReviewDrafts();
  trackCurrent();
}

const fileOf = el => {
  const sec = el.closest('section.file');
  return sec ? S.order[+sec.dataset.idx] : null;
};

// A pane is one rendered code table — a section's diff or the file viewer — with
// its anchor-row index ("SIDE:line" → tr) and the annotation boxes inserted into it.
// `host` is the positioned element the selection popover is placed in.
const PANES = new WeakMap(); // table element → pane

function makePane(path, kind, table, notes, host) {
  const pane = {
    path, fs: S.files.get(path) || null, kind, table, notes, host,
    cols: kind === 'diff' ? 4 : 3, rows: new Map(), boxes: new Map(),
    folds: new Map(), // key → { key, bar, label, desc, open } (#[cfg(test)] folds)
    lastReveal: null, // row most recently jumped to; keeps its fold open when folds arrive late
  };
  for (const tr of table.tBodies[0].rows) {
    const d = tr.dataset;
    if (d.old) pane.rows.set(`LEFT:${d.old}`, tr);
    if (d.new) pane.rows.set(`RIGHT:${d.new}`, tr);
  }
  PANES.set(table, pane);
  return pane;
}

const paneOf = el => {
  const table = el.closest('table.code-table');
  return table ? PANES.get(table) : null;
};

function ensureLoaded(fs) {
  if (fs.pane) return Promise.resolve();
  if (!fs.loading) fs.loading = loadDiff(fs).finally(() => { fs.loading = null; });
  return fs.loading;
}

async function loadDiff(fs) {
  fs.body.classList.add('loading');
  try {
    fs.diff ??= await get(`/api/diff?path=${qpath(fs.path)}`);
  } catch (e) {
    fs.body.replaceChildren(h('div', { class: 'load-error' }, `Could not load diff: ${e.message} `,
      h('button', { class: 'btn small', onclick: () => ensureLoaded(fs).catch(() => {}) }, 'Retry')));
    throw e;
  } finally {
    fs.body.classList.remove('loading');
  }
  fs.pane = makePane(fs.path, 'diff', diffTable(fs), fs.notes, fs.section);
  if (fs.file.status !== 'deleted') warmLsp(fs.path);
  if (!isRendered(fs)) fs.body.replaceChildren(fs.pane.table);
  renderAnnotations(fs.pane);
  markEdits(fs.pane);
  if (fs.file.status !== 'deleted') attachFolds(fs.pane);
  if (isRendered(fs)) await showFileBody(fs);
}

// ───────────── word-level diff inside changed lines ─────────────
// A run of deleted lines directly followed by as many added lines is read as line-by-line
// edits; the tokens that differ within each pair are marked, unless the lines share too little.

const WORD_TOKENS = /[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu;
const INTRA_MAX_LEN = 600;
const INTRA_MIN_SHARED = 0.35; // fraction of the longer line's non-blank text both sides must share

// → [rangesInA, rangesInB] as [start, end) character offsets, or null.
function intraline(a, b) {
  if (a === b || a.length > INTRA_MAX_LEN || b.length > INTRA_MAX_LEN) return null;
  const ta = a.match(WORD_TOKENS) || [];
  const tb = b.match(WORD_TOKENS) || [];
  const n = ta.length;
  const m = tb.length;
  // Longest common subsequence of tokens; lcs[i][j] covers ta[i..] and tb[j..].
  const lcs = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) lcs[i][j] = ta[i] === tb[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  }
  const keepA = new Array(n).fill(false);
  const keepB = new Array(m).fill(false);
  let shared = 0;
  for (let i = 0, j = 0; i < n && j < m;) {
    if (ta[i] === tb[j]) {
      keepA[i] = keepB[j] = true;
      if (ta[i].trim()) shared += ta[i].length;
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) i++;
    else j++;
  }
  const solid = t => t.replace(/\s+/g, '').length;
  if (shared < INTRA_MIN_SHARED * Math.max(solid(a), solid(b))) return null;
  const ranges = (tokens, keep) => {
    const out = [];
    let pos = 0;
    let bridge = false; // only kept whitespace since the last range: join the next one to it
    tokens.forEach((t, k) => {
      if (!keep[k]) {
        if (bridge && out.length) out[out.length - 1][1] = pos + t.length;
        else out.push([pos, pos + t.length]);
        bridge = true;
      } else if (t.trim()) bridge = false;
      pos += t.length;
    });
    return out;
  };
  return [ranges(ta, keepA), ranges(tb, keepB)];
}

// Wraps character ranges of the raw text in <mark> inside its highlighted HTML
// (tags are skipped, an entity counts as one character).
function markRanges(html, ranges) {
  if (!ranges || !ranges.length) return html;
  let out = '';
  let pos = 0;
  let ri = 0;
  let open = false;
  for (const [tok] of html.matchAll(/<[^>]*>|&[#\w]+;|[^<&]+|[<&]/g)) {
    if (tok[0] === '<' && tok.length > 1) {
      if (open) out += '</mark>';
      open = false;
      out += tok;
      continue;
    }
    const entity = tok[0] === '&';
    const len = entity ? 1 : tok.length;
    for (let off = 0; off < len;) {
      while (ri < ranges.length && ranges[ri][1] <= pos) ri++;
      const r = ranges[ri];
      const inside = !!r && r[0] <= pos;
      const step = Math.min(len - off, r ? (inside ? r[1] : r[0]) - pos : len - off);
      if (inside !== open) out += inside ? '<mark class="intra">' : '</mark>';
      open = inside;
      out += entity ? tok : tok.slice(off, off + step);
      off += step;
      pos += step;
    }
  }
  return open ? `${out}</mark>` : out;
}

// line index in the hunk → ranges to mark, for paired deleted/added lines.
function intraMarks(lines) {
  const marks = new Map();
  for (let i = 0; i < lines.length;) {
    if (lines[i].k !== 'del') {
      i++;
      continue;
    }
    let d = i;
    while (d < lines.length && lines[d].k === 'del') d++;
    let a = d;
    while (a < lines.length && lines[a].k === 'add') a++;
    if (d - i === a - d) {
      for (let k = 0; k < d - i; k++) {
        const pair = intraline(lines[i + k].text, lines[d + k].text);
        if (!pair) continue;
        marks.set(i + k, pair[0]);
        marks.set(d + k, pair[1]);
      }
    }
    i = a;
  }
  return marks;
}

// ───────────── hidden context between hunks ─────────────
// A hunk header stands for the unchanged lines above its hunk ("gap"): new-file lines
// from..to, old numbers = new − delta. Its buttons reveal them from the head file, 20 at a
// time from either end or all at once; a "tail" row does the same below the last hunk.

const EXPAND_STEP = 20;
const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

// First/last old and new line numbers a hunk covers (an empty side starts after its anchor line).
function hunkSpan(header) {
  const m = HUNK_RE.exec(header);
  if (!m) return null;
  const oc = m[2] == null ? 1 : +m[2];
  const nc = m[4] == null ? 1 : +m[4];
  const os = oc ? +m[1] : +m[1] + 1;
  const ns = nc ? +m[3] : +m[3] + 1;
  return { os, oe: os + oc - 1, ns, ne: ns + nc - 1 };
}

// Cells of a gap row. kind: 'first' (above the first hunk), 'mid', 'tail' (below the last).
function gapCells(kind, from, to, header) {
  const n = to - from + 1;
  const btn = (how, label, title) => `<button class="gap-btn" type="button" data-expand="${how}" title="${title}" aria-label="${title}">${label}</button>`;
  let ctl = '';
  if (n > 0 && n <= EXPAND_STEP) ctl = btn('all', '↕', `Show the ${plural(n, 'hidden line')}`);
  else if (n > 0) {
    if (kind !== 'first') ctl += btn('down', '↓', `Show ${EXPAND_STEP} more lines below`);
    if (kind !== 'tail') ctl += btn('up', '↑', `Show ${EXPAND_STEP} more lines above`);
  }
  const all = n > 0 ? `<button class="link-btn" type="button" data-expand="all">${kind === 'tail' ? plural(n, 'more line') : plural(n, 'hidden line')}</button>` : '';
  return `<td class="ln gap-ctl" colspan="2">${ctl}</td><td class="mk"></td><td class="code">${esc(header)}${header && all ? ' · ' : ''}${all}</td>`;
}

const gapRow = (kind, from, to, delta, header) =>
  `<tr class="hunk" data-kind="${kind}" data-from="${from}" data-to="${to}" data-delta="${delta}" data-header="${esc(header)}">${gapCells(kind, from, to, header)}</tr>`;

async function expandGap(pane, tr, how) {
  let src = S.sources.get(pane.path);
  if (!src) {
    src = await get(`/api/source?path=${qpath(pane.path)}`);
    S.sources.set(pane.path, src);
  }
  if (!tr.isConnected) return; // expanded by another click meanwhile
  const lines = src.text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const { kind } = tr.dataset;
  const delta = +tr.dataset.delta;
  let from = +tr.dataset.from;
  let to = Math.min(+tr.dataset.to, lines.length);
  const take = how === 'all' ? to - from + 1 : Math.min(EXPAND_STEP, to - from + 1);
  const first = how === 'up' ? to - take + 1 : from;
  const lang = lines.length <= HL_LINE_LIMIT ? langForPath(pane.path) : null;
  let html = '';
  for (let n = first; n < first + take; n++) {
    html += `<tr class="ln-row ctx" data-old="${n - delta}" data-new="${n}"><td class="ln">${n - delta}</td><td class="ln">${n}</td>` +
      `<td class="mk"></td><td class="code">${hlCode(lines[n - 1], lang)}</td></tr>`;
  }
  // Lines grown upwards from a hunk go below its header; the others above it.
  const below = how === 'up';
  tr.insertAdjacentHTML(below ? 'afterend' : 'beforebegin', html);
  const fold = tr.dataset.fold && pane.folds.get(tr.dataset.fold); // a header inside a test fold: so are its lines
  let row = tr;
  for (let k = 0; k < take; k++) {
    row = below ? row.nextElementSibling : row.previousElementSibling;
    pane.rows.set(`LEFT:${row.dataset.old}`, row);
    pane.rows.set(`RIGHT:${row.dataset.new}`, row);
    if (fold) {
      row.dataset.fold = fold.key;
      row.hidden = !fold.open;
    }
  }
  if (how === 'up') to -= take;
  else from += take;
  if (from > to) tr.remove();
  else {
    Object.assign(tr.dataset, { from, to });
    tr.innerHTML = gapCells(kind, from, to, tr.dataset.header);
  }
  renderAnnotations(pane); // comments on the revealed lines move out of the notes box
}

function diffTable(fs) {
  const hunks = fs.diff.hunks || [];
  const total = hunks.reduce((n, hk) => n + hk.lines.length, 0);
  const lang = total <= HL_LINE_LIMIT ? langForPath(fs.path) : null;
  const rows = [];
  const expandable = fs.file.status !== 'deleted' && fs.diff.new_lines != null;
  let prev = null; // span of the hunk above
  for (const hk of hunks) {
    const marks = total <= HL_LINE_LIMIT ? intraMarks(hk.lines) : new Map();
    const span = expandable ? hunkSpan(hk.header) : null;
    if (span) {
      const from = prev ? prev.ne + 1 : 1;
      rows.push(gapRow(prev ? 'mid' : 'first', from, span.ns - 1, span.ns - span.os, hk.header));
      prev = span;
    } else rows.push(`<tr class="hunk"><td class="ln"></td><td class="ln"></td><td class="mk"></td><td class="code">${esc(hk.header)}</td></tr>`);
    const m = /\+(\d+)/.exec(hk.header);
    let lastNew = m ? +m[1] - 1 : 0; // new-file line preceding the current row, for deleted-line jumps
    hk.lines.forEach((l, li) => {
      let attrs = '';
      if (l.old != null) attrs += ` data-old="${l.old}"`;
      if (l.new != null) attrs += ` data-new="${l.new}"`;
      if (l.k === 'del') attrs += ` data-after="${lastNew}"`;
      if (l.new != null) lastNew = l.new;
      rows.push(`<tr class="ln-row ${l.k}"${attrs}><td class="ln">${l.old ?? ''}</td><td class="ln">${l.new ?? ''}</td>` +
        `<td class="mk">${MARK[l.k] ?? ''}</td><td class="code">${markRanges(hlCode(l.text, lang), marks.get(li))}</td></tr>`);
    });
  }
  if (prev && prev.ne < fs.diff.new_lines) rows.push(gapRow('tail', prev.ne + 1, fs.diff.new_lines, prev.ne - prev.oe, ''));
  if (!hunks.length) rows.push('<tr class="note"><td colspan="4">No textual changes (binary file or mode change).</td></tr>');
  return h('table', {
    class: 'code-table diff',
    html: '<colgroup><col class="c-ln"><col class="c-ln"><col class="c-mk"><col></colgroup>' +
      `<tbody>${rows.join('')}</tbody>`,
  });
}

function fullTable(path, src) {
  let text = src.text || '';
  if (text.endsWith('\n')) text = text.slice(0, -1);
  const lines = text ? text.split('\n') : [];
  const lang = lines.length <= HL_LINE_LIMIT ? hlLang(src.lang) || langForPath(path) : null;
  const html = hlLines(lines, lang);
  const added = new Set(src.added || []);
  const delAfter = src.deleted_after || {};
  const marker = n => {
    const c = +(delAfter[n] || 0);
    return c > 0
      ? `<tr class="del-marker" data-after="${n}" title="Show in diff"><td class="ln"></td><td class="mk">−</td><td class="code">··· ${plural(c, 'deleted line')}</td></tr>`
      : '';
  };
  const rows = [marker(0)];
  html.forEach((code, i) => {
    const n = i + 1;
    rows.push(`<tr class="ln-row${added.has(n) ? ' add' : ''}" data-new="${n}"><td class="ln">${n}</td><td class="mk">${added.has(n) ? '+' : ''}</td><td class="code">${code}</td></tr>`);
    rows.push(marker(n));
  });
  if (!lines.length) rows.push('<tr class="note"><td colspan="3">Empty file.</td></tr>');
  return h('table', {
    class: 'code-table full',
    html: `<colgroup><col class="c-ln"><col class="c-mk"><col></colgroup><tbody>${rows.join('')}</tbody>`,
  });
}

// Flashes lines from..to, unfolding any #[cfg(test)] fold that hides them.
function flashRange(pane, side, from, to) {
  for (let l = from; l <= (to ?? from); l++) {
    const tr = pane.rows.get(anchorKey(side, l));
    if (!tr) continue;
    unfoldRow(pane, tr);
    flash(tr);
  }
}

// ───────────── #[cfg(test)] folds ─────────────
// Ranges come from GET /api/folds (language server or text scan, can be slow): fetched
// lazily once per Rust file and applied to already-rendered tables when they arrive.
// One bar per range in both views (the diff fold may start mid-hunk and span hunks).
// Default: collapsed while "Exclude tests" is on, else open; flipping the toggle resets
// every fold to that default and clears per-fold overrides (bar clicks, jumps), which
// are remembered per PR, keyed by range start.

const foldPrefKey = () => `review-master:folds:${prId()}`;

function loadFoldPrefs() {
  try {
    const saved = JSON.parse(localStorage.getItem(foldPrefKey()) || '{}');
    S.foldOverrides = new Map(saved && typeof saved === 'object' && !Array.isArray(saved)
      ? Object.entries(saved).filter(([, open]) => typeof open === 'boolean')
      : []);
  } catch {
    S.foldOverrides = new Map();
  }
}

function saveFoldPrefs() {
  try {
    localStorage.setItem(foldPrefKey(), JSON.stringify(Object.fromEntries(S.foldOverrides)));
  } catch {
    /* storage unavailable */
  }
}

// Sorted, valid ranges with nested ones dropped (the outermost range folds them).
function normalizeFolds(list) {
  const out = [];
  const valid = (Array.isArray(list) ? list : []).filter(r => Array.isArray(r) && r[0] > 0 && r[1] >= r[0]);
  for (const [s, e] of valid.sort((a, b) => a[0] - b[0] || b[1] - a[1])) {
    const last = out[out.length - 1];
    if (!last || s > last[1]) out.push([s, e]);
  }
  return out;
}

// One request per file per page load: the promise (including a failed, empty result)
// stays cached, so re-renders and viewer opens never refetch.
function fetchFolds(path) {
  if (!/\.rs$/i.test(path)) return Promise.resolve([]);
  let p = S.foldCache.get(path);
  if (!p) {
    p = api('GET', `/api/folds?path=${qpath(path)}`, undefined, true)
      .then(r => normalizeFolds(r && r.test_folds))
      .catch(() => []);
    S.foldCache.set(path, p);
  }
  return p;
}

async function attachFolds(pane) {
  const ranges = await fetchFolds(pane.path);
  if (!ranges.length || pane.folds.size) return;
  if (pane.kind === 'full') foldFullRows(pane, ranges);
  else foldDiffRows(pane, ranges);
  for (const f of pane.folds.values()) {
    const keepOpen = pane.lastReveal && pane.lastReveal.dataset.fold === f.key;
    const open = keepOpen || (S.foldOverrides.get(`${pane.path}|${f.key}`) ?? !S.scope.tests);
    if (!open) setFold(pane, f.key, false, false);
    else updateFoldBar(f);
  }
}

// Tests toggle flipped: every rendered fold goes to the new default, overrides are dropped.
function resetTestFolds() {
  S.foldOverrides.clear();
  saveFoldPrefs();
  const panes = [...S.fileCache.values()].map(fs => fs.pane);
  if (S.viewer) panes.push(S.viewer.pane);
  for (const pane of panes) {
    if (!pane) continue;
    for (const key of pane.folds.keys()) setFold(pane, key, !S.scope.tests, false);
  }
}

function foldFullRows(pane, ranges) {
  const markers = new Map();
  for (const tr of pane.table.querySelectorAll('tr.del-marker')) markers.set(+tr.dataset.after, tr);
  for (const [s, e] of ranges) {
    const first = pane.rows.get(`RIGHT:${s}`);
    if (!first) continue;
    const key = `full:${s}`;
    let n = 0;
    for (let l = s; l <= e; l++) {
      const tr = pane.rows.get(`RIGHT:${l}`);
      if (!tr) break;
      tr.dataset.fold = key;
      n++;
      if (l < e && markers.has(l)) markers.get(l).dataset.fold = key;
    }
    addFoldBar(pane, key, first, plural(n, 'line'));
  }
}

// Diff: per range, the rows whose new line lies inside it (deleted rows: between two
// in-range lines), widened over adjacent whitespace-only rows. The fold covers the
// contiguous span, so it can start mid-hunk and swallows hunk separators within it.
function foldDiffRows(pane, ranges) {
  const rows = [...pane.table.tBodies[0].rows].filter(tr => tr.classList.contains('ln-row') || tr.classList.contains('hunk'));
  const isLine = tr => tr.classList.contains('ln-row');
  const blank = tr => isLine(tr) && !tr.dataset.fold && !tr.cells[3].textContent.trim();
  for (const [s, e] of ranges) {
    const inside = tr => {
      if (!isLine(tr)) return false;
      if (tr.dataset.new) return +tr.dataset.new >= s && +tr.dataset.new <= e;
      const after = +tr.dataset.after;
      return s <= after && after < e;
    };
    let first = rows.findIndex(inside);
    if (first < 0) continue;
    let last = rows.findLastIndex(inside);
    while (first > 0 && blank(rows[first - 1])) first--;
    while (last < rows.length - 1 && blank(rows[last + 1])) last++;
    const key = `diff:${s}`;
    let lines = 0;
    let add = 0;
    let del = 0;
    for (let i = first; i <= last; i++) {
      const tr = rows[i];
      tr.dataset.fold = key;
      if (!isLine(tr)) continue;
      lines++;
      if (tr.classList.contains('add')) add++;
      else if (tr.classList.contains('del')) del++;
    }
    addFoldBar(pane, key, rows[first], `${plural(lines, 'line')}, +${add} −${del}`);
  }
}

function addFoldBar(pane, key, before, desc) {
  const label = h('span', { class: 'fold-label' });
  const bar = h('tr', { class: 'fold-bar', 'data-fold-bar': key, title: 'Fold or unfold this #[cfg(test)] code' },
    h('td', { colspan: String(pane.cols) }, label));
  before.before(bar);
  pane.folds.set(key, { key, bar, label, desc, open: true });
}

// Rows a fold hides: its tagged rows plus annotation rows (drafts, chips) anchored on them.
function foldRows(f) {
  const rows = [];
  for (let tr = f.bar.nextElementSibling; tr; tr = tr.nextElementSibling) {
    if (tr.dataset.fold !== f.key && !(rows.length && tr.classList.contains('annot'))) break;
    rows.push(tr);
  }
  return rows;
}

function setFold(pane, key, open, persist = true) {
  const f = pane.folds.get(key);
  if (!f) return;
  f.open = open;
  const rows = foldRows(f);
  for (const tr of rows) tr.hidden = !open;
  if (persist) {
    S.foldOverrides.set(`${pane.path}|${key}`, open);
    saveFoldPrefs();
  }
  updateFoldBar(f, rows);
}

// Closed bars also count the drafts/chats they hide; clicking the bar unfolds them.
function updateFoldBar(f, rows = null) {
  const hidden = f.open ? 0 : (rows || foldRows(f))
    .reduce((n, tr) => n + (tr.classList.contains('annot') ? tr.querySelectorAll('.card, .thread-chip, .composer').length : 0), 0);
  f.bar.classList.toggle('closed', !f.open);
  f.label.textContent = `${f.open ? '▾' : '▸'} #[cfg(test)] · ${f.desc}${hidden ? ` · ${plural(hidden, 'comment')}` : ''}`;
}

// After annotations re-render: new annotation rows inside closed folds stay hidden.
function refreshFolds(pane) {
  for (const f of pane.folds.values()) {
    if (f.open) continue;
    const rows = foldRows(f);
    for (const tr of rows) tr.hidden = true;
    updateFoldBar(f, rows);
  }
}

// Jump targets inside a closed fold open it first.
function unfoldRow(pane, tr) {
  if (pane.kind === 'diff' && pane.fs && pane.fs.collapsed) setCollapsed(pane.fs, false);
  pane.lastReveal = tr;
  const f = tr.dataset.fold && pane.folds.get(tr.dataset.fold);
  if (f && !f.open) setFold(pane, f.key, true);
}

// ───────────── rendered Markdown files ─────────────
// Changed Markdown files show rendered by default: the HEAD version through marked
// (GitHub-flavoured), sanitized by DOMPurify, ```mermaid blocks drawn by Mermaid
// (loaded on first use). Blocks with added lines are marked, removed text sits where
// it was. Rendered/Diff in the file header switches; the line diff is where comments,
// selections and jumps happen, and those switch to it by themselves.

const MD_FILE = /\.(md|markdown|mdown|mkd|mdx)$/i;
const isMdFile = f => MD_FILE.test(f.path);
const mdViewKey = () => `review-master:md-diff:${prId()}`;
// Markdown files the reviewer switched to the line diff (rendered is the default).
const mdDiffSet = () => (S.mdDiff ??= new Set(loadPref(mdViewKey(), [])));
const isRendered = fs => !!fs.mdToggle && fs.mdView === 'rendered';

function mdToggle(fs) {
  const btn = (view, label, title) => h('button', {
    class: 'btn small', type: 'button', 'data-view': view, title, onclick: () => setMdView(fs, view, true),
  }, label);
  fs.mdView = mdDiffSet().has(fs.path) ? 'diff' : 'rendered';
  fs.mdToggle = h('span', { class: 'seg md-toggle', role: 'group', 'aria-label': 'Markdown view' },
    btn('rendered', 'Rendered', 'Show the Markdown rendered'), btn('diff', 'Diff', 'Show the line diff (comments and selections happen there)'));
  renderMdToggle(fs);
  return fs.mdToggle;
}

function renderMdToggle(fs) {
  for (const b of fs.mdToggle.children) {
    const on = b.dataset.view === fs.mdView;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  }
}

// remember: the reviewer chose it (kept across reloads); jumps into the diff do not.
async function setMdView(fs, view, remember = false) {
  if (!fs.mdToggle) return;
  fs.mdView = view;
  if (remember) {
    const set = mdDiffSet();
    if (view === 'diff') set.add(fs.path);
    else set.delete(fs.path);
    savePref(mdViewKey(), [...set]);
  }
  renderMdToggle(fs);
  if (fs.pane) await showFileBody(fs);
}

// Puts the file's current view (rendered Markdown or the diff table) in its body.
async function showFileBody(fs) {
  if (!isRendered(fs)) {
    if (fs.pane.table.parentNode !== fs.body) fs.body.replaceChildren(fs.pane.table);
    return;
  }
  if (!fs.md) {
    try {
      fs.md = await buildMdDoc(fs);
    } catch (e) {
      fs.md = { el: h('div', { class: 'load-error' }, `Cannot render this file: ${e.message} `,
        h('button', { class: 'btn small', onclick: () => setMdView(fs, 'diff', true) }, 'Show diff')), note: null };
    }
  }
  if (!isRendered(fs)) return; // switched while it rendered
  fs.body.replaceChildren(fs.md.el);
  renderMdNote(fs);
  drawMermaid(fs.md.el);
}

// Rendered view: how many comments, drafts, findings and chats wait in the diff.
function renderMdNote(fs) {
  const note = fs.md && fs.md.note;
  if (!note || !fs.pane) return;
  let n = 0;
  for (const b of fs.pane.boxes.values()) {
    n += b.remote.childElementCount + b.findings.childElementCount + b.drafts.childElementCount + b.chips.childElementCount + b.composers.childElementCount;
  }
  note.hidden = !n;
  note.replaceChildren(n === 1 ? 'A comment, draft or chat on this file is in the diff view. ' : `${n} comments, drafts or chats on this file are in the diff view. `,
    h('button', { class: 'link-btn', onclick: () => setMdView(fs, 'diff', true) }, 'Show diff'));
}

// Removed lines of the diff, by the new-file line they followed (as the diff table counts).
function removedRuns(diff) {
  const runs = new Map();
  for (const hk of diff.hunks || []) {
    const m = /\+(\d+)/.exec(hk.header);
    let last = m ? +m[1] - 1 : 0;
    for (const l of hk.lines) {
      if (l.k === 'del') {
        if (!runs.has(last)) runs.set(last, []);
        runs.get(last).push(l.text);
      }
      if (l.new != null) last = l.new;
    }
  }
  return runs;
}

const MD_SANITIZE = { FORBID_TAGS: ['style', 'form', 'button', 'textarea', 'select'], FORBID_ATTR: ['style'] };

// Markdown → blocks with their HEAD line ranges: [{ html, start, end }].
function mdBlocks(text) {
  const tokens = marked.lexer(text, { gfm: true });
  const blocks = [];
  let line = 1;
  for (const tok of tokens) {
    const start = line;
    const raw = tok.raw || '';
    line += (raw.match(/\n/g) || []).length;
    if (tok.type === 'space') continue;
    const end = start + (raw.replace(/\n+$/, '').match(/\n/g) || []).length;
    const one = [tok];
    one.links = tokens.links;
    blocks.push({ html: marked.parser(one, { gfm: true }), start, end });
  }
  return blocks;
}

const mdHtml = text => marked.parse(text, { gfm: true, async: false });

async function buildMdDoc(fs) {
  if (!window.marked || !window.DOMPurify) throw new Error('the Markdown renderer did not load');
  const runs = removedRuns(fs.diff);
  const deleted = fs.file.status === 'deleted';
  const parts = [];
  const removedHtml = lines => `<div class="md-removed"><div class="md-removed-label">Removed</div>${mdHtml(lines.join('\n'))}</div>`;
  if (deleted) {
    parts.push(removedHtml([...runs.values()].flat()));
  } else {
    const src = await api('GET', `/api/source?path=${qpath(fs.path)}`, undefined, true);
    const added = new Set(fs.file.status === 'added' ? [] : src.added || []);
    const pending = [...runs.entries()].sort((a, b) => a[0] - b[0]);
    const flushBefore = line => {
      while (pending.length && pending[0][0] < line) parts.push(removedHtml(pending.shift()[1]));
    };
    for (const b of mdBlocks(src.text || '')) {
      flushBefore(b.start);
      let changed = false;
      for (let l = b.start; l <= b.end && !changed; l++) changed = added.has(l);
      parts.push(`<div class="md-block${changed ? ' md-changed' : ''}" data-start="${b.start}" data-end="${b.end}">${b.html}</div>`);
    }
    flushBefore(Infinity);
  }
  const doc = h('div', { class: 'md-doc', html: DOMPurify.sanitize(parts.join(''), MD_SANITIZE) });
  finishMdDoc(fs, doc);
  const note = h('div', { class: 'md-note', hidden: true });
  return { el: h('div', { class: 'md-view' }, note, doc), note };
}

// A path relative to the Markdown file (or the repository root for "/…"), or null
// for URLs and in-page anchors.
function repoPath(base, ref) {
  if (!ref || /^([a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref)) return null;
  const clean = ref.split(/[?#]/)[0];
  const parts = clean.startsWith('/') ? [] : base.split('/').slice(0, -1);
  for (const seg of clean.split('/')) {
    let s;
    try {
      s = decodeURIComponent(seg);
    } catch {
      s = seg;
    }
    if (s === '..') parts.pop();
    else if (s && s !== '.') parts.push(s);
  }
  return parts.join('/') || null;
}

const mdSlug = text => text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s/g, '-');

// Code blocks of rendered Markdown: ```mermaid becomes a placeholder drawMermaid fills,
// the rest is highlighted.
function prepCodeBlocks(doc) {
  for (const code of doc.querySelectorAll('pre > code')) {
    const lang = ((code.className.match(/language-([\w+#.-]+)/) || [])[1] || '').toLowerCase();
    const pre = code.parentElement;
    if (lang === 'mermaid') {
      const box = h('div', { class: 'mermaid-box' });
      box.dataset.src = code.textContent;
      pre.replaceWith(box);
    } else {
      pre.classList.add('md-code');
      code.innerHTML = hlCode(code.textContent, hlLang(lang));
    }
  }
}

// Code highlighting, Mermaid placeholders, repository images and links, heading anchors,
// and Comment buttons on blocks the diff has lines of.
function finishMdDoc(fs, doc) {
  prepCodeBlocks(doc);
  for (const img of doc.querySelectorAll('img[src]')) {
    const path = repoPath(fs.path, img.getAttribute('src'));
    if (path) img.src = `/api/image?path=${qpath(path)}`;
    img.loading = 'lazy';
  }
  for (const a of doc.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href');
    const path = repoPath(fs.path, href);
    if (path) {
      a.className = 'code-ref';
      a.dataset.path = path;
      a.dataset.line = '1';
      a.href = '#';
    } else if (href.startsWith('#')) {
      a.dataset.anchor = mdSlug(decodeURIComponent(href.slice(1)));
    } else {
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    }
  }
  for (const hd of doc.querySelectorAll('h1, h2, h3, h4, h5, h6')) hd.dataset.slug = mdSlug(hd.textContent);
  doc.addEventListener('click', e => {
    const a = e.target.closest('a[data-anchor]');
    if (!a) return;
    e.preventDefault();
    const target = doc.querySelector(`[data-slug="${CSS.escape(a.dataset.anchor)}"]`);
    if (target) target.scrollIntoView({ block: 'start' });
  });
  for (const block of doc.querySelectorAll('.md-block')) {
    const lines = mdBlockRows(fs, block);
    if (!lines.length) continue;
    block.prepend(h('button', {
      class: 'md-comment', type: 'button', title: 'Comment on or ask about these lines (in the diff)',
      onclick: () => commentOnMdBlock(fs, block),
    }, 'Comment'));
  }
}

// HEAD lines of a block that the diff shows (only those can carry a comment).
function mdBlockRows(fs, block) {
  const lines = [];
  for (let l = +block.dataset.start; l <= +block.dataset.end; l++) if (fs.pane.rows.has(`RIGHT:${l}`)) lines.push(l);
  return lines;
}

// A block's Comment: the diff with its lines selected and the Comment/Ask popover open.
async function commentOnMdBlock(fs, block) {
  const lines = mdBlockRows(fs, block);
  if (!lines.length) return;
  await setMdView(fs, 'diff');
  const from = lines[0];
  const to = lines[lines.length - 1];
  const tr = fs.pane.rows.get(`RIGHT:${to}`);
  unfoldRow(fs.pane, tr);
  setSel(fs.pane, 'RIGHT', from, to);
  fs.pane.rows.get(`RIGHT:${from}`).scrollIntoView({ block: 'center' });
  const gutter = tr.cells[1].getBoundingClientRect();
  showPopover(tr.getBoundingClientRect().bottom, gutter.right + 8);
}

let mermaidLoad = null;
let mermaidSeq = 0;

function loadMermaid() {
  mermaidLoad ??= new Promise((resolve, reject) => {
    const s = h('script', { src: '/vendor/mermaid.js' });
    s.onload = () => {
      const dark = window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches;
      mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: dark ? 'dark' : 'default' });
      resolve(mermaid);
    };
    s.onerror = () => {
      mermaidLoad = null;
      reject(new Error('Mermaid did not load'));
    };
    document.head.append(s);
  });
  return mermaidLoad;
}

// Draws the diagrams not drawn yet; a diagram that does not parse shows its error and source.
async function drawMermaid(root) {
  const boxes = [...root.querySelectorAll('.mermaid-box:not([data-drawn])')];
  if (!boxes.length) return;
  for (const box of boxes) box.dataset.drawn = 'pending';
  let m;
  try {
    m = await loadMermaid();
  } catch (e) {
    for (const box of boxes) mermaidFailed(box, e.message);
    return;
  }
  for (const box of boxes) {
    const id = `mermaid-${++mermaidSeq}`;
    // Mermaid lays the diagram out in a scratch element; keep it off screen, not at the
    // bottom of the page.
    const scratch = h('div', { class: 'mermaid-scratch', 'aria-hidden': 'true' });
    document.body.append(scratch);
    try {
      const { svg } = await m.render(id, box.dataset.src, scratch);
      box.innerHTML = svg;
      box.dataset.drawn = 'ok';
    } catch (e) {
      mermaidFailed(box, (e && e.message) || String(e));
    } finally {
      scratch.remove(); // with the error diagram Mermaid leaves behind on a failure
    }
  }
}

function mermaidFailed(box, message) {
  box.dataset.drawn = 'error';
  box.replaceChildren(h('div', { class: 'mermaid-error' }, `Mermaid: ${message.split('\n')[0]}`),
    h('pre', { class: 'md-code' }, h('code', {}, box.dataset.src)));
}

// ───────────────────────────── file viewer ─────────────────────────────
// Overlay with a whole HEAD file: a changed file (added-line tints, deleted-line
// markers) or any other file of the checkout, e.g. one referenced by a chat answer.

async function openViewer(path, target = null) {
  const fs = S.files.get(path) || null;
  if (fs && fs.file.status === 'deleted') return;
  closeViewer();
  clearSel();
  const v = { path, fs, pane: null, lsp: null, outline: [], outlineFrom: 'patterns', lspOutline: false, outlineEl: null, renderOutline: null };
  S.viewer = v;
  const scroll = $('#viewer-scroll');
  v.lspChip = h('span', { class: 'chip lsp-chip', hidden: true });
  v.outlineBtn = h('button', { class: 'btn small outline-btn', title: 'Go to symbol', onclick: () => toggleOutline(v) }, 'Outline');
  v.backBtn = h('button', { class: 'icon-btn nav-btn', title: 'Back (Alt+←)', 'aria-label': 'Back', onclick: () => navStep(-1) }, '‹');
  v.fwdBtn = h('button', { class: 'icon-btn nav-btn', title: 'Forward (Alt+→)', 'aria-label': 'Forward', onclick: () => navStep(1) }, '›');
  $('#viewer-head').replaceChildren(
    v.backBtn, v.fwdBtn,
    fs ? statusBadge(fs.file.status) : '',
    fs ? fileTitle(fs.file) : pathLabel(path),
    fs ? counts(fs.file) : h('span', { class: 'chip' }, 'not changed in this PR'),
    h('span', { class: 'spacer' }),
    v.lspChip,
    v.outlineBtn,
    h('button', { class: 'btn small', onclick: closeViewer }, 'Close'));
  updateNavButtons();
  scroll.replaceChildren(h('div', { class: 'placeholder' }, 'Loading…'));
  $('#viewer').hidden = false;
  let src = S.sources.get(path);
  if (!src) {
    try {
      src = await get(`/api/source?path=${qpath(path)}`);
    } catch {
      if (S.viewer === v) closeViewer();
      return;
    }
    S.sources.set(path, src);
  }
  if (S.viewer !== v) return;
  v.pane = makePane(path, 'full', fullTable(path, src), makeNotes(), scroll);
  v.outline = guessOutline((src.text || '').split('\n'), path);
  scroll.replaceChildren(v.pane.notes.root, v.pane.table);
  scroll.scrollTop = 0;
  renderAnnotations(v.pane);
  attachFolds(v.pane);
  watchViewerLsp(v);
  if (!target) return;
  const tr = v.pane.rows.get(`RIGHT:${target.line}`);
  if (!tr) {
    toast(`${path} has no line ${target.line}`, 'warn');
    return;
  }
  flashRange(v.pane, 'RIGHT', target.line, target.end);
  tr.scrollIntoView({ block: 'center' });
}

function closeViewer() {
  const v = S.viewer;
  if (!v) return;
  if (S.sel && S.sel.pane === v.pane) clearSel();
  closeSym();
  closeOutline();
  S.viewer = null;
  $('#viewer').hidden = true;
  $('#viewer-scroll').replaceChildren();
  // Composers opened in the viewer move back to their file's diff.
  let moved = false;
  for (const c of S.composers.values()) {
    if (c.inViewer) {
      c.inViewer = false;
      moved = true;
    }
  }
  if ((moved || S.replies.size) && v.fs) renderAnnotations(v.fs.pane); // reply boxes too
}

// Viewer "N deleted lines" marker → the file's inline diff, scrolled to those deletions.
async function jumpToDeleted(fs, after) {
  closeViewer();
  await ensureLoaded(fs);
  if (isRendered(fs)) await setMdView(fs, 'diff');
  const p = fs.pane;
  const tr = p.table.querySelector(`tr.del[data-after="${after}"]`) ||
    [...p.rows.values()].find(r => r.dataset.new && +r.dataset.new > after);
  if (tr) unfoldRow(p, tr);
  (tr || fs.section).scrollIntoView({ block: tr ? 'center' : 'start' });
  if (tr) flash(tr);
}

// Pane and row where an anchor of a changed file is shown: the open viewer when it
// has the line, else the file's inline diff (closing the viewer).
async function anchorRow(fs, side, line) {
  const key = anchorKey(side, line);
  const v = S.viewer;
  if (v && v.fs === fs && v.pane && v.pane.rows.has(key)) return { pane: v.pane, tr: v.pane.rows.get(key) };
  closeViewer();
  if (fs.collapsed) setCollapsed(fs, false);
  await ensureLoaded(fs);
  const tr = fs.pane.rows.get(key) || null;
  if (tr && isRendered(fs)) await setMdView(fs, 'diff'); // the line, its comments and selection live there
  return { pane: fs.pane, tr };
}

// Scrolls to and flashes an anchor (lines line..end). New-side lines outside the
// diff, and files that are not part of the change, open in the file viewer.
async function revealLine(path, side, line, end = null) {
  if (!(await ensureInScope(path))) return;
  const fs = S.files.get(path);
  if (!fs) return openViewer(path, { line, end });
  const { pane, tr } = await anchorRow(fs, side, line);
  if (tr) {
    flashRange(pane, side, line, end);
    tr.scrollIntoView({ block: 'center' });
  } else if ((side || 'RIGHT') === 'RIGHT' && fs.file.status !== 'deleted') {
    await openViewer(path, { line, end });
  } else {
    fs.section.scrollIntoView({ block: 'start' });
  }
}

// Click on a code reference in rendered markdown (chat answers, draft bodies).
function openCodeRef(rawPath, line, end) {
  let path = rawPath.replace(/^\.\//, '');
  const known = p => S.files.has(p) || S.excluded.has(p);
  if (!known(path) && /^[ab]\//.test(path) && known(path.slice(2))) path = path.slice(2); // diff prefixes
  navPush();
  closeViewer(); // changed files prefer their diff
  return revealLine(path, 'RIGHT', line, end != null && end > line ? end : null);
}

// ───────────────────────────── annotations (drafts, chat chips, composers) ─────────────────────────────

// Annotation box right below an anchor row; null when the row is not in the pane.
function boxAt(pane, akey) {
  let b = pane.boxes.get(akey);
  if (b) return b;
  const row = pane.rows.get(akey);
  if (!row) return null;
  b = makeBox();
  b.tr = h('tr', { class: 'annot' }, h('td', { colspan: String(pane.cols) }, b.root));
  row.after(b.tr);
  pane.boxes.set(akey, b);
  return b;
}

// Drafts and chat chips render in every pane showing their file; a composer lives
// in exactly one place (the viewer when opened there, else the inline diff).
function renderAnnotations(pane) {
  if (!pane) return;
  const inViewer = pane.kind === 'full';
  for (const b of [...pane.boxes.values(), pane.notes]) {
    b.remote.replaceChildren();
    b.findings.replaceChildren();
    b.drafts.replaceChildren();
    b.chips.replaceChildren();
  }
  const place = akey => boxAt(pane, akey) || pane.notes;
  if (S.remote.show) {
    for (const t of S.remote.threads) {
      if (t.path === pane.path) (t.line != null ? place(anchorKey(t.side, t.line)) : pane.notes).remote.append(remoteCard(t));
    }
  }
  if (S.findings.show) {
    for (const f of S.findings.list) {
      if (f.status === 'open' && f.path === pane.path) place(anchorKey(f.side, f.line)).findings.append(findingCard(f));
    }
  }
  for (const d of S.drafts) {
    if (d.path === pane.path && !S.composers.has(`d${d.id}`)) place(anchorKey(d.side, d.line)).drafts.append(draftCard(d));
  }
  for (const t of S.threads) {
    if (t.anchor && t.anchor.path === pane.path) place(anchorKey(t.anchor.side, t.anchor.line)).chips.append(threadChip(t));
  }
  for (const c of S.composers.values()) {
    if (c.path === pane.path && !!c.inViewer === inViewer) place(c.akey).composers.append(c.el);
  }
  for (const [k, b] of pane.boxes) {
    if (boxEmpty(b)) {
      b.tr.remove();
      pane.boxes.delete(k);
    }
  }
  pane.notes.root.hidden = boxEmpty(pane.notes);
  refreshFolds(pane);
  if (pane.kind === 'diff' && pane.fs) renderMdNote(pane.fs);
}

function renderAllAnnotations() {
  for (const fs of S.order) renderAnnotations(fs.pane);
  if (S.viewer) renderAnnotations(S.viewer.pane);
}

function renderFileAnnotations(path) {
  const fs = S.files.get(path);
  if (fs) renderAnnotations(fs.pane);
  if (S.viewer && S.viewer.path === path) renderAnnotations(S.viewer.pane);
}

function draftCard(d) {
  return h('div', { class: 'card draft' },
    h('div', { class: 'card-head' },
      sevPill(d.severity),
      h('span', { class: 'card-title' }, 'Draft'),
      h('span', { class: 'dim' }, lineLabel(d)),
      h('span', { class: 'spacer' }),
      h('button', { class: 'link-btn', onclick: () => editDraft(d) }, 'Edit'),
      h('button', { class: 'link-btn danger', onclick: () => deleteDraft(d) }, 'Delete')),
    h('div', { class: 'md card-body', html: md(d.body) }),
    d.problem && h('div', { class: 'warn-line' }, `⚠ won't anchor: ${d.problem}; will go into ${unanchoredTo()}`));
}

// ───────────── comments already on the PR ─────────────
// Read-only: what other reviewers and the author already said, shown where it is
// anchored; outdated threads (their code changed since) go to the file's notes box.

const REMOTE_SHOW_KEY = 'review-master:show-pr-comments';

// Replies join their root comment's thread; the list is oldest first.
function remoteThreads(list) {
  const byId = new Map();
  const threads = [];
  for (const c of list) {
    const root = c.reply_to != null ? byId.get(c.reply_to) : null;
    if (root) root.comments.push(c);
    else threads.push({ path: c.path, side: c.side || 'RIGHT', line: c.line, start: c.start, original: c.original_line, comments: [c] });
    byId.set(c.id, root || threads[threads.length - 1]);
  }
  return threads;
}

async function loadRemote(refresh = false) {
  if (!S.info.pr) return;
  try {
    const r = await api('GET', `/api/comments${refresh ? '?refresh=true' : ''}`, undefined, true);
    S.remote.threads = remoteThreads(r.comments || []);
    S.remote.error = null;
  } catch (e) {
    S.remote.error = e.message;
  }
  renderRemoteControls();
  renderAllAnnotations();
}

function renderRemoteControls() {
  const n = S.remote.threads.length;
  $('#remote-toggle').hidden = n === 0;
  $('#show-remote').checked = S.remote.show;
  $('#remote-count').textContent = `${forge().kind} comments · ${n}`;
  const retry = $('#remote-retry');
  retry.hidden = !S.remote.error;
  retry.title = S.remote.error || '';
  retry.textContent = `${forge().kind} comments failed · retry`;
  const per = new Map();
  for (const t of S.remote.threads) per.set(t.path, (per.get(t.path) || 0) + 1);
  for (const fs of S.fileCache.values()) {
    const c = per.get(fs.path) || 0;
    fs.navRemote.textContent = `💬${c}`;
    fs.navRemote.hidden = c === 0 || !S.remote.show;
  }
}

// Reply box of a thread; kept in S.replies so re-renders do not lose what was typed.
function toggleReply(t) {
  const id = t.comments[0].id;
  const open = S.replies.get(id);
  if (open) {
    S.replies.delete(id);
    open.el.remove();
    return;
  }
  const ta = h('textarea', { class: 'composer-text', rows: '2', placeholder: `Reply… (markdown, ${MOD}+Enter to post)` });
  autosize(ta);
  const send = h('button', { class: 'btn primary small' }, `Reply on ${forge().name}`);
  const r = { ta, el: null };
  r.el = h('div', { class: 'reply-box' }, ta,
    h('div', { class: 'composer-actions' },
      h('span', { class: 'hint' }, 'Posted right away, not with the review'), h('span', { class: 'spacer' }),
      h('button', { class: 'btn small', onclick: () => toggleReply(t) }, 'Cancel'), send));
  const submit = async () => {
    const body = ta.value.trim();
    if (!body) return ta.focus();
    send.disabled = true;
    try {
      await post('/api/comments/reply', { id, body });
    } catch {
      send.disabled = false;
      return;
    }
    S.replies.delete(id);
    toast('Reply posted', 'ok', 3000);
    await loadRemote(true);
  };
  send.addEventListener('click', submit);
  onCtrlEnter(ta, submit);
  S.replies.set(id, r);
  renderFileAnnotations(t.path);
  ta.focus({ preventScroll: true });
}

function remoteCard(t) {
  const outdated = t.line == null;
  const first = t.comments[0];
  const reply = S.replies.get(first.id);
  const ask = () => {
    openChatNew({ path: t.path, side: t.side, line: t.line, start: t.start ?? null });
    const input = $('#chat-input');
    input.value = `Another reviewer (${first.author || 'unknown'}) commented here:\n${String(first.body || '').split('\n').map(l => `> ${l}`).join('\n')}\n\nIs this concern valid?`;
    input.dispatchEvent(new Event('input'));
  };
  return h('div', { class: `card remote${outdated ? ' outdated' : ''}` }, t.comments.map((c, i) =>
    h('div', { class: 'remote-comment' },
      h('div', { class: 'card-head' },
        h('strong', {}, c.author || 'unknown'),
        h('span', { class: 'dim', title: c.created || '' }, relTime(c.created)),
        i === 0 && outdated && h('span', { class: 'tag' }, `outdated${t.original != null ? ` · was line ${t.original}` : ''}`),
        h('span', { class: 'spacer' }),
        i === 0 && !outdated && h('button', { class: 'link-btn', title: 'Ask the LLM about this comment', onclick: ask }, 'Ask'),
        i === 0 && h('button', { class: 'link-btn', title: `Reply in this thread on ${forge().name}`, onclick: () => toggleReply(t) }, 'Reply'),
        c.url && h('a', { class: 'link-btn', href: c.url, target: '_blank', rel: 'noopener noreferrer' }, `${forge().name} ↗`)),
      h('div', { class: 'md card-body', html: md(c.body || '') }))),
  reply && reply.el);
}

function threadChip(t) {
  return h('button', { class: 'chip thread-chip', title: t.last, onclick: () => openThread(t.id) }, `💬 chat (${t.messages})`);
}

// ───────────── imported LLM findings ─────────────
// Another model's review, imported as Markdown (--findings, the Findings drawer, or a
// file dropped on the page). The server splits it into findings and places each on the
// line it cites; here they sit on those lines like comments. The reviewer turns the ones
// they agree with into drafts (editable, never posted as is) or dismisses them.

const FINDINGS_SHOW_KEY = 'review-master:show-findings';
const SEV_RANK = { blocker: 0, major: 1, minor: 2, nit: 3 };

function setFindings(r) {
  S.findings.list = (r && r.findings) || [];
  S.findings.sources = (r && r.sources) || [];
  renderFindingControls();
  renderAllAnnotations();
  renderFindingsDrawer();
}

async function loadFindings() {
  try {
    setFindings(await api('GET', '/api/findings', undefined, true));
  } catch {
    /* no findings: nothing to show */
  }
}

async function setFindingStatus(id, status) {
  setFindings(await post(`/api/findings/${id}`, { status }));
}

async function importFindings(name, text) {
  const r = await post('/api/findings', { name, text });
  S.findings.notice = r.imported;
  setFindings(r);
  const n = r.imported ? r.imported.added : 0;
  toast(`Imported ${plural(n, 'finding')} from ${name}`, n ? 'ok' : 'warn');
  return r;
}

async function importFindingFiles(files) {
  for (const file of files) await importFindings(file.name, await file.text());
}

function renderFindingControls() {
  const open = S.findings.list.filter(f => f.status === 'open');
  $('#findings-toggle').hidden = !S.findings.list.length;
  $('#show-findings').checked = S.findings.show;
  $('#findings-count').textContent = `LLM findings · ${open.length}`;
  const badge = $('#findings-badge');
  badge.textContent = open.length;
  badge.hidden = open.length === 0;
  const per = new Map();
  for (const f of open) per.set(f.path, (per.get(f.path) || 0) + 1);
  for (const fs of S.fileCache.values()) {
    const c = per.get(fs.path) || 0;
    fs.navFindings.textContent = `⚑${c}`;
    fs.navFindings.hidden = c === 0 || !S.findings.show;
  }
}

function draftFromFinding(f) {
  openComposer({
    path: f.path, side: f.side, line: f.line, start: f.start ?? null, severity: f.severity,
    body: f.title && f.body !== f.title ? `**${f.title}**\n\n${f.body}` : f.body,
    onSaved: () => setFindingStatus(f.id, 'drafted'),
  });
}

function askFinding(f) {
  openChatNew({ path: f.path, side: f.side, line: f.line, start: f.start ?? null });
  const input = $('#chat-input');
  const quoted = `**${f.title}**\n${f.body}`.split('\n').map(l => `> ${l}`).join('\n');
  input.value = `An LLM review flagged this as ${f.severity}:\n${quoted}\n\nIs this a real problem here?`;
  input.dispatchEvent(new Event('input'));
}

function findingCard(f) {
  const fs = S.files.get(f.path);
  return h('div', { class: `card finding edge-${f.severity}` },
    h('div', { class: 'card-head' },
      sevPill(f.severity),
      h('span', { class: 'tag tag-llm', title: `Imported from ${f.source}` }, 'LLM'),
      h('span', { class: 'card-title' }, f.title),
      h('span', { class: 'dim' }, lineLabel(f)),
      h('span', { class: 'spacer' }),
      fs && h('button', { class: 'link-btn', title: 'Start a draft comment from this finding', onclick: () => draftFromFinding(f) }, 'Draft'),
      h('button', { class: 'link-btn', title: 'Ask the LLM whether this holds', onclick: () => askFinding(f) }, 'Ask'),
      h('button', { class: 'link-btn', title: 'Hide this finding (restore it from the Findings drawer)', onclick: () => setFindingStatus(f.id, 'dismissed') }, 'Dismiss')),
    h('div', { class: 'md card-body', html: md(f.body) }),
    f.problem
      ? h('div', { class: 'warn-line' }, `⚠ ${f.problem}`)
      : fs && f.anchor_problem && h('div', { class: 'warn-line' }, `⚠ not on a line the diff shows: as a draft it goes into ${unanchoredTo()}`));
}

// Jump to where a finding sits (the diff, or the viewer for lines and files outside it).
function jumpToFinding(f) {
  if (f.problem && !S.allPaths.has(f.path) && /not a file/.test(f.problem)) return toast(f.problem, 'warn');
  navPush();
  return revealLine(f.path, f.side, f.start ?? f.line, f.start != null ? f.line : null);
}

function renderFindingsDrawer() {
  if (S.drawer !== 'findings') return;
  const st = S.findings;
  const fileInput = h('input', {
    type: 'file', accept: '.md,.markdown,.txt,text/markdown,text/plain', multiple: true, hidden: true,
    onchange: () => importFindingFiles([...fileInput.files]).catch(() => {}),
  });
  const paste = h('textarea', { class: 'findings-paste', rows: '4', placeholder: 'Or paste an LLM review (Markdown) here…' });
  paste.value = st.paste;
  paste.addEventListener('input', () => { st.paste = paste.value; });
  const importPasted = async () => {
    if (!paste.value.trim()) return paste.focus();
    await importFindings('pasted.md', paste.value);
    st.paste = '';
    renderFindingsDrawer();
  };
  onCtrlEnter(paste, importPasted);
  const notice = st.notice && h('div', { class: 'banner info findings-notice' },
    `${st.notice.source}: ${plural(st.notice.added, 'finding')}`,
    st.notice.skipped.length ? ` · not imported (no file:line, or overview): ${st.notice.skipped.join(', ')}` : '');
  const counts = new Map();
  for (const f of st.list) counts.set(f.source, (counts.get(f.source) || 0) + 1);
  const sources = st.sources.length && h('ul', { class: 'findings-sources' }, st.sources.map(s => h('li', {},
    h('span', { class: 'scope-label', title: s }, `${s} (${counts.get(s) || 0})`),
    h('button', {
      class: 'icon-btn', title: 'Remove these findings', 'aria-label': `Remove the findings from ${s}`,
      onclick: async () => {
        if (!confirm(`Remove the findings imported from ${s}?`)) return;
        setFindings(await api('DELETE', `/api/findings?source=${encodeURIComponent(s)}`));
      },
    }, '×'))));
  const order = f => (S.files.get(f.path) ? S.files.get(f.path).idx : 1e9);
  const shown = st.list.filter(f => st.showAll || f.status === 'open')
    .sort((a, b) => order(a) - order(b) || a.path.localeCompare(b.path) || a.line - b.line || SEV_RANK[a.severity] - SEV_RANK[b.severity]);
  const rows = shown.map(f => h('li', { class: `review-draft finding-row st-${f.status}` },
    h('div', { class: 'rd-head' },
      sevPill(f.severity),
      h('button', { class: 'link-btn rd-loc', title: 'Jump to the code', onclick: () => jumpToFinding(f) }, `${f.path}:${lineLabel(f)}`),
      f.status !== 'open' && h('span', { class: 'tag' }, f.status),
      S.excluded.has(f.path) && h('span', { class: 'tag tag-excluded' }, 'excluded'),
      h('span', { class: 'spacer' }),
      f.status === 'open'
        ? h('button', { class: 'link-btn', onclick: () => setFindingStatus(f.id, 'dismissed') }, 'Dismiss')
        : h('button', { class: 'link-btn', onclick: () => setFindingStatus(f.id, 'open') }, 'Reopen')),
    h('div', { class: 'rd-first' }, f.title),
    f.problem && h('div', { class: 'warn-line' }, `⚠ ${f.problem}`)));
  const closed = st.list.length - st.list.filter(f => f.status === 'open').length;
  $('#findings-body').replaceChildren(...[
    h('div', { class: 'findings-import' },
      h('button', { class: 'btn small primary', onclick: () => fileInput.click() }, 'Import Markdown…'), fileInput,
      h('span', { class: 'hint' }, 'or drop a .md file on the page')),
    paste,
    h('div', { class: 'compose-row' },
      h('span', { class: 'hint' }, 'Findings cite path:line; importing a file again replaces its findings'),
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn small', onclick: () => importPasted().catch(() => {}) }, 'Import pasted')),
    notice,
    sources && h('div', { class: 'field-label' }, 'Imported'),
    sources,
    h('div', { class: 'field-label findings-list-head' }, `Findings (${shown.length})`,
      closed > 0 && h('label', { class: 'pill-toggle' },
        h('input', { type: 'checkbox', checked: st.showAll, onchange: e => { st.showAll = e.target.checked; renderFindingsDrawer(); } }),
        ` dismissed & drafted · ${closed}`)),
    shown.length
      ? h('ul', { class: 'rd-list' }, rows)
      : h('div', { class: 'empty' }, st.list.length ? 'Every finding is dismissed or drafted.' : 'No findings yet. Import another model\'s review: each finding that cites a file and line is shown on that line.'),
  ].filter(Boolean));
}

async function openComposer(a) {
  if (!(await ensureInScope(a.path))) return;
  const fs = S.files.get(a.path);
  if (!fs) {
    toast(`${a.path} is not among the changed files; comments can only go on changed files`, 'warn');
    return;
  }
  const key = a.draft ? `d${a.draft.id}` : `n:${a.side}:${a.start ?? ''}:${a.line}:${a.path}`;
  let c = S.composers.get(key);
  if (!c) {
    c = makeComposer(key, a);
    S.composers.set(key, c);
  } else if (a.body) {
    c.ta.value = a.body;
    c.ta.dispatchEvent(new Event('input'));
  }
  const { pane, tr } = await anchorRow(fs, a.side, a.line);
  if (tr) unfoldRow(pane, tr);
  c.inViewer = pane.kind === 'full';
  renderFileAnnotations(fs.path);
  c.el.scrollIntoView({ block: 'nearest' });
  c.ta.focus({ preventScroll: true });
}

function makeComposer(key, a) {
  const sev = h('select', { class: 'sev-select', 'aria-label': 'Severity' },
    SEVERITIES.map(s => h('option', { value: s }, s)));
  sev.value = a.severity || 'minor';
  const ta = h('textarea', { class: 'composer-text', rows: '3', placeholder: `Leave a comment… (markdown, ${MOD}+Enter to save)` });
  ta.value = a.body || '';
  autosize(ta);
  const save = h('button', { class: 'btn primary small' }, a.draft ? 'Update draft' : 'Save draft');
  const c = { key, path: a.path, akey: anchorKey(a.side, a.line), ta, initial: ta.value };
  const cancel = h('button', { class: 'btn small', onclick: () => closeComposer(c) }, 'Cancel');
  c.el = h('div', { class: 'composer' },
    h('div', { class: 'composer-head' },
      h('span', { class: 'composer-title' }, a.draft ? 'Edit draft' : 'New comment'),
      h('span', { class: 'dim' }, lineLabel(a)),
      h('span', { class: 'spacer' }), sev),
    ta,
    h('div', { class: 'composer-actions' }, cancel, save));
  const submit = async () => {
    const body = ta.value.trim();
    if (!body) return ta.focus();
    save.disabled = true;
    try {
      const r = await post('/api/draft', {
        id: a.draft ? a.draft.id : null, path: a.path, line: a.line, start: a.start ?? null,
        side: a.side, severity: sev.value, body,
      });
      if (r.problem) toast(`Draft saved, but it won't anchor: ${r.problem}. It will go into ${unanchoredTo()}.`, 'warn', 9000);
      closeComposer(c, false);
      await refreshDrafts();
      if (a.onSaved) await a.onSaved(r);
    } finally {
      save.disabled = false;
    }
  };
  save.addEventListener('click', submit);
  onCtrlEnter(ta, submit);
  return c;
}

function closeComposer(c, rerender = true) {
  S.composers.delete(c.key);
  c.el.remove();
  if (rerender) renderFileAnnotations(c.path);
}

function editDraft(d) {
  openComposer({ path: d.path, side: d.side, line: d.line, start: d.start, draft: d, body: d.body, severity: d.severity });
}

async function deleteDraft(d) {
  if (!confirm(`Delete draft on ${d.path}:${lineLabel(d)}?`)) return;
  await api('DELETE', `/api/draft/${d.id}`);
  const c = S.composers.get(`d${d.id}`);
  if (c) closeComposer(c, false);
  await refreshDrafts();
}

async function refreshDrafts() {
  S.drafts = (await get('/api/drafts')) || [];
  renderAllAnnotations();
  renderDraftCounts();
  renderReviewDrafts();
}

async function refreshThreads() {
  S.threads = (await get('/api/threads')) || [];
  renderAllAnnotations();
  renderThreadList();
}

// ───────────────────────────── line selection & popover ─────────────────────────────

const rowAnchor = tr => (tr.dataset.new ? { side: 'RIGHT', line: +tr.dataset.new } : { side: 'LEFT', line: +tr.dataset.old });

function setSel(pane, side, from, to) {
  unmarkSel();
  const lo = Math.min(from, to);
  const hi = Math.max(from, to);
  const marked = [];
  for (let l = lo; l <= hi; l++) {
    const tr = pane.rows.get(`${side}:${l}`);
    if (tr) {
      tr.classList.add('sel');
      marked.push(tr);
    }
  }
  S.sel = { pane, side, from, start: lo === hi ? null : lo, line: hi, marked, snippet: null };
}

function unmarkSel() {
  if (S.sel) for (const tr of S.sel.marked) tr.classList.remove('sel');
}

function clearSel() {
  unmarkSel();
  S.sel = null;
  S.dragging = false;
  hidePopover();
}

// Gutter press starts (or with Shift extends) a line selection; anything else
// outside the popover drops the current selection.
function onDocMouseDown(e) {
  if (!(e.target instanceof Element)) return;
  if (S.sym && !e.target.closest('.sym-popup')) closeSym();
  if (S.scopePop && !e.target.closest('.scope-pop, .scope-link')) closeScopePop();
  if (S.viewer && S.viewer.outlineEl && !e.target.closest('.outline-pop, .outline-btn')) closeOutline();
  const codeCell = (e.metaKey || e.ctrlKey || e.altKey) && e.target.closest('tr.ln-row td.code');
  if (codeCell && paneOf(codeCell)) {
    e.preventDefault(); // modifier-clicks navigate (see click handler) instead of selecting text
    if (S.sel) clearSel();
    return;
  }
  const td = e.target.closest('td.ln');
  const tr = td && td.closest('tr.ln-row');
  const pane = tr && paneOf(tr);
  if (pane && e.button === 0) {
    e.preventDefault(); // no text selection while picking lines
    window.getSelection().removeAllRanges();
    const a = rowAnchor(tr);
    const s = S.sel;
    if (e.shiftKey && s && s.pane === pane && s.side === a.side) setSel(pane, a.side, s.from, a.line);
    else setSel(pane, a.side, a.line, a.line);
    S.dragging = true;
    hidePopover();
  } else if (S.sel && !e.target.closest('.popover, .drawer, #live-panel, #topbar, .modal, #toasts, #permissions')) {
    // Clicks in the chat (or other panels) keep the selection: the next question can be about it.
    clearSel();
  }
}

function onGutterOver(e) {
  if (!S.dragging || !S.sel) return;
  const tr = e.target.closest('tr.ln-row');
  if (!tr || !e.target.closest('td.ln') || paneOf(tr) !== S.sel.pane) return;
  const a = rowAnchor(tr);
  if (a.side === S.sel.side) setSel(S.sel.pane, a.side, S.sel.from, a.line);
}

function onDocMouseUp(e) {
  if (e.target instanceof Element && e.target.closest('.popover')) return;
  if (!S.dragging) {
    setTimeout(selectFromText); // the text selection settles after mouseup
    return;
  }
  S.dragging = false;
  const s = S.sel;
  const tr = s && s.pane.rows.get(`${s.side}:${s.line}`);
  if (!tr) return;
  const gutter = tr.cells[s.pane.kind === 'diff' ? 1 : 0].getBoundingClientRect();
  showPopover(tr.getBoundingClientRect().bottom, gutter.right + 8);
}

// Code text selected with the mouse → anchor on the rows it spans: RIGHT (new
// numbers) when any spanned row has one, else LEFT; single table only.
function selectFromText() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return;
  const range = sel.getRangeAt(0);
  const rowOf = node => {
    const el = node.nodeType === 1 ? node : node.parentElement;
    return el ? el.closest('tr') : null;
  };
  const first = rowOf(range.startContainer);
  const last = rowOf(range.endContainer);
  const pane = first && paneOf(first);
  if (!pane || !last || paneOf(last) !== pane) return;
  const body = pane.table.tBodies[0];
  if (first.parentNode !== body || last.parentNode !== body) return;
  if (first.classList.contains('annot') || last.classList.contains('annot')) return;
  let end = last.sectionRowIndex;
  if (end > first.sectionRowIndex && endsAtRowStart(range, last)) end--;
  const spanned = [];
  for (let k = first.sectionRowIndex; k <= end; k++) {
    if (body.rows[k].classList.contains('ln-row')) spanned.push(body.rows[k]);
  }
  const side = spanned.some(r => r.dataset.new) ? 'RIGHT' : 'LEFT';
  const nums = spanned.map(r => +(side === 'RIGHT' ? r.dataset.new : r.dataset.old)).filter(n => n > 0);
  if (!nums.length) return;
  const lo = nums.reduce((a, b) => Math.min(a, b));
  const hi = nums.reduce((a, b) => Math.max(a, b));
  unmarkSel();
  S.sel = { pane, side, from: lo, start: lo === hi ? null : lo, line: hi, marked: [], snippet: sel.toString().slice(0, 2000) };
  const rects = range.getClientRects();
  const r = rects.length ? rects[rects.length - 1] : range.getBoundingClientRect();
  showPopover(r.bottom, r.right);
}

// True when a range ends before any code text of `tr` (a triple-click ends at the next row's start).
function endsAtRowStart(range, tr) {
  const code = tr.querySelector('td.code');
  if (!code) return true;
  const r = document.createRange();
  r.setStart(code, 0);
  r.setEnd(range.endContainer, range.endOffset); // collapses when the end precedes the code cell
  return r.toString() === '';
}

function buildPopover() {
  const label = h('span', { class: 'pop-label' });
  const comment = h('button', { class: 'btn small primary', onclick: popComment }, 'Comment');
  // mousedown default would collapse a text selection before the click lands
  const el = h('div', { class: 'popover', hidden: true, onmousedown: e => e.preventDefault() },
    label, comment, h('button', { class: 'btn small', onclick: popAsk }, 'Ask'));
  S.pop = { el, label, comment };
}

// Places the popover at a viewport point, inside the selection pane's host so it scrolls along.
function showPopover(y, x) {
  const s = S.sel;
  if (!s) return;
  S.pop.label.textContent = lineLabel(s);
  S.pop.comment.hidden = !s.pane.fs; // drafts only anchor on changed files
  placeIn(S.pop.el, s.pane.host, x, y + 4, 240);
  S.pop.el.hidden = false;
}

// Absolutely positions `el` inside `host` at a viewport point, so it scrolls with the code.
function placeIn(el, host, x, y, width) {
  const hr = host.getBoundingClientRect();
  el.style.top = `${y - hr.top + host.scrollTop}px`;
  el.style.left = `${Math.max(0, Math.min(x - hr.left + host.scrollLeft, hr.width - width))}px`;
  host.append(el);
}

function hidePopover() {
  if (S.pop) S.pop.el.hidden = true;
}

// ───────────────────────────── code navigation (LSP) ─────────────────────────────
// Language servers answer hover, definitions and references in the file viewer and the
// diffs (head lines only); without one, or while it fails, navigation is whole-word
// text search. Jumps record where they came from: Alt+←/→ walk back and forth.

const LSP_BUSY = new Set(['idle', 'starting', 'indexing']);
const IDENT_CHAR = /[\p{L}\p{N}_$]/u;
const IDENT = /^[\p{L}_$][\p{L}\p{N}_$]*$/u;
const lspStatusUrl = (path, start) => `/api/lsp/status?path=${qpath(path)}${start ? '&start=true' : ''}`;

// Starts the file's language server in the background, once per path.
function warmLsp(path) {
  if (S.lspWarm.has(path)) return;
  S.lspWarm.add(path);
  api('GET', lspStatusUrl(path, true), undefined, true).catch(() => {});
}

// The server's executable, not wrapper words (`npx -y -p pyright@1 pyright-langserver --stdio`, `cs launch metals`).
function serverName(cmd) {
  const words = String(cmd || '').split(/\s+/).filter(w => w && !w.startsWith('-'));
  const exe = words.find(w => /langserver|language-server|analyzer|pylsp|gopls|clangd|metals/.test(w)) || words[0] || 'language server';
  return exe.split('/').pop();
}

function renderLspChip(v) {
  const st = v.lsp;
  v.lspChip.hidden = !st;
  if (!st) return;
  const server = serverName(st.server);
  v.lspChip.className = `chip lsp-chip lsp-${st.state}`;
  v.lspChip.textContent = {
    none: 'text search',
    idle: `${server}: starting…`,
    starting: `${server}: starting…`,
    indexing: `${server}: indexing…`,
    ready: server,
    failed: `${server}: unavailable`,
    missing: `${st.language}: no language server`,
  }[st.state] || st.state;
  v.lspChip.title = st.state === 'none'
    ? 'No language server for this file type: navigation uses whole-word text search'
    : st.error || st.server || '';
}

// Viewer header chip: the file's language server and its state, polled while it starts
// or indexes. Once it answers, its outline replaces the pattern one.
async function watchViewerLsp(v) {
  S.lspWarm.add(v.path);
  for (let first = true; ; first = false) {
    let st;
    try {
      st = await api('GET', lspStatusUrl(v.path, first), undefined, true);
    } catch {
      st = { state: 'none' };
    }
    if (S.viewer !== v) return;
    v.lsp = st;
    renderLspChip(v);
    if ((st.state === 'ready' || st.state === 'indexing') && !v.lspOutline) loadLspOutline(v);
    if (!LSP_BUSY.has(st.state)) return;
    await sleep(1500);
  }
}

// ───────────── navigation history ─────────────
// A place is the file viewer's file and scroll position, or the diff column's first
// visible line (diffs above it can still load and grow, so its scroll offset alone drifts).

const NAV = { back: [], fwd: [] };
const NAV_MAX = 50;

function navHere() {
  const v = S.viewer;
  if (v && v.pane) return { viewer: v.path, top: $('#viewer-scroll').scrollTop };
  const main = $('#main');
  const r = main.getBoundingClientRect();
  for (const dy of [40, 90, 160]) {
    const tr = document.elementFromPoint(r.left + 160, r.top + dy)?.closest('tr.ln-row');
    const pane = tr && paneOf(tr);
    if (pane && pane.kind === 'diff') {
      const a = rowAnchor(tr);
      return { main: main.scrollTop, path: pane.path, key: anchorKey(a.side, a.line), offset: tr.getBoundingClientRect().top - r.top };
    }
  }
  return { main: main.scrollTop };
}

// Called before a jump: the place being left becomes "back".
function navPush() {
  NAV.back.push(navHere());
  if (NAV.back.length > NAV_MAX) NAV.back.shift();
  NAV.fwd = [];
  updateNavButtons();
}

async function navStep(dir) {
  const from = dir < 0 ? NAV.back : NAV.fwd;
  const to = dir < 0 ? NAV.fwd : NAV.back;
  if (!from.length) return;
  to.push(navHere());
  const place = from.pop();
  if (place.viewer) {
    if (!S.viewer || S.viewer.path !== place.viewer) await openViewer(place.viewer);
    if (S.viewer && S.viewer.path === place.viewer) $('#viewer-scroll').scrollTop = place.top;
  } else {
    closeViewer();
    const main = $('#main');
    const fs = place.path && S.files.get(place.path);
    const tr = fs && fs.pane && fs.pane.rows.get(place.key);
    if (tr && tr.offsetParent) main.scrollTop += tr.getBoundingClientRect().top - main.getBoundingClientRect().top - place.offset;
    else main.scrollTop = place.main;
  }
  updateNavButtons();
}

function updateNavButtons() {
  const v = S.viewer;
  if (!v || !v.backBtn) return;
  v.backBtn.disabled = !NAV.back.length;
  v.fwdBtn.disabled = !NAV.fwd.length;
}

function caretAt(x, y) {
  if (document.caretPositionFromPoint) {
    const p = document.caretPositionFromPoint(x, y);
    return p && { node: p.offsetNode, offset: p.offset };
  }
  if (document.caretRangeFromPoint) {
    const r = document.caretRangeFromPoint(x, y);
    return r && { node: r.startContainer, offset: r.startOffset };
  }
  return null;
}

// Identifier-ish token under a viewport point in a code cell, with its 0-based
// UTF-16 start column in the line (JS string indices are UTF-16 code units).
function tokenAt(td, x, y) {
  const c = caretAt(x, y);
  if (!c || !td.contains(c.node)) return null;
  const r = document.createRange();
  r.setStart(td, 0);
  r.setEnd(c.node, c.offset);
  const text = td.textContent;
  const isW = ch => !!ch && IDENT_CHAR.test(ch);
  let i = r.toString().length;
  if (!isW(text[i]) && isW(text[i - 1])) i--;
  if (!isW(text[i])) return null;
  let s = i;
  let e = i + 1;
  while (s > 0 && isW(text[s - 1])) s--;
  while (e < text.length && isW(text[e])) e++;
  return { token: text.slice(s, e), character: s };
}

// ───────────── viewer outline ("go to symbol") ─────────────
// From the language server once it answers; until then, and for files without one,
// from declaration patterns. The symbol the viewer is in is marked as you scroll.

const MODIFIERS = '(?:(?:public|private|protected|internal|static|final|abstract|sealed|open|data|inner|partial|override|virtual|async|export|default|suspend|inline|mutating)\\s+)*';
const SCALA_MODS = '(?:(?:private|protected)(?:\\[[\\w.]*\\])?\\s+|(?:final|sealed|abstract|implicit|case|lazy|override|inline|transparent|open|opaque)\\s+)*';
// Declarations by language: [pattern, kind]; a `kind` group overrides the kind.
const OUTLINE_RULES = {
  rust: [
    [/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:(?:const|async|unsafe|extern(?:\s+"[^"]*")?)\s+)*fn\s+(?<name>[A-Za-z_]\w*)/, 'function'],
    [/^\s*(?:pub(?:\([^)]*\))?\s+)?(?<kind>struct|enum|trait|union|mod|type)\s+(?<name>[A-Za-z_]\w*)/],
    [/^\s*(?:unsafe\s+)?impl\b(?:\s*<[^{]*?>)?\s+(?<name>[^{]+?)\s*(?:\{|\bwhere\b|$)/, 'impl'],
    [/^\s*macro_rules!\s*(?<name>\w+)/, 'macro'],
  ],
  python: [
    [/^\s*(?:async\s+)?def\s+(?<name>\w+)/, 'function'],
    [/^\s*class\s+(?<name>\w+)/, 'class'],
  ],
  js: [
    [/^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*(?<name>[\w$]+)/, 'function'],
    [/^\s*(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?<kind>class|interface|enum|namespace)\s+(?<name>[\w$]+)/],
    [/^\s*(?:export\s+)?(?:declare\s+)?type\s+(?<name>[\w$]+)\s*(?:<[^=]*>)?\s*=/, 'type'],
    [/^\s*(?:export\s+)?(?:const|let|var)\s+(?<name>[\w$]+)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[\w$]+\s*=>)/, 'function'],
    [/^\s+(?:(?:public|private|protected|static|async|readonly|override|abstract|get|set)\s+)*(?<name>#?[\w$]+)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::\s*[^{]+)?\{\s*$/, 'method'],
  ],
  go: [
    [/^func\s+\([^)]*\)\s*(?<name>\w+)/, 'method'],
    [/^func\s+(?<name>\w+)/, 'function'],
    [/^type\s+(?<name>\w+)\s+(?<kind>struct|interface)\b/],
    [/^type\s+(?<name>\w+)\b/, 'type'],
  ],
  jvm: [
    [new RegExp(`^\\s*${MODIFIERS}(?<kind>class|interface|enum|struct|record|object|trait|protocol|extension)\\s+(?<name>\\w+)`)],
    [new RegExp(`^\\s*${MODIFIERS}(?:fun|func|def)\\s+(?:<[^>]*>\\s*)?(?:[\\w.]+\\.)?(?<name>\\w+)`), 'function'],
    [/^\s+(?:(?:public|private|protected|internal|static|final|abstract|synchronized|override|virtual|async|native|default)\s+)+[\w<>[\],.?\s]+?\s+(?<name>\w+)\s*\([^;]*$/, 'method'],
  ],
  scala: [
    [new RegExp(`^\\s*${SCALA_MODS}(?<kind>class|trait|object|enum)\\s+(?<name>\\w+)`)],
    [new RegExp(`^\\s*${SCALA_MODS}(?<kind>type|given)\\s+(?<name>\\w+)`)],
    [new RegExp(`^\\s*${SCALA_MODS}def\\s+(?<name>[\\w$]+|\`[^\`]+\`|[^\\s\\w(\\[:]+)`), 'method'],
    [/^\s*extension\s*(?:\[[^\]]*\])?\s*\((?<name>[^)]*)\)/, 'extension'],
    [/^package\s+(?<name>[\w.]+)/, 'package'],
  ],
  c: [
    [/^\s*(?:typedef\s+)?(?<kind>struct|class|enum|union|namespace)\s+(?<name>\w+)\s*(?:[:{]|$)/],
    [/^[A-Za-z_][\w:<>,*&\s]*?[\s*&](?<name>[A-Za-z_][\w:~]*)\s*\([^;]*$/, 'function'],
  ],
  ruby: [
    [/^\s*def\s+(?:self\.)?(?<name>[\w?!=]+)/, 'method'],
    [/^\s*(?<kind>class|module)\s+(?<name>[\w:]+)/],
  ],
  php: [
    [/^\s*(?:(?:public|private|protected|static|abstract|final)\s+)*function\s+(?<name>\w+)/, 'function'],
    [/^\s*(?:abstract\s+|final\s+)?(?<kind>class|interface|trait|enum)\s+(?<name>\w+)/],
  ],
  shell: [
    [/^\s*function\s+(?<name>[\w.:-]+)/, 'function'],
    [/^\s*(?<name>[\w.:-]+)\s*\(\)\s*\{?/, 'function'],
  ],
};
const OUTLINE_LANG = {
  rs: 'rust', py: 'python', pyi: 'python', js: 'js', mjs: 'js', cjs: 'js', jsx: 'js', ts: 'js', tsx: 'js', mts: 'js', cts: 'js',
  go: 'go', java: 'jvm', kt: 'jvm', kts: 'jvm', scala: 'scala', sc: 'scala', sbt: 'scala', cs: 'jvm', swift: 'jvm', dart: 'jvm',
  c: 'c', h: 'c', cc: 'c', cpp: 'c', cxx: 'c', hpp: 'c', hh: 'c', rb: 'ruby', php: 'php',
  sh: 'shell', bash: 'shell', zsh: 'shell', md: 'markdown', markdown: 'markdown',
};
const OUTLINE_KEYWORDS = new Set(['if', 'else', 'for', 'while', 'switch', 'catch', 'return', 'function', 'do', 'new', 'sizeof', 'typeof', 'delete', 'throw', 'case', 'match', 'with']);
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*(?:\s|$)|#)/;

// Outline from name patterns; nesting follows indentation (Markdown: heading level).
function guessOutline(lines, path) {
  const lang = OUTLINE_LANG[splitPath(path)[1].split('.').pop().toLowerCase()];
  const items = [];
  if (lang === 'markdown') {
    let fence = false;
    lines.forEach((text, i) => {
      if (/^\s*(```|~~~)/.test(text)) fence = !fence;
      const m = !fence && text.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
      if (m) items.push({ name: m[2], kind: 'heading', line: i + 1, depth: m[1].length - 1 });
    });
    return items;
  }
  const rules = OUTLINE_RULES[lang];
  if (!rules) return items;
  const indents = [];
  lines.forEach((text, i) => {
    if (COMMENT_LINE.test(text)) return;
    for (const [re, kind] of rules) {
      const m = text.match(re);
      const name = m?.groups.name?.trim();
      if (!name || OUTLINE_KEYWORDS.has(name)) continue;
      const indent = text.match(/^[ \t]*/)[0].replace(/\t/g, '    ').length;
      while (indents.length && indents[indents.length - 1] >= indent) indents.pop();
      const k = m.groups.kind || kind;
      items.push({ name, kind: k === 'mod' ? 'module' : k, line: i + 1, depth: indents.length });
      indents.push(indent);
      break;
    }
  });
  return items;
}

// LSP SymbolKind numbers → short labels (servers may also send names).
const SYMBOL_KINDS = ['', 'file', 'module', 'namespace', 'package', 'class', 'method', 'property', 'field',
  'constructor', 'enum', 'interface', 'fn', 'var', 'const', 'string', 'number', 'bool', 'array', 'object',
  'key', 'null', 'variant', 'struct', 'event', 'operator', 'type param'];
const KIND_SHORT = { function: 'fn', method: 'fn', constructor: 'ctor', interface: 'iface', namespace: 'ns', variable: 'var', constant: 'const', heading: '#' };
const kindLabel = k => (typeof k === 'number' ? SYMBOL_KINDS[k] || 'symbol' : KIND_SHORT[String(k || '').toLowerCase()] || String(k || 'symbol').toLowerCase());

async function loadLspOutline(v) {
  v.lspOutline = true;
  let r;
  try {
    r = await api('GET', `/api/lsp/outline?path=${qpath(v.path)}`, undefined, true);
  } catch {
    return; // the pattern outline stays, labelled as such
  }
  const symbols = (r && r.symbols) || [];
  if (S.viewer !== v || (!symbols.length && v.outline.length)) return;
  v.outline = symbols;
  v.outlineFrom = 'lsp';
  if (v.renderOutline) v.renderOutline();
}

function closeOutline() {
  const v = S.viewer;
  if (!v || !v.outlineEl) return;
  v.outlineEl.remove();
  v.outlineEl = null;
  v.renderOutline = null;
}

function gotoSymbol(v, s) {
  closeOutline();
  const tr = v.pane && v.pane.rows.get(`RIGHT:${s.line}`);
  if (!tr) return;
  navPush();
  unfoldRow(v.pane, tr);
  tr.scrollIntoView({ block: 'center' });
  flash(tr);
}

// The first line visible at the top of the viewer.
function viewerTopLine() {
  const r = $('#viewer-scroll').getBoundingClientRect();
  const tr = document.elementFromPoint(r.left + 30, r.top + 12)?.closest('tr.ln-row');
  return (tr && +tr.dataset.new) || 1;
}

// Marks the declaration the viewer is in: the last one starting at or above its top line.
function markCurrentSymbol(v) {
  if (!v.outlineEl) return;
  const top = viewerTopLine();
  let current = 0;
  for (const s of v.outline) if (s.line <= top + 1) current = Math.max(current, s.line);
  for (const b of v.outlineEl.querySelectorAll('.outline-item')) {
    const on = +b.dataset.line === current;
    if (on && !b.classList.contains('current')) b.scrollIntoView({ block: 'nearest' });
    b.classList.toggle('current', on);
  }
}

// Filterable symbol list for the viewer's file.
function toggleOutline(v) {
  if (v.outlineEl) return closeOutline();
  const input = h('input', { class: 'outline-filter', type: 'search', placeholder: 'Filter symbols…', 'aria-label': 'Filter symbols' });
  const list = h('ul', { class: 'outline-list' });
  const foot = h('div', { class: 'outline-foot' });
  const el = h('div', { class: 'outline-pop' }, input, list, foot);
  v.outlineEl = el;
  $('#viewer .viewer-box').append(el);
  input.focus();
  let shown = [];
  v.renderOutline = () => {
    const q = input.value.trim().toLowerCase();
    shown = q ? v.outline.filter(s => s.name.toLowerCase().includes(q)) : v.outline;
    list.replaceChildren(...(shown.length
      ? shown.map(s => h('li', {}, h('button', {
        class: `outline-item d-${Math.min(s.depth || 0, 6)}`, 'data-line': s.line,
        title: `${s.kind}${s.detail ? ` · ${s.detail}` : ''} · line ${s.line}`, onclick: () => gotoSymbol(v, s),
      },
      h('span', { class: 'tag' }, kindLabel(s.kind)),
      h('span', { class: 'outline-name' }, s.name),
      s.detail && h('span', { class: 'outline-detail' }, s.detail))))
      : [h('li', { class: 'hint' }, v.outline.length ? 'No matches.' : v.outlineFrom === 'lsp' ? 'No declarations in this file.' : 'No functions or classes recognised.')]));
    const from = v.outlineFrom === 'lsp' ? 'language server' : 'name patterns';
    foot.textContent = v.outline.length ? `${plural(v.outline.length, 'symbol')} · ${from}${q ? ` · ${shown.length} shown` : ''}` : from;
    markCurrentSymbol(v);
  };
  input.addEventListener('input', v.renderOutline);
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && shown.length) gotoSymbol(v, shown[0]);
  });
  v.renderOutline();
}

function closeSym() {
  if (!S.sym) return;
  S.sym.el.remove();
  S.sym = null;
}

// Clickable LSP/search location; `path: null` is outside the checkout and inert.
function locationEl(loc, label = null) {
  const kids = [h('span', { class: 'loc-label' }, label || loc.display || `${loc.path}:${loc.line}`), loc.preview && h('code', { class: 'loc-preview' }, loc.preview.trim())];
  if (!loc.path) return h('li', { class: 'loc inert', title: 'Outside the checkout' }, kids);
  return h('li', {}, h('button', {
    class: 'loc', title: `${loc.path}:${loc.line}`,
    onclick: () => {
      closeSym();
      openCodeRef(loc.path, loc.line, null);
    },
  }, kids));
}

// Locations as a list, or grouped under their files (references, text matches).
function locList(locs, { group = false } = {}) {
  if (!group) return h('ul', { class: 'loc-list' }, locs.map(l => locationEl(l)));
  const byFile = new Map();
  for (const l of locs) {
    const key = l.path ?? l.display;
    if (!byFile.has(key)) byFile.set(key, []);
    byFile.get(key).push(l);
  }
  return h('div', { class: 'loc-groups' }, [...byFile].flatMap(([file, ls]) => [
    h('div', { class: 'loc-file' }, file, h('span', { class: 'dim' }, ` (${ls.length})`)),
    h('ul', { class: 'loc-list' }, ls.map(l => locationEl(l, `${l.line}`)))]));
}

// Click with a modifier on code. ⌘/Ctrl (`jump`): straight to the definition when the
// language server knows exactly one in the checkout, else the popup. Alt: the popup —
// hover, definitions, references on request, whole-word text matches.
async function openSymbol(pane, tr, td, x, y, jump = false) {
  const tok = tokenAt(td, x, y);
  if (!tok) return;
  closeSym();
  const line = tr.dataset.new ? +tr.dataset.new : null; // deleted lines are not in HEAD: search only
  const body = h('div', { class: 'sym-body' }, h('div', { class: 'working' }, h('span', { class: 'spinner' }), 'Looking up…'));
  const el = h('div', { class: 'sym-popup' },
    h('div', { class: 'sym-head' },
      h('code', {}, tok.token),
      line != null && h('span', { class: 'dim' }, `${pane.path}:${line}:${tok.character + 1}`),
      h('span', { class: 'spacer' }),
      h('button', { class: 'icon-btn', title: 'Close', 'aria-label': 'Close', onclick: closeSym }, '×')),
    body);
  const sym = { el };
  S.sym = sym;
  placeIn(el, pane.host, x, y + 14, 560);

  const pos = { path: pane.path, line, character: tok.character };
  const parts = [];
  let res = null;
  if (line != null) {
    try {
      res = await api('POST', '/api/lsp/symbol', pos, true);
    } catch (e) {
      parts.push(h('div', { class: 'hint' }, `Language server: ${e.message}`));
    }
  }
  if (S.sym !== sym) return;
  const defs = (res && res.definitions) || [];
  const inRepo = defs.filter(d => d.path);
  if (jump && inRepo.length === 1) {
    closeSym();
    return openCodeRef(inRepo[0].path, inRepo[0].line, null);
  }
  if (res && res.hover) parts.push(h('div', { class: 'md sym-hover', html: md(res.hover, { headings: false }) }));
  if (defs.length) parts.push(h('div', { class: 'sym-section' }, defs.length === 1 ? 'Definition' : `Definitions (${defs.length})`), locList(defs));
  const textBox = h('div', {});
  const searchText = async () => {
    textBox.replaceChildren(h('div', { class: 'working' }, h('span', { class: 'spinner' }), 'Searching…'));
    try {
      const r = await get(`/api/search?q=${encodeURIComponent(tok.token)}&word=true&limit=300`);
      const hits = r.hits || [];
      textBox.replaceChildren(h('div', { class: 'sym-section' }, `Text matches (${hits.length}${r.truncated ? '+' : ''})`),
        hits.length ? locList(hits.map(hit => ({ ...hit, display: hit.path })), { group: true }) : h('div', { class: 'hint' }, 'No matches.'));
    } catch {
      textBox.replaceChildren(); // toasted
    }
  };
  if (res) {
    const refsBox = h('div', {});
    const refsBtn = h('button', {
      class: 'btn small',
      onclick: async () => {
        refsBtn.disabled = true;
        refsBtn.textContent = 'Finding references…';
        try {
          const r = await api('POST', '/api/lsp/references', pos);
          const refs = r.references || [];
          refsBtn.textContent = 'References';
          refsBox.replaceChildren(h('div', { class: 'sym-section' }, `References (${refs.length})`),
            refs.length ? locList(refs, { group: true }) : h('div', { class: 'hint' }, 'No references found.'));
        } catch {
          refsBtn.disabled = false;
          refsBtn.textContent = 'References';
        }
      },
    }, 'References');
    const textBtn = h('button', { class: 'btn small', onclick: () => { textBtn.disabled = true; searchText(); } }, 'Text search');
    parts.push(h('div', { class: 'sym-actions' }, refsBtn, textBtn), refsBox, textBox);
  } else if (IDENT.test(tok.token)) {
    parts.push(textBox);
  }
  if (!parts.length) parts.push(h('div', { class: 'hint' }, 'No symbol information.'));
  body.replaceChildren(...parts);
  if (!defs.length && IDENT.test(tok.token)) await searchText();
}

function popComment() {
  const s = S.sel;
  if (!s) return;
  clearSel();
  window.getSelection().removeAllRanges();
  openComposer({ path: s.pane.path, side: s.side, line: s.line, start: s.start });
}

function popAsk() {
  const s = S.sel;
  if (!s) return;
  clearSel();
  window.getSelection().removeAllRanges();
  openChatNew({ path: s.pane.path, side: s.side, line: s.line, start: s.start }, s.snippet);
}

// ───────────────────────────── drawers ─────────────────────────────

function openDrawer(name) {
  S.drawer = name;
  $('#chat-drawer').hidden = name !== 'chat';
  $('#review-drawer').hidden = name !== 'review';
  $('#findings-drawer').hidden = name !== 'findings';
  $('#pad-drawer').hidden = name !== 'pad';
  document.body.classList.toggle('drawer-open', !!name);
  $('#btn-chat').classList.toggle('on', name === 'chat');
  $('#btn-review').classList.toggle('on', name === 'review');
  $('#btn-findings').classList.toggle('on', name === 'findings');
  $('#btn-pad').classList.toggle('on', name === 'pad');
  applyPadWide();
  if (name === 'chat') {
    renderThreadList();
    renderConvo();
  } else if (name === 'review') renderReview();
  else if (name === 'findings') renderFindingsDrawer();
  else if (name === 'pad') renderPad();
}

const toggleDrawer = name => S.info && openDrawer(S.drawer === name ? null : name);

// ───────────────────────────── chat ─────────────────────────────

function makeActivity() {
  const sum = h('summary');
  const list = h('div', { class: 'activity-lines' });
  return { lines: [], running: true, shown: 0, sum, list, el: h('details', { class: 'activity' }, sum, list) };
}

// Appends new progress lines to an activity log, keeping it scrolled to the bottom.
function updateActivity(a) {
  const stick = a.list.scrollTop + a.list.clientHeight >= a.list.scrollHeight - 4;
  for (; a.shown < a.lines.length; a.shown++) a.list.append(h('div', { class: 'activity-line' }, a.lines[a.shown]));
  if (stick) a.list.scrollTop = a.list.scrollHeight;
  a.el.classList.toggle('running', a.running);
  a.sum.textContent = `${a.running ? 'Working…' : 'Activity'} · ${plural(a.lines.length, 'step')}`;
  return a.el;
}

function renderThreadList() {
  if (S.drawer !== 'chat') return;
  const list = $('#thread-list');
  if (!S.threads.length) {
    list.replaceChildren(h('div', { class: 'empty' }, 'No conversations yet. Select code lines and click Ask, or ask about the whole PR below.'));
    return;
  }
  list.replaceChildren(...S.threads.map(t =>
    h('div', { class: `thread-row${t.id === S.chat.threadId ? ' on' : ''}` },
      h('button', { class: 'thread-item', onclick: () => openThread(t.id) },
        h('span', { class: 'thread-anchor' }, t.voice ? 'Voice conversation' : anchorText(t.anchor)),
        h('span', { class: 'count' }, t.messages),
        h('span', { class: 'thread-last' }, t.last)),
      h('button', { class: 'icon-btn', title: 'Delete conversation', 'aria-label': `Delete conversation about ${t.voice ? 'voice' : anchorText(t.anchor)}`, onclick: () => deleteThread(t) }, '×'))));
}

async function deleteThread(t) {
  if (!confirm(`Delete the conversation about ${anchorText(t.anchor)}?`)) return;
  await api('DELETE', `/api/thread/${t.id}`);
  S.chat.jobs.delete(t.id);
  if (S.chat.threadId === t.id) Object.assign(S.chat, { threadId: null, anchor: null, snippet: null, thread: null });
  await refreshThreads();
  renderConvo();
}

const stopJob = id => post(`/api/job/${id}/cancel`).catch(() => {});

// New thread composer; `snippet` is selected code text sent along with the first question.
function openChatNew(anchor, snippet = null) {
  Object.assign(S.chat, { threadId: null, anchor, snippet, thread: null });
  openDrawer('chat');
  $('#chat-input').focus();
}

async function openThread(id) {
  Object.assign(S.chat, { threadId: id, anchor: null, snippet: null });
  if (!S.chat.thread || S.chat.thread.id !== id) S.chat.thread = null;
  openDrawer('chat');
  const t = await get(`/api/thread?id=${id}`);
  if (S.chat.threadId !== id) return;
  S.chat.thread = t;
  renderConvo();
  const job = S.chat.jobs.get(id);
  if (t.busy && !(job && job.act.running)) watchBusy(id);
}

// A thread can be busy from a job this page did not start (e.g. after reload): poll it.
async function watchBusy(id) {
  while (S.chat.threadId === id && S.drawer === 'chat') {
    await sleep(1500);
    if (S.chat.threadId !== id) return;
    const t = await get(`/api/thread?id=${id}`);
    if (S.chat.threadId !== id) return;
    S.chat.thread = t;
    renderConvo();
    if (!t.busy) break;
  }
  await refreshThreads();
}

async function reloadThread(id) {
  const t = await get(`/api/thread?id=${id}`);
  if (S.chat.threadId === id) {
    S.chat.thread = t;
    renderConvo();
  }
}

// Chat messages; a live call also writes what GPT-Live said (`voice`) and the requests it
// handed to the engine (`request`).
const msgEl = m => (m.role === 'assistant'
  ? h('div', { class: 'msg assistant md', html: md(m.text).replace(/scratch pad \(#(\d+)\)/g, '<a class="pad-ref" href="#" data-card="$1">scratch pad (#$1)</a>') })
  : m.role === 'voice' ? h('div', { class: 'msg voice' }, m.text)
    : m.role === 'request' ? h('div', { class: 'msg note' }, `Asked the engine: ${m.text}`)
      : h('div', { class: 'msg user' }, m.text));

function renderConvo() {
  if (S.drawer !== 'chat') return;
  const c = S.chat;
  const t = c.thread && c.thread.id === c.threadId ? c.thread : null;
  const anchor = c.threadId != null ? (t ? t.anchor : null) : c.anchor;
  const job = c.threadId != null ? c.jobs.get(c.threadId) : null;

  const msgs = t ? [...t.messages] : [];
  const lastAnswer = [...msgs].reverse().find(m => m.role === 'assistant');
  const chip = anchor
    ? h('button', {
      class: 'anchor-chip', title: 'Jump to code',
      onclick: () => revealLine(anchor.path, anchor.side || 'RIGHT', anchor.start ?? anchor.line, anchor.start != null ? anchor.line : null),
    }, anchorText(anchor))
    : h('span', { class: 'anchor-chip whole' }, t && t.voice ? 'Voice conversation' : 'Whole PR');
  const draftBtn = c.threadId != null && h('button', {
    class: 'btn small', disabled: !(anchor && lastAnswer),
    title: anchor ? 'Prefill a comment at the anchor with the last answer' : 'This thread has no code anchor',
    onclick: () => openComposer({ path: anchor.path, side: anchor.side || 'RIGHT', line: anchor.line, start: anchor.start ?? null, body: lastAnswer.text }),
  }, 'Draft comment from this');
  $('#convo-head').replaceChildren(chip, h('span', { class: 'spacer' }), draftBtn);

  // Show the pending question until the thread itself reflects it, and the job's
  // answer if the stored thread lags behind.
  const running = job && job.act.running;
  const last = msgs[msgs.length - 1];
  if (running && !(last && last.role === 'user' && last.text === job.question)) msgs.push({ role: 'user', text: job.question });
  if (job && !running && job.answer && (!last || last.role !== 'assistant')) msgs.push({ role: 'assistant', text: job.answer });

  const nodes = msgs.map(msgEl);
  // A live call's turns still being spoken, until they are written in.
  const L = S.live;
  if (L && c.threadId != null && c.threadId === L.thread) {
    if (L.partial.user) nodes.push(h('div', { class: 'msg user partial' }, L.partial.user));
    if (L.partial.assistant) nodes.push(h('div', { class: 'msg voice partial' }, L.partial.assistant));
  }
  if (job && (running || job.act.lines.length)) {
    const at = !running && nodes.length && msgs[msgs.length - 1].role === 'assistant' ? nodes.length - 1 : nodes.length;
    nodes.splice(at, 0, updateActivity(job.act));
  } else if (t && t.busy) {
    nodes.push(h('div', { class: 'working' }, h('span', { class: 'spinner' }), 'Working…'));
  }
  if (job && job.error) nodes.push(h('div', { class: 'msg error' }, job.error));
  if (job && job.stopped) nodes.push(h('div', { class: 'msg note' }, 'Stopped before an answer.'));
  if (!nodes.length) {
    nodes.push(h('div', { class: 'empty' }, anchor ? `Ask a question about ${anchorText(anchor)}.` : `Ask a question about the whole ${forge().noun}.`));
  }
  if (c.threadId == null && c.snippet) {
    nodes.unshift(h('div', { class: 'snippet' }, h('div', { class: 'snippet-label' }, 'Selected code'), h('pre', {}, c.snippet)));
  }
  const box = $('#messages');
  box.replaceChildren(...nodes);
  box.scrollTop = box.scrollHeight;
  // While a turn runs the send button stops it (when the job is known to this page or the server).
  const busy = !!(running || (t && t.busy));
  c.stopId = busy ? (running ? job.id : t.job) ?? null : null;
  const send = $('#chat-send');
  send.textContent = c.stopId != null ? 'Stop' : 'Send';
  send.classList.toggle('primary', c.stopId == null);
  send.classList.toggle('danger', c.stopId != null);
  send.disabled = busy && c.stopId == null;
  $('#chat-draw').disabled = busy;
}

async function sendChat() {
  const input = $('#chat-input');
  const question = input.value.trim();
  if (!question || $('#chat-send').disabled || S.chat.stopId != null) return;
  const from = S.chat.threadId;
  const a = S.chat.anchor;
  const snippet = from == null ? S.chat.snippet : null;
  const body = from != null
    ? { thread: from, path: null, start: null, line: null, side: null, snippet: null, question }
    : { thread: null, path: a ? a.path : null, start: a ? a.start ?? null : null, line: a ? a.line : null, side: a ? a.side : null, snippet, question };
  $('#chat-send').disabled = true;
  let r;
  try {
    r = await post('/api/chat', body);
  } catch {
    $('#chat-send').disabled = false;
    return;
  }
  input.value = '';
  input.dispatchEvent(new Event('input'));
  const job = { id: r.job, question, act: makeActivity(), error: null, answer: null, stopped: false };
  S.chat.jobs.set(r.thread, job);
  const viewing = () => S.drawer === 'chat' && S.chat.threadId === r.thread;
  if (S.chat.threadId === from) {
    // still looking at the same conversation: it is now (or remains) r.thread
    S.chat.threadId = r.thread;
    S.chat.anchor = null;
    S.chat.snippet = null;
    if (!S.chat.thread || S.chat.thread.id !== r.thread) S.chat.thread = { id: r.thread, anchor: a || null, messages: [], busy: true };
  }
  renderConvo();
  refreshThreads().catch(() => {});
  try {
    const result = await pollJob(r.job, lines => {
      job.act.lines.push(...lines);
      if (viewing()) updateActivity(job.act);
    });
    job.answer = result.answer || null;
    // Steps the engine took in the page: show code (highlighted), move through files.
    if (result.actions && result.actions.length) runPageActions(result.actions).catch(() => {});
    // Draft comments the engine wrote: on the code, counted in the Review drawer.
    const drafted = (result.drafts || []).filter(d => d.draft != null).length;
    if (drafted) {
      await refreshDrafts().catch(() => {});
      toast(`${plural(drafted, 'draft comment')} added: edit or submit them from the Review drawer`, 'ok', 5000);
    }
  } catch (e) {
    if (e.message === 'cancelled') job.stopped = true;
    else {
      job.error = e.message;
      if (!e.toasted) toast(`Chat failed: ${e.message}`, 'error');
    }
  }
  job.act.running = false;
  updateActivity(job.act);
  if (viewing()) await reloadThread(r.thread).catch(() => renderConvo());
  await refreshThreads();
}

// ───────────────────────────── review drawer ─────────────────────────────

// The unsent review form survives reloads, per PR.
const reviewKey = () => `review-master:review:${prId()}`;
const saveReviewForm = () => savePref(reviewKey(), { body: S.review.body, event: S.review.event });

function renderReview() {
  const info = S.info;
  const rv = S.review;
  const local = info.mode === 'local';
  const own = !!(info.pr && info.viewer && info.viewer === info.pr.author);
  const { gitlab, noun } = forge();
  // GitHub refuses approve/request-changes on your own PR; GitLab has no request-changes API.
  const blocked = ev => ev !== 'comment' && (local || (own && !gitlab) || (gitlab && ev === 'request_changes'));
  if (blocked(rv.event)) rv.event = 'comment';

  const summary = h('textarea', { class: 'review-summary', rows: '6', placeholder: 'Review summary (markdown, optional)…' });
  summary.value = rv.body;
  summary.addEventListener('input', () => {
    rv.body = summary.value;
    saveReviewForm();
  });
  autosize(summary);

  const radios = EVENTS.map(ev => {
    const off = blocked(ev.value);
    const pick = () => {
      rv.event = ev.value;
      saveReviewForm();
    };
    return h('label', { class: `radio${off ? ' disabled' : ''}` },
      h('input', { type: 'radio', name: 'review-event', value: ev.value, checked: rv.event === ev.value, disabled: off, onchange: pick }),
      h('span', { class: 'radio-text' }, h('strong', {}, ev.label), h('span', { class: 'dim' }, ev.hint)));
  });

  rv.list = h('div', { class: 'review-drafts' });
  const submit = h('button', { class: 'btn primary', disabled: rv.submitting, onclick: () => submitReview() },
    rv.submitting ? (local ? 'Saving…' : 'Submitting…') : local ? 'Save review' : 'Submit review');
  const submitExit = h('button', {
    class: 'btn', disabled: rv.submitting,
    title: local ? 'Save the review, then stop review-master and close this tab' : 'Submit, then stop review-master and close this tab',
    onclick: () => submitReview(true),
  }, local ? 'Save & exit' : 'Submit & exit');
  const unviewed = S.order.filter(fs => !isViewed(fs)).length;

  $('#review-body').replaceChildren(...[
    info.submitted && submittedNode(),
    local && h('div', { class: 'banner info' }, 'Local review: Save review writes the summary and your drafts to a Markdown file — a "### [severity] title (path:line)" section per comment, the shape --findings imports — for you or a coding agent to act on. Reload changes (header) re-reads the worktree after you edit.'),
    h('label', { class: 'field-label' }, 'Summary'),
    summary,
    !local && h('div', { class: 'field-label' }, 'Event'),
    !local && h('div', { class: 'radios' }, radios),
    own && !local && !gitlab && h('div', { class: 'hint' }, `You authored this ${noun}; GitHub only allows comment reviews on your own PR.`),
    gitlab && !local && h('div', { class: 'hint' }, 'GitLab: the comments are published as one review; Approve then approves the merge request. Request changes is not available through GitLab\'s API.'),
    rv.list,
    h('div', { class: 'review-actions' },
      unviewed > 0 && h('span', { class: 'hint' }, `${plural(unviewed, 'file')} not marked viewed`),
      h('span', { class: 'spacer' }), submitExit, submit),
  ].filter(Boolean));
  renderReviewDrafts();
}

function renderReviewDrafts() {
  const list = S.review.list;
  if (!list || S.drawer !== 'review') return;
  const order = d => (S.files.get(d.path) ? S.files.get(d.path).idx : 1e9);
  const drafts = [...S.drafts].sort((a, b) => order(a) - order(b) || a.path.localeCompare(b.path) || a.line - b.line);
  const items = drafts.map(d => {
    const first = (d.body.split('\n').find(l => l.trim()) || '').trim();
    return h('li', { class: 'review-draft' },
      h('div', { class: 'rd-head' },
        sevPill(d.severity),
        S.excluded.has(d.path) && h('span', { class: 'tag tag-excluded' }, "excluded — won't be submitted"),
        h('button', { class: 'link-btn rd-loc', title: 'Jump to line', onclick: () => revealLine(d.path, d.side, d.line) }, `${d.path}:${lineLabel(d)}`),
        h('span', { class: 'spacer' }),
        h('button', { class: 'icon-btn', title: 'Delete draft', 'aria-label': 'Delete draft', onclick: () => deleteDraft(d) }, '×')),
      h('div', { class: 'rd-first' }, first),
      d.problem && h('div', { class: 'warn-line' }, `⚠ won't anchor: ${d.problem}; will go into ${unanchoredTo()}`));
  });
  list.replaceChildren(
    h('div', { class: 'field-label' }, `Draft comments (${drafts.length})`),
    drafts.length ? h('ul', { class: 'rd-list' }, items) : h('div', { class: 'empty' }, 'No drafts yet. Select lines in a diff and click Comment.'));
}

// andExit: once the forge has the review, stop review-master and close the tab.
async function submitReview(andExit = false) {
  const ev = EVENTS.find(e => e.value === S.review.event);
  const n = S.drafts.filter(d => !S.excluded.has(d.path)).length;
  const then = andExit ? ', then stop review-master' : '';
  const local = S.info.mode === 'local';
  const ask = local ? `Save the review with ${plural(n, 'draft comment')} as Markdown${then}?` : `Submit review as "${ev.label}" with ${plural(n, 'draft comment')}${then}?`;
  if (!confirm(ask)) return;
  S.review.submitting = true;
  renderReview();
  let submitted = false;
  let warning = null;
  try {
    const r = await post('/api/submit', { event: S.review.event, body: S.review.body });
    submitted = true;
    warning = r.warning || null;
    if (warning) toast(warning, 'warn', 15000);
    S.info.submitted = local ? r.path : r.url;
    S.review.saved = local ? r.markdown : null;
    S.review.body = '';
    saveReviewForm();
    renderBanner();
    toast(local ? `Review saved to ${r.path}` : 'Review submitted', 'ok', local ? 8000 : 6000);
    if (!andExit) {
      refreshDrafts().catch(() => {});
      loadRemote(true); // the comments just posted now live on the PR/MR
    }
  } finally {
    S.review.submitting = false;
    if (S.drawer === 'review') renderReview();
  }
  if (submitted && andExit && !warning) await exitApp(false); // a warning stays on screen
}

// ───────────────────────────── exit ─────────────────────────────
// Stops the server (POST /api/shutdown) and closes the tab. Browsers only let a script
// close tabs a script opened, so a tab opened by the terminal stays, saying so.

// Comment or reply text typed but not saved as a draft / posted.
const unsavedText = () => [...S.composers.values()].some(c => c.ta.value.trim() && c.ta.value !== c.initial) ||
  [...S.replies.values()].some(r => r.ta.value.trim());

async function exitApp(ask = true) {
  const kept = 'Drafts, conversations, findings and the summary are kept for next time.';
  const lost = unsavedText() ? ' Comment text you have not saved as a draft will be lost.' : '';
  if (ask && !confirm(`Stop review-master and close this tab? ${kept}${lost}`)) return;
  try {
    await post('/api/shutdown');
  } catch {
    return; // toasted; still running
  }
  S.exiting = true;
  const url = S.info && S.info.submitted;
  document.body.append(h('div', { class: 'stopped' },
    h('div', { class: 'stopped-box' },
      h('h2', {}, 'review-master stopped'),
      /^https?:\/\//.test(url || '') && h('p', {}, 'Review submitted: ', h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, url)),
      h('p', { class: 'dim' }, 'You can close this tab.'))));
  document.title = 'review-master (stopped)';
  window.close();
}

// ───────────────────────────── PR summary card ─────────────────────────────
// Generated in the background by the server; never blocks browsing.

const SUMMARY_COLLAPSED_KEY = 'review-master:summary-collapsed';

async function loadSummary() {
  const st = S.summary;
  let r;
  try {
    r = await api('GET', '/api/summary', undefined, true);
  } catch (e) {
    Object.assign(st, { error: e.message, loadFailed: true });
    renderSummary();
    return;
  }
  Object.assign(st, { text: r.summary || null, stale: !!r.stale, error: null, loadFailed: false });
  renderSummary();
  if (r.job != null) await runSummaryJob(r.job);
}

async function runSummaryJob(job) {
  const st = S.summary;
  Object.assign(st, { act: makeActivity(), running: true, error: null, jobId: job });
  renderSummary();
  try {
    const res = await pollJob(job, lines => {
      st.act.lines.push(...lines);
      updateActivity(st.act);
    }, true);
    st.text = res.summary || st.text;
    st.stale = false;
  } catch (e) {
    st.error = e.message === 'cancelled' ? null : e.message;
  }
  st.running = false;
  st.act.running = false;
  renderSummary();
}

async function regenerateSummary() {
  const st = S.summary;
  if (st.running) return;
  let r;
  try {
    r = await api('POST', '/api/summary', undefined, true);
  } catch (e) {
    st.error = e.message;
    renderSummary();
    return;
  }
  await runSummaryJob(r.job);
}

function toggleSummary() {
  const st = S.summary;
  st.collapsed = !st.collapsed;
  try {
    localStorage.setItem(SUMMARY_COLLAPSED_KEY, st.collapsed ? '1' : '0');
  } catch {
    /* storage unavailable */
  }
  renderSummary();
}

function renderSummary() {
  const st = S.summary;
  const card = $('#summary-card');
  card.hidden = false;
  card.classList.toggle('collapsed', st.collapsed);
  const head = h('div', { class: 'summary-head' },
    h('button', { class: 'summary-toggle', 'aria-expanded': String(!st.collapsed), onclick: toggleSummary },
      h('span', { class: 'chevron' }, '▾'), h('strong', {}, 'Summary')),
    st.running && h('span', { class: 'dim summary-status' }, h('span', { class: 'spinner' }), ' generating…'),
    h('span', { class: 'spacer' }),
    st.running
      ? h('button', { class: 'btn small', title: 'Stop generating', onclick: () => stopJob(st.jobId) }, 'Stop')
      : h('button', { class: 'icon-btn', title: 'Regenerate', 'aria-label': 'Regenerate summary', onclick: regenerateSummary }, '↻'));
  const body = h('div', { class: 'summary-body' });
  if (st.error) {
    body.append(h('div', { class: 'msg error' }, `Summary failed: ${st.error} `,
      h('button', { class: 'btn small', onclick: () => (st.loadFailed ? loadSummary() : regenerateSummary()) }, 'Retry')));
  }
  if (st.running) {
    body.append(h('div', { class: 'hint' }, 'The summary is being generated — browsing works meanwhile.'), updateActivity(st.act));
  }
  if (st.text && st.stale && !st.running) {
    body.append(h('div', { class: 'msg outdated' }, 'Outdated: the change moved on since this summary. ',
      h('button', { class: 'btn small', onclick: regenerateSummary }, 'Regenerate')));
  }
  if (st.text) body.append(h('div', { class: 'md summary-text', html: md(st.text) }));
  else if (!st.running && !st.error) {
    body.append(h('div', { class: 'hint' }, 'No summary yet. ', h('button', { class: 'btn small', onclick: regenerateSummary }, 'Generate')));
  }
  card.replaceChildren(head, body);
}

// ───────────────────────────── PR flows ─────────────────────────────
// The paths through the code this change alters (requests, commands, jobs), each as
// ordered steps over line ranges at the head, generated on request and cached per head
// commit. Walking a flow shows each step where it is — the diff when the lines are in
// it, else the file viewer — highlighted, with a note under it.

const FLOWS_COLLAPSED_KEY = 'review-master:flows-collapsed';
const WALK_SPEED_KEY = 'review-master:walk-speed';
const WALK_SPEEDS = { slow: 9000, normal: 5000, fast: 2500 };

async function loadFlows() {
  const st = S.flows;
  try {
    const r = await api('GET', '/api/flows', undefined, true);
    st.list = r.flows || null;
    st.stale = !!r.stale;
    renderFlows();
    if (r.job != null) await runFlowsJob(r.job);
  } catch (e) {
    st.error = e.message;
    renderFlows();
  }
}

async function generateFlows() {
  const st = S.flows;
  if (st.running) return;
  let r;
  try {
    r = await api('POST', '/api/flows', undefined, true);
  } catch (e) {
    st.error = e.message;
    renderFlows();
    return;
  }
  await runFlowsJob(r.job);
}

async function runFlowsJob(job) {
  const st = S.flows;
  Object.assign(st, { act: makeActivity(), running: true, error: null, jobId: job });
  renderFlows();
  try {
    const res = await pollJob(job, lines => {
      st.act.lines.push(...lines);
      updateActivity(st.act);
    }, true);
    if (S.walk) exitWalk();
    st.list = res.flows || [];
    st.stale = false;
  } catch (e) {
    st.error = e.message === 'cancelled' ? null : e.message;
  }
  st.running = false;
  st.act.running = false;
  renderFlows();
}

function toggleFlowsCard() {
  S.flows.collapsed = !S.flows.collapsed;
  savePref(FLOWS_COLLAPSED_KEY, S.flows.collapsed);
  renderFlows();
}

const stepLoc = s => `${s.path}:${s.end_line > s.line ? `${s.line}-${s.end_line}` : s.line}`;

function renderFlows() {
  const st = S.flows;
  const card = $('#flows-card');
  card.hidden = false;
  card.classList.toggle('collapsed', st.collapsed);
  const n = st.list ? st.list.length : 0;
  const head = h('div', { class: 'summary-head' },
    h('button', { class: 'summary-toggle', 'aria-expanded': String(!st.collapsed), onclick: toggleFlowsCard },
      h('span', { class: 'chevron' }, '▾'), h('strong', {}, 'Flows'), st.list && h('span', { class: 'dim' }, ` · ${n}`)),
    st.running && h('span', { class: 'dim summary-status' }, h('span', { class: 'spinner' }), ' mapping…'),
    h('span', { class: 'spacer' }),
    st.running
      ? h('button', { class: 'btn small', title: 'Stop generating', onclick: () => stopJob(st.jobId) }, 'Stop')
      : st.list && h('button', { class: 'icon-btn', title: 'Regenerate', 'aria-label': 'Regenerate flows', onclick: generateFlows }, '↻'));
  const body = h('div', { class: 'summary-body' });
  if (st.error) {
    body.append(h('div', { class: 'msg error' }, `Flows failed: ${st.error} `, h('button', { class: 'btn small', onclick: generateFlows }, 'Retry')));
  }
  if (st.running) body.append(h('div', { class: 'hint' }, 'Following the change through the code — browsing works meanwhile.'), updateActivity(st.act));
  if (st.list && st.stale && !st.running) {
    body.append(h('div', { class: 'msg outdated' }, 'Outdated: the change moved on since these flows were mapped; steps may point at moved lines. ',
      h('button', { class: 'btn small', onclick: generateFlows }, 'Regenerate')));
  }
  if (!st.list && !st.running && !st.error) {
    body.append(h('div', { class: 'hint' },
      'Read the change in execution order: the requests, commands or jobs it alters, step by step through the code. ',
      h('button', { class: 'btn small', onclick: generateFlows }, 'Map flows')));
  } else if (st.list && !st.list.length && !st.running) {
    body.append(h('div', { class: 'hint' }, 'No runtime flow goes through this change.'));
  }
  (st.list || []).forEach((flow, fi) => {
    const changed = flow.steps.filter(s => s.changed).length;
    const walking = S.walk && S.walk.fi === fi;
    body.append(h('div', { class: `flow${walking ? ' walking' : ''}` },
      h('div', { class: 'flow-head' },
        h('button', { class: 'btn small primary', title: 'Walk through this flow (] next, [ back)', onclick: () => startWalk(fi, 0) }, '▶ Walk'),
        h('strong', { class: 'flow-name' }, flow.name),
        h('span', { class: 'dim' }, `${plural(flow.steps.length, 'step')} · ${changed} on changed lines`)),
      flow.description && h('div', { class: 'md flow-desc', html: md(flow.description) }),
      h('details', { class: 'flow-steps', open: walking },
        h('summary', {}, 'Steps'),
        h('ol', {}, flow.steps.map((s, si) => h('li', { class: `${walking && S.walk.index === si ? 'current' : ''}${s.verified ? '' : ' unverified'}` },
          h('button', { class: 'flow-step', title: s.problem || stepLoc(s), onclick: () => startWalk(fi, si) },
            h('span', { class: 'tag' }, s.kind),
            h('span', { class: 'flow-step-title' }, s.title),
            s.changed && h('span', { class: 'changed-dot', title: 'touches changed lines' }, '●'),
            h('code', { class: 'dim' }, stepLoc(s)))))))));
  });
  card.replaceChildren(head, body);
}

// ───────────── walking a flow ─────────────

function startWalk(fi, index) {
  const flow = S.flows.list && S.flows.list[fi];
  if (!flow || !flow.steps.length) return;
  if (!S.walk) navPush(); // Alt+← after the walk returns to where it started
  if (S.walk) stopWalkPlay();
  S.walk = { fi, flow, index: -1, playing: false, timer: null, marks: [], note: null };
  showWalkStep(index);
}

function clearWalkMarks() {
  const w = S.walk;
  if (!w) return;
  for (const tr of w.marks) tr.classList.remove('walk-hl', 'walk-first');
  w.marks = [];
  if (w.note) w.note.remove();
  w.note = null;
}

function stopWalkPlay() {
  const w = S.walk;
  if (!w) return;
  clearTimeout(w.timer);
  w.playing = false;
}

function exitWalk() {
  stopWalkPlay();
  clearWalkMarks();
  S.walk = null;
  renderWalkBar();
  renderFlows();
}

// The pane that shows a step: the file's diff when it has the step's first line, else the viewer.
async function walkPane(step) {
  const fs = S.files.get(step.path);
  if (fs && fs.file.status !== 'deleted') {
    if (fs.collapsed) setCollapsed(fs, false);
    try {
      await ensureLoaded(fs);
    } catch {
      return null;
    }
    if (fs.pane.rows.has(`RIGHT:${step.line}`)) {
      closeViewer();
      if (isRendered(fs)) await setMdView(fs, 'diff');
      return fs.pane;
    }
  }
  if (!S.viewer || S.viewer.path !== step.path) await openViewer(step.path);
  return S.viewer && S.viewer.path === step.path ? S.viewer.pane : null;
}

function walkNote(w, step) {
  return h('div', { class: 'walk-note-box' },
    h('div', { class: 'walk-note-head' },
      h('span', { class: 'tag' }, step.kind),
      h('strong', {}, `${w.index + 1}/${w.flow.steps.length} · ${step.title}`),
      step.changed && h('span', { class: 'changed-dot', title: 'touches changed lines' }, '● changed'),
      h('span', { class: 'spacer' }),
      h('button', { class: 'icon-btn', title: 'Previous step ([)', 'aria-label': 'Previous step', disabled: w.index === 0, onclick: () => walkStep(-1) }, '◀'),
      h('button', { class: 'icon-btn', title: 'Next step (])', 'aria-label': 'Next step', disabled: w.index >= w.flow.steps.length - 1, onclick: () => walkStep(1) }, '▶')),
    step.detail && h('div', { class: 'md', html: md(step.detail) }),
    step.change && h('div', { class: 'md walk-change', html: md(`**Changed here:** ${step.change}`) }));
}

async function showWalkStep(i) {
  const w = S.walk;
  if (!w) return;
  w.index = Math.max(0, Math.min(w.flow.steps.length - 1, i));
  const index = w.index;
  clearWalkMarks();
  renderWalkBar();
  renderFlows();
  const step = w.flow.steps[index];
  if (!step.verified) return; // the bar says why
  const pane = await walkPane(step);
  if (S.walk !== w || w.index !== index || !pane) return;
  let first = null;
  let last = null;
  for (let l = step.line; l <= step.end_line; l++) {
    const tr = pane.rows.get(`RIGHT:${l}`);
    if (!tr) continue;
    if (!first) {
      first = tr;
      unfoldRow(pane, tr);
      tr.classList.add('walk-first');
    }
    tr.classList.add('walk-hl');
    w.marks.push(tr);
    last = tr;
  }
  if (!first) return;
  w.note = h('tr', { class: 'walk-note' }, h('td', { colspan: String(pane.cols) }, walkNote(w, step)));
  last.after(w.note);
  const span = last.getBoundingClientRect().bottom - first.getBoundingClientRect().top;
  first.scrollIntoView({ block: span > window.innerHeight * 0.6 ? 'start' : 'center' });
  if (w.playing) scheduleWalkNext();
}

function walkStep(dir) {
  const w = S.walk;
  if (!w) return;
  stopWalkPlay();
  const next = w.index + dir;
  if (next < 0 || next >= w.flow.steps.length) return renderWalkBar();
  showWalkStep(next);
}

function scheduleWalkNext() {
  const w = S.walk;
  clearTimeout(w.timer);
  w.timer = setTimeout(() => {
    if (S.walk !== w || !w.playing) return;
    if (w.index >= w.flow.steps.length - 1) {
      stopWalkPlay();
      return renderWalkBar();
    }
    showWalkStep(w.index + 1);
  }, WALK_SPEEDS[loadPref(WALK_SPEED_KEY, 'normal')] || WALK_SPEEDS.normal);
}

function toggleWalkPlay() {
  const w = S.walk;
  if (!w) return;
  if (w.playing) stopWalkPlay();
  else {
    w.playing = true;
    if (w.index >= w.flow.steps.length - 1) showWalkStep(0);
    else scheduleWalkNext();
  }
  renderWalkBar();
}

function renderWalkBar() {
  const bar = $('#walk-bar');
  const w = S.walk;
  bar.hidden = !w;
  if (!w) return bar.replaceChildren();
  const step = w.flow.steps[w.index];
  const speed = h('select', { class: 'walk-speed', title: 'Autoplay speed', 'aria-label': 'Autoplay speed', onchange: e => savePref(WALK_SPEED_KEY, e.target.value) },
    Object.keys(WALK_SPEEDS).map(s => h('option', { value: s }, s)));
  speed.value = loadPref(WALK_SPEED_KEY, 'normal');
  bar.replaceChildren(
    h('strong', { class: 'walk-flow', title: w.flow.description }, w.flow.name),
    h('span', { class: 'walk-count' }, `${w.index + 1}/${w.flow.steps.length}`),
    h('span', { class: 'tag' }, step.kind),
    h('span', { class: 'walk-title', title: step.title }, step.title),
    h('code', { class: 'dim' }, stepLoc(step)),
    step.verified ? '' : h('span', { class: 'warn-text' }, `⚠ ${step.problem || 'not found'}`),
    h('span', { class: 'spacer' }),
    h('button', { class: 'icon-btn', title: 'Previous step ([)', 'aria-label': 'Previous step', disabled: w.index === 0, onclick: () => walkStep(-1) }, '◀'),
    h('button', { class: 'icon-btn', title: w.playing ? 'Pause (Space)' : 'Play (Space)', 'aria-label': w.playing ? 'Pause' : 'Play', onclick: toggleWalkPlay }, w.playing ? '⏸' : '⏵'),
    h('button', { class: 'icon-btn', title: 'Next step (])', 'aria-label': 'Next step', disabled: w.index >= w.flow.steps.length - 1, onclick: () => walkStep(1) }, '▶'),
    speed,
    h('button', { class: 'icon-btn', title: 'Leave the walkthrough (Esc)', 'aria-label': 'Leave the walkthrough', onclick: exitWalk }, '×'));
}

// ───────────────────────────── keyboard navigation & help ─────────────────────────────

function stepFile(dir) {
  if (!S.order.length) return;
  const i = S.current ? S.current.idx + dir : 0;
  jumpToFile(S.order[Math.max(0, Math.min(S.order.length - 1, i))]);
}

// A changed diff row, or a changed/removed block of a rendered Markdown file.
const isChange = el => !!el && ((el.classList.contains('ln-row') && (el.classList.contains('add') || el.classList.contains('del'))) ||
  el.classList.contains('md-changed') || el.classList.contains('md-removed'));

// Next/previous run of changes among the visible diff rows and rendered Markdown blocks:
// continues from the run it last landed on while that is still on screen, else from the
// top of the view.
function stepChange(dir) {
  const starts = [...$('#sections').querySelectorAll('tr.ln-row.add, tr.ln-row.del, .md-changed, .md-removed')]
    .filter(tr => tr.offsetParent !== null && !isChange(tr.previousElementSibling));
  const view = $('#main').getBoundingClientRect();
  const top = tr => tr.getBoundingClientRect().top;
  let i = starts.indexOf(S.lastChange);
  if (i >= 0 && top(S.lastChange) > view.top && top(S.lastChange) < view.bottom) i += dir;
  else i = dir > 0 ? starts.findIndex(tr => top(tr) > view.top + 60) : starts.findLastIndex(tr => top(tr) < view.top + 60);
  const tr = starts[i];
  if (!tr) {
    // nothing further in the loaded diffs: move on to the next file that is not loaded yet
    const next = dir > 0 && S.order.find(fs => !fs.pane && !fs.collapsed && (!S.current || fs.idx > S.current.idx));
    if (next) jumpToFile(next);
    return;
  }
  S.lastChange = tr;
  tr.scrollIntoView({ block: 'center' });
  for (let r = tr; isChange(r); r = r.nextElementSibling) flash(r);
}

function toggleHelp() {
  if (S.help) {
    S.help.remove();
    S.help = null;
    return;
  }
  const row = (keys, text) => h('tr', {}, h('td', { class: 'keys' }, keys.map(k => h('kbd', {}, k))), h('td', {}, text));
  const group = (title, rows) => [h('tr', {}, h('th', { colspan: '2' }, title)), ...rows];
  S.help = h('div', { class: 'modal', onclick: e => { if (e.target === S.help) toggleHelp(); } },
    h('div', { class: 'modal-box', role: 'dialog', 'aria-label': 'Keyboard shortcuts' },
      h('div', { class: 'drawer-head' }, h('h2', {}, 'Shortcuts'), h('span', { class: 'spacer' }),
        h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: toggleHelp }, '×')),
      h('table', { class: 'help-table' }, h('tbody', {},
        group('Move around', [
          row(['j', 'k'], 'Next / previous file'),
          row(['n', 'p'], 'Next / previous change'),
          row(['/'], 'Filter the file list (Enter jumps to the first match)'),
          row(['o'], 'Open the whole file'),
          row([']', '['], 'While walking a flow: next / previous step'),
          row(['Space'], 'While walking a flow: play / pause'),
        ]),
        group('Review', [
          row(['v'], 'Mark the current file viewed (collapses it)'),
          row(['x'], 'Collapse or expand the current file'),
          row(['m'], 'Markdown file: rendered / line diff'),
          row(['Ctrl+Space'], 'Hold in a text box to dictate (set up voice from the header)'),
          row(['c'], 'Chat'),
          row(['r'], 'Review drawer: summary, drafts, submit'),
          row(['f'], 'LLM findings: import a review, list, restore'),
          row(['s'], 'Scratch pad: notes and diagrams the engine drew, linked to the code'),
          row([`${MOD}+Enter`], 'Save the comment / send the question'),
          row(['Esc'], 'Close whatever is open'),
        ]),
        group('In the code', [
          row(['click', 'drag'], 'Line numbers select lines (Shift-click extends) → Comment or Ask'),
          row(['select'], 'Selecting code text asks or comments about exactly that text'),
          row([`${MOD}+click`], 'An identifier: jump to its definition (the symbol popup when there is not exactly one)'),
          row(['Alt+click'], 'An identifier: hover, definitions, references, text matches'),
          row(['Alt+←', 'Alt+→'], 'Back / forward through jumps'),
        ])))));
  document.body.append(S.help);
}

// Text entry swallows the single-key shortcuts; a focused checkbox (e.g. "Viewed") does not.
const typing = el => el instanceof Element && !!el.closest('textarea, select, [contenteditable], input:not([type=checkbox]):not([type=radio])');

function onKeyDown(e) {
  if (e.key === 'Escape') {
    if (S.help) toggleHelp();
    else if (S.sym) closeSym();
    else if (S.scopePop) closeScopePop();
    else if (S.engineDlg) closeEngineDialog();
    else if (S.voice.dlg) closeVoiceDialog();
    else if (S.viewer && S.viewer.outlineEl) closeOutline();
    else if (S.walk) exitWalk();
    else if (S.viewer) closeViewer();
    else if (S.sel) clearSel();
    else if (S.drawer) openDrawer(null);
    return;
  }
  if (e.altKey && !e.metaKey && !e.ctrlKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !typing(e.target) && S.info) {
    e.preventDefault();
    navStep(e.key === 'ArrowLeft' ? -1 : 1);
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey || typing(e.target) || !S.info) return;
  if ((S.help && e.key !== '?') || S.engineDlg || S.voice.dlg) return;
  const cur = S.current || S.order[0];
  const inDiff = !S.viewer; // these act on the diff column behind the file viewer
  if (e.key === 'j' || e.key === 'k') stepFile(e.key === 'j' ? 1 : -1);
  else if ((e.key === 'n' || e.key === 'p') && inDiff) stepChange(e.key === 'n' ? 1 : -1);
  else if (e.key === 'v' && inDiff && cur) setViewed(cur, !isViewed(cur));
  else if (e.key === 'x' && inDiff && cur) setCollapsed(cur, !cur.collapsed);
  else if (e.key === 'o' && inDiff && cur && cur.file.status !== 'deleted') openViewer(cur.path);
  else if (e.key === 'm' && inDiff && cur && cur.mdToggle) setMdView(cur, isRendered(cur) ? 'diff' : 'rendered', true);
  else if (e.key === 'c') toggleDrawer('chat');
  else if (e.key === 'r') toggleDrawer('review');
  else if (e.key === 'f') toggleDrawer('findings');
  else if (e.key === 's') toggleDrawer('pad');
  else if ((e.key === ']' || e.key === '[') && S.walk) walkStep(e.key === ']' ? 1 : -1);
  else if (e.key === ' ' && S.walk) toggleWalkPlay();
  else if (e.key === '/') $('#file-filter').focus();
  else if (e.key === '?') toggleHelp();
  else return;
  e.preventDefault();
}

// ───────────────────────────── resizable panels ─────────────────────────────

const LAYOUT_KEY = 'review-master:layout';

function wireResizers() {
  const layout = loadPref(LAYOUT_KEY, {});
  const vars = { side: '--side-w', drawer: '--drawer-w' };
  const apply = () => {
    for (const [name, prop] of Object.entries(vars)) {
      if (layout[name] > 0) document.documentElement.style.setProperty(prop, `${layout[name]}px`);
      else document.documentElement.style.removeProperty(prop);
    }
  };
  apply();
  for (const el of document.querySelectorAll('.resizer')) {
    const name = el.dataset.resize;
    el.addEventListener('mousedown', e => {
      e.preventDefault();
      document.body.classList.add('resizing');
      const move = ev => {
        const w = name === 'side' ? ev.clientX : window.innerWidth - ev.clientX;
        const [min, max] = name === 'side' ? [180, 0.4] : [320, 0.6];
        layout[name] = Math.round(Math.max(min, Math.min(w, window.innerWidth * max)));
        apply();
      };
      const up = () => {
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        document.body.classList.remove('resizing');
        savePref(LAYOUT_KEY, layout);
      };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
    el.addEventListener('dblclick', () => {
      delete layout[name]; // back to the default width
      apply();
      savePref(LAYOUT_KEY, layout);
    });
  }
}

// ───────────────────────────── wiring & boot ─────────────────────────────

function wire() {
  document.addEventListener('mousedown', onDocMouseDown);
  document.addEventListener('mouseover', onGutterOver);
  document.addEventListener('mouseup', onDocMouseUp);
  document.addEventListener('selectionchange', () => {
    // clearing a text selection dismisses its popover
    if (S.sel && S.sel.snippet != null && window.getSelection().isCollapsed) clearSel();
  });
  document.addEventListener('click', e => {
    if (!(e.target instanceof Element)) return;
    const codeCell = (e.metaKey || e.ctrlKey || e.altKey) && e.target.closest('tr.ln-row td.code');
    const codePane = codeCell && paneOf(codeCell);
    if (codePane) {
      e.preventDefault();
      openSymbol(codePane, codeCell.parentElement, codeCell, e.clientX, e.clientY, !e.altKey);
      return;
    }
    const padRef = e.target.closest('a.pad-ref');
    if (padRef) {
      e.preventDefault();
      openPadCard(+padRef.dataset.card);
      return;
    }
    const ref = e.target.closest('a.code-ref');
    if (ref) {
      e.preventDefault();
      openCodeRef(ref.dataset.path, +ref.dataset.line, ref.dataset.end ? +ref.dataset.end : null);
      return;
    }
    const gap = e.target.closest('button[data-expand]');
    const gapPane = gap && paneOf(gap);
    if (gapPane) {
      expandGap(gapPane, gap.closest('tr'), gap.dataset.expand).catch(() => {});
      return;
    }
    const bar = e.target.closest('tr.fold-bar');
    const barPane = bar && paneOf(bar);
    if (barPane) {
      const f = barPane.folds.get(bar.dataset.foldBar);
      if (f) setFold(barPane, f.key, !f.open);
      return;
    }
    const marker = e.target.closest('tr.del-marker');
    const pane = marker && paneOf(marker);
    if (pane && pane.fs) jumpToDeleted(pane.fs, +marker.dataset.after);
  });
  $('#viewer').addEventListener('click', e => {
    if (e.target.id === 'viewer') closeViewer(); // backdrop
  });
  let outlineFrame = 0;
  $('#viewer-scroll').addEventListener('scroll', () => {
    cancelAnimationFrame(outlineFrame);
    outlineFrame = requestAnimationFrame(() => S.viewer && markCurrentSymbol(S.viewer));
  }, { passive: true });
  document.addEventListener('keydown', onKeyDown);
  // Push-to-talk works inside text boxes, so it listens before their own handlers.
  document.addEventListener('keydown', onVoiceKeyDown, true);
  document.addEventListener('keyup', onVoiceKeyUp, true);
  window.addEventListener('blur', () => finishDictation());
  wireResizers();
  $('#btn-help').addEventListener('click', toggleHelp);
  $('#engine-chip').addEventListener('click', toggleEngineDialog);
  $('#voice-chip').addEventListener('click', toggleVoiceDialog);
  $('#btn-live').addEventListener('click', toggleLive);
  $('#btn-focus').addEventListener('click', toggleFocus);
  $('#btn-pad').addEventListener('click', () => toggleDrawer('pad'));
  $('#pad-wide').addEventListener('click', togglePadWide);
  $('#pad-body').addEventListener('click', onPadClick);
  $('#pad-body').addEventListener('keydown', onPadClick);
  $('#chat-draw').addEventListener('click', drawChat);
  // A call must not outlive its page: the browser end of the audio goes with it.
  window.addEventListener('pagehide', () => { if (S.live) navigator.sendBeacon('/api/live/stop'); });

  const filter = $('#file-filter');
  const setFilter = value => {
    filter.value = value;
    S.filter = value.trim();
    buildSidebar();
  };
  filter.addEventListener('input', () => setFilter(filter.value));
  filter.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      const first = filteredFiles()[0];
      if (!first) return;
      filter.blur();
      jumpToFile(first);
    } else if (e.key === 'Escape') {
      e.stopPropagation(); // clears the filter instead of closing a drawer
      setFilter('');
      filter.blur();
    }
  });

  $('#show-remote').addEventListener('change', e => {
    S.remote.show = e.target.checked;
    savePref(REMOTE_SHOW_KEY, S.remote.show);
    renderRemoteControls();
    renderAllAnnotations();
  });
  $('#remote-retry').addEventListener('click', () => loadRemote(true));
  $('#show-findings').addEventListener('change', e => {
    S.findings.show = e.target.checked;
    savePref(FINDINGS_SHOW_KEY, S.findings.show);
    renderFindingControls();
    renderAllAnnotations();
  });
  // A Markdown review dropped anywhere on the page is imported as findings.
  const mdFiles = e => [...((e.dataTransfer && e.dataTransfer.files) || [])].filter(f => /\.(md|markdown|txt)$/i.test(f.name));
  document.addEventListener('dragover', e => {
    if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) e.preventDefault();
  });
  document.addEventListener('drop', e => {
    const files = mdFiles(e);
    if (!files.length || !S.info) return;
    e.preventDefault();
    importFindingFiles(files).catch(() => {});
  });

  // Leaving with a comment still being written would lose it.
  window.addEventListener('beforeunload', e => {
    if (!S.exiting && unsavedText()) e.preventDefault();
  });

  let ticking = false;
  $('#main').addEventListener('scroll', () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      ticking = false;
      trackCurrent();
    });
  }, { passive: true });

  $('#btn-chat').addEventListener('click', () => toggleDrawer('chat'));
  $('#btn-review').addEventListener('click', () => toggleDrawer('review'));
  $('#btn-findings').addEventListener('click', () => toggleDrawer('findings'));
  $('#btn-exit').addEventListener('click', () => exitApp());
  for (const b of document.querySelectorAll('[data-close]')) b.addEventListener('click', () => openDrawer(null));
  $('#chat-new').addEventListener('click', () => openChatNew(null));
  $('#chat-send').addEventListener('click', () => (S.chat.stopId != null ? stopJob(S.chat.stopId) : sendChat()));
  const input = $('#chat-input');
  input.placeholder = `Ask about this code… (${MOD}+Enter to send)`;
  $('#chat-hint').textContent = `${MOD}+Enter to send`;
  onCtrlEnter(input, sendChat);
  autosize(input);

  window.addEventListener('unhandledrejection', e => {
    const err = e.reason;
    if (err && err.toasted) e.preventDefault();
    else toast(String((err && err.message) || err), 'error');
  });
}

async function boot() {
  wire();
  buildPopover();
  try {
    S.info = await get('/api/info');
  } catch (e) {
    $('#pr-title').textContent = 'Failed to load review';
    $('#sections').replaceChildren(h('div', { class: 'empty big' }, `Could not load /api/info: ${e.message}`));
    return;
  }
  renderHeader();
  renderBanner();
  S.excluded = new Set(S.info.excluded || []);
  for (const f of S.info.files) S.allPaths.add(f.path);
  for (const p of S.excluded) S.allPaths.add(p);
  reconcileScope();
  S.io = new IntersectionObserver(entries => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      S.io.unobserve(en.target);
      const fs = fileOf(en.target);
      if (fs) ensureLoaded(fs).catch(() => {});
    }
  }, { root: $('#main'), rootMargin: '600px 0px' });
  $('#hide-tests').addEventListener('change', e => setExcludeTests(e.target.checked));
  loadFoldPrefs();
  S.viewed = new Map(Object.entries(loadPref(viewedKey(), {})));
  S.focus = S.info.mode === 'local' && loadPref(focusKey(), false) === true;
  S.pad.wide = loadPref(PAD_WIDE_KEY, false) === true;
  renderFocusButton();
  S.remote.show = loadPref(REMOTE_SHOW_KEY, true) !== false;
  const form = loadPref(reviewKey(), {});
  if (typeof form.body === 'string') S.review.body = form.body;
  if (EVENTS.some(ev => ev.value === form.event)) S.review.event = form.event;
  let resume = null;
  try {
    resume = sessionStorage.getItem(posKey());
  } catch {
    /* storage unavailable */
  }
  renderScope(S.info.files.filter(f => !S.excluded.has(f.path)));
  if (S.files.has(resume) && S.files.get(resume).idx > 0) jumpToFile(S.files.get(resume));
  try {
    S.summary.collapsed = localStorage.getItem(SUMMARY_COLLAPSED_KEY) === '1';
  } catch {
    /* storage unavailable */
  }
  loadSummary(); // runs in the background
  loadRemote(); // too
  S.flows.collapsed = loadPref(FLOWS_COLLAPSED_KEY, false) === true;
  S.findings.show = loadPref(FINDINGS_SHOW_KEY, true) !== false;
  loadFlows();
  loadFindings();
  connectEvents();
  loadPermissions();
  loadVoice();
  const [drafts, threads] = await Promise.all([get('/api/drafts'), get('/api/threads')]);
  S.drafts = drafts || [];
  S.threads = threads || [];
  loadPad();
  renderDraftCounts();
  renderAllAnnotations();
}

boot();
