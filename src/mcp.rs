//! Claude Code integration. `review-master --mcp` is an MCP server that Claude Code
//! starts for a session (stdio). The session opens a review with the `open_review`
//! tool; from then on that same session is review-master's engine: chat questions,
//! summaries and flows are requests it answers with the `reply` tool. When the
//! reviewer asks for a change, the session edits the worktree itself, under its own
//! permissions; review-master shows the edit live.
//!
//! Requests reach the session two ways. `wait_for_requests` blocks until there is one
//! (Claude Code lets a tool call run for hours), so a session that loops on it serves
//! the review with nothing else needed. Where channels are allowed (a Claude Code
//! research preview, `claude --dangerously-load-development-channels
//! server:review-master`; organizations can switch them off), each request is also
//! pushed as a channel event (`notifications/claude/channel`), which reaches a session
//! that is not waiting, and its permission prompts are relayed to the review page.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{broadcast, mpsc, oneshot, Notify};

/// Name Claude Code knows the server by (`claude mcp add review-master …`).
pub const SERVER_NAME: &str = "review-master";
/// How long a request may wait for its first sign of life before the reviewer is told why.
const PICKUP_HINT_AFTER: Duration = Duration::from_secs(45);

const INSTRUCTIONS: &str = "\
review-master is the user's code-review UI in the browser. Open a review with `open_review` \
(by default the local changes of the current repository; or a pull/merge request). Then serve it: \
call `wait_for_requests`, which returns the reviewer's next questions and requests; answer each with \
the `reply` tool, passing its request_id: `answer` (Markdown) for kind=chat, plus `comments` when the \
reviewer asks you to draft review comments; `result` (a JSON object matching the schema the request gives) \
for other kinds. Then call `wait_for_requests` again, until it says the review closed (with what the \
reviewer submitted, or that nothing was) or the user interrupts. Requests may also arrive as <channel \
source=\"review-master\" request_id=\"…\"> messages; answer each request_id once. If the reviewer \
asks you to change code, make the change in the repository (review-master shows edits live), then \
reply with what you changed. For long work, `progress` shows a line in the review UI.";

/// How long one `wait_for_requests` call waits by default, and at most.
const WAIT_DEFAULT: Duration = Duration::from_secs(3600);
const WAIT_MAX: Duration = Duration::from_secs(6 * 3600);

/// The answer a session request is waiting for.
struct Pending {
    kind: String,
    content: String,
    /// JSON schema the answer must match (checked before it is accepted).
    schema: Value,
    answer: Option<oneshot::Sender<Value>>,
    progress: mpsc::UnboundedSender<String>,
    /// Handed out by `wait_for_requests` already.
    delivered: bool,
}

/// The connection to the Claude Code session: requests out, answers and permission
/// prompts in.
pub struct Link {
    out: mpsc::UnboundedSender<Value>,
    pending: Mutex<HashMap<String, Pending>>,
    next: AtomicU64,
    /// Permission prompts Claude Code relayed and nobody answered here yet.
    permissions: Mutex<Vec<Value>>,
    /// The open review's page events, for permission prompts.
    events: Mutex<Option<broadcast::Sender<Value>>>,
    timeout: Duration,
    /// Wakes `wait_for_requests`: a request came in, or the review closed.
    arrived: Notify,
    /// Which review is open: its number, 0 when none.
    review: AtomicU64,
    reviews: AtomicU64,
    /// How the last review ended (what was submitted), once it closed.
    last_close: Mutex<Option<String>>,
}

impl std::fmt::Debug for Link {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Link").finish_non_exhaustive()
    }
}

fn notification(method: &str, params: Value) -> Value {
    json!({ "jsonrpc": "2.0", "method": method, "params": params })
}

impl Link {
    pub fn new(out: mpsc::UnboundedSender<Value>, timeout: Duration) -> Link {
        Link {
            out,
            pending: Mutex::default(),
            next: AtomicU64::new(1),
            permissions: Mutex::default(),
            events: Mutex::new(None),
            timeout,
            arrived: Notify::new(),
            review: AtomicU64::new(0),
            reviews: AtomicU64::new(0),
            last_close: Mutex::new(None),
        }
    }

    /// A review opened: its number, for [`Link::closed`].
    fn opened(&self) -> u64 {
        let n = self.reviews.fetch_add(1, Ordering::Relaxed) + 1;
        *self.last_close.lock().unwrap() = None;
        self.review.store(n, Ordering::Relaxed);
        self.arrived.notify_waiters();
        n
    }

    /// Review `n` stopped serving, as `outcome` says (a newer one may have replaced it
    /// already: then nothing changes).
    fn closed(&self, n: u64, outcome: String) {
        let mut last = self.last_close.lock().unwrap();
        if self.review.compare_exchange(n, 0, Ordering::Relaxed, Ordering::Relaxed).is_ok() {
            *last = Some(outcome);
            self.arrived.notify_waiters();
        }
    }

    /// Page events of the review now open (permission prompts go there).
    pub fn attach(&self, events: broadcast::Sender<Value>) {
        *self.events.lock().unwrap() = Some(events);
        for p in self.permissions.lock().unwrap().iter() {
            self.page_event(json!({ "type": "permission", "prompt": p }));
        }
    }

    fn page_event(&self, event: Value) {
        if let Some(events) = self.events.lock().unwrap().as_ref() {
            let _ = events.send(event);
        }
    }

    fn push(&self, content: String, meta: Value) {
        let _ = self.out.send(notification("notifications/claude/channel", json!({ "content": content, "meta": meta })));
    }

    /// One request to the session, answered through `reply`; the answer matches `schema`.
    pub async fn turn(&self, kind: &str, thread: &str, prompt: &str, schema: &Value, cancel: &Notify, mut progress: impl FnMut(String)) -> Result<Value, String> {
        let id = format!("r{}", self.next.fetch_add(1, Ordering::Relaxed));
        let how = if kind == "chat" {
            "Answer with the `reply` tool: this request_id and `answer` (Markdown); draft review comments the reviewer \
asked for go in `comments` (each: path, line, start or null, side RIGHT/LEFT, severity, body); steps in the \
reviewer's page in `actions` (open: show path at line, highlighted; next_file; previous_file; viewed); scratch pad \
cards in `pad` (each: title, markdown with ```mermaid diagrams and path:line citations, card: an existing card's \
number to replace, or null)."
                .to_owned()
        } else {
            format!("Answer with the `reply` tool: this request_id and `result`, a JSON object matching this schema:\n{schema}")
        };
        let content = format!("review-master request {id} ({kind}, {thread}):\n\n{prompt}\n\n{how}");
        let (answer, mut answered) = oneshot::channel();
        let (progress_tx, mut progress_rx) = mpsc::unbounded_channel();
        self.pending.lock().unwrap().insert(
            id.clone(),
            Pending { kind: kind.to_owned(), content: content.clone(), schema: schema.clone(), answer: Some(answer), progress: progress_tx, delivered: false },
        );
        self.arrived.notify_waiters();
        self.push(content, json!({ "request_id": id, "kind": kind }));
        progress("Sent to the Claude Code session".to_owned());
        let hint = tokio::time::sleep(PICKUP_HINT_AFTER);
        let limit = tokio::time::sleep(self.timeout);
        tokio::pin!(hint, limit);
        let mut heard = false;
        let result = loop {
            tokio::select! {
                // Progress first: a line sent just before the reply must still show.
                biased;
                Some(line) = progress_rx.recv() => {
                    heard = true;
                    progress(line);
                }
                got = &mut answered => break got.map_err(|_| "the Claude Code session went away".to_owned()),
                _ = &mut hint, if !heard => {
                    heard = true;
                    progress("No word from Claude Code yet. It may be busy with something else, or it is not serving the review: \
                        ask it to keep answering review-master (it calls `wait_for_requests`).".to_owned());
                }
                _ = cancel.notified() => break Err("cancelled".to_owned()),
                _ = &mut limit => break Err(format!("no answer from Claude Code within {} minutes", self.timeout.as_secs() / 60)),
            }
        };
        if self.pending.lock().unwrap().remove(&id).is_some() && result.is_err() {
            self.push(format!("review-master request {id} was withdrawn; do not answer it."), json!({ "request_id": id, "kind": "withdrawn" }));
        }
        result
    }

    /// The `reply` tool: accept an answer that matches its request's schema.
    fn reply(&self, args: &Value) -> Result<String, String> {
        let id = args["request_id"].as_str().ok_or("`request_id` is required")?;
        let mut pending = self.pending.lock().unwrap();
        let p = pending.get_mut(id).ok_or_else(|| format!("no open request `{id}` (answered, withdrawn, or never sent)"))?;
        let value = if p.kind == "chat" {
            match (&args["answer"], &args["result"]) {
                (Value::String(text), _) if !text.trim().is_empty() => {
                    let list = |name: &str| args.get(name).filter(|c| !c.is_null()).cloned().unwrap_or_else(|| json!([]));
                    json!({ "answer": text, "comments": list("comments"), "actions": list("actions"), "pad": list("pad") })
                }
                (_, Value::Object(o)) => {
                    let mut o = o.clone();
                    o.entry("comments").or_insert_with(|| json!([]));
                    o.entry("actions").or_insert_with(|| json!([]));
                    o.entry("pad").or_insert_with(|| json!([]));
                    Value::Object(o)
                }
                _ => return Err("kind=chat needs `answer`: the reply in Markdown".into()),
            }
        } else {
            match (&args["result"], &args["answer"]) {
                (Value::Object(o), _) => Value::Object(o.clone()),
                (_, Value::String(text)) => serde_json::from_str(text).map_err(|_| "`result` must be a JSON object matching the request's schema".to_owned())?,
                _ => return Err("`result` is required: a JSON object matching the request's schema".into()),
            }
        };
        let validator = jsonschema::validator_for(&p.schema).map_err(|e| format!("bad schema: {e}"))?;
        let problems: Vec<String> = validator.iter_errors(&value).take(5).map(|e| format!("{} at {}", e, e.instance_path())).collect();
        if !problems.is_empty() {
            return Err(format!("the answer does not match the schema: {}; send it again", problems.join("; ")));
        }
        if let Some(answer) = p.answer.take() {
            let _ = answer.send(value);
        }
        pending.remove(id);
        Ok(format!("Delivered to review-master ({id})."))
    }

    fn progress(&self, args: &Value) -> Result<String, String> {
        let id = args["request_id"].as_str().ok_or("`request_id` is required")?;
        let text = args["text"].as_str().map(str::trim).filter(|t| !t.is_empty()).ok_or("`text` is required")?;
        let pending = self.pending.lock().unwrap();
        let p = pending.get(id).ok_or_else(|| format!("no open request `{id}`"))?;
        let _ = p.progress.send(text.to_owned());
        Ok("Shown.".into())
    }

    /// The `wait_for_requests` tool: requests not handed out yet, waiting up to
    /// `timeout_seconds` for the first; says so when the review closed.
    async fn wait_for_requests(&self, args: &Value) -> Result<String, String> {
        let wait = args["timeout_seconds"].as_u64().map_or(WAIT_DEFAULT, Duration::from_secs).min(WAIT_MAX);
        let deadline = tokio::time::Instant::now() + wait;
        loop {
            // Registered before looking, so a request arriving in between still wakes us.
            let woken = self.arrived.notified();
            tokio::pin!(woken);
            woken.as_mut().enable();
            if let Some(requests) = self.take_undelivered() {
                return Ok(requests);
            }
            if self.review.load(Ordering::Relaxed) == 0 {
                return Ok(match self.last_close.lock().unwrap().clone() {
                    Some(outcome) => format!("{outcome} Stop waiting: the review is over."),
                    None => "No review is open: none was opened yet (call `open_review`). Stop waiting.".into(),
                });
            }
            if tokio::time::timeout_at(deadline, woken).await.is_err() {
                return Ok("Nothing yet. Call `wait_for_requests` again to keep serving the review.".into());
            }
        }
    }

    /// Requests no `wait_for_requests` call has handed out, oldest first, now marked.
    fn take_undelivered(&self) -> Option<String> {
        let mut pending = self.pending.lock().unwrap();
        let mut fresh: Vec<(&String, &mut Pending)> = pending.iter_mut().filter(|(_, p)| !p.delivered).collect();
        if fresh.is_empty() {
            return None;
        }
        fresh.sort_by_key(|(id, _)| id[1..].parse::<u64>().unwrap_or(u64::MAX));
        let text = fresh
            .into_iter()
            .map(|(id, p)| {
                p.delivered = true;
                format!("<request request_id=\"{id}\" kind=\"{}\">\n{}\n</request>", p.kind, p.content)
            })
            .collect::<Vec<_>>()
            .join("\n\n");
        Some(format!("{text}\n\nAnswer each with `reply`, then call `wait_for_requests` again."))
    }

    /// A permission prompt Claude Code relayed: shown on the review page.
    fn permission_request(&self, params: &Value) {
        let Some(id) = params["request_id"].as_str() else { return };
        let prompt = json!({
            "request_id": id,
            "tool_name": params["tool_name"].as_str().unwrap_or(""),
            "description": params["description"].as_str().unwrap_or(""),
            "input_preview": params["input_preview"].as_str().unwrap_or(""),
        });
        self.permissions.lock().unwrap().push(prompt.clone());
        self.page_event(json!({ "type": "permission", "prompt": prompt }));
    }

    /// Prompts still open.
    pub fn permissions(&self) -> Vec<Value> {
        self.permissions.lock().unwrap().clone()
    }

    /// The reviewer's answer to a permission prompt (the terminal may have answered first;
    /// Claude Code then ignores this one).
    pub fn verdict(&self, request_id: &str, allow: bool) -> Result<(), String> {
        let mut open = self.permissions.lock().unwrap();
        let before = open.len();
        open.retain(|p| p["request_id"] != request_id);
        if open.len() == before {
            return Err(format!("no open permission prompt `{request_id}`"));
        }
        drop(open);
        let behavior = if allow { "allow" } else { "deny" };
        let _ = self.out.send(notification("notifications/claude/channel/permission", json!({ "request_id": request_id, "behavior": behavior })));
        self.page_event(json!({ "type": "permission-done", "request_id": request_id }));
        Ok(())
    }
}

fn tools() -> Value {
    json!([
        {
            "name": "open_review",
            "description": "Open review-master, the user's code-review UI, in the browser. Default: the local changes of the current repository (commits not on the default branch, edits, untracked files). Returns the URL. The reviewer's questions then arrive as review-master channel messages.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": { "type": "string", "description": "A pull/merge request (URL, owner/repo#N, project!N, or N) or a checkout path; omit for the current repository" },
                    "repo": { "type": "string", "description": "The repository checkout a pull/merge request target resolves against, and whose local changes are reviewed without a target (default: this session's working directory)" },
                    "local": { "type": "boolean", "description": "Review the local changes even when the branch has an open request" },
                    "base": { "type": "string", "description": "Base of a local review: a branch, tag or commit; HEAD = only uncommitted changes" },
                    "findings": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "LLM reviews to show on the code: paths (absolute, or relative to `repo`) of Markdown files whose findings cite path:line, e.g. `### [major] title (src/a.rs:12)`"
                    }
                }
            }
        },
        {
            "name": "reply",
            "description": "Answer a review-master request (from a <channel source=\"review-master\" request_id=…> message).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "request_id": { "type": "string" },
                    "answer": { "type": "string", "description": "kind=chat: the reply, Markdown; cite path:line" },
                    "comments": {
                        "type": "array",
                        "description": "kind=chat: draft review comments the reviewer asked for; they become drafts in review-master",
                        "items": {
                            "type": "object",
                            "properties": {
                                "path": { "type": "string" },
                                "line": { "type": "integer", "description": "the last commented line" },
                                "start": { "type": ["integer", "null"], "description": "first line of a range, else null" },
                                "side": { "type": "string", "enum": ["RIGHT", "LEFT"], "description": "RIGHT: new or unchanged lines; LEFT: deleted ones" },
                                "severity": { "type": "string", "enum": ["blocker", "major", "minor", "nit"] },
                                "body": { "type": "string" }
                            },
                            "required": ["path", "line", "start", "side", "severity", "body"]
                        }
                    },
                    "actions": {
                        "type": "array",
                        "description": "kind=chat: steps in the reviewer's page, in order: open (show `path` at `line`, `start` for a range, highlighted), next_file, previous_file, viewed (`path`, null: the file on screen)",
                        "items": {
                            "type": "object",
                            "properties": {
                                "type": { "type": "string", "enum": ["open", "next_file", "previous_file", "viewed"] },
                                "path": { "type": ["string", "null"] },
                                "line": { "type": ["integer", "null"] },
                                "start": { "type": ["integer", "null"] },
                                "side": { "type": ["string", "null"], "enum": ["RIGHT", "LEFT", null] }
                            },
                            "required": ["type", "path", "line", "start", "side"]
                        }
                    },
                    "pad": {
                        "type": "array",
                        "description": "kind=chat: cards for the reviewer's scratch pad (notes and diagrams): Markdown with ```mermaid blocks; path:line citations, in text and node labels, link to the code",
                        "items": {
                            "type": "object",
                            "properties": {
                                "title": { "type": "string" },
                                "markdown": { "type": "string" },
                                "card": { "type": ["integer", "null"], "description": "an existing card's number to replace, else null" }
                            },
                            "required": ["title", "markdown", "card"]
                        }
                    },
                    "result": { "type": "object", "description": "Other kinds: the JSON object the request's schema asks for" }
                },
                "required": ["request_id"]
            }
        },
        {
            "name": "progress",
            "description": "Show a progress line for a review-master request in the review UI (for long work).",
            "inputSchema": {
                "type": "object",
                "properties": { "request_id": { "type": "string" }, "text": { "type": "string" } },
                "required": ["request_id", "text"]
            }
        },
        {
            "name": "wait_for_requests",
            "description": "Serve an open review-master: waits until the reviewer asks something in the review UI and returns the requests (each with request_id, kind and what to answer). Answer each with `reply`, then call this again. Returns early when the review closes.",
            "inputSchema": {
                "type": "object",
                "properties": { "timeout_seconds": { "type": "integer", "description": "How long to wait (default 3600, at most 21600)" } }
            }
        },
        {
            "name": "close_review",
            "description": "Stop the review UI.",
            "inputSchema": { "type": "object", "properties": {} }
        }
    ])
}

fn tool_result(r: Result<String, String>) -> Value {
    match r {
        Ok(text) => json!({ "content": [{ "type": "text", "text": text }] }),
        Err(text) => json!({ "content": [{ "type": "text", "text": text }], "isError": true }),
    }
}

/// Answers for the protocol's own requests; `None` for tool calls and unknown methods.
fn protocol_answer(method: &str, params: &Value) -> Option<Value> {
    match method {
        "initialize" => Some(json!({
            "protocolVersion": params["protocolVersion"].as_str().unwrap_or("2025-06-18"),
            "capabilities": {
                "tools": {},
                "experimental": { "claude/channel": {}, "claude/channel/permission": {} },
            },
            "serverInfo": { "name": SERVER_NAME, "version": env!("CARGO_PKG_VERSION") },
            "instructions": INSTRUCTIONS,
        })),
        "ping" => Some(json!({})),
        "tools/list" => Some(json!({ "tools": tools() })),
        _ => None,
    }
}

/// The review being served, if any.
type Open = Mutex<Option<Arc<crate::server::AppState>>>;

/// Keep stdout for the protocol: everything else review-master prints goes to stderr.
#[cfg(unix)]
fn protocol_stdout() -> std::io::Result<tokio::fs::File> {
    use std::os::fd::FromRawFd;
    // SAFETY: duplicating and redirecting the process's own standard descriptors.
    unsafe {
        let proto = libc::dup(1);
        if proto < 0 || libc::dup2(2, 1) < 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(tokio::fs::File::from_raw_fd(proto))
    }
}

/// Serve MCP on stdio until Claude Code goes away.
pub async fn serve(args: crate::Args) -> Result<(), String> {
    let mut stdout = protocol_stdout().map_err(|e| format!("stdout: {e}"))?;
    let (out, mut outgoing) = mpsc::unbounded_channel::<Value>();
    tokio::spawn(async move {
        while let Some(message) = outgoing.recv().await {
            let mut line = message.to_string();
            line.push('\n');
            if stdout.write_all(line.as_bytes()).await.is_err() || stdout.flush().await.is_err() {
                break;
            }
        }
    });
    let link = Arc::new(Link::new(out.clone(), Duration::from_secs(args.timeout_mins.max(1) * 60)));
    let open: Arc<Open> = Arc::default();
    let args = Arc::new(args);
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let Ok(message) = serde_json::from_str::<Value>(&line) else { continue };
        let method = message["method"].as_str().unwrap_or("").to_owned();
        let params = message["params"].clone();
        let Some(id) = message.get("id").cloned() else {
            if method == "notifications/claude/channel/permission_request" {
                link.permission_request(&params);
            }
            continue;
        };
        if method.is_empty() {
            continue; // a response; review-master sends no requests
        }
        if let Some(result) = protocol_answer(&method, &params) {
            let _ = out.send(json!({ "jsonrpc": "2.0", "id": id, "result": result }));
            continue;
        }
        if method != "tools/call" {
            let _ = out.send(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": format!("unknown method {method}") } }));
            continue;
        }
        let (link, open, args, out) = (link.clone(), open.clone(), args.clone(), out.clone());
        tokio::spawn(async move {
            let tool = params["name"].as_str().unwrap_or("");
            let input = &params["arguments"];
            let result = match tool {
                "open_review" => open_review(&args, input, &link, &open).await,
                "reply" => link.reply(input),
                "progress" => link.progress(input),
                "wait_for_requests" => link.wait_for_requests(input).await,
                "close_review" => Ok(match open.lock().unwrap().take() {
                    Some(state) => {
                        state.stop("Claude Code (close_review)");
                        format!("review-master stopped. {}", state.outcome())
                    }
                    None => "No review is open.".to_owned(),
                }),
                other => Err(format!("unknown tool {other}")),
            };
            let _ = out.send(json!({ "jsonrpc": "2.0", "id": id, "result": tool_result(result) }));
        });
    }
    if let Some(state) = open.lock().unwrap().take() {
        state.stop("Claude Code (the session ended)");
    }
    Ok(())
}

async fn open_review(args: &crate::Args, input: &Value, link: &Arc<Link>, open: &Open) -> Result<String, String> {
    let mut args = args.clone();
    if let Some(repo) = input["repo"].as_str().map(str::trim).filter(|r| !r.is_empty()) {
        args.repo = std::path::PathBuf::from(repo);
    }
    if let Some(target) = input["target"].as_str().map(str::trim).filter(|t| !t.is_empty()) {
        args.target = Some(target.to_owned());
    }
    args.local = args.local || input["local"].as_bool().unwrap_or(false);
    if let Some(base) = input["base"].as_str().map(str::trim).filter(|b| !b.is_empty()) {
        args.base = Some(base.to_owned());
    }
    if let Some(paths) = input["findings"].as_array() {
        for p in paths.iter().filter_map(Value::as_str).map(str::trim).filter(|p| !p.is_empty()) {
            args.findings.push(args.repo.join(p)); // an absolute path stays as it is
        }
    }
    // One review at a time: a new one replaces the old.
    if let Some(old) = open.lock().unwrap().take() {
        old.stop("a newer open_review");
    }
    let prepared = crate::prepare(&args, Some(link.clone())).await?;
    link.attach(prepared.state.events.clone());
    let url = prepared.url.clone();
    let files = prepared.state.file_count();
    let state = prepared.state.clone();
    *open.lock().unwrap() = Some(state.clone());
    if !args.no_open {
        crate::open_browser(&url);
    }
    let review = link.opened();
    let serving = link.clone();
    tokio::spawn(async move {
        let _ = prepared.serve().await;
        serving.closed(review, state.outcome());
    });
    Ok(format!(
        "review-master is open at {url} ({files} changed files). Now serve it: call `wait_for_requests`, answer each \
request it returns with the `reply` tool, then call `wait_for_requests` again, until it says the review closed. \
When the reviewer asks for a code change, edit the files; the review shows the edits live."
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn wait_for_requests_tells_a_closed_review_from_one_never_opened() {
        let (out, _sent) = mpsc::unbounded_channel();
        let link = Link::new(out, Duration::from_secs(60));
        let none = link.wait_for_requests(&json!({ "timeout_seconds": 0 })).await.unwrap();
        assert_eq!(none, "No review is open: none was opened yet (call `open_review`). Stop waiting.");
        // A review replaced by a newer one closing says nothing about the newer one.
        let old = link.opened();
        let new = link.opened();
        link.closed(old, "Review closed by a newer open_review: exited without submitting.".into());
        let open = link.wait_for_requests(&json!({ "timeout_seconds": 0 })).await.unwrap();
        assert!(open.starts_with("Nothing yet"), "{open}");
        link.closed(new, "Review closed by the reviewer (Exit): submitted (approve, 2 comments) at https://x/pull/1.".into());
        let closed = link.wait_for_requests(&json!({})).await.unwrap();
        assert_eq!(closed, "Review closed by the reviewer (Exit): submitted (approve, 2 comments) at https://x/pull/1. Stop waiting: the review is over.");
    }

    #[test]
    fn initialize_declares_the_channel_and_permission_relay() {
        let init = protocol_answer("initialize", &json!({ "protocolVersion": "2025-03-26" })).unwrap();
        assert_eq!(init["protocolVersion"], "2025-03-26");
        assert_eq!(init["capabilities"]["experimental"], json!({ "claude/channel": {}, "claude/channel/permission": {} }));
        let listed = protocol_answer("tools/list", &Value::Null).unwrap();
        let names: Vec<&str> = listed["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["open_review", "reply", "progress", "wait_for_requests", "close_review"]);
        assert!(protocol_answer("tools/call", &Value::Null).is_none());
    }

    #[tokio::test]
    async fn a_turn_goes_out_as_a_channel_event_and_takes_only_a_valid_reply() {
        let (out, mut sent) = mpsc::unbounded_channel();
        let link = Arc::new(Link::new(out, Duration::from_secs(60)));
        let schema = json!({ "type": "object", "required": ["summary"], "properties": { "summary": { "type": "string" } } });
        let cancel = Notify::new();
        let turn = {
            let link = link.clone();
            tokio::spawn(async move {
                let mut lines = Vec::new();
                let answer = link.turn("summary", "summary of work", "Summarize.", &schema, &cancel, |l| lines.push(l)).await;
                (answer, lines)
            })
        };
        let event = sent.recv().await.unwrap();
        assert_eq!(event["method"], "notifications/claude/channel");
        let id = event["params"]["meta"]["request_id"].as_str().unwrap().to_owned();
        assert_eq!(event["params"]["meta"]["kind"], "summary");
        assert!(event["params"]["content"].as_str().unwrap().contains("Summarize."));
        link.opened();
        let handed = link.wait_for_requests(&json!({ "timeout_seconds": 1 })).await.unwrap();
        assert!(handed.contains(&format!("request_id=\"{id}\" kind=\"summary\"")) && handed.contains("Summarize."), "{handed}");
        // Handed out once: the next call finds nothing new.
        assert!(link.wait_for_requests(&json!({ "timeout_seconds": 0 })).await.unwrap().starts_with("Nothing yet"));

        let wrong = link.reply(&json!({ "request_id": id, "result": { "summary": 3 } })).unwrap_err();
        assert!(wrong.contains("does not match"), "{wrong}");
        link.progress(&json!({ "request_id": id, "text": "reading cache.rs" })).unwrap();
        link.reply(&json!({ "request_id": id, "result": { "summary": "Adds a TTL." } })).unwrap();
        let (answer, lines) = turn.await.unwrap();
        assert_eq!(answer.unwrap(), json!({ "summary": "Adds a TTL." }));
        assert_eq!(lines, ["Sent to the Claude Code session", "reading cache.rs"]);
        assert!(link.reply(&json!({ "request_id": id, "result": {} })).unwrap_err().contains("no open request"));
        assert!(link.take_undelivered().is_none() && link.pending.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_waiting_session_wakes_for_a_request_and_stops_when_the_review_closes() {
        let (out, _sent) = mpsc::unbounded_channel();
        let link = Arc::new(Link::new(out, Duration::from_secs(60)));
        assert!(link.wait_for_requests(&json!({})).await.unwrap().starts_with("No review is open"));
        let review = link.opened();
        let wait = |link: Arc<Link>| tokio::spawn(async move { link.wait_for_requests(&json!({})).await.unwrap() });
        let waiting = wait(link.clone());
        tokio::time::sleep(Duration::from_millis(50)).await;
        let cancel = Arc::new(Notify::new());
        let turn = {
            let (link, cancel) = (link.clone(), cancel.clone());
            tokio::spawn(async move { link.turn("chat", "chat", "Why div?", &json!({ "type": "object" }), &cancel, |_| {}).await })
        };
        let got = tokio::time::timeout(Duration::from_secs(5), waiting).await.expect("woken by the request").unwrap();
        assert!(got.contains("kind=\"chat\"") && got.contains("Why div?"), "{got}");

        let waiting = wait(link.clone());
        tokio::time::sleep(Duration::from_millis(50)).await;
        link.closed(review, "Review closed by the reviewer (Exit): exited without submitting.".into());
        let got = tokio::time::timeout(Duration::from_secs(5), waiting).await.expect("woken by the close").unwrap();
        assert!(got.starts_with("Review closed by the reviewer (Exit): exited without submitting."), "{got}");
        cancel.notify_one();
        assert_eq!(turn.await.unwrap().unwrap_err(), "cancelled");
    }

    #[tokio::test]
    async fn a_stopped_turn_is_withdrawn_and_permission_prompts_get_verdicts() {
        let (out, mut sent) = mpsc::unbounded_channel();
        let link = Arc::new(Link::new(out, Duration::from_secs(60)));
        let cancel = Arc::new(Notify::new());
        let turn = {
            let (link, cancel) = (link.clone(), cancel.clone());
            tokio::spawn(async move { link.turn("chat", "chat", "Why?", &json!({ "type": "object" }), &cancel, |_| {}).await })
        };
        let id = sent.recv().await.unwrap()["params"]["meta"]["request_id"].as_str().unwrap().to_owned();
        cancel.notify_one();
        assert_eq!(turn.await.unwrap().unwrap_err(), "cancelled");
        let withdrawn = sent.recv().await.unwrap();
        assert_eq!((withdrawn["params"]["meta"]["kind"].as_str(), withdrawn["params"]["meta"]["request_id"].as_str()), (Some("withdrawn"), Some(id.as_str())));

        let (events, mut page) = broadcast::channel(8);
        link.attach(events);
        link.permission_request(&json!({ "request_id": "abcde", "tool_name": "Edit", "description": "Edit cache.rs", "input_preview": "{}" }));
        assert_eq!(page.recv().await.unwrap()["prompt"]["tool_name"], "Edit");
        link.verdict("abcde", true).unwrap();
        let verdict = sent.recv().await.unwrap();
        assert_eq!(verdict["method"], "notifications/claude/channel/permission");
        assert_eq!(verdict["params"], json!({ "request_id": "abcde", "behavior": "allow" }));
        assert_eq!(page.recv().await.unwrap()["type"], "permission-done");
        assert!(link.verdict("abcde", false).is_err() && link.permissions().is_empty());
    }
}
