//! Local HTTP API and embedded web UI: browse the change, chat with the engine
//! about exact lines, keep draft comments, submit one review to GitHub or GitLab.
//! Engine turns run as background jobs the UI polls.

use crate::diff::{Diff, Kind, Model, Side, Status};
use crate::engine::{self, Engine, EngineOpts, Kind as EngineKind};
use crate::lsp::Lsp;
use crate::pr::{PrMeta, PrRef};
use crate::review::{self, Finding};
use crate::{findings, flows, local, login, post, search, verify};
use axum::extract::{Path as UrlPath, Query, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post as post_to};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use tokio::net::TcpListener;
use tokio::sync::Notify;

const MAX_PROGRESS: usize = 5000;
const MAX_SOURCE_BYTES: u64 = 2 * 1024 * 1024;
/// Head-file context shown to the engine around a chat anchor.
const CHAT_CONTEXT_LINES: u64 = 20;

pub struct AppState {
    /// Checkout the review runs over (the PR-head worktree, or the repo itself).
    pub root: PathBuf,
    /// `Some` in PR mode; `None` when reviewing a bare worktree.
    pub pr: Option<(PrRef, PrMeta)>,
    pub branch: String,
    /// The change under review; a local review re-reads it (`POST /api/refresh`).
    change: RwLock<Arc<Snapshot>>,
    /// `Some` in local mode: what the change is read from.
    local: Option<local::Source>,
    /// Live updates for open pages (`GET /api/events`): the change moved, permission prompts.
    pub events: tokio::sync::broadcast::Sender<Value>,
    /// Set when serving ends; background loops (the worktree watcher) stop.
    stopped: std::sync::atomic::AtomicBool,
    /// What this review currently covers (runtime exclusions applied).
    scope: Mutex<Scope>,
    scope_file: PathBuf,
    summary: Mutex<SummaryState>,
    summary_file: PathBuf,
    flows: Mutex<FlowsState>,
    flows_file: PathBuf,
    /// The scratch pad: notes and diagrams the engine draws for the reviewer.
    pad: Mutex<PadStore>,
    findings: Mutex<findings::Store>,
    /// The engine for new turns; switching replaces it while turns already running
    /// finish on the one they started with.
    engine: Mutex<Arc<Engine>>,
    /// Reasoning effort for the next engine turns (`--effort`/config at start, the UI
    /// after); `None`: the engine's own default. Running turns keep theirs.
    effort: Mutex<Option<String>>,
    /// How engines are reached (CLI paths, the OpenAI-compatible server), for switching.
    engine_opts: Mutex<EngineOpts>,
    /// Where native engines keep their sessions.
    cache_dir: PathBuf,
    /// One engine switch at a time.
    switching: tokio::sync::Mutex<()>,
    /// A sign-in the UI started (`codex login`, `claude auth login`, `--anthropic-login`).
    login: Mutex<Option<Arc<login::LoginRun>>>,
    /// Speech to text for dictation (`[voice]`).
    voice: Mutex<crate::voice::VoiceConfig>,
    /// The live voice call while one runs, and what the page shows (`/api/live/*`).
    live: Mutex<LiveState>,
    /// The forge login (`gh` / `glab`), for own-request hints in the UI.
    pub viewer: Option<String>,
    pub lsp: Lsp,
    drafts: Mutex<DraftStore>,
    threads: Mutex<Threads>,
    jobs: Mutex<Jobs>,
    submitted: Mutex<Option<String>>,
    /// What was submitted (or saved), in order: how the review ended, for the Claude Code
    /// session (`wait_for_requests` after the close).
    outcomes: Mutex<Vec<String>>,
    /// Who stopped serving, when it was not the reviewer's Exit.
    stopped_by: Mutex<Option<&'static str>>,
    /// Review comments already on the PR, fetched on first use.
    comments: Mutex<Option<Vec<Value>>>,
    /// Stops the server: the UI's Exit (Ctrl-C does the same in the terminal).
    shutdown: Notify,
}

/// The files this review currently covers.
struct Scope {
    model: Model,
    anchors: Diff,
    /// Runtime-excluded exact paths, persisted across restarts.
    excluded: Vec<String>,
}

fn build_scope(full: &Model, excluded: Vec<String>) -> Scope {
    let model = Model { files: full.files.iter().filter(|f| !excluded.contains(&f.path)).cloned().collect() };
    let anchors = model.anchors();
    Scope { model, anchors, excluded }
}

#[derive(Default, serde::Serialize, serde::Deserialize)]
struct StoredScope {
    excluded: Vec<String>,
}

/// The engine a run starts with, and what switching to another needs.
pub struct EngineSetup {
    pub engine: Engine,
    pub effort: Option<String>,
    pub opts: EngineOpts,
    pub cache_dir: PathBuf,
}

/// The change a review covers at one point in time.
pub struct Snapshot {
    pub head_sha: String,
    /// Local review: uncommitted edits or untracked files are part of it.
    pub dirty: bool,
    /// The whole change (after command-line excludes); the scope filters it.
    pub full: Model,
    /// Files dropped on the command line, for the chat prompt note.
    pub cli_skipped: Vec<String>,
    /// Local review: what it is diffed against (`HEAD`: uncommitted changes only).
    pub base: Option<String>,
    /// Identifies the content, for the cached summary and flows: the head commit, plus
    /// the diff's fingerprint for local changes (edits do not move the head).
    pub key: String,
}

impl Snapshot {
    pub fn request(head_sha: String, full: Model, cli_skipped: Vec<String>) -> Snapshot {
        Snapshot { key: head_sha.clone(), head_sha, dirty: false, full, cli_skipped, base: None }
    }

    pub fn local(c: local::LocalChange) -> Snapshot {
        Snapshot { head_sha: c.head, dirty: c.dirty, full: c.model, cli_skipped: c.skipped, base: Some(c.base), key: c.key }
    }
}

impl AppState {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        root: PathBuf,
        pr: Option<(PrRef, PrMeta)>,
        branch: String,
        change: Snapshot,
        local: Option<local::Source>,
        engine: EngineSetup,
        viewer: Option<String>,
        drafts_file: PathBuf,
        scope_file: PathBuf,
        summary_file: PathBuf,
        threads_file: PathBuf,
        findings_file: PathBuf,
        flows_file: PathBuf,
        pad_file: PathBuf,
        lsp: Lsp,
        voice: crate::voice::VoiceConfig,
    ) -> Arc<AppState> {
        let stored: StoredScope = fs::read(&scope_file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        let excluded: Vec<String> = stored.excluded.into_iter().filter(|p| change.full.file(p).is_some()).collect();
        let scope = build_scope(&change.full, excluded);
        let summary_text = fs::read(&summary_file)
            .ok()
            .and_then(|b| serde_json::from_slice::<StoredSummary>(&b).ok())
            .filter(|s| s.head == change.key)
            .map(|s| s.summary);
        let stored_flows = fs::read(&flows_file)
            .ok()
            .and_then(|b| serde_json::from_slice::<StoredFlows>(&b).ok())
            .filter(|s| s.head == change.key && s.version == flows::VERSION)
            .map(|s| s.flows);
        let key = change.key.clone();
        Arc::new(AppState {
            root,
            pr,
            branch,
            events: tokio::sync::broadcast::channel(64).0,
            stopped: std::sync::atomic::AtomicBool::new(false),
            change: RwLock::new(Arc::new(change)),
            local,
            scope: Mutex::new(scope),
            scope_file,
            summary: Mutex::new(SummaryState { key: summary_text.as_ref().map(|_| key.clone()), text: summary_text, job: None }),
            summary_file,
            flows: Mutex::new(FlowsState { key: stored_flows.as_ref().map(|_| key.clone()), flows: stored_flows, job: None }),
            flows_file,
            pad: Mutex::new(PadStore::load(pad_file)),
            findings: Mutex::new(findings::Store::load(findings_file)),
            engine: Mutex::new(Arc::new(engine.engine)),
            effort: Mutex::new(engine.effort),
            engine_opts: Mutex::new(engine.opts),
            cache_dir: engine.cache_dir,
            switching: tokio::sync::Mutex::new(()),
            login: Mutex::new(None),
            voice: Mutex::new(voice),
            live: Mutex::default(),
            viewer,
            lsp,
            drafts: Mutex::new(DraftStore::load(drafts_file)),
            threads: Mutex::new(Threads::load(threads_file)),
            jobs: Mutex::default(),
            submitted: Mutex::new(None),
            outcomes: Mutex::default(),
            stopped_by: Mutex::new(None),
            comments: Mutex::new(None),
            shutdown: Notify::new(),
        })
    }

    /// The change as it stands.
    fn change(&self) -> Arc<Snapshot> {
        self.change.read().unwrap().clone()
    }

    fn subject(&self) -> review::Subject {
        let c = self.change();
        match &self.pr {
            Some((r, m)) => review::Subject::pr(r, m, &c.head_sha),
            None => review::Subject::local(&self.branch, &c.head_sha, c.dirty, c.base.as_deref().unwrap_or("the default branch")),
        }
    }

    fn effort(&self) -> Option<String> {
        self.effort.lock().unwrap().clone()
    }

    /// The engine new turns run on.
    fn engine(&self) -> Arc<Engine> {
        self.engine.lock().unwrap().clone()
    }

    /// Import an LLM review (Markdown) as findings, replacing an earlier import of the same name.
    pub fn import_findings(&self, name: &str, text: &str) -> findings::Imported {
        let mut store = self.findings.lock().unwrap();
        let imported = store.import(name, text, &self.root, &self.change().full);
        store.save();
        imported
    }

    /// Forget the imports not in `names`: the reviews named on the command line are the
    /// current ones, whatever an earlier run imported.
    pub fn keep_findings(&self, names: &[&str]) {
        let mut store = self.findings.lock().unwrap();
        store.keep(names);
        store.save();
    }

    /// Everything not in this review, for the chat prompt.
    fn out_of_scope(&self, scope: &Scope) -> Vec<String> {
        self.change().cli_skipped.iter().chain(scope.excluded.iter()).cloned().collect()
    }

    fn save_scope(&self, excluded: &[String]) {
        let stored = StoredScope { excluded: excluded.to_vec() };
        if let Ok(bytes) = serde_json::to_vec_pretty(&stored) {
            let _ = fs::write(&self.scope_file, bytes);
        }
    }

    /// Stop serving: `by` says who (the reviewer's Exit, Claude Code closing the review, …).
    pub fn stop(&self, by: &'static str) {
        self.stopped_by.lock().unwrap().get_or_insert(by);
        self.shutdown.notify_one();
    }

    /// How the review ended: what was submitted, and who closed it.
    pub fn outcome(&self) -> String {
        let by = self.stopped_by.lock().unwrap().unwrap_or("the reviewer (Exit)");
        let done = self.outcomes.lock().unwrap();
        let what = if done.is_empty() { "exited without submitting".to_owned() } else { done.join("; then ") };
        format!("Review closed by {by}: {what}.")
    }

    /// Files in the review now.
    pub fn file_count(&self) -> usize {
        self.scope.lock().unwrap().model.files.len()
    }

    /// Re-read a local change (blocking: runs git). `None` when it is as before; else
    /// the snapshot is swapped (drafts, chats and exclusions stay) and the event for open
    /// pages names the files whose diff changed or went away.
    fn reread(&self) -> Result<Option<Value>, String> {
        let source = self.local.as_ref().ok_or("not a local review")?;
        let change = source.read(&self.root)?;
        if change.model.files.is_empty() {
            return Err("nothing to review: the diff is empty after exclusions".into());
        }
        let old = self.change();
        if change.key == old.key {
            return Ok(None);
        }
        let snapshot = Snapshot::local(change);
        let before: HashMap<&str, String> = old.full.files.iter().map(|f| (f.path.as_str(), file_sig(f))).collect();
        let changed: Vec<&str> = snapshot.full.files.iter().filter(|f| before.get(f.path.as_str()) != Some(&file_sig(f))).map(|f| f.path.as_str()).collect();
        let removed: Vec<&str> = old.full.files.iter().filter(|f| snapshot.full.file(&f.path).is_none()).map(|f| f.path.as_str()).collect();
        // What each edit touched, so a page in focus mode can follow it.
        let edits: serde_json::Map<String, Value> = changed
            .iter()
            .filter_map(|p| snapshot.full.file(p).map(|new| (*p, edited_lines(old.full.file(p), new))))
            .map(|(p, lines)| (p.to_owned(), json!(lines)))
            .collect();
        let event = json!({ "type": "change", "changed": changed, "removed": removed, "head": snapshot.head_sha, "edits": edits });
        {
            let mut scope = self.scope.lock().unwrap();
            let mut excluded: Vec<String> = scope.excluded.iter().filter(|p| snapshot.full.file(p).is_some()).cloned().collect();
            if excluded.len() == snapshot.full.files.len() {
                excluded.clear();
            }
            *scope = build_scope(&snapshot.full, excluded);
            self.save_scope(&scope.excluded);
        }
        *self.change.write().unwrap() = Arc::new(snapshot);
        Ok(Some(event))
    }
}

/// Most lines one edit reports per file (a page highlights them all).
const MAX_EDITED_LINES: usize = 400;

/// The lines an edit touched in a file's diff, as `[side, line]`: added lines that were
/// not added before (RIGHT, head numbering) and base lines newly deleted (LEFT, base
/// numbering). Lines are matched by text, so a line that only moved is not reported;
/// an edit that only took changes back reports nothing.
fn edited_lines(old: Option<&crate::diff::FileEntry>, new: &crate::diff::FileEntry) -> Vec<(&'static str, u64)> {
    let mut before: HashMap<(bool, &str), usize> = HashMap::new();
    for l in old.into_iter().flat_map(|f| &f.hunks).flat_map(|h| &h.lines) {
        if l.kind != Kind::Ctx {
            *before.entry((l.kind == Kind::Add, l.text.as_str())).or_default() += 1;
        }
    }
    let mut out = Vec::new();
    for l in new.hunks.iter().flat_map(|h| &h.lines) {
        let (add, at) = match l.kind {
            Kind::Ctx => continue,
            Kind::Add => (true, l.new.map(|n| ("RIGHT", n))),
            Kind::Del => (false, l.old.map(|n| ("LEFT", n))),
        };
        match before.get_mut(&(add, l.text.as_str())) {
            Some(n) if *n > 0 => *n -= 1,
            _ => out.extend(at),
        }
        if out.len() >= MAX_EDITED_LINES {
            break;
        }
    }
    out
}

// ---- drafts -----------------------------------------------------------------

#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct Draft {
    id: u64,
    path: String,
    line: u64,
    #[serde(default)]
    start: Option<u64>,
    side: String,
    severity: String,
    body: String,
    #[serde(default)]
    problem: Option<String>,
}

#[derive(Default, serde::Serialize, serde::Deserialize)]
struct DraftStore {
    next: u64,
    items: Vec<Draft>,
    #[serde(skip)]
    file: PathBuf,
}

impl DraftStore {
    /// Drafts survive restarts: they live under the cache, keyed by PR/branch.
    fn load(file: PathBuf) -> DraftStore {
        let mut store: DraftStore =
            fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        store.file = file;
        store
    }

    fn save(&self) {
        if let Ok(bytes) = serde_json::to_vec_pretty(self) {
            let _ = fs::write(&self.file, bytes);
        }
    }
}

// ---- chat threads -----------------------------------------------------------

#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct Anchor {
    path: String,
    start: Option<u64>,
    line: u64,
    side: Side,
}

impl Anchor {
    fn json(&self) -> Value {
        json!({ "path": self.path, "start": self.start, "line": self.line, "side": self.side.api() })
    }

    fn location(&self) -> String {
        match self.start {
            Some(s) => format!("{}:{}-{}", self.path, s, self.line),
            None => format!("{}:{}", self.path, self.line),
        }
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
struct Thread {
    id: u64,
    anchor: Option<Anchor>,
    session: String,
    /// The engine the session belongs to (absent in threads saved before engines
    /// could be switched: taken to be the current one).
    #[serde(default)]
    engine: Option<EngineKind>,
    /// (role, text)
    messages: Vec<(String, String)>,
    /// A live voice conversation: requests spoken, answers read aloud.
    #[serde(default)]
    voice: bool,
    #[serde(skip)]
    busy: bool,
    /// The running turn's job, so any page can stop it.
    #[serde(skip)]
    job: Option<u64>,
}

#[derive(Default, serde::Serialize, serde::Deserialize)]
struct Threads {
    next: u64,
    by_id: HashMap<u64, Thread>,
    #[serde(skip)]
    file: PathBuf,
}

impl Threads {
    /// Conversations survive restarts like drafts do; their engine sessions
    /// are persisted by the engines themselves.
    fn load(file: PathBuf) -> Threads {
        let mut threads: Threads = fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        threads.file = file;
        threads
    }

    fn save(&self) {
        if let Ok(bytes) = serde_json::to_vec_pretty(self) {
            let _ = fs::write(&self.file, bytes);
        }
    }
}

// ---- jobs -------------------------------------------------------------------

#[derive(Default)]
struct Jobs {
    next_id: u64,
    by_id: HashMap<u64, Arc<Job>>,
}

struct Job {
    id: u64,
    cancel: Notify,
    inner: Mutex<JobInner>,
}

#[derive(Default)]
struct JobInner {
    done: bool,
    progress: Vec<String>,
    error: Option<String>,
    result: Option<Value>,
}

impl Job {
    fn push(&self, line: String) {
        let mut inner = self.inner.lock().unwrap();
        if inner.progress.len() < MAX_PROGRESS {
            inner.progress.push(line);
        }
    }

    fn finish(&self, result: Result<Value, String>) {
        let mut inner = self.inner.lock().unwrap();
        inner.done = true;
        match result {
            Ok(value) => inner.result = Some(value),
            Err(e) => inner.error = Some(e),
        }
    }
}

fn new_job(jobs: &mut Jobs) -> Arc<Job> {
    jobs.next_id += 1;
    let job = Arc::new(Job { id: jobs.next_id, cancel: Notify::new(), inner: Mutex::default() });
    jobs.by_id.insert(job.id, job.clone());
    job
}

// ---- routing ----------------------------------------------------------------

type ApiResult = Result<Json<Value>, (StatusCode, Json<Value>)>;

fn fail(status: StatusCode, msg: impl Into<String>) -> (StatusCode, Json<Value>) {
    (status, Json(json!({ "error": msg.into() })))
}

/// "1 comment", "3 comments".
fn plural(n: usize, word: &str) -> String {
    format!("{n} {word}{}", if n == 1 { "" } else { "s" })
}

pub async fn serve(listener: TcpListener, state: Arc<AppState>) -> std::io::Result<()> {
    let app = Router::new()
        .route("/", get(|| asset("text/html; charset=utf-8", include_str!("../web/index.html"))))
        .route("/app.js", get(|| asset("text/javascript; charset=utf-8", include_str!("../web/app.js"))))
        .route("/style.css", get(|| asset("text/css; charset=utf-8", include_str!("../web/style.css"))))
        .route("/vendor/highlight.js", get(|| asset("text/javascript; charset=utf-8", include_str!("../web/vendor/highlight.js"))))
        .route("/vendor/highlight.css", get(|| asset("text/css; charset=utf-8", include_str!("../web/vendor/highlight.css"))))
        .route("/vendor/marked.js", get(|| asset("text/javascript; charset=utf-8", include_str!("../web/vendor/marked.js"))))
        .route("/vendor/purify.js", get(|| asset("text/javascript; charset=utf-8", include_str!("../web/vendor/purify.js"))))
        .route("/vendor/mermaid.js", get(mermaid_js))
        .route("/api/image", get(image))
        .route("/api/info", get(info))
        .route("/api/diff", get(file_diff))
        .route("/api/source", get(source))
        .route("/api/chat", post_to(chat))
        .route("/api/thread", get(thread))
        .route("/api/thread/{id}", delete(delete_thread))
        .route("/api/threads", get(threads))
        .route("/api/job/{id}", get(job_status))
        .route("/api/job/{id}/cancel", post_to(cancel_job))
        .route("/api/comments", get(pr_comments))
        .route("/api/comments/reply", post_to(reply_comment))
        .route("/api/draft", post_to(upsert_draft))
        .route("/api/draft/{id}", delete(delete_draft))
        .route("/api/drafts", get(drafts))
        .route("/api/submit", post_to(submit))
        .route("/api/refresh", post_to(refresh))
        .route("/api/scope", post_to(set_scope))
        .route("/api/summary", get(get_summary).post(regenerate_summary))
        .route("/api/flows", get(get_flows).post(generate_flows))
        .route("/api/pad", get(pad_cards))
        .route("/api/pad/{id}", delete(delete_pad_card))
        .route("/api/findings", get(list_findings).post(import_findings).delete(remove_findings))
        .route("/api/findings/{id}", post_to(set_finding_status))
        .route("/api/folds", get(folds))
        .route("/api/search", get(text_search))
        .route("/api/lsp/status", get(lsp_status))
        .route("/api/lsp/symbol", post_to(lsp_symbol))
        .route("/api/lsp/references", post_to(lsp_references))
        .route("/api/lsp/outline", get(lsp_outline))
        .route("/api/shutdown", post_to(shutdown))
        .route("/api/engines", get(engines_state))
        .route("/api/engine", post_to(switch_engine))
        .route("/api/models", post_to(models))
        .route("/api/login", get(login_state).post(start_login))
        .route("/api/login/input", post_to(login_input))
        .route("/api/login/cancel", post_to(cancel_login))
        .route("/api/events", get(events))
        .route("/api/permissions", get(permissions))
        .route("/api/permission", post_to(permission_verdict))
        .route("/api/voice", get(voice_settings).post(set_voice))
        .route("/api/voice/test", post_to(test_voice))
        // A dictation is a WAV of up to a few minutes; OpenAI takes files up to 25 MB.
        .route("/api/voice/transcribe", post_to(transcribe).layer(axum::extract::DefaultBodyLimit::max(25 * 1024 * 1024)))
        .route("/api/live/start", post_to(start_live))
        .route("/api/live/stop", post_to(stop_live))
        .route("/api/live/view", post_to(live_view))
        .with_state(state.clone());
    // A page on another site that resolves its name to 127.0.0.1 (DNS rebinding) must not
    // reach the API: on loopback, only `localhost` names are answered.
    let loopback = listener.local_addr().is_ok_and(|a| a.ip().is_loopback());
    let app = if loopback { app.layer(axum::middleware::from_fn(local_host_only)) } else { app };
    if state.local.is_some() {
        tokio::spawn(watch_worktree(state.clone()));
    }
    let result = axum::serve(listener, app)
        .with_graceful_shutdown({
            let state = state.clone();
            async move {
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => {}
                    _ = state.shutdown.notified() => println!("review-master: stopped from the browser"),
                }
                // Open event streams end, or shutting down would wait for them.
                state.stopped.store(true, std::sync::atomic::Ordering::Relaxed);
                let _ = state.events.send(json!({ "type": "stopped" }));
            }
        })
        .await;
    state.stopped.store(true, std::sync::atomic::Ordering::Relaxed);
    result
}

async fn local_host_only(req: axum::extract::Request, next: axum::middleware::Next) -> Response {
    let host = req.headers().get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or("");
    if is_local_host(host) {
        next.run(req).await
    } else {
        (StatusCode::FORBIDDEN, "review-master answers only on localhost").into_response()
    }
}

/// `Host` names this machine by a loopback name (any port).
fn is_local_host(host: &str) -> bool {
    let name = match host.rsplit_once(':') {
        Some((name, port)) if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) => name,
        _ => host,
    };
    let name = name.to_ascii_lowercase();
    matches!(name.as_str(), "localhost" | "127.0.0.1" | "[::1]") || name.ends_with(".localhost")
}

/// Server-sent events for open pages: `change` (files whose diff moved), `permission`
/// prompts from the Claude Code session, `stopped`.
async fn events(State(st): State<Arc<AppState>>) -> axum::response::sse::Sse<impl futures_util::Stream<Item = Result<axum::response::sse::Event, std::convert::Infallible>>> {
    use tokio::sync::broadcast::error::RecvError;
    let stream = futures_util::stream::unfold((st.events.subscribe(), false), |(mut rx, done)| async move {
        if done {
            return None;
        }
        loop {
            match rx.recv().await {
                Ok(v) => {
                    let end = v["type"] == "stopped";
                    return Some((Ok(axum::response::sse::Event::default().data(v.to_string())), (rx, end)));
                }
                Err(RecvError::Lagged(_)) => continue,
                Err(RecvError::Closed) => return None,
            }
        }
    });
    axum::response::sse::Sse::new(stream).keep_alive(axum::response::sse::KeepAlive::default())
}

/// Stop serving, once this response is on its way (the UI's Exit button).
async fn shutdown(State(st): State<Arc<AppState>>) -> Json<Value> {
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        st.stop("the reviewer (Exit)");
    });
    Json(json!({}))
}

// ---- engines: switch, models, sign-in ----------------------------------------

/// The engine new turns run on, with its effort and the levels it offers.
fn engine_json(st: &AppState) -> Value {
    let engine = st.engine();
    json!({
        "kind": engine.kind().id(), "model": engine.model(),
        "effort": st.effort(), "effort_levels": engine.effort_levels(),
    })
}

// ---- voice: dictation ---------------------------------------------------------

/// The OpenAI key transcription would use, and where it comes from.
fn voice_key(st: &AppState, cfg: &crate::voice::VoiceConfig) -> Option<crate::voice::Key> {
    let opts = st.engine_opts.lock().unwrap().clone();
    crate::voice::openai_key(cfg, &opts.openai_base_url, opts.openai_api_key.as_deref(), crate::voice::codex_home().as_deref())
}

fn voice_json(st: &AppState) -> Value {
    use crate::live::SignIn;
    let cfg = st.voice.lock().unwrap().clone();
    let key = voice_key(st, &cfg);
    let sign_in = cfg.live.unwrap_or_default();
    json!({
        "provider": cfg.provider, "url": cfg.url, "model": cfg.model,
        "openai_key": key.map(|k| k.source),
        "defaults": { "whisper_url": crate::voice::WHISPER_DEFAULT_URL, "openai_model": crate::voice::OPENAI_DEFAULT_MODEL },
        "live": {
            "sign_in": sign_in,
            "voice": sign_in.pick_voice(cfg.live_voice.as_deref()),
            "voices": { "codex": SignIn::Codex.voices(), "openai": SignIn::Openai.voices() },
            "default_voices": { "codex": SignIn::Codex.default_voice(), "openai": SignIn::Openai.default_voice() },
            "active": st.live.lock().unwrap().call.is_some(),
        },
    })
}

async fn voice_settings(State(st): State<Arc<AppState>>) -> Json<Value> {
    Json(voice_json(&st))
}

#[derive(Deserialize)]
struct VoiceRequest {
    /// `null`: dictation off.
    provider: Option<crate::voice::Provider>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    model: Option<String>,
    /// Absent keeps the saved key, empty removes it.
    #[serde(default)]
    api_key: Option<String>,
    /// Live voice's sign-in; absent keeps it.
    #[serde(default)]
    live: Option<crate::live::SignIn>,
    /// Live voice's voice; absent keeps it, empty: the sign-in's default.
    #[serde(default)]
    live_voice: Option<String>,
}

/// Change the dictation settings; they are saved to the configuration for later runs.
async fn set_voice(State(st): State<Arc<AppState>>, Json(req): Json<VoiceRequest>) -> ApiResult {
    let url = clean(req.url);
    if let Some(u) = &url {
        reqwest::Url::parse(u).map_err(|_| fail(StatusCode::BAD_REQUEST, format!("`{u}` is not a URL (e.g. {})", crate::voice::WHISPER_DEFAULT_URL)))?;
    }
    let cfg = {
        let mut voice = st.voice.lock().unwrap();
        voice.provider = req.provider;
        voice.url = url;
        voice.model = clean(req.model);
        if let Some(key) = req.api_key {
            voice.api_key = clean(Some(key));
        }
        if let Some(sign_in) = req.live {
            voice.live = Some(sign_in).filter(|s| *s != crate::live::SignIn::default());
        }
        if let Some(name) = req.live_voice {
            voice.live_voice = clean(Some(name));
        }
        voice.clone()
    };
    let saved = crate::config::load().and_then(|c| {
        let mut c = c.unwrap_or_default();
        c.voice = Some(cfg).filter(|v| *v != crate::voice::VoiceConfig::default());
        crate::config::save(&c)
    });
    let mut out = voice_json(&st);
    match saved {
        Ok(path) => out["saved"] = json!(path.display().to_string()),
        Err(e) => out["save_error"] = json!(e),
    }
    Ok(Json(out))
}

#[derive(Deserialize)]
struct TranscribeQuery {
    /// Context for spelling: the text before the cursor, names in view.
    #[serde(default)]
    prompt: Option<String>,
}

/// A push-to-talk recording (16 kHz mono WAV) → its text.
async fn transcribe(State(st): State<Arc<AppState>>, Query(q): Query<TranscribeQuery>, body: axum::body::Bytes) -> ApiResult {
    if body.len() < 44 || &body[..4] != b"RIFF" {
        return Err(fail(StatusCode::BAD_REQUEST, "expected a WAV recording"));
    }
    let cfg = st.voice.lock().unwrap().clone();
    let key = voice_key(&st, &cfg);
    let text = crate::voice::transcribe(&cfg, key.as_ref(), body.to_vec(), q.prompt.as_deref()).await.map_err(|e| fail(StatusCode::BAD_GATEWAY, e))?;
    Ok(Json(json!({ "text": text })))
}

/// Try the provider with half a second of silence: reachable, key accepted.
async fn test_voice(State(st): State<Arc<AppState>>) -> ApiResult {
    let cfg = st.voice.lock().unwrap().clone();
    let key = voice_key(&st, &cfg);
    let text = crate::voice::transcribe(&cfg, key.as_ref(), crate::voice::silence_wav(), None).await.map_err(|e| fail(StatusCode::BAD_GATEWAY, e))?;
    Ok(Json(json!({ "ok": true, "text": text })))
}

// ---- voice: live calls ----------------------------------------------------------
// A spoken conversation through GPT-Live (see `live.rs`): its requests run as engine
// turns in one conversation, with what the page shows, and the answers go back to be
// said; the engine can also act in the review (draft comments, navigation).

/// A call idle this long (nobody spoke, nothing to answer) is hung up.
const LIVE_IDLE: std::time::Duration = std::time::Duration::from_secs(10 * 60);

#[derive(Default)]
struct LiveState {
    /// Numbers calls, so a call that ends never clears its successor.
    next: u64,
    call: Option<LiveCall>,
    /// What the page shows, as it last said.
    view: Option<LiveView>,
}

struct LiveCall {
    n: u64,
    call: Arc<crate::live::Call>,
    /// The conversation the requests go into (made by the first one).
    thread: Option<u64>,
}

/// What the reviewer has on screen.
#[derive(Clone, Default, Deserialize)]
struct LiveView {
    /// The file in view: its diff, or the file viewer (`viewer`).
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    viewer: bool,
    /// Lines on screen, when known.
    #[serde(default)]
    first: Option<u64>,
    #[serde(default)]
    last: Option<u64>,
    #[serde(default)]
    selection: Option<LiveSelection>,
}

#[derive(Clone, Deserialize)]
struct LiveSelection {
    path: String,
    side: String,
    #[serde(default)]
    start: Option<u64>,
    line: u64,
    #[serde(default)]
    snippet: Option<String>,
}

#[derive(Deserialize)]
struct LiveStart {
    /// The page's WebRTC offer: one audio track and an `oai-events` data channel.
    sdp: String,
}

/// Start a live call for the page's peer. One at a time: a call already running
/// (another tab, a reload) is hung up.
async fn start_live(State(st): State<Arc<AppState>>, Json(req): Json<LiveStart>) -> ApiResult {
    use crate::live::{Auth, SignIn};
    if req.sdp.trim().is_empty() {
        return Err(fail(StatusCode::BAD_REQUEST, "an SDP offer is required"));
    }
    let cfg = st.voice.lock().unwrap().clone();
    let sign_in = cfg.live.unwrap_or_default();
    let voice = sign_in.pick_voice(cfg.live_voice.as_deref());
    let auth = match sign_in {
        SignIn::Codex => {
            let bin = st.engine_opts.lock().unwrap().codex.clone();
            crate::live::codex_auth(&bin, &st.root).await.map_err(|e| fail(StatusCode::BAD_GATEWAY, e))?
        }
        SignIn::Openai => {
            let key = voice_key(&st, &cfg).ok_or_else(|| fail(StatusCode::BAD_REQUEST, "no OpenAI API key for live voice: enter one in the Voice dialog"))?;
            Auth::Key(key.value)
        }
    };
    let (call, answer, events) = crate::live::start(auth, &req.sdp, crate::live::INSTRUCTIONS, voice).await.map_err(|e| fail(StatusCode::BAD_GATEWAY, e))?;
    let call = Arc::new(call);
    // The call's conversation in Chat, from the start: what is said, the engine's work.
    let thread = {
        let mut threads = st.threads.lock().unwrap();
        threads.next += 1;
        let id = threads.next;
        let t = Thread { id, anchor: None, session: String::new(), engine: None, messages: Vec::new(), voice: true, busy: false, job: None };
        threads.by_id.insert(id, t);
        threads.save();
        id
    };
    let n = {
        let mut live = st.live.lock().unwrap();
        if let Some(old) = live.call.take() {
            old.call.hang_up();
        }
        live.next += 1;
        live.call = Some(LiveCall { n: live.next, call: call.clone(), thread: Some(thread) });
        live.next
    };
    tokio::spawn(run_live(st.clone(), n, call, events));
    Ok(Json(json!({ "sdp": answer, "sign_in": sign_in, "voice": voice, "thread": thread })))
}

/// Write a finished turn into the call's conversation (`user`: the reviewer, `voice`:
/// GPT-Live).
fn live_note(st: &AppState, n: u64, role: &str, text: &str) {
    let Some(id) = st.live.lock().unwrap().call.as_ref().filter(|c| c.n == n).and_then(|c| c.thread) else { return };
    let mut threads = st.threads.lock().unwrap();
    if let Some(t) = threads.by_id.get_mut(&id) {
        t.messages.push((role.to_owned(), text.to_owned()));
        threads.save();
    }
}

/// Hang up; the page hears `live-end` when the call is over.
async fn stop_live(State(st): State<Arc<AppState>>) -> Json<Value> {
    if let Some(c) = st.live.lock().unwrap().call.as_ref() {
        c.call.hang_up();
    }
    Json(json!({}))
}

/// The page reports what is on screen, for the requests that follow.
async fn live_view(State(st): State<Arc<AppState>>, Json(view): Json<LiveView>) -> Json<Value> {
    st.live.lock().unwrap().view = Some(view);
    Json(json!({}))
}

/// Relay one call to the page (`live-*` events) and queue its requests for the engine.
async fn run_live(st: Arc<AppState>, n: u64, call: Arc<crate::live::Call>, mut events: tokio::sync::mpsc::UnboundedReceiver<crate::live::Incoming>) {
    use crate::live::Incoming;
    use std::sync::atomic::{AtomicUsize, Ordering};
    let pending = Arc::new(AtomicUsize::new(0));
    let (work, queue) = tokio::sync::mpsc::unbounded_channel();
    tokio::spawn(live_worker(st.clone(), n, call.clone(), queue, pending.clone()));
    let page = |ev: Value| {
        let _ = st.events.send(ev);
    };
    let idle = tokio::time::sleep(LIVE_IDLE);
    tokio::pin!(idle);
    loop {
        let ev = tokio::select! {
            ev = events.recv() => ev.unwrap_or(Incoming::Ended(None)),
            _ = &mut idle => {
                idle.as_mut().reset(tokio::time::Instant::now() + LIVE_IDLE);
                if pending.load(Ordering::Relaxed) == 0 {
                    page(json!({ "type": "live-notice", "text": "Hung up: nobody spoke for 10 minutes." }));
                    call.hang_up();
                }
                continue;
            }
        };
        match ev {
            Incoming::Transcript { role, turn, text, done } => {
                idle.as_mut().reset(tokio::time::Instant::now() + LIVE_IDLE);
                if done {
                    live_note(&st, n, if role == "user" { "user" } else { "voice" }, &text);
                }
                page(json!({ "type": "live-transcript", "role": role, "turn": turn, "text": text, "done": done }));
            }
            Incoming::Delegation { id, text } => {
                idle.as_mut().reset(tokio::time::Instant::now() + LIVE_IDLE);
                pending.fetch_add(1, Ordering::Relaxed);
                page(json!({ "type": "live-request", "id": id, "text": text }));
                let _ = work.send((id, text));
            }
            Incoming::Notice(text) => page(json!({ "type": "live-notice", "text": text })),
            Incoming::Ended(why) => {
                let mut live = st.live.lock().unwrap();
                if live.call.as_ref().is_some_and(|c| c.n == n) {
                    live.call = None;
                }
                drop(live);
                page(json!({ "type": "live-end", "error": why }));
                return;
            }
        }
    }
}

/// Answers a call's requests one after another (they share an engine session).
async fn live_worker(
    st: Arc<AppState>,
    n: u64,
    call: Arc<crate::live::Call>,
    mut queue: tokio::sync::mpsc::UnboundedReceiver<(String, String)>,
    pending: Arc<std::sync::atomic::AtomicUsize>,
) {
    while let Some((id, request)) = queue.recv().await {
        let request = if request.trim().is_empty() { "(the request was not transcribed)".to_owned() } else { request };
        match live_turn(&st, n, &request).await {
            Ok(done) => {
                call.answer(&id, &done.spoken);
                let _ = st.events.send(json!({
                    "type": "live-answer", "id": id, "thread": done.thread,
                    "spoken": done.spoken, "answer": done.answer, "actions": done.actions,
                }));
            }
            Err(e) => {
                call.answer(&id, &format!("The review engine could not answer: {e}"));
                let _ = st.events.send(json!({ "type": "live-answer", "id": id, "error": e }));
            }
        }
        pending.fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
    }
}

fn voice_schema() -> Value {
    let nullable = |kind: &str, description: &str| json!({ "type": [kind, "null"], "description": description });
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["spoken", "answer", "actions", "pad"],
        "properties": {
            "spoken": { "type": "string", "minLength": 1, "description": "what the voice says back: one to three short spoken sentences, plain words, no Markdown or code" },
            "answer": { "type": "string", "description": "the full reply for the screen, concise Markdown citing path:line; empty when `spoken` says it all" },
            "actions": {
                "type": "array",
                "description": "steps in the review page, in order; only those the reviewer asked for",
                "items": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["type", "path", "line", "start", "side", "severity", "body"],
                    "properties": {
                        "type": { "type": "string", "enum": ["comment", "open", "next_file", "previous_file", "viewed"] },
                        "path": nullable("string", "the file to comment on, open or mark viewed (viewed: null means the file on screen)"),
                        "line": nullable("integer", "comment: last line of the commented lines; open: the (last) line to show"),
                        "start": nullable("integer", "comment or open: first line of a multi-line range, else null"),
                        "side": { "type": ["string", "null"], "enum": ["RIGHT", "LEFT", null], "description": "comment or open: RIGHT for new or unchanged lines, LEFT for deleted ones" },
                        "severity": { "type": ["string", "null"], "enum": ["blocker", "major", "minor", "nit", null] },
                        "body": nullable("string", "comment: the review comment, Markdown"),
                    }
                }
            },
            "pad": pad_schema()
        }
    })
}

#[derive(Deserialize)]
struct VoiceAnswer {
    spoken: String,
    answer: String,
    actions: Vec<PageAction>,
    #[serde(default)]
    pad: Vec<PadEntry>,
}

/// A step in the review page an engine asked for (voice actions, chat answers).
#[derive(Deserialize)]
struct PageAction {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    line: Option<u64>,
    #[serde(default)]
    start: Option<u64>,
    #[serde(default)]
    side: Option<String>,
    #[serde(default)]
    severity: Option<String>,
    #[serde(default)]
    body: Option<String>,
}

const LIVE_RULES: &str = "\nThe reviewer is talking with a voice assistant in review-master's page. It hands you their \
spoken requests and reads your `spoken` reply aloud. Requests are speech transcripts: expect misheard identifiers and \
match them to the code. \"This change\" or \"the PR\" is the whole change under review; \"this\", \"here\" or \"this \
function\" mean what is on screen or selected (said with each request). Investigate with the repository tools when the \
shown context is not enough; cite `path:line` in `answer`.\n\
Reply with `spoken`: what the assistant says, one to three short plain sentences for the ear (no Markdown, no code, no \
paths spelled out: say \"the cache module\"; names and numbers in the sentences). `answer`: the full reply for the \
screen, concise Markdown; empty when `spoken` says it all. `actions`: steps in the review page, only the ones the \
reviewer asked for, unused fields null:\n\
- `comment`: a draft review comment, posted only when the reviewer submits the review: `path`, `line` (and `start` \
for a range), `side` RIGHT for new or unchanged lines or LEFT for deleted ones, `severity`, and `body` worded as review \
feedback. Comment on lines of the change.\n\
- `open`: show `path`, at `line` if given (`start` for a range, `side` LEFT for deleted lines), highlighted.\n\
- `next_file`, `previous_file`: move through the changed files.\n\
- `viewed`: mark `path` (null: the file on screen) as viewed.\n\
Say in `spoken` what you did.\n\
`pad`: when a picture helps (a flow, a call sequence, how parts relate) or the reviewer asks to see or draw something, \
draw it on the scratch pad (see below); say in `spoken` that it is on the pad. Otherwise leave it empty.\n";

/// What the page shows, for a request: the file in view and the selection.
fn view_block(st: &AppState, v: &LiveView) -> String {
    let mut p = match &v.path {
        Some(path) => {
            let what = if v.viewer { "in the file viewer" } else { "its diff" };
            let lines = match (v.first, v.last) {
                (Some(a), Some(b)) => format!(", lines {a}-{b} on screen"),
                _ => String::new(),
            };
            format!("\nOn screen: {path} ({what}{lines}).\n")
        }
        None => "\nOn screen: no file in particular.\n".to_owned(),
    };
    if let Some(s) = &v.selection {
        let side = if s.side == "LEFT" { Side::Left } else { Side::Right };
        let a = Anchor { path: s.path.clone(), start: s.start.filter(|&x| x != s.line), line: s.line, side };
        p.push_str(&format!("Selected: {} ({} side of the diff).\n", a.location(), side.api()));
        let hunks = anchored_hunks(&st.scope.lock().unwrap().model, &a);
        if !hunks.is_empty() {
            p.push_str(&format!("<diff-hunk>\n{hunks}</diff-hunk>\n"));
        }
        let window = file_window(st, &a);
        if !window.is_empty() {
            p.push_str(&format!("<head-file-excerpt>\n{window}</head-file-excerpt>\n"));
        }
        if let Some(snippet) = s.snippet.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let cut: String = snippet.chars().take(2000).collect();
            p.push_str(&format!("The selected text:\n<selection>\n{cut}\n</selection>\n"));
        }
    }
    p
}

/// A spoken request for the engine: the change and the rules on the conversation's first
/// turn, then what is on screen now.
fn live_prompt(st: &AppState, request: &str, first: bool) -> String {
    let view = st.live.lock().unwrap().view.clone().unwrap_or_default();
    let mut p = String::new();
    if first {
        p.push_str(&subject_block(st));
        let scope = st.scope.lock().unwrap();
        let list: Vec<String> = scope.model.files.iter().map(|f| format!("{} ({})", f.path, f.status.api())).collect();
        p.push_str(&format!("\nChanged files: {}\n", list.join(", ")));
        let out = st.out_of_scope(&scope);
        drop(scope);
        if !out.is_empty() {
            p.push_str(&format!("\nExcluded from this review (the reviewer chose not to review them; ignore them): {}\n", out.join(", ")));
        }
        p.push_str(LIVE_RULES);
        p.push_str(PAD_RULES);
    }
    p.push_str(&view_block(st, &view));
    p.push_str(&pad_context(st));
    p.push_str(&format!("\nSpoken request: {request}\n"));
    p
}

/// Save a draft comment an engine wrote (voice action or chat answer): what was done as
/// `note`, or `error`.
fn engine_draft(st: &AppState, path: Option<&str>, line: Option<u64>, start: Option<u64>, side: Option<&str>, severity: Option<&str>, body: Option<&str>) -> Value {
    let path = path.map(str::trim).filter(|p| !p.is_empty());
    let (Some(path), Some(line), Some(body)) = (path, line, body.filter(|b| !b.trim().is_empty())) else {
        return json!({ "type": "comment", "error": "a comment needs a path, a line and a text" });
    };
    let severity = severity.filter(|s| ["blocker", "major", "minor", "nit"].contains(s)).unwrap_or("minor");
    let side = if side == Some("LEFT") { "LEFT" } else { "RIGHT" };
    let req = DraftRequest { id: None, path: path.to_owned(), line, start, side: side.to_owned(), severity: severity.to_owned(), body: body.to_owned() };
    match save_draft(st, req) {
        Ok((id, problem)) => {
            let at = match start.filter(|&s| s != line) {
                Some(s) => format!("{path}:{}-{}", s.min(line), s.max(line)),
                None => format!("{path}:{line}"),
            };
            let note = match &problem {
                Some(p) => format!("Drafted a {severity} comment on {at} (it won't anchor: {p})"),
                None => format!("Drafted a {severity} comment on {at}"),
            };
            json!({ "type": "comment", "path": path, "line": line, "draft": id, "problem": problem, "note": note })
        }
        Err((_, e)) => json!({ "type": "comment", "error": e }),
    }
}

/// Carry out the engine's page steps that happen here (draft comments); the page does
/// the rest. Each comes back with a `note` saying what was done.
fn apply_page_actions(st: &AppState, actions: &[PageAction]) -> Vec<Value> {
    let mut out = Vec::new();
    for a in actions {
        let path = a.path.as_deref().map(str::trim).filter(|p| !p.is_empty());
        match a.kind.as_str() {
            "comment" => out.push(engine_draft(st, path, a.line, a.start, a.side.as_deref(), a.severity.as_deref(), a.body.as_deref())),
            "open" => match path {
                Some(path) => out.push(json!({
                    "type": "open", "path": path, "line": a.line, "start": a.start.filter(|&s| Some(s) != a.line),
                    "side": if a.side.as_deref() == Some("LEFT") { "LEFT" } else { "RIGHT" }, "note": format!("Opened {path}"),
                })),
                None => out.push(json!({ "type": "open", "error": "open needs a path" })),
            },
            "next_file" => out.push(json!({ "type": "next_file", "note": "Moved to the next file" })),
            "previous_file" => out.push(json!({ "type": "previous_file", "note": "Moved to the previous file" })),
            "viewed" => out.push(json!({ "type": "viewed", "path": path, "note": format!("Marked {} viewed", path.unwrap_or("the file on screen")) })),
            _ => {}
        }
    }
    out
}

struct LiveDone {
    thread: u64,
    spoken: String,
    answer: String,
    actions: Vec<Value>,
}

/// Run one spoken request in the call's conversation (made on the first, and anew when
/// the engine changed since).
async fn live_turn(st: &Arc<AppState>, n: u64, request: &str) -> Result<LiveDone, String> {
    let engine = st.engine();
    let kind = engine.kind();
    let known = st.live.lock().unwrap().call.as_ref().filter(|c| c.n == n).and_then(|c| c.thread);
    let existing = known.and_then(|id| st.threads.lock().unwrap().by_id.get(&id).map(|t| (id, t.session.clone(), t.engine == Some(kind), t.busy)));
    let (thread_id, session, first) = match existing {
        Some((.., true)) => return Err("the voice conversation is busy answering a typed question".into()),
        Some((id, session, true, false)) => (id, session, false),
        other => {
            let session = engine.start_session("review-master: voice").await?;
            let mut threads = st.threads.lock().unwrap();
            let id = match other.map(|(id, ..)| id).filter(|id| threads.by_id.contains_key(id)) {
                Some(id) => {
                    if let Some(t) = threads.by_id.get_mut(&id) {
                        t.session = session.clone();
                        t.engine = Some(kind);
                    }
                    id
                }
                None => {
                    threads.next += 1;
                    let id = threads.next;
                    let t = Thread { id, anchor: None, session: session.clone(), engine: Some(kind), messages: Vec::new(), voice: true, busy: false, job: None };
                    threads.by_id.insert(id, t);
                    id
                }
            };
            drop(threads);
            if let Some(c) = st.live.lock().unwrap().call.as_mut().filter(|c| c.n == n) {
                c.thread = Some(id);
            }
            (id, session, true)
        }
    };
    let job = new_job(&mut st.jobs.lock().unwrap());
    {
        let mut threads = st.threads.lock().unwrap();
        if let Some(t) = threads.by_id.get_mut(&thread_id) {
            t.busy = true;
            t.job = Some(job.id);
            t.messages.push(("request".to_owned(), request.to_owned()));
        }
        threads.save();
    }
    let mut prompt = live_prompt(st, request, first);
    if kind == EngineKind::Session {
        prompt.push_str(SESSION_CHAT_NOTE);
    }
    let effort = st.effort();
    let out = engine.turn::<VoiceAnswer>(&session, &prompt, &voice_schema(), effort.as_deref(), &job.cancel, |line| job.push(line)).await;
    let result = out.map(|o| {
        let mut actions = apply_page_actions(st, &o.answer.actions);
        actions.extend(apply_pad(st, &o.answer.pad, Some(thread_id), request));
        (o.answer, actions)
    });
    {
        let mut threads = st.threads.lock().unwrap();
        if let Some(t) = threads.by_id.get_mut(&thread_id) {
            t.busy = false;
            t.job = None;
            if let Ok((a, actions)) = &result {
                let mut text = if a.answer.trim().is_empty() { a.spoken.clone() } else { a.answer.clone() };
                for note in actions.iter().filter_map(|x| x["note"].as_str().or(x["error"].as_str())) {
                    text.push_str(&format!("\n- {note}"));
                }
                t.messages.push(("assistant".to_owned(), text));
            }
        }
        threads.save();
    }
    job.finish(result.as_ref().map(|_| json!({})).map_err(Clone::clone));
    let (a, actions) = result?;
    Ok(LiveDone { thread: thread_id, spoken: a.spoken, answer: a.answer, actions })
}

/// The Claude Code session, when it opened this review.
fn session_link(st: &AppState) -> Option<Arc<crate::mcp::Link>> {
    st.engine_opts.lock().unwrap().session.clone()
}

/// Permission prompts the Claude Code session relayed and nobody answered here yet.
async fn permissions(State(st): State<Arc<AppState>>) -> Json<Value> {
    Json(json!({ "prompts": session_link(&st).map(|l| l.permissions()).unwrap_or_default() }))
}

#[derive(Deserialize)]
struct Verdict {
    request_id: String,
    allow: bool,
}

/// Allow or deny a tool use the Claude Code session asked about.
async fn permission_verdict(State(st): State<Arc<AppState>>, Json(req): Json<Verdict>) -> ApiResult {
    let link = session_link(&st).ok_or_else(|| fail(StatusCode::BAD_REQUEST, "no Claude Code session opened this review"))?;
    link.verdict(&req.request_id, req.allow).map_err(|e| fail(StatusCode::NOT_FOUND, e))?;
    Ok(Json(json!({})))
}

/// Every engine with whether it is usable, the OpenAI-compatible server, and a
/// sign-in in progress. The checks run the CLIs (`codex login status`, …).
async fn engines_state(State(st): State<Arc<AppState>>) -> ApiResult {
    let opts = st.engine_opts.lock().unwrap().clone();
    let checked = tokio::task::spawn_blocking(move || {
        let session = opts.session.is_some().then_some(EngineKind::Session);
        session.into_iter().chain(EngineKind::ALL).map(|k| (k, engine::availability(k, &opts))).collect::<Vec<_>>()
    })
    .await
    .map_err(|e| fail(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let opts = st.engine_opts.lock().unwrap().clone();
    let engines: Vec<Value> = checked
        .into_iter()
        .map(|(k, a)| {
            json!({
                "kind": k.id(), "describe": k.describe(), "ready": a.ready, "note": a.note,
                "can_login": a.can_login && login::command_for(k, &opts).is_some(), "effort_levels": k.effort_levels(),
            })
        })
        .collect();
    let login = st.login.lock().unwrap().as_ref().map(|l| l.json());
    Ok(Json(json!({
        "current": engine_json(&st),
        "engines": engines,
        "openai": { "base_url": opts.openai_base_url, "has_key": opts.openai_api_key.is_some() },
        "login": login,
    })))
}

#[derive(Deserialize)]
struct EngineRequest {
    kind: EngineKind,
    /// Empty or absent: the engine's default.
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    effort: Option<String>,
    /// OpenAI-compatible server; absent keeps the current one.
    #[serde(default)]
    openai_base_url: Option<String>,
    /// Absent keeps the current key, empty removes it.
    #[serde(default)]
    openai_api_key: Option<String>,
}

fn clean(value: Option<String>) -> Option<String> {
    value.map(|v| v.trim().to_owned()).filter(|v| !v.is_empty())
}

/// OpenAI settings as a request changes them.
fn openai_opts(mut opts: EngineOpts, base_url: Option<String>, api_key: Option<String>) -> Result<EngineOpts, String> {
    if let Some(url) = clean(base_url) {
        reqwest::Url::parse(&url).map_err(|_| format!("`{url}` is not a URL (e.g. http://localhost:8080)"))?;
        opts.openai_base_url = url;
    }
    if let Some(key) = api_key {
        opts.openai_api_key = clean(Some(key));
    }
    Ok(opts)
}

/// Switch the engine, model or effort for the next turns, and make it the configured
/// default for later runs. A new engine starts first, so a failed switch leaves the
/// current one (and the configuration) in place; turns already running finish on the
/// engine they started with.
async fn switch_engine(State(st): State<Arc<AppState>>, Json(req): Json<EngineRequest>) -> ApiResult {
    let _one_at_a_time = st.switching.lock().await;
    let current = st.engine();
    let old_opts = st.engine_opts.lock().unwrap().clone();
    let opts = openai_opts(old_opts.clone(), req.openai_base_url.clone(), req.openai_api_key.clone()).map_err(|e| fail(StatusCode::BAD_REQUEST, e))?;
    let model = clean(req.model.clone());
    let effort = clean(req.effort.clone()).map(|e| e.to_ascii_lowercase());
    let openai_changed = req.kind == EngineKind::OpenAi && (opts.openai_base_url != old_opts.openai_base_url || opts.openai_api_key != old_opts.openai_api_key);
    // Only the effort changes: keep the running engine (a model the engine picked
    // itself, e.g. a server's only one, counts as asked for when the UI sends it back).
    let same = current.kind() == req.kind && model.as_deref() == current.model() && !openai_changed;
    let engine = if same {
        current
    } else {
        let started = engine::start(req.kind, model.clone(), &opts, &st.root, &st.cache_dir).await;
        Arc::new(started.map_err(|e| fail(StatusCode::BAD_GATEWAY, format!("{} did not start: {e}", req.kind.id())))?)
    };
    if let Some(e) = &effort {
        engine.check_effort(e).map_err(|e| fail(StatusCode::BAD_REQUEST, e))?;
    }
    *st.engine_opts.lock().unwrap() = opts.clone();
    *st.engine.lock().unwrap() = engine;
    *st.effort.lock().unwrap() = effort.clone();
    let mut out = engine_json(&st);
    // The session exists only while it has the review open: nothing to save.
    if req.kind != EngineKind::Session {
        match save_engine_choice(&req, model, effort, &opts) {
            Ok(path) => out["saved"] = json!(path.display().to_string()),
            Err(e) => out["save_error"] = json!(e),
        }
    }
    Ok(Json(out))
}

/// Write an applied switch to the global configuration; other settings stay. The OpenAI
/// key is written only when the request set it.
fn save_engine_choice(req: &EngineRequest, model: Option<String>, effort: Option<String>, opts: &EngineOpts) -> Result<PathBuf, String> {
    let mut cfg = crate::config::load()?.unwrap_or_default();
    cfg.engine = Some(req.kind);
    cfg.model = model;
    cfg.effort = effort;
    if req.kind == EngineKind::OpenAi {
        cfg.openai_base_url = Some(opts.openai_base_url.clone());
        if req.openai_api_key.is_some() {
            cfg.openai_api_key = opts.openai_api_key.clone();
        }
    }
    crate::config::save(&cfg)
}

#[derive(Deserialize)]
struct ModelsRequest {
    kind: EngineKind,
    #[serde(default)]
    openai_base_url: Option<String>,
    #[serde(default)]
    openai_api_key: Option<String>,
}

/// The models an engine offers (the OpenAI-compatible server as the request names it).
async fn models(State(st): State<Arc<AppState>>, Json(req): Json<ModelsRequest>) -> ApiResult {
    let opts = st.engine_opts.lock().unwrap().clone();
    let opts = openai_opts(opts, req.openai_base_url, req.openai_api_key).map_err(|e| fail(StatusCode::BAD_REQUEST, e))?;
    let list = engine::list_models(req.kind, &st.engine(), &opts, &st.root).await.map_err(|e| fail(StatusCode::BAD_GATEWAY, e))?;
    Ok(Json(json!({ "models": list })))
}

async fn login_state(State(st): State<Arc<AppState>>) -> Json<Value> {
    Json(json!({ "login": st.login.lock().unwrap().as_ref().map(|l| l.json()) }))
}

#[derive(Deserialize)]
struct LoginRequest {
    kind: EngineKind,
}

/// Run an engine's own sign-in; one at a time (a new one cancels the old).
async fn start_login(State(st): State<Arc<AppState>>, Json(req): Json<LoginRequest>) -> ApiResult {
    let opts = st.engine_opts.lock().unwrap().clone();
    let (program, args) = login::command_for(req.kind, &opts).ok_or_else(|| fail(StatusCode::BAD_REQUEST, format!("{} has no sign-in to run", req.kind.id())))?;
    let run = login::LoginRun::start(req.kind, &program, &args).map_err(|e| fail(StatusCode::BAD_GATEWAY, e))?;
    if let Some(old) = st.login.lock().unwrap().replace(run.clone()) {
        old.cancel();
    }
    Ok(Json(json!({ "login": run.json() })))
}

#[derive(Deserialize)]
struct LoginInput {
    text: String,
}

/// A code the provider showed, for the running sign-in.
async fn login_input(State(st): State<Arc<AppState>>, Json(req): Json<LoginInput>) -> ApiResult {
    let run = st.login.lock().unwrap().clone().filter(|r| r.running()).ok_or_else(|| fail(StatusCode::CONFLICT, "no sign-in is running"))?;
    run.send(&req.text).await.map_err(|e| fail(StatusCode::BAD_GATEWAY, e))?;
    Ok(Json(json!({})))
}

async fn cancel_login(State(st): State<Arc<AppState>>) -> Json<Value> {
    if let Some(run) = st.login.lock().unwrap().as_ref() {
        run.cancel();
    }
    Json(json!({}))
}

async fn asset(content_type: &'static str, body: &'static str) -> Response {
    ([(header::CONTENT_TYPE, content_type), (header::CACHE_CONTROL, "no-cache")], body).into_response()
}

// ---- handlers ---------------------------------------------------------------

/// Identifies a file's diff, so "viewed" marks reset (and live updates redraw it) when it changes.
fn file_sig(f: &crate::diff::FileEntry) -> String {
    let mut text = String::new();
    Model::render_file(f, &mut text);
    format!("{:016x}", xxhash_rust::xxh64::xxh64(text.as_bytes(), 0))
}

fn files_json(root: &Path, model: &Model) -> Vec<Value> {
    model
        .files
        .iter()
        .map(|f| {
            json!({
                "path": f.path,
                "status": f.status.api(),
                "old_path": f.old_path,
                "additions": f.additions,
                "deletions": f.deletions,
                "sig": file_sig(f),
                "inline_tests": has_inline_tests(root, f),
            })
        })
        .collect()
}

/// A Rust file whose diff shows lines of a `#[cfg(test)]` module: tests inside the source,
/// which the tests toggle folds (a test file it excludes).
fn has_inline_tests(root: &Path, f: &crate::diff::FileEntry) -> bool {
    if f.status == Status::Deleted || lang(&f.path) != "rs" {
        return false;
    }
    let Ok((full, _)) = verify::resolve(root, &f.path) else { return false };
    if fs::metadata(&full).map_or(true, |m| m.len() > MAX_SOURCE_BYTES) {
        return false;
    }
    let Ok(text) = fs::read_to_string(full) else { return false };
    let modules = rust_test_folds_text(&text);
    f.hunks.iter().flat_map(|h| &h.lines).filter_map(|l| l.new).any(|n| modules.iter().any(|&(start, end)| (start..=end).contains(&n)))
}

async fn info(State(st): State<Arc<AppState>>) -> Json<Value> {
    let (files, excluded) = {
        let scope = st.scope.lock().unwrap();
        (files_json(&st.root, &scope.model), scope.excluded.clone())
    };
    let pr = st.pr.as_ref().map(|(r, m)| {
        json!({
            "forge": r.forge.id(), "forge_name": r.forge.name(), "noun": r.forge.noun(),
            "owner": r.owner, "repo": r.repo, "number": r.number, "number_label": r.number_label(),
            "title": m.title, "author": m.author, "url": m.url,
            "state": m.state, "draft": m.draft, "merged": m.merged,
            "base_ref": m.base_ref, "head_ref": m.head_ref,
        })
    });
    let change = st.change();
    Json(json!({
        "mode": if st.pr.is_some() { "pr" } else { "local" },
        "pr": pr,
        "head": change.head_sha,
        "branch": st.branch,
        "dirty": change.dirty,
        "base": change.base,
        "engine": engine_json(&st),
        "viewer": st.viewer,
        "files": files,
        "skipped": change.cli_skipped,
        "excluded": excluded,
        "submitted": *st.submitted.lock().unwrap(),
    }))
}

#[derive(Deserialize)]
struct PathQuery {
    path: String,
}

async fn file_diff(State(st): State<Arc<AppState>>, Query(q): Query<PathQuery>) -> ApiResult {
    let scope = st.scope.lock().unwrap();
    let file = scope.model.file(&q.path).ok_or_else(|| fail(StatusCode::NOT_FOUND, format!("`{}` is not part of the review", q.path)))?;
    let hunks: Vec<Value> = file
        .hunks
        .iter()
        .map(|h| {
            let lines: Vec<Value> = h
                .lines
                .iter()
                .map(|l| {
                    let k = match l.kind {
                        Kind::Ctx => "ctx",
                        Kind::Add => "add",
                        Kind::Del => "del",
                    };
                    json!({ "k": k, "old": l.old, "new": l.new, "text": l.text })
                })
                .collect();
            json!({ "header": h.header, "lines": lines })
        })
        .collect();
    // Head-file line count, so the UI can offer the unchanged lines below the last hunk.
    let new_lines = (file.status != Status::Deleted)
        .then(|| verify::resolve(&st.root, &q.path).ok())
        .flatten()
        .filter(|(full, _)| fs::metadata(full).is_ok_and(|m| m.is_file() && m.len() <= MAX_SOURCE_BYTES))
        .and_then(|(full, _)| fs::read(full).ok())
        .map(|bytes| verify::line_count(&bytes));
    Ok(Json(json!({ "path": file.path, "hunks": hunks, "new_lines": new_lines })))
}

/// Language hint for the UI: the lowercased file extension.
fn lang(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path).rsplit_once('.').map_or("", |(_, ext)| ext)
}

#[derive(Deserialize)]
struct SearchQuery {
    q: String,
    /// Whole identifiers only (case-sensitive) instead of smart-case substrings.
    #[serde(default)]
    word: bool,
    #[serde(default = "default_search_limit")]
    limit: usize,
}

fn default_search_limit() -> usize {
    300
}

async fn text_search(State(st): State<Arc<AppState>>, Query(q): Query<SearchQuery>) -> ApiResult {
    let text = if q.word { q.q.trim() } else { q.q.as_str() }.to_owned();
    if text.trim().is_empty() || text.len() > 200 {
        return Err(fail(StatusCode::BAD_REQUEST, "search for 1 to 200 characters"));
    }
    if q.word && text.contains(char::is_whitespace) {
        return Err(fail(StatusCode::BAD_REQUEST, "search for a single word"));
    }
    let query = if q.word { search::Query::Word(text) } else { search::Query::Text(text) };
    let root = st.root.clone();
    let limit = q.limit.clamp(1, 1000);
    let results = tokio::task::spawn_blocking(move || search::search(&root, &query, limit))
        .await
        .map_err(|e| fail(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    Ok(Json(json!(results)))
}

#[derive(Deserialize)]
struct StatusQuery {
    path: String,
    /// Start the server (and open the file) in the background if it is not running.
    #[serde(default)]
    start: bool,
}

async fn lsp_status(State(st): State<Arc<AppState>>, Query(q): Query<StatusQuery>) -> ApiResult {
    let (full, shown) = verify::resolve(&st.root, &q.path).map_err(|e| fail(StatusCode::NOT_FOUND, e))?;
    let status = st.lsp.status(&shown).await;
    if q.start && status.state == "idle" {
        let st = st.clone();
        tokio::spawn(async move { st.lsp.warm(&full, &shown).await });
    }
    Ok(Json(json!(status)))
}

#[derive(Deserialize)]
struct PositionRequest {
    path: String,
    /// 1-based line.
    line: u64,
    /// 0-based UTF-16 column.
    character: u64,
}

async fn lsp_symbol(State(st): State<Arc<AppState>>, Json(req): Json<PositionRequest>) -> ApiResult {
    let (full, shown) = verify::resolve(&st.root, &req.path).map_err(|e| fail(StatusCode::NOT_FOUND, e))?;
    let info = st.lsp.symbol(&full, &shown, req.line, req.character).await;
    info.map(|i| Json(json!(i))).map_err(|e| fail(StatusCode::BAD_GATEWAY, e))
}

async fn lsp_references(State(st): State<Arc<AppState>>, Json(req): Json<PositionRequest>) -> ApiResult {
    let (full, shown) = verify::resolve(&st.root, &req.path).map_err(|e| fail(StatusCode::NOT_FOUND, e))?;
    let refs = st.lsp.references(&full, &shown, req.line, req.character).await;
    refs.map(|r| Json(json!({ "references": r }))).map_err(|e| fail(StatusCode::BAD_GATEWAY, e))
}

/// Functions, classes and other declarations in a file, from its language server.
async fn lsp_outline(State(st): State<Arc<AppState>>, Query(q): Query<PathQuery>) -> ApiResult {
    let (full, shown) = verify::resolve(&st.root, &q.path).map_err(|e| fail(StatusCode::NOT_FOUND, e))?;
    let items = st.lsp.outline(&full, &shown).await;
    items.map(|i| Json(json!({ "symbols": i }))).map_err(|e| fail(StatusCode::BAD_GATEWAY, e))
}

async fn source(State(st): State<Arc<AppState>>, Query(q): Query<PathQuery>) -> ApiResult {
    let scope = st.scope.lock().unwrap();
    if scope.model.file(&q.path).is_some_and(|f| f.status == Status::Deleted) {
        return Err(fail(StatusCode::GONE, format!("`{}` is deleted by this change; use the diff view", q.path)));
    }
    let (full, shown) = verify::resolve(&st.root, &q.path).map_err(|e| fail(StatusCode::NOT_FOUND, e))?;
    let meta = fs::metadata(&full).map_err(|e| fail(StatusCode::NOT_FOUND, e.to_string()))?;
    if !meta.is_file() {
        return Err(fail(StatusCode::BAD_REQUEST, format!("{shown} is not a file")));
    }
    if meta.len() > MAX_SOURCE_BYTES {
        return Err(fail(StatusCode::PAYLOAD_TOO_LARGE, format!("{shown} is larger than 2 MiB")));
    }
    let bytes = fs::read(&full).map_err(|e| fail(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    if bytes.iter().take(8192).any(|&b| b == 0) {
        return Err(fail(StatusCode::UNSUPPORTED_MEDIA_TYPE, format!("{shown} is a binary file")));
    }
    let mut added: Vec<u64> = Vec::new();
    let mut deleted_after: HashMap<String, u64> = HashMap::new();
    if let Some(file) = scope.model.file(&q.path) {
        for hunk in &file.hunks {
            // Anchor deletions to the preceding surviving (new-numbered) line.
            let mut last_new = hunk.lines.iter().find_map(|l| l.new).unwrap_or(1).saturating_sub(1);
            for line in &hunk.lines {
                match line.kind {
                    Kind::Add => added.push(line.new.expect("added lines have new numbers")),
                    Kind::Del => *deleted_after.entry(last_new.to_string()).or_default() += 1,
                    Kind::Ctx => {}
                }
                if let Some(new) = line.new {
                    last_new = new;
                }
            }
        }
    }
    Ok(Json(json!({
        "path": shown,
        "text": String::from_utf8_lossy(&bytes),
        "added": added,
        "deleted_after": deleted_after,
        "lang": lang(&q.path),
    })))
}

/// Mermaid (5.5 MB of JavaScript) is embedded gzip-compressed and sent as is; the UI
/// loads it only when a Markdown file has a diagram.
async fn mermaid_js() -> Response {
    (
        [(header::CONTENT_TYPE, "text/javascript; charset=utf-8"), (header::CONTENT_ENCODING, "gzip"), (header::CACHE_CONTROL, "no-cache")],
        include_bytes!("../web/vendor/mermaid.js.gz").as_slice(),
    )
        .into_response()
}

const MAX_IMAGE_BYTES: u64 = 20 * 1024 * 1024;

fn image_type(path: &str) -> Option<&'static str> {
    let ext = path.rsplit_once('.')?.1.to_ascii_lowercase();
    Some(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "svg" => "image/svg+xml",
        _ => return None,
    })
}

/// An image from the checkout, for pictures in rendered Markdown. The sandbox keeps an
/// SVG opened on its own from running script next to the UI.
async fn image(State(st): State<Arc<AppState>>, Query(q): Query<PathQuery>) -> Result<Response, (StatusCode, Json<Value>)> {
    let content_type = image_type(&q.path).ok_or_else(|| fail(StatusCode::UNSUPPORTED_MEDIA_TYPE, format!("`{}` is not an image", q.path)))?;
    let (full, shown) = verify::resolve(&st.root, &q.path).map_err(|e| fail(StatusCode::NOT_FOUND, e))?;
    let meta = fs::metadata(&full).map_err(|e| fail(StatusCode::NOT_FOUND, e.to_string()))?;
    if !meta.is_file() || meta.len() > MAX_IMAGE_BYTES {
        return Err(fail(StatusCode::BAD_REQUEST, format!("{shown} is not an image file of at most 20 MiB")));
    }
    let bytes = fs::read(&full).map_err(|e| fail(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    Ok((
        [
            (header::CONTENT_TYPE, content_type),
            (header::CONTENT_SECURITY_POLICY, "default-src 'none'; style-src 'unsafe-inline'; sandbox"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        bytes,
    )
        .into_response())
}

#[derive(Deserialize)]
struct ChatRequest {
    #[serde(default)]
    thread: Option<u64>,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    start: Option<u64>,
    #[serde(default)]
    line: Option<u64>,
    #[serde(default)]
    side: Option<String>,
    /// Exact code text the reviewer highlighted, for the prompt.
    #[serde(default)]
    snippet: Option<String>,
    question: String,
}

fn chat_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["answer", "comments", "actions", "pad"],
        "properties": {
            "answer": { "type": "string", "minLength": 1, "description": "the reply, concise Markdown" },
            "comments": {
                "type": "array",
                "description": "draft review comments the reviewer asked for (they become drafts to edit and submit); empty otherwise",
                "items": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["path", "line", "start", "side", "severity", "body"],
                    "properties": {
                        "path": { "type": "string" },
                        "line": { "type": "integer", "description": "the last commented line" },
                        "start": { "type": ["integer", "null"], "description": "the first line of a multi-line range, else null" },
                        "side": { "type": "string", "enum": ["RIGHT", "LEFT"], "description": "RIGHT for new or unchanged lines, LEFT for deleted ones" },
                        "severity": { "type": "string", "enum": ["blocker", "major", "minor", "nit"] },
                        "body": { "type": "string", "minLength": 1, "description": "the comment, worded as review feedback, Markdown" }
                    }
                }
            },
            "actions": {
                "type": "array",
                "description": "steps in the reviewer's page, in order: show code (highlighted), move through files, mark viewed; empty when not needed",
                "items": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["type", "path", "line", "start", "side"],
                    "properties": {
                        "type": { "type": "string", "enum": ["open", "next_file", "previous_file", "viewed"] },
                        "path": { "type": ["string", "null"], "description": "open: the file to show; viewed: the file to mark (null: the one on screen)" },
                        "line": { "type": ["integer", "null"], "description": "open: the (last) line to show and highlight, null for the file's top" },
                        "start": { "type": ["integer", "null"], "description": "open: the first line of a highlighted range, else null" },
                        "side": { "type": ["string", "null"], "enum": ["RIGHT", "LEFT", null], "description": "open: RIGHT for new or unchanged lines, LEFT for deleted ones" }
                    }
                }
            },
            "pad": pad_schema()
        }
    })
}

#[derive(Deserialize)]
struct ChatAnswer {
    answer: String,
    #[serde(default)]
    comments: Vec<ChatComment>,
    #[serde(default)]
    actions: Vec<PageAction>,
    #[serde(default)]
    pad: Vec<PadEntry>,
}

#[derive(Deserialize)]
struct ChatComment {
    path: String,
    line: u64,
    #[serde(default)]
    start: Option<u64>,
    #[serde(default)]
    side: Option<String>,
    #[serde(default)]
    severity: Option<String>,
    body: String,
}

/// The rendered diff hunk(s) containing the anchor.
fn anchored_hunks(model: &Model, a: &Anchor) -> String {
    let Some(file) = model.file(&a.path) else { return String::new() };
    let mut out = String::new();
    for hunk in &file.hunks {
        let hit = hunk.lines.iter().any(|l| match a.side {
            Side::Right => l.new.is_some_and(|n| n == a.line || a.start.is_some_and(|s| (s..=a.line).contains(&n))),
            Side::Left => l.old.is_some_and(|n| n == a.line || a.start.is_some_and(|s| (s..=a.line).contains(&n))),
        });
        if !hit {
            continue;
        }
        out.push_str(&hunk.header);
        out.push('\n');
        for line in &hunk.lines {
            let prefix = match line.kind {
                Kind::Ctx => ' ',
                Kind::Add => '+',
                Kind::Del => '-',
            };
            out.push(prefix);
            out.push_str(&line.text);
            out.push('\n');
        }
    }
    out
}

/// Numbered head-file window around the anchor (RIGHT side only).
fn file_window(st: &AppState, a: &Anchor) -> String {
    if a.side == Side::Left {
        return String::new();
    }
    let Ok((full, _)) = verify::resolve(&st.root, &a.path) else { return String::new() };
    let Ok(bytes) = fs::read(&full) else { return String::new() };
    let text = String::from_utf8_lossy(&bytes);
    let first = a.start.unwrap_or(a.line).saturating_sub(CHAT_CONTEXT_LINES).max(1);
    let last = a.line + CHAT_CONTEXT_LINES;
    let mut out = String::new();
    for (i, line) in text.lines().enumerate() {
        let n = i as u64 + 1;
        if n < first {
            continue;
        }
        if n > last {
            break;
        }
        out.push_str(&format!("{n}\t{line}\n"));
    }
    out
}

/// Chat context: subject, PR description, then anchor hunks/excerpt or the file list.
fn chat_prompt(st: &AppState, anchor: Option<&Anchor>, snippet: Option<&str>, question: &str) -> String {
    let subject = st.subject();
    let mut p = subject.heading;
    let description: String = subject.description.trim().chars().take(4000).collect();
    if !description.is_empty() {
        p.push_str(&format!("\n<description>\n{description}\n</description>\n"));
    }
    let scope = st.scope.lock().unwrap();
    match anchor {
        Some(a) => {
            p.push_str(&format!("\nThe reviewer selected {} ({} side of the diff).\n", a.location(), a.side.api()));
            let hunks = anchored_hunks(&scope.model, a);
            if !hunks.is_empty() {
                p.push_str(&format!("\n<diff-hunk>\n{hunks}</diff-hunk>\n"));
            }
            let window = file_window(st, a);
            if !window.is_empty() {
                p.push_str(&format!("\n<head-file-excerpt>\n{window}</head-file-excerpt>\n"));
            }
        }
        None => {
            let list: Vec<String> = scope.model.files.iter().map(|f| format!("{} ({})", f.path, f.status.api())).collect();
            p.push_str(&format!("\nChanged files: {}\n", list.join(", ")));
        }
    }
    let out = st.out_of_scope(&scope);
    drop(scope);
    if !out.is_empty() {
        p.push_str(&format!("\nExcluded from this review (the reviewer chose not to review them; ignore them): {}\n", out.join(", ")));
    }
    if let Some(snippet) = snippet.map(str::trim).filter(|s| !s.is_empty()) {
        let cut: String = snippet.chars().take(2000).collect();
        p.push_str(&format!("\nThe reviewer highlighted exactly this part:\n<selection>\n{cut}\n</selection>\n"));
    }
    p.push_str(
        "\nAnswer the reviewer's question about this change. Investigate with the repository tools when the \
shown context is not enough; cite `path:line` for claims about code. Be concrete and concise; Markdown, \
code spans for identifiers, fenced blocks only for real code.\n\
When the reviewer asks you to draft review comments (or to turn something into a comment), put each in \
`comments`: `path`, `line` (the last line; `start` the first line of a range, else null), `side` RIGHT for new \
or unchanged lines or LEFT for deleted ones, `severity` (blocker, major, minor or nit) and `body`, worded as \
review feedback. Comment on lines of the change; they become drafts the reviewer edits and submits. Say in \
`answer` what you drafted. Otherwise leave `comments` empty.\n\
You can also steer the reviewer's page with `actions`, carried out in order when your answer arrives: `open` shows \
`path` at `line` (`start` for a range; `side` LEFT for deleted lines) with those lines highlighted, in the diff or, \
for code outside it, the file viewer; `next_file` and `previous_file` move through the changed files; `viewed` marks \
`path` (null: the file on screen) viewed. Use them when the reviewer asks to be shown or taken somewhere, or when \
showing the code you explain helps (the last `open` is where they end up); otherwise leave `actions` empty.\n",
    );
    p.push_str(&format!("\nQuestion: {question}\n"));
    p
}

const SESSION_CHAT_NOTE: &str = "\nThis comes from the review-master UI the reviewer opened from this session. If they ask \
for a change, make it in the repository (review-master shows the edit live), then reply with what you changed; \
otherwise just answer.\n";

/// The first turn of a conversation that moves to another engine: the usual context,
/// then the conversation so far, then the new question.
fn handover_prompt(st: &AppState, anchor: Option<&Anchor>, history: &[(String, String)], question: &str) -> String {
    let mut p = chat_prompt(st, anchor, None, question);
    let mut earlier = String::from("\nEarlier in this conversation (answered by another engine; check its claims yourself):\n<conversation>\n");
    for (role, text) in history {
        let who = match role.as_str() {
            "assistant" => "Assistant",
            "voice" => "Voice assistant (spoken)",
            "request" => "Request handed to the assistant",
            _ => "Reviewer",
        };
        earlier.push_str(&format!("{who}: {}\n\n", text.trim()));
    }
    earlier.push_str("</conversation>\n");
    let at = p.rfind("\nQuestion: ").unwrap_or(p.len());
    p.insert_str(at, &earlier);
    p
}

async fn chat(State(st): State<Arc<AppState>>, Json(req): Json<ChatRequest>) -> ApiResult {
    if req.question.trim().is_empty() {
        return Err(fail(StatusCode::BAD_REQUEST, "the question is empty"));
    }
    // The engine this turn runs on, also after a switch while it runs.
    let engine = st.engine();
    let kind = engine.kind();
    // Resolve or create the thread (session creation must happen outside the lock).
    let (thread_id, session, prompt) = match req.thread {
        Some(id) => {
            let (anchor, history, session, moved) = {
                let mut threads = st.threads.lock().unwrap();
                let t = threads.by_id.get_mut(&id).ok_or_else(|| fail(StatusCode::NOT_FOUND, format!("no thread {id}")))?;
                if t.busy {
                    return Err(fail(StatusCode::CONFLICT, "this thread is already answering"));
                }
                t.busy = true;
                // A voice conversation has no engine session until its first request.
                let moved = t.engine.is_some_and(|k| k != kind) || t.session.is_empty();
                (t.anchor.clone(), t.messages.clone(), t.session.clone(), moved)
            };
            // Another engine cannot continue this session: it starts its own with the
            // conversation so far.
            let (session, prompt) = if moved {
                let name = match &anchor {
                    Some(a) => format!("review-master: chat {}", a.location()),
                    None => "review-master: chat".to_owned(),
                };
                match engine.start_session(&name).await {
                    Ok(s) => (s, handover_prompt(&st, anchor.as_ref(), &history, &req.question)),
                    Err(e) => {
                        if let Some(t) = st.threads.lock().unwrap().by_id.get_mut(&id) {
                            t.busy = false;
                        }
                        return Err(fail(StatusCode::BAD_GATEWAY, e));
                    }
                }
            } else {
                (session, format!("Follow-up question from the reviewer: {}\n", req.question))
            };
            let mut threads = st.threads.lock().unwrap();
            if let Some(t) = threads.by_id.get_mut(&id) {
                t.session = session.clone();
                t.engine = Some(kind);
                t.messages.push(("user".to_owned(), req.question.clone()));
            }
            (id, session, prompt)
        }
        None => {
            let anchor = match &req.path {
                Some(path) => {
                    let line = req.line.ok_or_else(|| fail(StatusCode::BAD_REQUEST, "an anchored chat needs `line`"))?;
                    let side = if req.side.as_deref() == Some("LEFT") { Side::Left } else { Side::Right };
                    Some(Anchor { path: path.clone(), start: req.start.filter(|&s| s != line), line, side })
                }
                None => None,
            };
            let name = match &anchor {
                Some(a) => format!("review-master: chat {}", a.location()),
                None => "review-master: chat".to_owned(),
            };
            let session = engine.start_session(&name).await.map_err(|e| fail(StatusCode::BAD_GATEWAY, e))?;
            let prompt = chat_prompt(&st, anchor.as_ref(), req.snippet.as_deref(), &req.question);
            let mut threads = st.threads.lock().unwrap();
            threads.next += 1;
            let id = threads.next;
            threads.by_id.insert(
                id,
                Thread {
                    id,
                    anchor,
                    session: session.clone(),
                    engine: Some(kind),
                    messages: vec![("user".to_owned(), req.question.clone())],
                    busy: true,
                    job: None,
                    voice: false,
                },
            );
            (id, session, prompt)
        }
    };
    // The reviewer's own Claude Code session may change the code when asked.
    let prompt = if kind == EngineKind::Session { format!("{prompt}{SESSION_CHAT_NOTE}") } else { prompt };
    let prompt = format!("{prompt}{PAD_RULES}{}", pad_context(&st));
    let question = req.question.clone();
    let job = new_job(&mut st.jobs.lock().unwrap());
    let job_id = job.id;
    {
        let mut threads = st.threads.lock().unwrap();
        if let Some(t) = threads.by_id.get_mut(&thread_id) {
            t.job = Some(job_id);
        }
        threads.save();
    }
    let st2 = st.clone();
    tokio::spawn(async move {
        let progress = |line: String| job.push(line);
        let effort = st2.effort();
        let out = engine.turn::<ChatAnswer>(&session, &prompt, &chat_schema(), effort.as_deref(), &job.cancel, progress).await;
        let mut threads = st2.threads.lock().unwrap();
        let thread = threads.by_id.get_mut(&thread_id);
        let result = out.map(|out| {
            let ChatAnswer { mut answer, comments, actions, pad } = out.answer;
            // Comments have their own field; page steps run in the reviewer's page.
            let actions: Vec<PageAction> = actions.into_iter().filter(|a| a.kind != "comment").collect();
            let actions = apply_page_actions(&st2, &actions);
            let drafts: Vec<Value> = comments
                .iter()
                .map(|c| engine_draft(&st2, Some(&c.path), Some(c.line), c.start, c.side.as_deref(), c.severity.as_deref(), Some(&c.body)))
                .collect();
            let drawn = apply_pad(&st2, &pad, Some(thread_id), &question);
            let notes: Vec<&str> = drafts.iter().chain(&drawn).filter_map(|d| d["note"].as_str().or(d["error"].as_str())).collect();
            if !notes.is_empty() {
                answer.push_str("\n\n");
                for note in notes {
                    answer.push_str(&format!("- {note}\n"));
                }
            }
            if let Some(t) = thread {
                t.messages.push(("assistant".to_owned(), answer.clone()));
            }
            json!({ "answer": answer, "drafts": drafts, "actions": actions, "pad": drawn })
        });
        if let Some(t) = threads.by_id.get_mut(&thread_id) {
            t.busy = false;
            t.job = None;
        }
        threads.save();
        drop(threads);
        job.finish(result);
    });
    Ok(Json(json!({ "thread": thread_id, "job": job_id })))
}

#[derive(Deserialize)]
struct ThreadQuery {
    id: u64,
}

async fn thread(State(st): State<Arc<AppState>>, Query(q): Query<ThreadQuery>) -> ApiResult {
    let threads = st.threads.lock().unwrap();
    let t = threads.by_id.get(&q.id).ok_or_else(|| fail(StatusCode::NOT_FOUND, format!("no thread {}", q.id)))?;
    let messages: Vec<Value> = t.messages.iter().map(|(role, text)| json!({ "role": role, "text": text })).collect();
    Ok(Json(json!({
        "id": t.id,
        "anchor": t.anchor.as_ref().map(Anchor::json),
        "voice": t.voice,
        "messages": messages,
        "busy": t.busy,
        "job": t.job,
    })))
}

async fn delete_thread(State(st): State<Arc<AppState>>, UrlPath(id): UrlPath<u64>) -> ApiResult {
    let mut threads = st.threads.lock().unwrap();
    match threads.by_id.get(&id) {
        None => return Err(fail(StatusCode::NOT_FOUND, format!("no thread {id}"))),
        Some(t) if t.busy => return Err(fail(StatusCode::CONFLICT, "this thread is still answering; stop it first")),
        Some(_) => {}
    }
    threads.by_id.remove(&id);
    threads.save();
    Ok(Json(json!({})))
}

async fn threads(State(st): State<Arc<AppState>>) -> Json<Value> {
    let threads = st.threads.lock().unwrap();
    let mut list: Vec<&Thread> = threads.by_id.values().collect();
    list.sort_by_key(|t| t.id);
    let out: Vec<Value> = list
        .into_iter()
        .map(|t| {
            let last = t.messages.last().map(|(_, text)| crate::engine::one_line(text, 80)).unwrap_or_default();
            json!({ "id": t.id, "anchor": t.anchor.as_ref().map(Anchor::json), "voice": t.voice, "messages": t.messages.len(), "last": last })
        })
        .collect();
    Json(json!(out))
}

#[derive(Deserialize)]
struct SinceQuery {
    #[serde(default)]
    since: usize,
}

async fn job_status(State(st): State<Arc<AppState>>, UrlPath(id): UrlPath<u64>, Query(q): Query<SinceQuery>) -> ApiResult {
    let jobs = st.jobs.lock().unwrap();
    let job = jobs.by_id.get(&id).ok_or_else(|| fail(StatusCode::NOT_FOUND, format!("no job {id}")))?;
    let inner = job.inner.lock().unwrap();
    let since = q.since.min(inner.progress.len());
    Ok(Json(json!({
        "done": inner.done,
        "progress": inner.progress[since..],
        "next": inner.progress.len(),
        "error": inner.error,
        "result": inner.result,
    })))
}

/// Stop a running engine turn; its job then finishes with the error `cancelled`.
async fn cancel_job(State(st): State<Arc<AppState>>, UrlPath(id): UrlPath<u64>) -> ApiResult {
    let jobs = st.jobs.lock().unwrap();
    let job = jobs.by_id.get(&id).ok_or_else(|| fail(StatusCode::NOT_FOUND, format!("no job {id}")))?;
    job.cancel.notify_one();
    Ok(Json(json!({})))
}

#[derive(Deserialize)]
struct CommentsQuery {
    #[serde(default)]
    refresh: bool,
}

/// Review comments already on the pull/merge request (none in local mode).
async fn pr_comments(State(st): State<Arc<AppState>>, Query(q): Query<CommentsQuery>) -> ApiResult {
    let Some((r, m)) = &st.pr else { return Ok(Json(json!({ "comments": [] }))) };
    let cached = if q.refresh { None } else { st.comments.lock().unwrap().clone() };
    let list = match cached {
        Some(list) => list,
        None => {
            let (r, m) = (r.clone(), m.clone());
            let list = tokio::task::spawn_blocking(move || crate::pr::review_comments(&r, &m))
                .await
                .map_err(|e| fail(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
                .map_err(|e| fail(StatusCode::BAD_GATEWAY, e))?;
            *st.comments.lock().unwrap() = Some(list.clone());
            list
        }
    };
    Ok(Json(json!({ "comments": list })))
}

#[derive(Deserialize)]
struct ReplyRequest {
    /// The thread's first comment.
    id: u64,
    body: String,
}

/// Reply in an existing review thread; unlike drafts this is posted right away.
async fn reply_comment(State(st): State<Arc<AppState>>, Json(req): Json<ReplyRequest>) -> ApiResult {
    let Some((r, _)) = &st.pr else { return Err(fail(StatusCode::BAD_REQUEST, "no pull/merge request to reply on")) };
    if req.body.trim().is_empty() {
        return Err(fail(StatusCode::BAD_REQUEST, "the reply is empty"));
    }
    let r = r.clone();
    tokio::task::spawn_blocking(move || crate::pr::reply(&r, req.id, &req.body))
        .await
        .map_err(|e| fail(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .map_err(|e| fail(StatusCode::BAD_GATEWAY, e))?;
    *st.comments.lock().unwrap() = None; // the next listing fetches the reply too
    Ok(Json(json!({})))
}

#[derive(Deserialize)]
struct DraftRequest {
    #[serde(default)]
    id: Option<u64>,
    path: String,
    line: u64,
    #[serde(default)]
    start: Option<u64>,
    side: String,
    severity: String,
    body: String,
}

/// Save a draft, new or `id` rewritten (a range given end first is turned around). Also
/// says why it will not anchor on the diff, if it will not; it is kept anyway.
fn save_draft(st: &AppState, req: DraftRequest) -> Result<(u64, Option<String>), (StatusCode, String)> {
    if req.body.trim().is_empty() {
        return Err((StatusCode::BAD_REQUEST, "the comment is empty".into()));
    }
    let side = if req.side == "LEFT" { Side::Left } else { Side::Right };
    let start = req.start.filter(|&s| s != req.line);
    let (start, line) = match start {
        Some(s) if s > req.line => (Some(req.line), s),
        other => (other, req.line),
    };
    let problem = st.scope.lock().unwrap().anchors.check(&req.path, side, start, line).err();
    let mut drafts = st.drafts.lock().unwrap();
    let id = match req.id {
        Some(id) => {
            let d = drafts.items.iter_mut().find(|d| d.id == id).ok_or_else(|| (StatusCode::NOT_FOUND, format!("no draft {id}")))?;
            *d = Draft { id, path: req.path, line, start, side: side.api().to_owned(), severity: req.severity, body: req.body, problem: problem.clone() };
            id
        }
        None => {
            drafts.next += 1;
            let id = drafts.next;
            drafts.items.push(Draft { id, path: req.path, line, start, side: side.api().to_owned(), severity: req.severity, body: req.body, problem: problem.clone() });
            id
        }
    };
    drafts.save();
    Ok((id, problem))
}

async fn upsert_draft(State(st): State<Arc<AppState>>, Json(req): Json<DraftRequest>) -> ApiResult {
    let (id, problem) = save_draft(&st, req).map_err(|(status, msg)| fail(status, msg))?;
    Ok(Json(json!({ "id": id, "problem": problem })))
}

async fn drafts(State(st): State<Arc<AppState>>) -> Json<Value> {
    Json(json!(st.drafts.lock().unwrap().items))
}

async fn delete_draft(State(st): State<Arc<AppState>>, UrlPath(id): UrlPath<u64>) -> ApiResult {
    let mut drafts = st.drafts.lock().unwrap();
    let before = drafts.items.len();
    drafts.items.retain(|d| d.id != id);
    if drafts.items.len() == before {
        return Err(fail(StatusCode::NOT_FOUND, format!("no draft {id}")));
    }
    drafts.save();
    Ok(Json(json!({})))
}

#[derive(Deserialize)]
struct SubmitRequest {
    event: String,
    #[serde(default)]
    body: String,
}

async fn submit(State(st): State<Arc<AppState>>, Json(req): Json<SubmitRequest>) -> ApiResult {
    let Some((pref, meta)) = &st.pr else {
        return save_local_review(&st, &req.body);
    };
    let event = match req.event.as_str() {
        "comment" => post::Event::Comment,
        "approve" => post::Event::Approve,
        "request_changes" => post::Event::RequestChanges,
        other => return Err(fail(StatusCode::BAD_REQUEST, format!("unknown event `{other}`"))),
    };
    // Approving or requesting changes says something on its own; a bare comment does not.
    let empty = event == post::Event::Comment && req.body.trim().is_empty();
    let items = st.drafts.lock().unwrap().items.clone();
    if items.is_empty() && empty {
        return Err(fail(StatusCode::BAD_REQUEST, "nothing to submit: no drafts and no summary"));
    }
    let mut inline = Vec::new();
    let mut fallback = Vec::new();
    let mut excluded_drafts = 0usize;
    let model = {
        let scope = st.scope.lock().unwrap();
        for d in items {
            // Drafts on files excluded from this review are kept but never posted.
            if scope.model.file(&d.path).is_none() {
                excluded_drafts += 1;
                continue;
            }
            let finding = Finding {
                path: d.path,
                line: d.line,
                start_line: d.start,
                side: Some(d.side),
                severity: d.severity,
                title: None,
                body: d.body,
            };
            match review::anchor(&scope.anchors, &finding) {
                Ok(a) => inline.push(a),
                Err(bad) => fallback.push(bad),
            }
        }
        scope.model.clone()
    };
    if inline.is_empty() && fallback.is_empty() && empty {
        return Err(fail(StatusCode::BAD_REQUEST, format!("nothing to submit: {excluded_drafts} draft(s) sit on files excluded from this review")));
    }
    let comments = inline.len() + fallback.len();
    let label = match event {
        post::Event::Comment => "comment",
        post::Event::Approve => "approve",
        post::Event::RequestChanges => "request changes",
    };
    let (pref, meta, head, body) = (pref.clone(), meta.clone(), st.change().head_sha.clone(), req.body.clone());
    let (url, warning) = tokio::task::spawn_blocking(move || post::submit(&pref, &meta, &model, &head, event, &body, &inline, &fallback))
        .await
        .map_err(|e| fail(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .map_err(|e| fail(StatusCode::BAD_GATEWAY, e))?;
    *st.submitted.lock().unwrap() = Some(url.clone());
    st.outcomes.lock().unwrap().push(format!("submitted ({label}, {}) at {url}", plural(comments, "comment")));
    // Submitted drafts are done; drafts on excluded files survive for a later review.
    {
        let mut drafts = st.drafts.lock().unwrap();
        let scope = st.scope.lock().unwrap();
        drafts.items.retain(|d| scope.model.file(&d.path).is_none());
        drafts.save();
    }
    Ok(Json(json!({ "url": url, "not_submitted": excluded_drafts, "warning": warning })))
}

/// A local review has nowhere to post: its drafts (in scope) and summary are written as
/// Markdown into the cache directory, in the shape `--findings` imports, and returned for
/// copying. Saved drafts are done, like submitted ones.
fn save_local_review(st: &AppState, summary: &str) -> ApiResult {
    let mut items: Vec<Draft> = {
        let scope = st.scope.lock().unwrap();
        st.drafts.lock().unwrap().items.iter().filter(|d| scope.model.file(&d.path).is_some()).cloned().collect()
    };
    if items.is_empty() && summary.trim().is_empty() {
        return Err(fail(StatusCode::BAD_REQUEST, "nothing to save: no drafts and no summary"));
    }
    items.sort_by(|a, b| (&a.path, a.start.unwrap_or(a.line), a.line).cmp(&(&b.path, b.start.unwrap_or(b.line), b.line)));
    let comments: Vec<local::Comment> = items
        .iter()
        .map(|d| local::Comment { path: &d.path, start: d.start, line: d.line, left: d.side == "LEFT", severity: &d.severity, body: &d.body })
        .collect();
    let change = st.change();
    let markdown = local::markdown(&st.branch, change.base.as_deref().unwrap_or("the default branch"), &change.head_sha, summary, &comments);
    let file = st.cache_dir.join(format!("review-{}.md", st.branch.replace(['/', '\\'], "-")));
    fs::write(&file, &markdown).map_err(|e| fail(StatusCode::INTERNAL_SERVER_ERROR, format!("cannot write {}: {e}", file.display())))?;
    let path = file.display().to_string();
    *st.submitted.lock().unwrap() = Some(path.clone());
    st.outcomes.lock().unwrap().push(format!("saved the local review ({}) to {path}", plural(items.len(), "comment")));
    {
        let mut drafts = st.drafts.lock().unwrap();
        let scope = st.scope.lock().unwrap();
        drafts.items.retain(|d| scope.model.file(&d.path).is_none());
        drafts.save();
    }
    Ok(Json(json!({ "path": path, "markdown": markdown, "comments": items.len() })))
}

#[derive(Deserialize)]
struct ScopeRequest {
    excluded: Vec<String>,
}

/// Replace the set of files excluded from this review; persisted across restarts.
async fn set_scope(State(st): State<Arc<AppState>>, Json(req): Json<ScopeRequest>) -> ApiResult {
    let change = st.change();
    let mut excluded: Vec<String> = req.excluded.into_iter().filter(|p| change.full.file(p).is_some()).collect();
    excluded.sort();
    excluded.dedup();
    if excluded.len() == change.full.files.len() {
        return Err(fail(StatusCode::BAD_REQUEST, "cannot exclude every file in the review"));
    }
    let scope = build_scope(&change.full, excluded);
    st.save_scope(&scope.excluded);
    let response = json!({ "files": files_json(&st.root, &scope.model), "skipped": change.cli_skipped, "excluded": scope.excluded });
    *st.scope.lock().unwrap() = scope;
    Ok(Json(response))
}

/// Re-read a local review's change (the reviewer, or the agent, kept editing).
async fn refresh(State(st): State<Arc<AppState>>) -> ApiResult {
    if st.local.is_none() {
        return Err(fail(StatusCode::BAD_REQUEST, "only a local review re-reads its change; a request's head is fixed"));
    }
    let st2 = st.clone();
    let read = tokio::task::spawn_blocking(move || st2.reread()).await.map_err(|e| fail(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    match read.map_err(|e| fail(StatusCode::CONFLICT, e))? {
        Some(event) => {
            announce_change(&st, &event).await;
            Ok(Json(json!({ "changed": true, "event": event })))
        }
        None => Ok(Json(json!({ "changed": false }))),
    }
}

/// Polls a local worktree once a second (cheaply: `git status` and file times) and
/// re-reads the change when it moved, so the UI shows edits as they happen.
async fn watch_worktree(st: Arc<AppState>) {
    let root = st.root.clone();
    let mut last = {
        let root = root.clone();
        tokio::task::spawn_blocking(move || local::fingerprint(&root)).await.ok().flatten()
    };
    while !st.stopped.load(std::sync::atomic::Ordering::Relaxed) {
        tokio::time::sleep(std::time::Duration::from_millis(1000)).await;
        let root = root.clone();
        let now = tokio::task::spawn_blocking(move || local::fingerprint(&root)).await.ok().flatten();
        if now.is_none() || now == last {
            continue;
        }
        last = now;
        let st2 = st.clone();
        if let Ok(Ok(Some(event))) = tokio::task::spawn_blocking(move || st2.reread()).await {
            announce_change(&st, &event).await;
        }
    }
}

/// The change moved: open pages redraw the files, language servers re-read them (else
/// they answer from the old text: definitions and references at old positions).
async fn announce_change(st: &AppState, event: &Value) {
    let _ = st.events.send(event.clone());
    let paths: Vec<String> = ["changed", "removed"].iter().flat_map(|k| event[*k].as_array().into_iter().flatten()).filter_map(|p| p.as_str().map(str::to_owned)).collect();
    st.lsp.files_changed(&paths).await;
}

// ---- summary ----------------------------------------------------------------

/// The summary and the change it describes (`key`): one written before the change moved
/// on is still shown, marked outdated, rather than regenerated behind the reviewer's back.
#[derive(Default)]
struct SummaryState {
    text: Option<String>,
    key: Option<String>,
    job: Option<u64>,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct StoredSummary {
    head: String,
    summary: String,
}

/// Diff budget for whole-change prompts (summary, flows); files beyond it are listed instead.
const MAX_PROMPT_DIFF_BYTES: usize = 384 * 1024;

fn summary_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["summary"],
        "properties": { "summary": { "type": "string", "minLength": 1, "description": "the Markdown summary" } }
    })
}

#[derive(Deserialize)]
struct SummaryAnswer {
    summary: String,
}

/// What is being reviewed, with the PR description: the opening of whole-change prompts.
fn subject_block(st: &AppState) -> String {
    let subject = st.subject();
    let mut p = subject.heading;
    let description: String = subject.description.trim().chars().take(4000).collect();
    if !description.is_empty() {
        p.push_str(&format!("\n<description>\n{description}\n</description>\n"));
    }
    p
}

/// The whole change's diff for a prompt, within the budget.
fn diff_block(model: &Model) -> String {
    let mut diff_text = String::new();
    let mut deferred: Vec<&str> = Vec::new();
    for file in &model.files {
        if diff_text.len() < MAX_PROMPT_DIFF_BYTES {
            Model::render_file(file, &mut diff_text);
        } else {
            deferred.push(&file.path);
        }
    }
    let mut p = format!("\n<diff>\n{diff_text}</diff>\n");
    if !deferred.is_empty() {
        p.push_str(&format!("\nAlso changed, diff omitted for size (read them if relevant): {}\n", deferred.join(", ")));
    }
    p
}

fn summary_prompt(st: &AppState) -> String {
    let mut p = subject_block(st);
    p.push_str(
        "\nWrite the summary a reviewer should read before the diff. Markdown, exactly these sections:\n\
## Why the change\nExactly one sentence: the problem this solves and what becomes possible.\n\
## Special things to note\n1-3 bullets a reviewer must know — warnings, migrations, compatibility \
constraints, deliberate omissions, surprising decisions. `- None.` when there are none.\n\
## Change outline\nThe smallest set of structural views that explains the implementation: a shallow file \
tree with changed responsibilities, key new or changed types and contracts, concise pseudocode or \
control/data flow for changed behavior. Fenced code blocks; `diff` blocks for changes to existing shapes. \
Cite `path:line` anchors so they are clickable. No file-by-file changelog, no praise, plain language, \
written as one human explaining to another.\n\
Investigate with the repository tools when the diff alone is not enough; verify cited line numbers by \
reading the files.\n",
    );
    p.push_str(&diff_block(&st.change().full));
    p
}

async fn get_summary(State(st): State<Arc<AppState>>) -> ApiResult {
    {
        let s = st.summary.lock().unwrap();
        if let Some(text) = &s.text {
            let stale = s.key.as_deref() != Some(st.change().key.as_str());
            return Ok(Json(json!({ "summary": text, "job": null, "stale": stale })));
        }
        if let Some(job) = s.job {
            let running = st.jobs.lock().unwrap().by_id.get(&job).is_some_and(|j| !j.inner.lock().unwrap().done);
            if running {
                return Ok(Json(json!({ "summary": null, "job": job })));
            }
        }
    }
    spawn_summary(st)
}

/// Force a fresh summary.
async fn regenerate_summary(State(st): State<Arc<AppState>>) -> ApiResult {
    st.summary.lock().unwrap().text = None;
    spawn_summary(st)
}

fn spawn_summary(st: Arc<AppState>) -> ApiResult {
    let job = new_job(&mut st.jobs.lock().unwrap());
    st.summary.lock().unwrap().job = Some(job.id);
    let job_id = job.id;
    let name = match &st.pr {
        Some((r, _)) => format!("review-master: summary {}#{}", r.slug(), r.number),
        None => format!("review-master: summary {}", st.branch),
    };
    let st2 = st.clone();
    let engine = st.engine();
    // The change may move on meanwhile: the summary is then shown marked outdated, not cached.
    let key = st.change().key.clone();
    tokio::spawn(async move {
        let prompt = summary_prompt(&st2);
        let result = async {
            let session = engine.start_session(&name).await?;
            let progress = |line: String| job.push(line);
            let effort = st2.effort();
            let out = engine.turn::<SummaryAnswer>(&session, &prompt, &summary_schema(), effort.as_deref(), &job.cancel, progress).await?;
            Ok::<String, String>(out.answer.summary)
        }
        .await;
        match result {
            Ok(summary) => {
                let current = st2.change().key == key;
                {
                    let mut s = st2.summary.lock().unwrap();
                    s.text = Some(summary.clone());
                    s.key = Some(key.clone());
                    s.job = None;
                }
                let stored = StoredSummary { head: key, summary: summary.clone() };
                if let (true, Ok(bytes)) = (current, serde_json::to_vec_pretty(&stored)) {
                    let _ = fs::write(&st2.summary_file, bytes);
                }
                job.finish(Ok(json!({ "summary": summary })));
            }
            Err(e) => {
                st2.summary.lock().unwrap().job = None;
                job.finish(Err(e));
            }
        }
    });
    Ok(Json(json!({ "summary": null, "job": job_id })))
}

// ---- flows ------------------------------------------------------------------

#[derive(Default)]
struct FlowsState {
    flows: Option<flows::Flows>,
    /// The change the flows describe (see [`SummaryState`]).
    key: Option<String>,
    job: Option<u64>,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct StoredFlows {
    head: String,
    version: u32,
    flows: flows::Flows,
}

fn job_running(st: &AppState, id: u64) -> bool {
    st.jobs.lock().unwrap().by_id.get(&id).is_some_and(|j| !j.inner.lock().unwrap().done)
}

/// The flows of this change, cached per head commit; generated only on request.
async fn get_flows(State(st): State<Arc<AppState>>) -> Json<Value> {
    let f = st.flows.lock().unwrap();
    let job = f.job.filter(|&id| job_running(&st, id));
    let stale = f.flows.is_some() && f.key.as_deref() != Some(st.change().key.as_str());
    Json(json!({ "flows": f.flows.as_ref().map(|x| &x.flows), "job": job, "stale": stale }))
}

/// Generate the flows afresh; a generation already running is returned instead.
async fn generate_flows(State(st): State<Arc<AppState>>) -> ApiResult {
    if let Some(job) = st.flows.lock().unwrap().job.filter(|&id| job_running(&st, id)) {
        return Ok(Json(json!({ "job": job })));
    }
    let job = new_job(&mut st.jobs.lock().unwrap());
    st.flows.lock().unwrap().job = Some(job.id);
    let job_id = job.id;
    let name = match &st.pr {
        Some((r, _)) => format!("review-master: flows {}#{}", r.slug(), r.number),
        None => format!("review-master: flows {}", st.branch),
    };
    let st2 = st.clone();
    let engine = st.engine();
    let change = st.change();
    tokio::spawn(async move {
        let prompt = flows::prompt(&subject_block(&st2), &diff_block(&change.full));
        let result = async {
            let session = engine.start_session(&name).await?;
            let progress = |line: String| job.push(line);
            let effort = st2.effort();
            let out = engine.turn::<flows::Flows>(&session, &prompt, &flows::schema(), effort.as_deref(), &job.cancel, progress).await?;
            Ok::<flows::Flows, String>(out.answer)
        }
        .await;
        match result {
            Ok(mut found) => {
                flows::verify(&st2.root, &change.full, &mut found);
                // The change moved on meanwhile: shown (marked outdated), not cached.
                let current = st2.change().key == change.key;
                let stored = StoredFlows { head: change.key.clone(), version: flows::VERSION, flows: found.clone() };
                if let (true, Ok(bytes)) = (current, serde_json::to_vec_pretty(&stored)) {
                    let _ = fs::write(&st2.flows_file, bytes);
                }
                let response = json!({ "flows": found.flows });
                {
                    let mut f = st2.flows.lock().unwrap();
                    f.flows = Some(found);
                    f.key = Some(change.key.clone());
                    f.job = None;
                }
                job.finish(Ok(response));
            }
            Err(e) => {
                st2.flows.lock().unwrap().job = None;
                job.finish(Err(e));
            }
        }
    });
    Ok(Json(json!({ "job": job_id })))
}

// ---- scratch pad ------------------------------------------------------------
// Cards the engine draws for the reviewer (Markdown with Mermaid diagrams), from chat
// answers and voice requests; `path:line` in the text and in diagram labels links to the
// code. Kept per review, like the chats.

/// Most cards a pad keeps (the oldest go), and the size of one card's Markdown.
const MAX_PAD_CARDS: usize = 100;
const MAX_PAD_MARKDOWN: usize = 100_000;

#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct PadCard {
    id: u64,
    title: String,
    markdown: String,
    /// The conversation it came from, and the question asked there.
    #[serde(default)]
    thread: Option<u64>,
    #[serde(default)]
    question: Option<String>,
    /// Seconds since the Unix epoch, of the last change.
    updated: u64,
}

#[derive(Default, serde::Serialize, serde::Deserialize)]
struct PadStore {
    next: u64,
    cards: Vec<PadCard>,
    #[serde(skip)]
    file: PathBuf,
}

impl PadStore {
    fn load(file: PathBuf) -> PadStore {
        let mut store: PadStore = fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        store.file = file;
        store
    }

    fn save(&self) {
        if let Ok(bytes) = serde_json::to_vec_pretty(self) {
            let _ = fs::write(&self.file, bytes);
        }
    }
}

/// A card the engine draws: new, or a revision of card `card`.
#[derive(Deserialize)]
struct PadEntry {
    title: String,
    markdown: String,
    #[serde(default)]
    card: Option<u64>,
}

fn pad_schema() -> Value {
    json!({
        "type": "array",
        "description": "cards for the scratch pad beside the chat (notes and diagrams); empty when nothing is drawn",
        "items": {
            "type": "object",
            "additionalProperties": false,
            "required": ["title", "markdown", "card"],
            "properties": {
                "title": { "type": "string", "minLength": 1, "description": "a short title" },
                "markdown": { "type": "string", "minLength": 1, "description": "the card: Markdown, ```mermaid blocks for diagrams, path:line citations" },
                "card": { "type": ["integer", "null"], "description": "the number of an existing card this replaces, else null" }
            }
        }
    })
}

const PAD_RULES: &str = "\nThe reviewer also has a scratch pad beside the chat, where you can draw. When a picture explains \
better than prose (a flow, a call or request sequence, a state machine, how types or modules relate, before/after), or \
when the reviewer asks you to draw, visualize, sketch or put something on the pad, add a card to `pad`: a short \
`title` and `markdown` (Markdown; ```mermaid blocks for diagrams: flowchart, sequenceDiagram, classDiagram, \
stateDiagram-v2; quote node labels that contain punctuation, e.g. A[\"parse() src/a.rs:12\"]). Write `path:line` \
citations in the text and in node labels: the reviewer clicks them to open the code. To revise a card, give its \
number in `card` (same title or a new one); else `card` is null. Keep `answer` short when the pad carries the \
explanation. Otherwise leave `pad` empty.\n";

/// The pad's cards, for a prompt: so the engine can revise them.
fn pad_context(st: &AppState) -> String {
    let pad = st.pad.lock().unwrap();
    if pad.cards.is_empty() {
        return String::new();
    }
    let list: Vec<String> = pad.cards.iter().map(|c| format!("#{} \"{}\"", c.id, c.title)).collect();
    format!("\nScratch pad cards so far: {}.\n", list.join(", "))
}

fn now_secs() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

/// Put the engine's cards on the pad (`thread` and `question`: where they came from) and
/// tell open pages; each comes back with a `note` saying what was drawn, or an `error`.
fn apply_pad(st: &AppState, entries: &[PadEntry], thread: Option<u64>, question: &str) -> Vec<Value> {
    if entries.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut drawn = Vec::new();
    {
        let mut pad = st.pad.lock().unwrap();
        for e in entries {
            let title: String = e.title.trim().chars().take(200).collect();
            if title.is_empty() || e.markdown.trim().is_empty() {
                out.push(json!({ "type": "pad", "error": "a pad card needs a title and Markdown" }));
                continue;
            }
            if e.markdown.len() > MAX_PAD_MARKDOWN {
                out.push(json!({ "type": "pad", "error": format!("the card \"{title}\" is longer than {MAX_PAD_MARKDOWN} bytes") }));
                continue;
            }
            let question = Some(question.trim().chars().take(500).collect::<String>()).filter(|q| !q.is_empty());
            let (id, verb) = match e.card.and_then(|id| pad.cards.iter_mut().find(|c| c.id == id)) {
                Some(c) => {
                    c.title.clone_from(&title);
                    c.markdown.clone_from(&e.markdown);
                    c.thread = thread.or(c.thread);
                    c.question = question.or(c.question.take());
                    c.updated = now_secs();
                    (c.id, "Updated")
                }
                None => {
                    pad.next += 1;
                    let id = pad.next;
                    pad.cards.push(PadCard { id, title: title.clone(), markdown: e.markdown.clone(), thread, question, updated: now_secs() });
                    if pad.cards.len() > MAX_PAD_CARDS {
                        pad.cards.remove(0);
                    }
                    (id, "Drew")
                }
            };
            drawn.push(id);
            out.push(json!({ "type": "pad", "card": id, "note": format!("{verb} \u{201c}{title}\u{201d} on the scratch pad (#{id})") }));
        }
        pad.save();
    }
    if !drawn.is_empty() {
        let _ = st.events.send(json!({ "type": "pad", "cards": drawn }));
    }
    out
}

async fn pad_cards(State(st): State<Arc<AppState>>) -> Json<Value> {
    Json(json!(st.pad.lock().unwrap().cards))
}

async fn delete_pad_card(State(st): State<Arc<AppState>>, UrlPath(id): UrlPath<u64>) -> ApiResult {
    {
        let mut pad = st.pad.lock().unwrap();
        let before = pad.cards.len();
        pad.cards.retain(|c| c.id != id);
        if pad.cards.len() == before {
            return Err(fail(StatusCode::NOT_FOUND, format!("no pad card {id}")));
        }
        pad.save();
    }
    let _ = st.events.send(json!({ "type": "pad", "cards": [] }));
    Ok(Json(json!({})))
}

// ---- imported findings ------------------------------------------------------

/// Every finding, with why it could not become an inline comment (`anchor_problem`),
/// plus the imported documents in import order.
fn findings_json(st: &AppState) -> Value {
    let store = st.findings.lock().unwrap();
    let scope = st.scope.lock().unwrap();
    let items: Vec<Value> = store
        .items
        .iter()
        .map(|f| {
            let side = if f.side == "LEFT" { Side::Left } else { Side::Right };
            let mut v = json!(f);
            v["anchor_problem"] = json!(scope.anchors.check(&f.path, side, f.start, f.line).err());
            v
        })
        .collect();
    let mut sources: Vec<&str> = Vec::new();
    for f in &store.items {
        if !sources.contains(&f.source.as_str()) {
            sources.push(&f.source);
        }
    }
    json!({ "findings": items, "sources": sources })
}

async fn list_findings(State(st): State<Arc<AppState>>) -> Json<Value> {
    Json(findings_json(&st))
}

#[derive(Deserialize)]
struct ImportRequest {
    /// File name of the document; an import of the same name replaces the earlier one.
    #[serde(default)]
    name: String,
    text: String,
}

async fn import_findings(State(st): State<Arc<AppState>>, Json(req): Json<ImportRequest>) -> ApiResult {
    if req.text.trim().is_empty() {
        return Err(fail(StatusCode::BAD_REQUEST, "the document is empty"));
    }
    let base = req.name.rsplit(['/', '\\']).next().unwrap_or("").trim();
    let name: String = if base.is_empty() { "pasted.md".to_owned() } else { base.chars().take(120).collect() };
    let imported = st.import_findings(&name, &req.text);
    let mut out = findings_json(&st);
    out["imported"] = json!({ "source": name, "added": imported.added, "skipped": imported.skipped });
    Ok(Json(out))
}

#[derive(Deserialize)]
struct FindingStatusRequest {
    status: String,
}

/// Dismiss a finding, mark it as turned into a draft, or reopen it.
async fn set_finding_status(State(st): State<Arc<AppState>>, UrlPath(id): UrlPath<u64>, Json(req): Json<FindingStatusRequest>) -> ApiResult {
    {
        let mut store = st.findings.lock().unwrap();
        store.set_status(id, &req.status).map_err(|e| fail(StatusCode::BAD_REQUEST, e))?;
        store.save();
    }
    Ok(Json(findings_json(&st)))
}

#[derive(Deserialize)]
struct SourceQuery {
    #[serde(default)]
    source: Option<String>,
}

/// Forget one imported document's findings, or all of them.
async fn remove_findings(State(st): State<Arc<AppState>>, Query(q): Query<SourceQuery>) -> Json<Value> {
    {
        let mut store = st.findings.lock().unwrap();
        store.remove(q.source.as_deref());
        store.save();
    }
    Json(findings_json(&st))
}

// ---- test folds -------------------------------------------------------------

/// Whether any of `lines[from..=to]` is a `#[cfg(…test…)]` gate (not `not(test)`).
fn is_test_gated(lines: &[&str], from: usize, to: usize) -> bool {
    let to = to.min(lines.len().saturating_sub(1));
    lines.get(from..=to).into_iter().flatten().any(|l| {
        let t = l.trim_start();
        t.starts_with("#[cfg(") && t.contains("test") && !t.contains("not(test")
    })
}

/// Walk LSP document symbols; an item whose leading attribute lines carry
/// `#[cfg(test)]` folds whole (children skipped). Lines are 0-based in LSP.
fn gated_ranges(symbols: &[Value], lines: &[&str], out: &mut Vec<(u64, u64)>) {
    for s in symbols {
        let (Some(start), Some(end)) = (s["range"]["start"]["line"].as_u64(), s["range"]["end"]["line"].as_u64()) else { continue };
        // Attributes sit between the item's range start and its name.
        let name_line = s["selectionRange"]["start"]["line"].as_u64().unwrap_or(start);
        if is_test_gated(lines, start as usize, name_line as usize) {
            out.push((start + 1, end + 1));
            continue;
        }
        if let Some(children) = s["children"].as_array() {
            gated_ranges(children, lines, out);
        }
    }
}

/// Text fallback when no language server answers: match the attribute, then
/// brace-count (string/comment aware, good enough for folding) to the close.
fn rust_test_folds_text(text: &str) -> Vec<(u64, u64)> {
    let lines: Vec<&str> = text.lines().collect();
    let mut folds = Vec::new();
    let mut i = 0usize;
    while i < lines.len() {
        let t = lines[i].trim_start();
        if t.starts_with("#[cfg(") && t.contains("test") && !t.contains("not(test") {
            let start = i as u64 + 1;
            let mut depth = 0i64;
            let mut opened = false;
            let mut in_block_comment = false;
            let mut j = i;
            'scan: while j < lines.len() {
                let bytes = lines[j].as_bytes();
                let (mut in_str, mut in_char) = (false, false);
                let mut k = 0usize;
                while k < bytes.len() {
                    let c = bytes[k];
                    if in_block_comment {
                        if c == b'*' && bytes.get(k + 1) == Some(&b'/') {
                            in_block_comment = false;
                            k += 1;
                        }
                    } else if in_str {
                        if c == b'\\' {
                            k += 1;
                        } else if c == b'"' {
                            in_str = false;
                        }
                    } else if in_char {
                        if c == b'\\' {
                            k += 1;
                        } else if c == b'\'' {
                            in_char = false;
                        }
                    } else {
                        match c {
                            b'/' if bytes.get(k + 1) == Some(&b'/') => break,
                            b'/' if bytes.get(k + 1) == Some(&b'*') => {
                                in_block_comment = true;
                                k += 1;
                            }
                            b'"' => in_str = true,
                            b'\'' if bytes.get(k + 1) == Some(&b'\\') || bytes.get(k + 2) == Some(&b'\'') => in_char = true,
                            b'{' => {
                                depth += 1;
                                opened = true;
                            }
                            b'}' => {
                                depth -= 1;
                                if opened && depth == 0 {
                                    folds.push((start, j as u64 + 1));
                                    i = j;
                                    break 'scan;
                                }
                            }
                            b';' if !opened && depth == 0 => break 'scan,
                            _ => {}
                        }
                    }
                    k += 1;
                }
                j += 1;
            }
        }
        i += 1;
    }
    folds
}

/// `#[cfg(test)]` fold ranges for a Rust file: language-server boundaries when
/// available, text scanning otherwise.
async fn folds(State(st): State<Arc<AppState>>, Query(q): Query<PathQuery>) -> ApiResult {
    if lang(&q.path) != "rs" {
        return Ok(Json(json!({ "test_folds": [], "source": "text" })));
    }
    let (full, shown) = verify::resolve(&st.root, &q.path).map_err(|e| fail(StatusCode::NOT_FOUND, e))?;
    let meta = fs::metadata(&full).map_err(|e| fail(StatusCode::NOT_FOUND, e.to_string()))?;
    if !meta.is_file() || meta.len() > MAX_SOURCE_BYTES {
        return Ok(Json(json!({ "test_folds": [], "source": "text" })));
    }
    let bytes = fs::read(&full).map_err(|e| fail(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let text = String::from_utf8_lossy(&bytes).into_owned();
    let mut ranges = Vec::new();
    let mut source = "lsp";
    match st.lsp.document_symbols(&full, &shown).await {
        Ok(symbols) => {
            let lines: Vec<&str> = text.lines().collect();
            gated_ranges(&symbols, &lines, &mut ranges);
        }
        Err(_) => {
            source = "text";
            ranges = rust_test_folds_text(&text);
        }
    }
    ranges.sort_unstable();
    let test_folds: Vec<Value> = ranges.iter().map(|(s, e)| json!([s, e])).collect();
    Ok(Json(json!({ "test_folds": test_folds, "source": source })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assert_strict(schema: &Value, at: &str) {
        if let Some(props) = schema["properties"].as_object() {
            let mut keys: Vec<&str> = props.keys().map(String::as_str).collect();
            let mut required: Vec<&str> = schema["required"].as_array().map(|r| r.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
            keys.sort_unstable();
            required.sort_unstable();
            assert_eq!(required, keys, "{at}: strict structured output requires every property");
            assert_eq!(schema["additionalProperties"], json!(false), "{at}: strict structured output forbids extra properties");
            for (k, v) in props {
                assert_strict(v, &format!("{at}.{k}"));
            }
        }
        if schema.get("items").is_some() {
            assert_strict(&schema["items"], &format!("{at}[]"));
        }
    }

    /// Codex sends answer schemas as strict structured outputs (OpenAI rejects others).
    #[test]
    fn answer_schemas_are_strict_structured_outputs() {
        assert_strict(&chat_schema(), "chat");
        assert_strict(&voice_schema(), "voice");
        assert_strict(&summary_schema(), "summary");
        assert_strict(&crate::flows::schema(), "flows");
    }

    #[test]
    fn an_edit_reports_the_lines_it_added_or_newly_deleted() {
        let diff = |body: &str| Model::parse(&format!("diff --git a/f.rs b/f.rs\n--- a/f.rs\n+++ b/f.rs\n{body}"));
        let before = diff("@@ -1,4 +1,4 @@\n a\n-b\n+B\n c\n d\n");
        // The edit keeps B, adds a second B (same text, new line) and E, and deletes d.
        let after = diff("@@ -1,4 +1,5 @@\n a\n-b\n+B\n+B\n c\n-d\n+E\n");
        assert_eq!(edited_lines(before.file("f.rs"), after.file("f.rs").unwrap()), vec![("RIGHT", 3), ("LEFT", 4), ("RIGHT", 5)]);
        // Taking a change back reports nothing; a file new to the diff reports all its changes.
        let reverted = diff("@@ -1,4 +1,4 @@\n a\n b\n c\n d\n");
        assert!(edited_lines(before.file("f.rs"), reverted.file("f.rs").unwrap()).is_empty());
        assert_eq!(edited_lines(None, before.file("f.rs").unwrap()), vec![("LEFT", 2), ("RIGHT", 2)]);
    }

    #[test]
    fn only_loopback_host_names_reach_the_api() {
        for ok in ["localhost:7979", "127.0.0.1:17981", "[::1]:7979", "LOCALHOST", "review.localhost:80", "127.0.0.1"] {
            assert!(is_local_host(ok), "{ok}");
        }
        // DNS rebinding: an attacker's name resolving to 127.0.0.1 keeps its own Host.
        for bad in ["evil.example:7979", "localhost.evil.example", "127.0.0.1.nip.io:7979", "", "localhost:abc"] {
            assert!(!is_local_host(bad), "{bad}");
        }
    }
}
