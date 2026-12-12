# SessionKeeper

**Your AI coding sessions, kept.** SessionKeeper takes a versioned local copy of every Claude Code session — transcript, subagents, workflows, tool outputs — and of each project's memory, so that when retention, an update or a crash takes them, you still have them.

**Install:** `code --install-extension argalla.sessionkeeper` · [Marketplace](https://marketplace.visualstudio.com/items?itemName=argalla.sessionkeeper) · [Open VSX](https://open-vsx.org/extension/argalla/sessionkeeper)

> Not affiliated with Anthropic or OpenAI. Works with the files Claude Code writes on your own machine.

## Why

Claude Code deletes session transcripts older than `cleanupPeriodDays` at startup — **30 days by default**, with no warning, no trash and no undo. People lose months of work to it: [58 of 69 transcripts gone](https://github.com/anthropics/claude-code/issues/86730), [~950 transcripts hard-deleted](https://github.com/anthropics/claude-code/issues/85466), [months of history destroyed](https://github.com/anthropics/claude-code/issues/84279). Updates and crashes take their own toll, and sometimes the data is still on disk while the index says the session is empty.

Those transcripts are not chat logs. They are the decisions, the commands, the failed attempts and the reasoning behind code you shipped.

![Sessions with their backup state](https://raw.githubusercontent.com/TecniartGalicia/sessionkeeper/main/media/shots/03-huerfana.png)

*Sessions are listed by project and by title, with the state of each one: a green shield means backed up, and the orange archive icon is a session that **no longer exists on disk** — it lives only in the vault now, and can still be restored and exported.*

![The Doctor report](https://raw.githubusercontent.com/TecniartGalicia/sessionkeeper/main/media/shots/04-doctor.png)

## What it does

- **Backs up the whole session, not just the file.** A Claude Code session is `<id>.jsonl` *plus* a sibling folder with subagents, workflows and tool outputs, nested several levels deep. Copy only the transcript and you keep something that looks complete and isn't. SessionKeeper copies everything in there, whatever it is called, and each project's `memory/` folder too.
- **Incrementally.** Transcripts only ever grow, so after the first copy each cycle stores just the new bytes — typically kilobytes, and a fraction of a second. If a file is rewritten or truncated instead of appended to, SessionKeeper notices (it compares what it already copied in full, or by samples spread through transcripts over 8 MB) and starts a new version rather than corrupting the old one.
- **Restores carefully.** Every chunk is checked before anything is written; files that already match are left alone; nothing is written over without first saving a byte-for-byte copy; and a session that is running right now is never touched. If a session was rewritten on disk at some point, you choose which version you want back. It also puts back single files that went missing from a session that is still there.
- **Warns you in time.** When sessions without an up-to-date copy are a week away from the cleanup period, you get a notice in the status bar and, at most once a day, a message. You can turn it off.
- **Tells you what's at risk.** The Doctor lists what would fall outside your retention window, which sessions now exist only in the vault, which ones have lost files, and how much space everything takes.
- **Stays out of the way.** Copying gives the editor room to breathe, shows its progress and can be cancelled; what was already copied is kept. It stops at the vault size you set (10 GB by default) or when the disk is nearly full, and it never deletes a copy to make room.
- **Exports to Markdown**, with credentials redacted.

## What it does not do

It is not a history viewer. It shows enough to find and rescue a session — no Mermaid, no timelines, no tags. If what you want is to *browse* your history, [Codex History Viewer](https://marketplace.visualstudio.com/items?itemName=hiztam.codex-history-viewer) is free, mature and very good at exactly that; the two work fine side by side.

It does not encrypt the vault: the copies are as readable as the originals. If you need them encrypted, put the vault on an encrypted drive.

It does not promise that a restored session will resume. Restoring gives you the bytes back; whether the tool reopens them is the tool's call.

## Pro

Everything above is free, for good. **Pro adds two things**, for a **one-time 12 €**:

- **Continuous watching** — from the moment VS Code starts, sessions get backed up while you work, without pressing anything and without opening the view. A change waits a few seconds, or up to a minute if it is small, so that copies are not made one line at a time.
- **Codex as a second source** — `~/.codex/sessions` alongside Claude Code.

`SessionKeeper Pro: get a licence` opens the checkout ([Polar](https://polar.sh) is the merchant of record: it invoices you and handles VAT). One key activates **three** computers, and you can free a slot from your Polar customer portal.

**Pro only ever adds.** Backing up by hand, restoring, exporting and the Doctor stay free with no licence at all, so a key that expires only turns the watching off — you are never locked out of your own copies.

**Our commitment**: if we stop developing SessionKeeper, Pro is released for free. The vault is an open format and `restore.mjs` works without us either way.

## Requirements

- VS Code 1.95 or newer.
- Claude Code with its local session files (`~/.claude/projects`, or `CLAUDE_CONFIG_DIR`). Codex support is experimental and off by default.
- Somewhere to keep the vault. Pick a folder you already back up.

## Privacy

Everything stays on your machine. No telemetry, no accounts, no network calls. SessionKeeper only ever writes inside the vault folder you choose — plus, if you explicitly ask it to, the file you are restoring. See [PRIVACY.md](PRIVACY.md).

**Transcripts can contain secrets.** Anthropic's own docs say so: if a tool reads a `.env` or a command prints a credential, the value is written to the transcript. SessionKeeper tells you when it sees credentials, and redacts them on export — but it never edits your files, so treat the vault like the sensitive folder it is, and think twice before pointing it at a cloud-synced drive.

## Your copies are yours

The vault is an open format: gzip chunks plus a readable `gen.json`. Every vault ships with `RESTORE.md` and a standalone `restore.mjs` that recover everything **without this extension**, without a licence, and without us. Backing up, restoring and exporting are free, and will stay free.

## Licence

MIT — see [LICENSE](LICENSE). Issues and questions: [GitHub](https://github.com/TecniartGalicia/sessionkeeper/issues).
