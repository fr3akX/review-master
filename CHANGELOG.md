# Changelog

Each release's section also becomes its GitHub release notes.

## [0.14.0] - 2026-12-10

### Added
- Scratch pad (`s`, **Pad** in the header): the engine draws cards of Markdown with
  Mermaid diagrams when a picture explains better or when asked (**Draw** next to Send in
  the chat, or by voice). `path:line` in a card's text and in diagram nodes opens the code;
  later questions can revise a card; each keeps the question it came from. Saved per
  review; **Wide** gives diagrams room. Works with every engine; the Claude Code session
  sends cards as `pad` in its `reply`.

### Fixed
- Mermaid diagrams in rendered Markdown no longer clip labels with long words.

## [0.13.0] - 2026-12-10

### Added
- Focus mode for local reviews (**Focus** in the header): as edits land on disk — a
  coding agent's, the Claude Code session's — the page goes to the first lines each edit
  touched and marks every line it added or deleted, until the next edit. Remembered per
  review.
- Live-update events (`change`) name the lines each edit touched (`edits`).

## [0.12.5] - 2026-12-10

### Added
- The chat steers the page: an answer can show the code it explains (scrolled to, the
  lines highlighted, in the diff or the file viewer), move to the next or previous file
  and mark files viewed. Works with every engine; the Claude Code session sends these as
  `actions` in its `reply`.

### Changed
- Lines the engine shows stay selected, so "this" in the next question means them.
  Clicks in the chat and other panels (header, live panel, dialogs, toasts) no longer
  clear the selection.
- Voice mode's `open` step takes a range (`start`) and highlights it, like the chat's.

## [0.12.4] - 2026-12-08

### Added
- `open_review` takes `findings` (LLM reviews to show on the code, like `--findings`) and
  `repo` (the checkout a pull/merge request target resolves against).

### Changed
- When a review closes, `wait_for_requests` and `close_review` say who closed it and what
  was submitted (`Review closed by the reviewer (Exit): submitted (approve, 3 comments) at
  …`, or `exited without submitting`); before any review was opened they say that instead.

## [0.12.3] - 2026-12-03

### Added
- The chat drafts review comments when asked, with every engine.

## [0.12.2] - 2026-12-01

### Fixed
- The tests toggle shows for changes whose tests are `#[cfg(test)]` modules only, and
  folds them (**Fold tests**).

## [0.12.1] - 2026-12-01

### Changed
- The live conversation is written into Chat as it happens.

## [0.12.0] - 2026-12-01

### Added
- Live voice conversation: GPT-Live talks, the engine answers and acts (draft comments,
  navigation). Signs in with Codex's ChatGPT sign-in or an OpenAI API key.

## [0.11.0] - 2026-12-01

### Added
- Voice dictation: hold Ctrl+Space in a text box; a local Whisper server or OpenAI
  (`gpt-transcribe`).

## [0.10.2] - 2026-11-30

### Fixed
- Language servers follow edits, so references stay right after the code changes.

## [0.10.1] - 2026-11-30

### Changed
- Claude Code sessions serve the review through `wait_for_requests`; channels are optional.

## [0.10.0] - 2026-11-30

### Added
- The Claude Code session as the engine (`review-master --mcp`), with permission prompts
  relayed to the page.
- Live updates of local reviews.

### Security
- The API answers only `localhost` host names.

## [0.9.0] - 2026-11-24

### Added
- Review local changes: `--local`/`--base`, untracked files, Reload changes, save the
  review as Markdown.

## [0.8.0] - 2026-11-23

### Added
- Markdown files render by default (GFM, Mermaid diagrams, images), with a
  Rendered/Diff toggle.

## [0.7.1] - 2026-11-18

### Changed
- An engine switch in the web UI is saved to the global configuration.

## [0.7.0] - 2026-11-16

### Added
- Switch engine, model and effort from the web UI; sign in to Codex, Claude Code or
  Anthropic and set up the OpenAI-compatible server there.

## [0.6.0] - 2026-11-16

### Added
- Change the reasoning effort from the web UI.

## [0.5.1] - 2026-11-12

### Changed
- More of the review anchors (trimmed ranges, file comments); submit with an empty
  summary.

## [0.5.0] - 2026-11-11

### Added
- Reasoning effort; Metals via coursier; missing language servers are named.

## [0.4.1] - 2026-11-11

### Changed
- Review a pull/merge request from any directory.

## [0.4.0] - 2026-11-11

### Added
- GitLab merge requests through `glab`.

## [0.3.2] - 2026-11-11

### Changed
- `--findings` replaces earlier imports; dismissed findings stay dismissed.

## [0.3.1] - 2026-11-11

### Added
- Exit and Submit & exit buttons.

## [0.3.0] - 2026-11-11

### Added
- Agent skill (`--install-skill`, `--skill`) for reviews review-master imports.

## [0.2.0] - 2026-11-10

### Added
- PR flows, imported LLM findings, code navigation (Scala outline, jump, history).
