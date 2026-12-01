//! Live voice: a spoken conversation with GPT-Live, OpenAI's full-duplex voice model,
//! which hands every request about the change to review-master's engine.
//!
//! The browser holds the audio: a WebRTC peer with the microphone, the speaker and an
//! `oai-events` data channel. review-master signals the call with the peer's SDP offer
//! and keeps the call's control socket. Transcripts and delegations arrive there, and
//! the engine's answers go back as context GPT-Live speaks from (client delegation).
//!
//! Two ways in, each with its own wire dialect:
//! - Codex's ChatGPT sign-in: the call is signaled the way Codex Desktop does it
//!   (`POST chatgpt.com/backend-api/codex/realtime/calls`, model `gpt-live-1.1-codex`).
//!   Delegations carry the request's text; answers go back as `delegation.context.append`.
//!   Undocumented, so it can change without notice.
//! - An OpenAI API key: the public GPT-Live API (`POST /v1/live/sessions`, model
//!   `gpt-live-1.1`). Delegations carry no text: the request is what the reviewer said
//!   since the last one. Answers go back as `session.commentary.append`.

use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::{HeaderName, HeaderValue};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

const CHATGPT_URL: &str = "https://chatgpt.com/backend-api";
const OPENAI_URL: &str = "https://api.openai.com/v1";
/// Test seams: fake servers stand in for ChatGPT's and OpenAI's.
const CHATGPT_URL_ENV: &str = "REVIEW_MASTER_LIVE_CHATGPT_URL";
const OPENAI_URL_ENV: &str = "REVIEW_MASTER_LIVE_OPENAI_URL";
const CODEX_MODEL: &str = "gpt-live-1.1-codex";
const API_MODEL: &str = "gpt-live-1.1";
/// The Codex Desktop version announced when the Codex CLI's own is unknown.
const CODEX_VERSION_FALLBACK: &str = "0.172.0";
/// A context append carries at most 500 tokens; 500-byte pieces stay under that.
const APPEND_BYTES: usize = 500;
const SIGNAL_TIMEOUT: Duration = Duration::from_secs(20);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const CONNECT_ATTEMPTS: u32 = 5;
/// After `session.close`, how long to wait for the call to confirm.
const CLOSE_WAIT: Duration = Duration::from_secs(3);
/// A token this close to expiry is refreshed first.
const TOKEN_MARGIN_SECS: u64 = 120;

/// What GPT-Live is told: it talks, the engine knows the code.
pub const INSTRUCTIONS: &str = "\
You are the voice of review-master, a code review tool. A developer is reviewing a code change in \
review-master's web page and talks with you hands-free. You cannot see the code, the diff or the \
screen; a review engine with full access to the repository and the page can, and it can act in the \
review: leave draft review comments, open files, move to the next or previous file, mark files viewed.\n\
\n\
Delegate every request about the code, the change, the review or the page to the engine, in the \
reviewer's own words, keeping references like \"this\", \"here\" or \"this function\": the engine \
knows what is on screen and what is selected. Never answer questions about the code yourself and \
never make up file names, line numbers, findings or results. While the engine works, say briefly \
that you are looking, then wait for its answer.\n\
\n\
When the answer comes, say it in short, natural spoken sentences. Do not read code, paths, symbols \
or Markdown aloud character by character; paraphrase. Report an action (a comment left, a file \
opened) as done only when the answer says it was done. Keep replies brief: the reviewer will ask \
for more. Greetings, small talk and clarifying questions you handle yourself.";

/// How a live call signs in.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SignIn {
    /// The ChatGPT sign-in Codex holds (`codex login`).
    #[default]
    Codex,
    /// An OpenAI API key.
    Openai,
}

/// Voices of the Codex variant of GPT-Live (the ones Codex Desktop offers).
const CODEX_VOICES: &[&str] = &[
    "arbor", "aube", "breeze", "bubbie", "cove", "ember", "haetsal", "hanul", "himari", "juniper", "leher", "maple", "marin",
    "miko", "neer", "porto", "rindo", "rio", "rivage", "selva", "sol", "sonna", "spruce", "tinta", "vale", "viola",
];

/// Voices of the public GPT-Live API.
const API_VOICES: &[&str] = &[
    "marin", "pearl", "quartz", "ripple", "halo", "vesper", "willow", "stone", "gleam", "meridian", "bossa", "tempo", "beacon",
    "delta", "cinder", "calandria", "compas", "hornero", "luciernaga", "destello", "nuri", "juni", "flitz", "brise", "sillage",
    "nira", "harema", "shida", "noeul",
];

impl SignIn {
    pub fn voices(self) -> &'static [&'static str] {
        match self {
            SignIn::Codex => CODEX_VOICES,
            SignIn::Openai => API_VOICES,
        }
    }

    pub fn default_voice(self) -> &'static str {
        match self {
            SignIn::Codex => "sol",
            SignIn::Openai => "marin",
        }
    }

    /// The configured voice when this sign-in has it, else its default.
    pub fn pick_voice(self, configured: Option<&str>) -> &'static str {
        configured.and_then(|v| self.voices().iter().find(|&&name| name == v.trim())).copied().unwrap_or(self.default_voice())
    }
}

/// Credentials for one call.
pub enum Auth {
    Codex { token: String, account: Option<String>, version: String },
    Key(String),
}

struct CodexToken {
    access: String,
    account: Option<String>,
    expires: Option<u64>,
}

impl CodexToken {
    fn expires_soon(&self) -> bool {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs());
        self.expires.is_some_and(|e| e <= now + TOKEN_MARGIN_SECS)
    }
}

/// The ChatGPT access token Codex holds. One about to expire is refreshed by Codex
/// first (`codex app-server`), never here.
pub async fn codex_auth(codex_bin: &str, cwd: &Path) -> Result<Auth, String> {
    let home = crate::voice::codex_home().ok_or("cannot find Codex's home ($CODEX_HOME or ~/.codex)")?;
    let mut token = read_codex_token(&home)?;
    if token.expires_soon() {
        crate::codex::Codex::refresh_sign_in(codex_bin, cwd).await.map_err(|e| format!("Codex's ChatGPT sign-in expired and refreshing it failed: {e}"))?;
        token = read_codex_token(&home)?;
        if token.expires_soon() {
            return Err("Codex's ChatGPT sign-in has expired: run `codex login`".into());
        }
    }
    Ok(Auth::Codex { token: token.access, account: token.account, version: codex_version(codex_bin).await })
}

fn read_codex_token(home: &Path) -> Result<CodexToken, String> {
    let file = home.join("auth.json");
    let bytes = std::fs::read(&file)
        .map_err(|_| format!("Codex is not signed in ({} is missing): run `codex login` and sign in with ChatGPT", file.display()))?;
    let json: Value = serde_json::from_slice(&bytes).map_err(|e| format!("{}: {e}", file.display()))?;
    let tokens = &json["tokens"];
    let access = tokens["access_token"].as_str().filter(|t| !t.is_empty()).ok_or(
        "Codex is not signed in with ChatGPT (an API-key login cannot start a call this way): run `codex login`, \
         or choose an OpenAI API key for live voice in the Voice dialog",
    )?;
    let claims = jwt_claims(access);
    let account = tokens["account_id"]
        .as_str()
        .or_else(|| claims["https://api.openai.com/auth"]["chatgpt_account_id"].as_str())
        .map(str::to_owned);
    Ok(CodexToken { access: access.to_owned(), account, expires: claims["exp"].as_u64() })
}

/// A JWT's claims, unverified: only its expiry and account are read.
fn jwt_claims(token: &str) -> Value {
    use base64::Engine;
    token
        .split('.')
        .nth(1)
        .and_then(|part| base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(part.trim_end_matches('=')).ok())
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or(Value::Null)
}

/// The Codex CLI's version (`codex-cli 0.172.0`), announced as Codex Desktop's.
async fn codex_version(bin: &str) -> String {
    let out = tokio::process::Command::new(bin).arg("--version").kill_on_drop(true).output();
    let out = tokio::time::timeout(Duration::from_secs(10), out).await.ok().and_then(Result::ok);
    out.and_then(|o| {
        let text = String::from_utf8_lossy(&o.stdout).into_owned();
        text.split_whitespace().last().filter(|v| v.split('.').count() == 3 && v.split('.').all(|n| n.parse::<u32>().is_ok())).map(str::to_owned)
    })
    .unwrap_or_else(|| CODEX_VERSION_FALLBACK.to_owned())
}

fn base(env: &str, default: &str) -> String {
    std::env::var(env).ok().filter(|v| !v.trim().is_empty()).unwrap_or_else(|| default.to_owned()).trim_end_matches('/').to_owned()
}

/// `https://…` → `wss://…`, `http://…` → `ws://…`.
fn ws_url(url: &str) -> String {
    match url.split_once("://") {
        Some(("http", rest)) => format!("ws://{rest}"),
        Some((_, rest)) => format!("wss://{rest}"),
        None => url.to_owned(),
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Dialect {
    Codex,
    Api,
}

/// Where the call's control socket is, and how to authenticate there.
struct Control {
    url: String,
    headers: Vec<(&'static str, String)>,
}

fn session_config(model: &str, instructions: &str, voice: &str) -> Value {
    json!({
        "model": model,
        "instructions": instructions,
        "audio": { "output": { "voice": voice } },
        "delegation": { "type": "client" },
    })
}

/// Start the call with the peer's offer: its SDP answer and control socket.
async fn signal(auth: &Auth, sdp: &str, instructions: &str, voice: &str) -> Result<(String, Control, Dialect), String> {
    let http = reqwest::Client::builder().timeout(SIGNAL_TIMEOUT).build().map_err(|e| e.to_string())?;
    let openai = base(OPENAI_URL_ENV, OPENAI_URL);
    match auth {
        Auth::Codex { token, account, version } => {
            let call_session = uuid::Uuid::new_v4().to_string();
            let mut headers = vec![
                ("authorization", format!("Bearer {token}")),
                ("openai-alpha", "quicksilver=v2".to_owned()),
                ("user-agent", format!("Codex Desktop/{version}")),
                ("x-session-id", uuid::Uuid::new_v4().to_string()),
                ("originator", "Codex Desktop".to_owned()),
                ("version", version.clone()),
                ("session-id", call_session.clone()),
                ("thread-id", call_session),
            ];
            if let Some(account) = account {
                headers.push(("chatgpt-account-id", account.clone()));
            }
            let url = format!("{}/codex/realtime/calls?intent=quicksilver&architecture=avas", base(CHATGPT_URL_ENV, CHATGPT_URL));
            let mut req = http.post(&url).header("accept", "*/*").json(&json!({ "sdp": sdp, "session": session_config(CODEX_MODEL, instructions, voice) }));
            for (name, value) in &headers {
                req = req.header(*name, value);
            }
            let res = req.send().await.map_err(|e| format!("cannot reach ChatGPT to start the call: {e}"))?;
            let status = res.status();
            let location = res.headers().get("location").and_then(|v| v.to_str().ok()).map(str::to_owned);
            let body = res.text().await.unwrap_or_default();
            if !status.is_success() {
                return Err(match status.as_u16() {
                    401 => "ChatGPT did not accept Codex's sign-in (401): run `codex login` again".to_owned(),
                    403 | 404 => format!("live voice is not available with this ChatGPT sign-in ({status}): {}", crate::engine::one_line(&body, 300)),
                    _ => format!("starting the call failed ({status}): {}", crate::engine::one_line(&body, 300)),
                });
            }
            if body.trim().is_empty() {
                return Err("starting the call returned no SDP answer".into());
            }
            let call = location
                .as_deref()
                .and_then(|l| l.split('?').next())
                .and_then(|path| path.split('/').find(|s| s.starts_with("rtc_")))
                .map(str::to_owned)
                .ok_or("starting the call returned no call id")?;
            Ok((body, Control { url: format!("{}/live/{call}", ws_url(&openai)), headers }, Dialect::Codex))
        }
        Auth::Key(key) => {
            let res = http
                .post(format!("{openai}/live/sessions"))
                .bearer_auth(key)
                .json(&json!({ "session": session_config(API_MODEL, instructions, voice), "transport": { "type": "webrtc", "sdp": sdp } }))
                .send()
                .await
                .map_err(|e| format!("cannot reach OpenAI to start the call: {e}"))?;
            let status = res.status();
            let body = res.text().await.unwrap_or_default();
            if !status.is_success() {
                let msg = serde_json::from_str::<Value>(&body).ok().and_then(|v| v["error"]["message"].as_str().map(str::to_owned)).unwrap_or(body);
                return Err(match status.as_u16() {
                    401 => "OpenAI did not accept the API key (401)".to_owned(),
                    _ => format!("starting the call failed ({status}): {}", crate::engine::one_line(&msg, 300)),
                });
            }
            let v: Value = serde_json::from_str(&body).map_err(|e| format!("OpenAI's answer is not JSON ({e})"))?;
            let answer = v["transport"]["sdp"].as_str().filter(|s| !s.trim().is_empty()).ok_or("starting the call returned no SDP answer")?;
            let id = v["session"]["id"].as_str().ok_or("starting the call returned no session id")?;
            let url = format!("{}/live/sessions/{id}/attach", ws_url(&openai));
            Ok((answer.to_owned(), Control { url, headers: vec![("authorization", format!("Bearer {key}"))] }, Dialect::Api))
        }
    }
}

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

async fn open(control: &Control) -> Result<Socket, String> {
    let mut last = String::new();
    for attempt in 0..CONNECT_ATTEMPTS {
        let mut req = control.url.as_str().into_client_request().map_err(|e| format!("bad control URL: {e}"))?;
        for (name, value) in &control.headers {
            let value = HeaderValue::from_str(value).map_err(|e| format!("bad header {name}: {e}"))?;
            req.headers_mut().insert(HeaderName::from_static(name), value);
        }
        match tokio::time::timeout(CONNECT_TIMEOUT, tokio_tungstenite::connect_async(req)).await {
            Ok(Ok((socket, _))) => return Ok(socket),
            Ok(Err(e)) => last = e.to_string(),
            Err(_) => last = "timed out".to_owned(),
        }
        tokio::time::sleep(Duration::from_millis(200 << attempt)).await;
    }
    Err(format!("the call's control connection failed: {last}"))
}

/// What the call reports.
#[derive(Debug, PartialEq)]
pub enum Incoming {
    /// One turn's text so far (`done`: final), user or assistant.
    Transcript { role: &'static str, turn: u64, text: String, done: bool },
    /// GPT-Live hands a request to the engine; answer it with [`Call::answer`].
    Delegation { id: String, text: String },
    /// Something went wrong that did not end the call.
    Notice(String),
    /// The call is over; why, unless it was hung up.
    Ended(Option<String>),
}

enum Out {
    Answer { delegation: String, text: String },
    HangUp,
}

/// A running call; dropping it does not end it ([`Call::hang_up`] does).
pub struct Call {
    out: mpsc::UnboundedSender<Out>,
}

impl Call {
    /// The engine's answer to a delegation, for GPT-Live to say.
    pub fn answer(&self, delegation: &str, text: &str) {
        let _ = self.out.send(Out::Answer { delegation: delegation.to_owned(), text: text.to_owned() });
    }

    pub fn hang_up(&self) {
        let _ = self.out.send(Out::HangUp);
    }
}

/// Signal the call with the browser peer's offer and open its control socket. Returns
/// the SDP answer for the peer and the call's events.
pub async fn start(auth: Auth, sdp: &str, instructions: &str, voice: &str) -> Result<(Call, String, mpsc::UnboundedReceiver<Incoming>), String> {
    let (answer, control, dialect) = signal(&auth, sdp, instructions, voice).await?;
    let socket = open(&control).await?;
    let (out_tx, out_rx) = mpsc::unbounded_channel();
    let (in_tx, in_rx) = mpsc::unbounded_channel();
    tokio::spawn(run(socket, dialect, out_rx, in_tx));
    Ok((Call { out: out_tx }, answer, in_rx))
}

async fn run(mut socket: Socket, dialect: Dialect, mut out: mpsc::UnboundedReceiver<Out>, events: mpsc::UnboundedSender<Incoming>) {
    let mut state = Conversation::default();
    let mut closing: Option<tokio::time::Instant> = None;
    let end = loop {
        let deadline = closing.map(|t| t + CLOSE_WAIT);
        tokio::select! {
            msg = socket.next() => match msg {
                Some(Ok(Message::Text(text))) => {
                    let (incoming, ended) = state.read(dialect, &text);
                    for e in incoming {
                        let _ = events.send(e);
                    }
                    if let Some(reason) = ended {
                        break reason;
                    }
                }
                Some(Ok(Message::Close(_))) | None => break closing.is_none().then(|| "the call's connection closed".to_owned()),
                Some(Ok(_)) => {}
                Some(Err(e)) => break closing.is_none().then(|| format!("the call's connection failed: {e}")),
            },
            cmd = out.recv(), if closing.is_none() => match cmd {
                Some(Out::Answer { delegation, text }) => {
                    for piece in pieces(&text, APPEND_BYTES) {
                        if let Err(e) = socket.send(Message::text(answer_event(dialect, &delegation, piece).to_string())).await {
                            let _ = events.send(Incoming::Notice(format!("could not hand the answer to the call: {e}")));
                        }
                    }
                }
                Some(Out::HangUp) | None => {
                    let _ = socket.send(Message::text(json!({ "type": "session.close" }).to_string())).await;
                    closing = Some(tokio::time::Instant::now());
                }
            },
            _ = tokio::time::sleep_until(deadline.unwrap_or_else(tokio::time::Instant::now)), if deadline.is_some() => break None,
        }
    };
    let _ = socket.close(None).await;
    let _ = events.send(Incoming::Ended(end));
}

fn answer_event(dialect: Dialect, delegation: &str, text: &str) -> Value {
    match dialect {
        Dialect::Codex => json!({
            "type": "delegation.context.append",
            "delegation_item_id": delegation,
            "content": [{ "type": "input_text", "text": text }],
        }),
        Dialect::Api => json!({
            "type": "session.commentary.append",
            "event_id": format!("rm_{}", uuid::Uuid::new_v4().simple()),
            "delegation_id": delegation,
            "content": text,
        }),
    }
}

/// `text` in pieces of at most `max` bytes, cut on character boundaries.
fn pieces(text: &str, max: usize) -> Vec<&str> {
    let mut out = Vec::new();
    let mut rest = text.trim();
    while !rest.is_empty() {
        let mut cut = rest.len().min(max);
        while !rest.is_char_boundary(cut) {
            cut -= 1;
        }
        out.push(&rest[..cut]);
        rest = &rest[cut..];
    }
    out
}

/// One side's current turn.
#[derive(Default)]
struct Turn {
    n: u64,
    text: String,
    done: bool,
}

impl Turn {
    /// A transcript piece: either the turn so far or its next words (the dialects differ,
    /// and pieces can repeat).
    fn added(&mut self, piece: &str) -> Option<(u64, String, bool)> {
        if piece.is_empty() {
            return None;
        }
        let text = if self.text.is_empty() {
            self.n += 1;
            piece.to_owned()
        } else if self.done {
            if piece == self.text || self.text.ends_with(piece) {
                return None;
            }
            self.n += 1;
            piece.to_owned()
        } else if piece.starts_with(self.text.as_str()) {
            piece.to_owned()
        } else if self.text.ends_with(piece) {
            self.text.clone()
        } else {
            format!("{}{piece}", self.text)
        };
        self.set(text, false)
    }

    /// The turn's final transcript.
    fn finished(&mut self, transcript: &str) -> Option<(u64, String, bool)> {
        if transcript.is_empty() {
            return None;
        }
        if self.text.is_empty() {
            self.n += 1;
        } else if self.done {
            if transcript == self.text {
                return None;
            }
            self.n += 1;
        }
        let text = if !self.done && self.text.starts_with(transcript) && self.text.len() > transcript.len() { self.text.clone() } else { transcript.to_owned() };
        self.set(text, true)
    }

    /// Ends the turn (the other side spoke), so the next piece starts a new one; the
    /// turn's final text, when it was still open.
    fn close(&mut self) -> Option<(u64, String)> {
        if self.text.is_empty() || self.done {
            return None;
        }
        self.done = true;
        Some((self.n, self.text.clone()))
    }

    fn set(&mut self, text: String, done: bool) -> Option<(u64, String, bool)> {
        let text = text.trim().to_owned();
        if text.is_empty() {
            return None;
        }
        self.text = text.clone();
        self.done = done;
        Some((self.n, text, done))
    }
}

/// The call as the control socket tells it.
#[derive(Default)]
struct Conversation {
    user: Turn,
    assistant: Turn,
    /// What the reviewer said since the last delegation, by turn: the request text of a
    /// delegation that carries none (public API).
    heard: Vec<(u64, String)>,
}

impl Conversation {
    /// One control-socket message: what to report, and `Some(reason)` when the call ended.
    fn read(&mut self, dialect: Dialect, text: &str) -> (Vec<Incoming>, Option<Option<String>>) {
        let Ok(ev) = serde_json::from_str::<Value>(text) else { return (Vec::new(), None) };
        let mut out = Vec::new();
        let kind = ev["type"].as_str().unwrap_or("");
        match (dialect, kind) {
            (Dialect::Codex, "input_transcript.added") => self.transcript(&mut out, "user", ev["item"]["text"].as_str(), false, false),
            (Dialect::Codex, "output_transcript.added") => self.transcript(&mut out, "assistant", ev["item"]["text"].as_str(), false, false),
            (Dialect::Codex, "turn.done") => {
                let role = if ev["turn"]["role"] == "user" { "user" } else { "assistant" };
                self.transcript(&mut out, role, ev["turn"]["transcript"].as_str(), true, false);
            }
            // The public API reports no turn ends: a turn ends when the other side speaks.
            (Dialect::Api, "session.input_transcript.delta") => self.transcript(&mut out, "user", ev["delta"].as_str(), false, true),
            (Dialect::Api, "session.output_transcript.delta") => self.transcript(&mut out, "assistant", ev["delta"].as_str(), false, true),
            (Dialect::Codex, "delegation.created") => {
                let item = &ev["item"];
                if let Some(id) = item["id"].as_str() {
                    let said: Vec<&str> = item["content"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter(|c| c["type"] == "input_text")
                        .filter_map(|c| c["text"].as_str())
                        .collect();
                    let text = said.join("\n").trim().to_owned();
                    let text = if text.is_empty() { self.heard_text() } else { text };
                    self.heard.clear();
                    out.push(Incoming::Delegation { id: id.to_owned(), text });
                }
            }
            (Dialect::Api, "session.delegation.created") => {
                if let Some(id) = ev["delegation"]["id"].as_str() {
                    let text = self.heard_text();
                    self.heard.clear();
                    out.push(Incoming::Delegation { id: id.to_owned(), text });
                }
            }
            (_, "error") => {
                let msg = ev["message"]
                    .as_str()
                    .or_else(|| ev["error"]["message"].as_str())
                    .map(str::to_owned)
                    .unwrap_or_else(|| ev["error"].to_string());
                out.push(Incoming::Notice(format!("GPT-Live: {msg}")));
            }
            (_, "session.closed") => {
                let reason = ev["reason"].as_str().unwrap_or("");
                let why = match reason {
                    "" | "close_requested" | "remote_hangup" => None,
                    "expired" => Some("the call reached its time limit".to_owned()),
                    "content" => Some("a safety filter ended the call".to_owned()),
                    other => Some(format!("the call ended ({other})")),
                };
                return (out, Some(why));
            }
            _ => {}
        }
        (out, None)
    }

    /// A transcript piece (`done`: the turn's final text). `ends_other`: it also ends the
    /// other side's turn; with turn ends reported (Codex), they arrive late, after the other
    /// side started, so speaking must not end a turn there.
    fn transcript(&mut self, out: &mut Vec<Incoming>, role: &'static str, text: Option<&str>, done: bool, ends_other: bool) {
        let Some(text) = text else { return };
        let other_role = if role == "user" { "assistant" } else { "user" };
        let (turn, other) = if role == "user" { (&mut self.user, &mut self.assistant) } else { (&mut self.assistant, &mut self.user) };
        let Some((n, text, done)) = (if done { turn.finished(text) } else { turn.added(text) }) else { return };
        if ends_other {
            if let Some((other_turn, other_text)) = other.close() {
                out.push(Incoming::Transcript { role: other_role, turn: other_turn, text: other_text, done: true });
            }
        }
        if role == "user" {
            match self.heard.last_mut() {
                Some((at, said)) if *at == n => *said = text.clone(),
                _ => self.heard.push((n, text.clone())),
            }
        }
        out.push(Incoming::Transcript { role, turn: n, text, done });
    }

    fn heard_text(&self) -> String {
        self.heard.iter().map(|(_, t)| t.as_str()).collect::<Vec<_>>().join(" ")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn transcripts(events: Vec<Incoming>) -> Vec<(String, u64, String, bool)> {
        events
            .into_iter()
            .filter_map(|e| match e {
                Incoming::Transcript { role, turn, text, done } => Some((role.to_owned(), turn, text, done)),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn codex_transcripts_merge_cumulative_and_delta_pieces_into_turns() {
        let mut c = Conversation::default();
        let mut seen = Vec::new();
        for msg in [
            r#"{"type":"input_transcript.added","item":{"text":"What does"}}"#,
            r#"{"type":"input_transcript.added","item":{"text":"What does this do"}}"#,
            r#"{"type":"input_transcript.added","item":{"text":"?"}}"#,
            r#"{"type":"turn.done","turn":{"role":"user","transcript":"What does this do?"}}"#,
            r#"{"type":"output_transcript.added","item":{"text":"Let me look."}}"#,
            r#"{"type":"input_transcript.added","item":{"text":"Thanks"}}"#,
        ] {
            seen.extend(transcripts(c.read(Dialect::Codex, msg).0));
        }
        let s = |r: &str, n, t: &str, d| (r.to_owned(), n, t.to_owned(), d);
        assert_eq!(
            seen,
            vec![
                s("user", 1, "What does", false),
                s("user", 1, "What does this do", false),
                s("user", 1, "What does this do?", false),
                s("user", 1, "What does this do?", true),
                s("assistant", 1, "Let me look.", false),
                s("user", 2, "Thanks", false),
            ]
        );
    }

    #[test]
    fn codex_turn_done_after_the_other_side_started_keeps_both_turns_whole() {
        let mut c = Conversation::default();
        let mut seen = Vec::new();
        for msg in [
            r#"{"type":"input_transcript.added","item":{"text":"Move to the next file"}}"#,
            r#"{"type":"output_transcript.added","item":{"text":"Got it, I'm"}}"#,
            r#"{"type":"turn.done","turn":{"role":"user","transcript":"Move to the next file."}}"#,
            r#"{"type":"output_transcript.added","item":{"text":"Got it, I'm on it."}}"#,
        ] {
            seen.extend(transcripts(c.read(Dialect::Codex, msg).0));
        }
        let turns: Vec<(String, u64)> = seen.into_iter().map(|(role, n, ..)| (role, n)).collect();
        let s = |r: &str, n| (r.to_owned(), n);
        assert_eq!(turns, vec![s("user", 1), s("assistant", 1), s("user", 1), s("assistant", 1)]);
    }

    #[test]
    fn codex_delegation_carries_its_request_text() {
        let mut c = Conversation::default();
        let (out, end) = c.read(
            Dialect::Codex,
            r#"{"type":"delegation.created","item":{"type":"delegation","target":"client","id":"item_1","content":[{"type":"input_text","text":"Explain the selected function"}]}}"#,
        );
        assert_eq!(out, vec![Incoming::Delegation { id: "item_1".into(), text: "Explain the selected function".into() }]);
        assert_eq!(end, None);
    }

    #[test]
    fn api_delegation_takes_what_the_reviewer_said_since_the_last_one() {
        let mut c = Conversation::default();
        let mut seen = Vec::new();
        for msg in [
            r#"{"type":"session.input_transcript.delta","delta":"Is this"}"#,
            r#"{"type":"session.input_transcript.delta","delta":" safe?"}"#,
            r#"{"type":"session.output_transcript.delta","delta":"Checking."}"#,
            r#"{"type":"session.input_transcript.delta","delta":"With threads"}"#,
        ] {
            seen.extend(transcripts(c.read(Dialect::Api, msg).0));
        }
        // No turn ends are reported: the other side speaking finishes a turn.
        let finished: Vec<(String, u64, String)> = seen.into_iter().filter(|t| t.3).map(|(r, n, t, _)| (r, n, t)).collect();
        assert_eq!(finished, vec![("user".to_owned(), 1, "Is this safe?".to_owned()), ("assistant".to_owned(), 1, "Checking.".to_owned())]);
        let (out, _) = c.read(Dialect::Api, r#"{"type":"session.delegation.created","delegation":{"id":"d1","target":"client"}}"#);
        assert_eq!(out, vec![Incoming::Delegation { id: "d1".into(), text: "Is this safe? With threads".into() }]);
        let (out, _) = c.read(Dialect::Api, r#"{"type":"session.delegation.created","delegation":{"id":"d2","target":"client"}}"#);
        assert_eq!(out, vec![Incoming::Delegation { id: "d2".into(), text: String::new() }]);
    }

    #[test]
    fn closed_session_ends_the_call_with_a_reason_only_when_unexpected() {
        let mut c = Conversation::default();
        assert_eq!(c.read(Dialect::Api, r#"{"type":"session.closed","reason":"close_requested"}"#).1, Some(None));
        assert_eq!(c.read(Dialect::Api, r#"{"type":"session.closed","reason":"expired"}"#).1, Some(Some("the call reached its time limit".into())));
    }

    #[test]
    fn answers_are_cut_into_pieces_on_character_boundaries() {
        let text = "ä".repeat(300); // 600 bytes
        let p = pieces(&text, 500);
        assert_eq!(p.len(), 2);
        assert_eq!(p[0].len(), 500);
        assert_eq!(p.concat(), text);
    }

    #[test]
    fn voice_falls_back_to_the_sign_ins_default() {
        assert_eq!(SignIn::Codex.pick_voice(Some("juniper")), "juniper");
        assert_eq!(SignIn::Codex.pick_voice(Some("gleam")), "sol");
        assert_eq!(SignIn::Openai.pick_voice(None), "marin");
    }
}
