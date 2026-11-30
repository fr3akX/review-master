//! Claude Code integration. `review-master --mcp` is an MCP server that Claude Code
//! starts for a session (stdio). The session opens a review with the `open_review`
//! tool; from then on that same session is review-master's engine: chat questions,
//! summaries and flows reach it as channel events (`notifications/claude/channel`,
//! a Claude Code extension), and it answers with the `reply` tool. When the reviewer
//! asks for a change, the session edits the worktree itself, under its own
//! permissions; review-master shows the edit live. Permission prompts are relayed to
//! the review page, so they can be answered there as well as in the terminal.
//!
//! Channels are a Claude Code research preview: the session must be started with
//! `claude --dangerously-load-development-channels server:review-master`. Without it
//! Claude Code drops the events silently; `pending_requests` is the way round.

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
(by default the local changes of the current repository; or a pull/merge request). While it is \
open, the reviewer's questions and requests arrive as <channel source=\"review-master\" \
request_id=\"…\" kind=\"…\"> messages. Answer each one with the `reply` tool, passing its \
request_id: `answer` (Markdown) for kind=chat, `result` (a JSON object matching the schema the \
message gives) for other kinds. If the reviewer asks you to change code, make the change in the \
repository (review-master shows edits live), then reply with what you changed. For long work, \
`progress` shows a line in the review UI. If messages seem missing, `pending_requests` lists \
what is waiting.";

/// The answer a session request is waiting for.
struct Pending {
    kind: String,
    content: String,
    /// JSON schema the answer must match (checked before it is accepted).
    schema: Value,
    answer: Option<oneshot::Sender<Value>>,
    progress: mpsc::UnboundedSender<String>,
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
        Link { out, pending: Mutex::default(), next: AtomicU64::new(1), permissions: Mutex::default(), events: Mutex::new(None), timeout }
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
            "Answer with the `reply` tool: this request_id and `answer` (Markdown).".to_owned()
        } else {
            format!("Answer with the `reply` tool: this request_id and `result`, a JSON object matching this schema:\n{schema}")
        };
        let content = format!("review-master request {id} ({kind}, {thread}):\n\n{prompt}\n\n{how}");
        let (answer, mut answered) = oneshot::channel();
        let (progress_tx, mut progress_rx) = mpsc::unbounded_channel();
        self.pending.lock().unwrap().insert(
            id.clone(),
            Pending { kind: kind.to_owned(), content: content.clone(), schema: schema.clone(), answer: Some(answer), progress: progress_tx },
        );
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
                    progress(format!("No word from Claude Code yet. It may be busy (requests wait for its turn to end), or it was started without the channel: \
                        start it with `claude --dangerously-load-development-channels server:{SERVER_NAME}`, or ask it to call `pending_requests`."));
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
                (Value::String(text), _) if !text.trim().is_empty() => json!({ "answer": text }),
                (_, Value::Object(o)) => Value::Object(o.clone()),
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

    fn pending_requests(&self) -> String {
        let pending = self.pending.lock().unwrap();
        if pending.is_empty() {
            return "Nothing is waiting.".into();
        }
        let mut ids: Vec<&String> = pending.keys().collect();
        ids.sort();
        ids.iter().map(|id| format!("<request request_id=\"{id}\" kind=\"{}\">\n{}\n</request>", pending[*id].kind, pending[*id].content)).collect::<Vec<_>>().join("\n\n")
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
                    "local": { "type": "boolean", "description": "Review the local changes even when the branch has an open request" },
                    "base": { "type": "string", "description": "Base of a local review: a branch, tag or commit; HEAD = only uncommitted changes" }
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
            "name": "pending_requests",
            "description": "List review-master requests waiting for an answer (when channel messages are not arriving).",
            "inputSchema": { "type": "object", "properties": {} }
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
                "pending_requests" => Ok(link.pending_requests()),
                "close_review" => Ok(match open.lock().unwrap().take() {
                    Some(state) => {
                        state.stop();
                        "review-master stopped.".to_owned()
                    }
                    None => "No review is open.".to_owned(),
                }),
                other => Err(format!("unknown tool {other}")),
            };
            let _ = out.send(json!({ "jsonrpc": "2.0", "id": id, "result": tool_result(result) }));
        });
    }
    if let Some(state) = open.lock().unwrap().take() {
        state.stop();
    }
    Ok(())
}

async fn open_review(args: &crate::Args, input: &Value, link: &Arc<Link>, open: &Open) -> Result<String, String> {
    let mut args = args.clone();
    if let Some(target) = input["target"].as_str().map(str::trim).filter(|t| !t.is_empty()) {
        args.target = Some(target.to_owned());
    }
    args.local = args.local || input["local"].as_bool().unwrap_or(false);
    if let Some(base) = input["base"].as_str().map(str::trim).filter(|b| !b.is_empty()) {
        args.base = Some(base.to_owned());
    }
    // One review at a time: a new one replaces the old.
    if let Some(old) = open.lock().unwrap().take() {
        old.stop();
    }
    let prepared = crate::prepare(&args, Some(link.clone())).await?;
    link.attach(prepared.state.events.clone());
    let url = prepared.url.clone();
    let files = prepared.state.file_count();
    *open.lock().unwrap() = Some(prepared.state.clone());
    if !args.no_open {
        crate::open_browser(&url);
    }
    tokio::spawn(prepared.serve());
    Ok(format!(
        "review-master is open at {url} ({files} changed files). The reviewer's questions and requests will arrive as \
<channel source=\"review-master\" request_id=\"…\" kind=\"…\"> messages: answer each with the `reply` tool. \
When asked to change code, edit the files; the review shows the edits live."
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn initialize_declares_the_channel_and_permission_relay() {
        let init = protocol_answer("initialize", &json!({ "protocolVersion": "2025-03-26" })).unwrap();
        assert_eq!(init["protocolVersion"], "2025-03-26");
        assert_eq!(init["capabilities"]["experimental"], json!({ "claude/channel": {}, "claude/channel/permission": {} }));
        let listed = protocol_answer("tools/list", &Value::Null).unwrap();
        let names: Vec<&str> = listed["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["open_review", "reply", "progress", "pending_requests", "close_review"]);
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
        assert!(link.pending_requests().contains(&id));

        let wrong = link.reply(&json!({ "request_id": id, "result": { "summary": 3 } })).unwrap_err();
        assert!(wrong.contains("does not match"), "{wrong}");
        link.progress(&json!({ "request_id": id, "text": "reading cache.rs" })).unwrap();
        link.reply(&json!({ "request_id": id, "result": { "summary": "Adds a TTL." } })).unwrap();
        let (answer, lines) = turn.await.unwrap();
        assert_eq!(answer.unwrap(), json!({ "summary": "Adds a TTL." }));
        assert_eq!(lines, ["Sent to the Claude Code session", "reading cache.rs"]);
        assert!(link.reply(&json!({ "request_id": id, "result": {} })).unwrap_err().contains("no open request"));
        assert_eq!(link.pending_requests(), "Nothing is waiting.");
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
