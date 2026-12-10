//! review-master: review a pull request, a merge request (GitLab) or a local worktree
//! in a browser UI — diffs, full files with highlighted changes, line-anchored LLM
//! chat, draft comments — and submit one review with inline comments. The LLM side
//! runs like cxplr: Codex app-server, Claude Code, native Anthropic Messages or
//! any OpenAI-compatible model over a read-only checkout.

mod anthropic;
mod anthropic_auth;
mod anthropic_wire;
mod claude;
mod codex;
mod config;
mod configure;
mod diff;
mod engine;
mod findings;
mod flows;
mod gitlab;
mod live;
mod local;
mod login;
mod lsp;
mod mcp;
mod native;
mod openai;
mod post;
mod pr;
mod repo;
mod repo_tools;
mod review;
mod search;
mod server;
mod skill;
mod term;
mod update;
mod verify;
mod voice;

use clap::Parser;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Review a GitHub pull request, a GitLab merge request (or a local worktree) in a
/// local web UI and post the findings as line-anchored inline comments.
#[derive(Parser, Clone)]
#[command(version)]
struct Args {
    /// What to review: a pull/merge request (URL, <owner>/<repo>#<number>,
    /// <project>!<number>, or a bare number against the checkout's origin) or a
    /// path to a checkout/worktree, whose branch resolves to its open request.
    /// Omitted: review the --repo worktree (its request if one exists, else its
    /// local changes against the default branch)
    target: Option<String>,
    /// Review the worktree's local changes even when its branch has an open request:
    /// commits since the default branch, staged and unstaged edits, untracked files
    #[arg(long)]
    local: bool,
    /// Base of a local review (implies --local): a branch, tag or commit; `HEAD`
    /// reviews only what is not committed yet (default: the default branch)
    #[arg(long, value_name = "REF")]
    base: Option<String>,
    /// Where the checkout's origin is hosted, when its name does not say (a
    /// self-hosted GitLab the GitLab CLI is not logged in to)
    #[arg(long, value_enum)]
    forge: Option<pr::Forge>,
    /// Local checkout of the repository; the PR head is fetched into a
    /// temporary worktree when the checkout is not already on it
    #[arg(long, default_value = ".")]
    repo: PathBuf,
    /// Agent: codex app-server, claude -p, native Anthropic Messages, or an
    /// OpenAI-compatible Chat Completions server (default: the configured engine,
    /// else codex)
    #[arg(long, value_enum)]
    engine: Option<engine::Kind>,
    /// Model (default: the configured model; CLI engines use their own config,
    /// native Anthropic claude-sonnet-5-5, openai $OPENAI_MODEL or the server's only model)
    #[arg(long)]
    model: Option<String>,
    /// Reasoning effort (default: the configured effort, else the engine's own).
    /// codex: a level the model offers (e.g. low, medium, high); claude: low,
    /// medium, high, xhigh, max; anthropic: low … max (off only before Claude 4.6);
    /// openai: sent as `reasoning_effort` (e.g. none to turn thinking off)
    #[arg(long)]
    effort: Option<String>,
    /// OpenAI-compatible API root for --engine openai (also $OPENAI_BASE_URL; a bare
    /// host gets /v1). The API key, if the server needs one, comes from $OPENAI_API_KEY
    #[arg(long)]
    openai_base_url: Option<String>,
    /// Codex executable (run as `codex app-server`)
    #[arg(long, default_value = "codex")]
    codex: String,
    /// Claude Code executable (run as `claude -p`)
    #[arg(long, default_value = "claude")]
    claude: String,
    /// Sign into native Anthropic with Claude subscription OAuth and exit
    #[arg(long)]
    anthropic_login: bool,
    /// Time limit for one agent turn (review or chat), in minutes
    #[arg(long, default_value_t = 20)]
    timeout_mins: u64,
    /// Cache directory for agent sessions and drafts (default: `.review-master`
    /// in the checkout)
    #[arg(long)]
    cache_dir: Option<PathBuf>,
    /// Address to serve the UI on; keep it on loopback
    #[arg(long, default_value = "127.0.0.1")]
    host: String,
    #[arg(long, default_value_t = 7979)]
    port: u16,
    /// Do not open the browser
    #[arg(long)]
    no_open: bool,
    /// Language server for a language, e.g. `python=pyright-langserver --stdio`;
    /// an empty command disables it. Languages: rust, python, typescript, go, c, scala
    #[arg(long = "lsp", value_name = "LANG=COMMAND", value_parser = parse_lsp)]
    lsp: Vec<(String, String)>,
    /// Disable language servers; navigation falls back to text search
    #[arg(long)]
    no_lsp: bool,
    /// Let language servers import the project build for full navigation (Metals:
    /// runs the build tool, e.g. sbt, on the repository). Off: Scala stays read-only
    #[arg(long)]
    lsp_import_build: bool,
    /// Exclude files matching this glob from the reviewed diff (repeatable)
    #[arg(long, value_name = "GLOB")]
    exclude: Vec<String>,
    /// LLM review notes to annotate the code with: a Markdown file whose findings cite
    /// `path:line` (repeatable; also importable from the UI)
    #[arg(long, value_name = "FILE")]
    findings: Vec<PathBuf>,
    /// Set up the global configuration interactively (engine, model, OpenAI server)
    /// and exit; also offered on the first interactive launch without one
    #[arg(long)]
    configure: bool,
    /// Install the review-master skill for Codex or Claude Code
    /// (`<config dir>/skills/review-master/SKILL.md`) and exit: their sessions then write
    /// reviews in the shape `--findings` imports. AGENT: codex, claude, or all (default:
    /// every agent whose config directory exists)
    #[arg(long, value_name = "AGENT", value_enum, num_args = 0..=1, default_missing_value = "all")]
    install_skill: Option<skill::Target>,
    /// Print the review-master skill (SKILL.md) and exit: for other agents, a
    /// project-local install, or piping into a prompt
    #[arg(long)]
    skill: bool,
    /// Install the latest release now (for installs made with the release installer) and exit
    #[arg(long)]
    update: bool,
    /// Skip the check for a newer release (also: REVIEW_MASTER_NO_UPDATE=1)
    #[arg(long)]
    no_update: bool,
    /// Run as Claude Code's MCP server (stdio): the session opens reviews with a tool and
    /// answers the review UI's questions itself. Claude Code starts this; see --install-mcp
    #[arg(long)]
    mcp: bool,
    /// Register `review-master --mcp` with Claude Code (`claude mcp add --scope user`) and exit
    #[arg(long)]
    install_mcp: bool,
}

fn parse_lsp(raw: &str) -> Result<(String, String), String> {
    let (lang, cmd) = raw.split_once('=').ok_or("expected LANG=COMMAND")?;
    let lang = lang.trim().to_ascii_lowercase();
    if !lsp::LANGUAGES.contains(&lang.as_str()) {
        return Err(format!("unknown language `{lang}`; expected one of {}", lsp::LANGUAGES.join(", ")));
    }
    Ok((lang, cmd.trim().to_owned()))
}

fn open_browser(url: &str) {
    #[cfg(target_os = "macos")]
    let opener = "open";
    #[cfg(not(target_os = "macos"))]
    let opener = "xdg-open";
    let _ = std::process::Command::new(opener)
        .arg(url)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
}

/// Register `review-master --mcp` with Claude Code (user scope) and say how to start it.
fn install_mcp() -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| format!("cannot find this executable: {e}"))?;
    let status = std::process::Command::new("claude")
        .args(["mcp", "add", "--scope", "user", mcp::SERVER_NAME, "--"])
        .arg(&exe)
        .arg("--mcp")
        .status()
        .map_err(|e| format!("cannot run `claude` (Claude Code): {e}"))?;
    if !status.success() {
        return Err(format!("`claude mcp add` failed; if `{}` is already registered, `claude mcp remove --scope user {}` first", mcp::SERVER_NAME, mcp::SERVER_NAME));
    }
    println!(
        "registered `{} --mcp` with Claude Code as `{}`.\nIn a Claude Code session, ask it to \"open review-master\": it opens the review and then serves it\n(it waits for your questions with the wait_for_requests tool; press Esc in the terminal to take the session back).\nWhere channels are allowed, `claude --dangerously-load-development-channels server:{}` also lets a session that is\nnot waiting get the questions, and shows its permission prompts on the review page.",
        exe.display(),
        mcp::SERVER_NAME,
        mcp::SERVER_NAME
    );
    Ok(())
}

/// What a run reviews, however it was acquired.
struct Change {
    /// `Some` in PR mode.
    pr: Option<(pr::PrRef, pr::PrMeta)>,
    /// `Some` in local mode: what to re-read when the reviewer asks.
    local: Option<local::Source>,
    /// Directory the agent works in (worktree or the repo itself).
    root: PathBuf,
    branch: String,
    snapshot: server::Snapshot,
    /// Keeps a temporary worktree alive (and removes it on drop).
    _checkout: Option<pr::Checkout>,
}

/// `local`: review the worktree itself (`--local` / `--base`), even when its branch
/// has an open request.
fn acquire(pr_arg: Option<&str>, forced: Option<pr::Forge>, exclude: &[String], repo: &repo::Repo, local: Option<Option<String>>) -> Result<Change, String> {
    if let (Some(_), Some(raw)) = (&local, pr_arg) {
        return Err(format!("--local/--base review the worktree; `{raw}` is a request (give a checkout path, or drop it)"));
    }
    let origin = pr::origin(&repo.root, forced);
    // Nothing given: resolve the open request for this checkout, if any.
    let resolved = if local.is_some() { None } else { pr_arg.map(str::to_owned).or_else(|| pr::resolve_pr(&repo.root, origin.as_ref()?)) };
    let Some(raw) = resolved else {
        // Local mode: the worktree's change against its base.
        let source = local::Source { base: local.flatten(), exclude: exclude.to_vec() };
        let change = source.read(&repo.root)?;
        let untracked = if change.untracked_left_out > 0 { format!("; {} more untracked files left out", change.untracked_left_out) } else { String::new() };
        let against = if change.base == "HEAD" { "uncommitted changes".to_owned() } else { format!("against {}", change.base) };
        println!("review-master: local review of `{}` ({against}), {} files{untracked}", change.branch, change.model.files.len());
        if !change.skipped.is_empty() {
            eprintln!("  excluded from the reviewed diff: {}", change.skipped.join(", "));
        }
        return Ok(Change {
            pr: None,
            local: Some(source),
            root: repo.root.clone(),
            branch: change.branch.clone(),
            snapshot: server::Snapshot::local(change),
            _checkout: None,
        });
    };
    let pref = pr::parse_ref(&raw, origin.as_ref(), forced)?;
    let meta = pr::meta(&pref)?;
    let mut state = if meta.merged { "merged".to_owned() } else { meta.state.clone() };
    if meta.draft {
        state.push_str(", draft");
    }
    println!("review-master: {} — {}", pref.label(), meta.title);
    println!("  {} wants `{}` ← `{}`; {state}; head {}", meta.author, meta.base_ref, meta.head_ref, &meta.head_sha[..meta.head_sha.len().min(12)]);
    println!("  {}", meta.url);
    if !meta.is_open() {
        eprintln!("note: this {} is {state}; reviews can still be posted", pref.forge.noun());
    }
    let mut model = diff::Model::parse(&pr::diff(&pref)?);
    let skipped = diff::apply_excludes(&mut model, exclude)?;
    if !skipped.is_empty() {
        eprintln!("  excluded from the reviewed diff: {}", skipped.join(", "));
    }
    let (checkout, sha) = pr::checkout(repo, &pref, &meta.head_sha)?;
    let branch = meta.head_ref.clone();
    Ok(Change {
        pr: Some((pref, meta)),
        local: None,
        root: checkout.root.clone(),
        branch,
        snapshot: server::Snapshot::request(sha, model, skipped),
        _checkout: Some(checkout),
    })
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args = Args::parse();
    if args.anthropic_login {
        anthropic_auth::login().await?;
        return Ok(());
    }
    if args.update {
        println!("{}", update::update_now().await?);
        return Ok(());
    }
    if args.skill {
        print!("{}", skill::SKILL);
        return Ok(());
    }
    if args.mcp {
        // Claude Code reads the protocol on stdout: nothing else may be printed there.
        return Ok(mcp::serve(args).await?);
    }
    if args.install_mcp {
        install_mcp()?;
        return Ok(());
    }
    if let Some(target) = args.install_skill {
        for path in skill::install(target)? {
            println!("installed the review-master skill at {}", path.display());
        }
        return Ok(());
    }
    for path in skill::refresh_installed() {
        println!("updated the review-master skill at {}", path.display());
    }
    if !args.no_update {
        // Off the startup path; prints a one-line notice when a newer release exists.
        tokio::spawn(async {
            if let Some(message) = update::notice().await {
                println!("{message}");
            }
        });
    }
    if args.configure {
        if !term::interactive() {
            return Err("--configure asks questions: run it in a terminal".into());
        }
        configure::run(config::load()?).await?;
        return Ok(());
    }
    let cfg = config::load()?;
    // First interactive launch without a configuration: set one up, then carry on.
    let engine_flags = args.engine.is_some() || args.model.is_some() || args.effort.is_some() || args.openai_base_url.is_some();
    if cfg.is_none() && !engine_flags && term::interactive() {
        println!("No review-master configuration yet; let's set it up first (`review-master --configure` changes it later).\n");
        configure::run(None).await?;
    }
    let prepared = prepare(&args, None).await?;
    println!("open {}", prepared.url);
    if !args.no_open {
        open_browser(&prepared.url);
    }
    prepared.serve().await?;
    Ok(())
}

/// A review ready to serve: its state, where, and what keeps a temporary checkout alive.
struct Prepared {
    state: std::sync::Arc<server::AppState>,
    listener: tokio::net::TcpListener,
    url: String,
    checkout: Option<pr::Checkout>,
}

impl Prepared {
    /// Serve until Exit (or Ctrl-C); then the temporary checkout goes.
    async fn serve(self) -> std::io::Result<()> {
        let result = server::serve(self.listener, self.state).await;
        drop(self.checkout);
        result
    }
}

/// Acquire what `args` names, start its engine and bind the UI. `session`: opened by a
/// Claude Code session (`--mcp`), which is then the engine unless `--engine` says otherwise.
async fn prepare(args: &Args, session: Option<std::sync::Arc<mcp::Link>>) -> Result<Prepared, String> {
    let cfg = config::load()?.unwrap_or_default();
    let env = |name: &str| std::env::var(name).ok().filter(|v| !v.trim().is_empty());
    let mut choice = config::choose(&cfg, args.engine, args.model.clone(), args.effort.clone());
    // $OPENAI_MODEL sits between flags and the configuration.
    if choice.engine == engine::Kind::OpenAi && args.model.is_none() {
        choice.model = env("OPENAI_MODEL").or(choice.model);
    }
    if session.is_some() && args.engine.is_none() {
        choice = config::Choice { engine: engine::Kind::Session, model: None, effort: None };
    }

    // The positional target may be a PR reference or a path to a checkout/worktree.
    let (repo_path, pr_arg) = match args.target.as_deref() {
        Some(t) if Path::new(t).is_dir() => (PathBuf::from(t), None),
        other => (args.repo.clone(), other.map(str::to_owned)),
    };
    let repo = repo::Repo::open(&repo_path)?;
    let local = (args.local || args.base.is_some()).then(|| args.base.clone());
    let change = acquire(pr_arg.as_deref(), args.forge, &args.exclude, &repo, local)?;
    if change.snapshot.full.files.is_empty() {
        return Err("nothing to review: the diff is empty after exclusions".into());
    }
    let reviews: Vec<(String, String)> = args
        .findings
        .iter()
        .map(|p| {
            let text = std::fs::read_to_string(p).map_err(|e| format!("--findings {}: {e}", p.display()))?;
            let name = p.file_name().map_or_else(|| p.display().to_string(), |n| n.to_string_lossy().into_owned());
            Ok((name, text))
        })
        .collect::<Result<_, String>>()?;

    // A request fetched without a local checkout keeps its cache per project in the
    // user's cache directory, so drafts and chats survive the temporary directory.
    let fetched_project = change.pr.as_ref().filter(|_| change._checkout.as_ref().is_some_and(pr::Checkout::cloned)).map(|(r, _)| r);
    let cache_dir = args.cache_dir.clone().or_else(|| fetched_project.and_then(project_cache)).unwrap_or_else(|| repo.root.join(repo::CACHE_DIR_NAME));
    std::fs::create_dir_all(&cache_dir).map_err(|e| format!("cache {}: {e} (use --cache-dir for read-only checkouts)", cache_dir.display()))?;
    let ignore = cache_dir.join(".gitignore");
    if !ignore.exists() {
        let _ = std::fs::write(ignore, "# review-master cache: local only\n*\n");
    }

    let opts = engine::EngineOpts {
        codex: args.codex.clone(),
        claude: args.claude.clone(),
        openai_base_url: args.openai_base_url.clone().or_else(|| env("OPENAI_BASE_URL")).or(cfg.openai_base_url).unwrap_or_else(|| openai::DEFAULT_BASE_URL.to_owned()),
        openai_api_key: env("OPENAI_API_KEY").or(cfg.openai_api_key),
        timeout: Duration::from_secs(args.timeout_mins.max(1) * 60),
        session,
    };
    let engine = engine::start(choice.engine, choice.model, &opts, &change.root, &cache_dir).await?;
    if let Some(effort) = &choice.effort {
        engine.check_effort(effort).map_err(|e| format!("--effort: {e}"))?;
    }
    let details: Vec<String> = [engine.model().map(str::to_owned), choice.effort.as_ref().map(|e| format!("effort {e}"))].into_iter().flatten().collect();
    let model_note = if details.is_empty() { String::new() } else { format!(" ({})", details.join(", ")) };
    println!("  engine {}{model_note}, checkout {}", engine.kind().id(), change.root.display());

    let draft_key = match &change.pr {
        Some((r, _)) if r.forge == pr::Forge::Gitlab => format!("mr-{}", r.number),
        Some((r, _)) => format!("pr-{}", r.number),
        None => change.branch.replace(['/', '\\'], "-"),
    };
    let viewer = pr::viewer(change.pr.as_ref().map(|(r, _)| r));
    let lsp = lsp::Lsp::new(&change.root, !args.no_lsp, &args.lsp, args.lsp_import_build);
    let servers = lsp.configured();
    if servers.is_empty() {
        println!("  language servers: none (navigation uses text search)");
    }
    for (lang, cmd) in servers {
        println!("  language server: {lang} = {cmd}");
    }
    for (lang, hint) in lsp.missing_for(change.snapshot.full.files.iter().map(|f| f.path.as_str())) {
        println!("  language server: {lang} not found, its files use text search; install: {hint}");
    }
    let state = server::AppState::new(
        change.root.clone(),
        change.pr.clone(),
        change.branch.clone(),
        change.snapshot,
        change.local,
        server::EngineSetup { engine, effort: choice.effort, opts, cache_dir: cache_dir.clone() },
        viewer,
        cache_dir.join(format!("drafts-{draft_key}.json")),
        cache_dir.join(format!("scope-{draft_key}.json")),
        cache_dir.join(format!("summary-{draft_key}.json")),
        cache_dir.join(format!("threads-{draft_key}.json")),
        cache_dir.join(format!("findings-{draft_key}.json")),
        cache_dir.join(format!("flows-{draft_key}.json")),
        cache_dir.join(format!("pad-{draft_key}.json")),
        lsp,
        cfg.voice.clone().unwrap_or_default(),
    );
    for (name, text) in &reviews {
        let imported = state.import_findings(name, text);
        let skipped = if imported.skipped.is_empty() { String::new() } else { format!("; {} section(s) without a file:line left out", imported.skipped.len()) };
        println!("  findings: {} from {name}{skipped}", imported.added);
    }
    if !reviews.is_empty() {
        state.keep_findings(&reviews.iter().map(|(name, _)| name.as_str()).collect::<Vec<_>>());
    }
    let listener = match tokio::net::TcpListener::bind((args.host.as_str(), args.port)).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("note: {}:{} is busy ({e}); using a free port", args.host, args.port);
            tokio::net::TcpListener::bind((args.host.as_str(), 0)).await.map_err(|e| format!("cannot listen on {}: {e}", args.host))?
        }
    };
    let url = format!("http://{}", listener.local_addr().map_err(|e| e.to_string())?);
    Ok(Prepared { state, listener, url, checkout: change._checkout })
}

/// `$XDG_CACHE_HOME/review-master/<host>/<project>` (default `~/.cache/…`).
fn project_cache(r: &pr::PrRef) -> Option<PathBuf> {
    let base = std::env::var_os("XDG_CACHE_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".cache")))?;
    Some(base.join("review-master").join(&r.host).join(r.slug()))
}
