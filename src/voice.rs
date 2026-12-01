//! Speech to text for dictation. The browser records while the reviewer holds the
//! push-to-talk key and sends 16 kHz mono WAV; review-master forwards it to the
//! configured provider's OpenAI-style `POST <base>/audio/transcriptions` and returns the
//! text. Two providers speak that protocol: a local Whisper server the user runs
//! (whisper.cpp's `whisper-server --inference-path /v1/audio/transcriptions`, or any
//! OpenAI-compatible one) and OpenAI itself.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::Path;
use std::time::Duration;

pub const WHISPER_DEFAULT_URL: &str = "http://127.0.0.1:8080/v1";
pub const OPENAI_URL: &str = "https://api.openai.com/v1";
pub const OPENAI_DEFAULT_MODEL: &str = "gpt-transcribe";
/// Sent to Whisper servers, which ignore it but some clients' servers require one.
const WHISPER_MODEL_PLACEHOLDER: &str = "whisper-1";
/// The prompt (preceding text, names) is context for spelling, not a document.
const MAX_PROMPT_CHARS: usize = 800;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    /// A Whisper server the user runs (any OpenAI-compatible transcription endpoint).
    Whisper,
    Openai,
}

/// `[voice]` in the configuration; no provider: dictation is off.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct VoiceConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<Provider>,
    /// Whisper server's API root (default [`WHISPER_DEFAULT_URL`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// Model; OpenAI default [`OPENAI_DEFAULT_MODEL`], Whisper servers use the one they loaded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// OpenAI key for transcription when it should not come from elsewhere.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    /// Live voice: how a call signs in; absent: Codex's ChatGPT sign-in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live: Option<crate::live::SignIn>,
    /// Live voice: the voice GPT-Live speaks with; absent: the sign-in's default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live_voice: Option<String>,
}

/// Where an OpenAI key for transcription comes from, said in the UI.
#[derive(Clone, Debug, PartialEq)]
pub struct Key {
    pub value: String,
    pub source: &'static str,
}

/// The OpenAI key to transcribe with: the one saved for voice; else the OpenAI engine's,
/// but only when that engine talks to OpenAI (a key for another server must not be sent
/// to OpenAI); else the API key Codex is signed in with.
pub fn openai_key(cfg: &VoiceConfig, engine_base_url: &str, engine_key: Option<&str>, codex_home: Option<&Path>) -> Option<Key> {
    if let Some(k) = cfg.api_key.as_deref().filter(|k| !k.trim().is_empty()) {
        return Some(Key { value: k.trim().to_owned(), source: "saved for voice" });
    }
    let engine_is_openai = reqwest::Url::parse(engine_base_url).ok().and_then(|u| u.host_str().map(|h| h == "api.openai.com")).unwrap_or(false);
    if let (true, Some(k)) = (engine_is_openai, engine_key.filter(|k| !k.trim().is_empty())) {
        return Some(Key { value: k.trim().to_owned(), source: "the OpenAI engine's key" });
    }
    let auth = codex_home?.join("auth.json");
    let json: Value = serde_json::from_slice(&std::fs::read(auth).ok()?).ok()?;
    let k = json["OPENAI_API_KEY"].as_str().map(str::trim).filter(|k| !k.is_empty())?;
    Some(Key { value: k.to_owned(), source: "Codex's API-key login" })
}

/// `$CODEX_HOME`, else `~/.codex`.
pub fn codex_home() -> Option<std::path::PathBuf> {
    std::env::var_os("CODEX_HOME")
        .filter(|v| !v.is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| std::path::PathBuf::from(h).join(".codex")))
}

/// Endpoint and model a provider is reached at.
pub fn target(cfg: &VoiceConfig, provider: Provider) -> (String, String) {
    match provider {
        Provider::Whisper => {
            let base = cfg.url.as_deref().map(str::trim).filter(|u| !u.is_empty()).unwrap_or(WHISPER_DEFAULT_URL);
            (base.trim_end_matches('/').to_owned(), cfg.model.clone().filter(|m| !m.trim().is_empty()).unwrap_or_else(|| WHISPER_MODEL_PLACEHOLDER.to_owned()))
        }
        Provider::Openai => (OPENAI_URL.to_owned(), cfg.model.clone().filter(|m| !m.trim().is_empty()).unwrap_or_else(|| OPENAI_DEFAULT_MODEL.to_owned())),
    }
}

/// The last characters of `prompt`, on a character boundary.
fn tail(prompt: &str) -> &str {
    let skip = prompt.chars().count().saturating_sub(MAX_PROMPT_CHARS);
    prompt.char_indices().nth(skip).map_or("", |(i, _)| &prompt[i..])
}

/// Transcribe a WAV recording. `prompt` helps with spelling: the text before the cursor,
/// names in view.
pub async fn transcribe(cfg: &VoiceConfig, key: Option<&Key>, wav: Vec<u8>, prompt: Option<&str>) -> Result<String, String> {
    let provider = cfg.provider.ok_or("dictation is off: choose a speech-to-text provider in the Voice dialog")?;
    let (base, model) = target(cfg, provider);
    let key = match provider {
        Provider::Openai => Some(key.ok_or("no OpenAI API key for transcription: enter one in the Voice dialog")?),
        Provider::Whisper => None,
    };
    let audio = reqwest::multipart::Part::bytes(wav).file_name("speech.wav").mime_str("audio/wav").map_err(|e| e.to_string())?;
    let mut form = reqwest::multipart::Form::new().part("file", audio).text("model", model);
    if let Some(p) = prompt.map(str::trim).filter(|p| !p.is_empty()) {
        form = form.text("prompt", tail(p).to_owned());
    }
    let client = reqwest::Client::builder().connect_timeout(Duration::from_secs(5)).timeout(Duration::from_secs(120)).build().map_err(|e| e.to_string())?;
    let mut req = client.post(format!("{base}/audio/transcriptions")).multipart(form);
    if let Some(k) = key {
        req = req.bearer_auth(&k.value);
    }
    let resp = req.send().await.map_err(|e| match provider {
        Provider::Whisper => format!(
            "no Whisper server answers at {base} ({e}); start one, e.g. `whisper-server -m ggml-base.en.bin --port 8080 --inference-path /v1/audio/transcriptions`"
        ),
        Provider::Openai => format!("cannot reach OpenAI: {e}"),
    })?;
    let status = resp.status();
    let body = resp.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        let json: Option<Value> = serde_json::from_str(&body).ok();
        let detail = json.as_ref().and_then(|j| j["error"]["message"].as_str().or(j["error"].as_str()).map(str::to_owned)).unwrap_or_else(|| crate::engine::one_line(&body, 300));
        return Err(format!("{base} answered {status}: {detail}"));
    }
    // JSON `{"text": …}`; a server asked for plain text answers with just the text.
    let text = match serde_json::from_str::<Value>(&body) {
        Ok(json) => json["text"].as_str().ok_or_else(|| format!("{base} answered without `text`: {}", crate::engine::one_line(&body, 200)))?.to_owned(),
        Err(_) => body,
    };
    Ok(text.trim().to_owned())
}

/// Half a second of silence, as WAV: what the Voice dialog's Test sends.
pub fn silence_wav() -> Vec<u8> {
    let samples = 8000u32; // 0.5 s at 16 kHz
    let data = samples * 2;
    let mut wav = Vec::with_capacity(44 + data as usize);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + data).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes()); // fmt chunk size
    wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
    wav.extend_from_slice(&1u16.to_le_bytes()); // mono
    wav.extend_from_slice(&16000u32.to_le_bytes());
    wav.extend_from_slice(&32000u32.to_le_bytes()); // byte rate
    wav.extend_from_slice(&2u16.to_le_bytes()); // block align
    wav.extend_from_slice(&16u16.to_le_bytes()); // bits per sample
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data.to_le_bytes());
    wav.resize(44 + data as usize, 0);
    wav
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_openai_key_only_comes_from_places_meant_for_openai() {
        let dir = std::env::temp_dir().join(format!("rm-voice-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let none = VoiceConfig::default();
        // A key for another OpenAI-compatible server is never sent to OpenAI.
        assert_eq!(openai_key(&none, "https://openrouter.ai/api/v1", Some("sk-or"), Some(&dir)), None);
        let engine = openai_key(&none, "https://api.openai.com/v1", Some("sk-engine"), Some(&dir)).unwrap();
        assert_eq!((engine.value.as_str(), engine.source), ("sk-engine", "the OpenAI engine's key"));
        // Codex signed in with ChatGPT has no key; with an API key it has one.
        std::fs::write(dir.join("auth.json"), r#"{"auth_mode":"chatgpt","OPENAI_API_KEY":null}"#).unwrap();
        assert_eq!(openai_key(&none, "http://localhost:8080/v1", None, Some(&dir)), None);
        std::fs::write(dir.join("auth.json"), r#"{"auth_mode":"apikey","OPENAI_API_KEY":"sk-codex"}"#).unwrap();
        assert_eq!(openai_key(&none, "http://localhost:8080/v1", None, Some(&dir)).unwrap().source, "Codex's API-key login");
        let saved = VoiceConfig { api_key: Some("sk-voice".into()), ..VoiceConfig::default() };
        assert_eq!(openai_key(&saved, "https://api.openai.com/v1", Some("sk-engine"), Some(&dir)).unwrap().value, "sk-voice");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn providers_have_their_endpoints_and_models() {
        let cfg = VoiceConfig { url: Some("http://box:9180/v1/".into()), ..VoiceConfig::default() };
        assert_eq!(target(&cfg, Provider::Whisper), ("http://box:9180/v1".into(), "whisper-1".into()));
        assert_eq!(target(&cfg, Provider::Openai), (OPENAI_URL.into(), OPENAI_DEFAULT_MODEL.into()));
        assert_eq!(target(&VoiceConfig::default(), Provider::Whisper).0, WHISPER_DEFAULT_URL);
        let long: String = "é".repeat(MAX_PROMPT_CHARS + 10);
        assert_eq!(tail(&long).chars().count(), MAX_PROMPT_CHARS);
        let wav = silence_wav();
        assert_eq!((&wav[..4], &wav[8..12], wav.len()), (&b"RIFF"[..], &b"WAVE"[..], 44 + 16000));
    }
}
