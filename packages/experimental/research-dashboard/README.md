---
description: "Optional DSH Web panels for external tasks and read-only local or SSH CLI sessions."
kind: "package-reference"
---

# @deepseek-ai/dsh-research-dashboard

## Summary

The dashboard displays external research tasks and the current account's Codex, OpenCode, AGY, and Claude Code sessions. Opening DSH automatically inspects the local Host and saved SSH accounts. Each CLI refreshes independently. Select a task for execution results or a CLI session for recorded inputs and replies, with Markdown tables, lists, and code blocks. The default view reads the latest five user-led turns, including replies, and refreshes an open session using the configured interval. Technical trace opens recorded tool activity, thinking and other context. Earlier records remain available through pagination. Use Switch sessions to open another session from the selected host, or Back to sessions to return to the host overview. A title renamed in the dashboard is stored on the DSH Host and takes precedence over the CLI title without editing the original transcript. The dialogue reflects the transcript and may omit inputs the CLI did not record. CLI inspection also works when the optional research state service is unconfigured. The research Web profile suppresses automatic model credential onboarding. In the Models settings, operators can still configure credentials explicitly.

## Use this package

Start the [research state service](../../../services/research-state/README.md). Set its address and operator token in the DSH Host environment. The Host needs Python 3 and OpenSSH for remote connections. Build DSH and launch Web with the research overlay.

```sh
export DSH_RESEARCH_URL=http://127.0.0.1:8098
pnpm run build:artifacts
pnpm dsh web --patch packages/experimental/research-dashboard/cordis.source.patch.yml
```

Open Research tasks in the DSH sidebar. The list refreshes every 15 seconds while open. A running attempt with a heartbeat older than 90 seconds is marked overdue. It retains its recorded execution status. Open an artifact button to see its storage path and a bounded preview. The log preview reads the tail. The panel connects through an owner-only Host route and the operator token stays on the Host.

Open CLI sessions to inspect automatically collected observations. Each CLI has a distinct color. The session list and the detail sidebar prioritize sessions with observed work in progress, followed by sessions linked to a visible process. Tool cards with active sessions appear before idle cards. Linked sessions can also open directly from their process. Processes without a matching ID offer recent sessions to choose from. Sessions with observed work in progress also appear in the expanded list and carry a red rotating indicator. The collector looks back across recent Codex records for turn markers, including when a large tool result follows the start of the turn. It also checks AGY plaintext step status, and OpenCode SQLite busy/idle timestamps when available. A directly linked CLI process confirms liveness. Without a direct link, an eligible process and a recording updated within four refresh intervals are required. Other recent sessions start collapsed. Codex Guardian reviews with a recorded parent appear under the parent’s collapsed automatic approval records. An active review marks the original session as reviewing. Titles prefer the CLI’s saved name and otherwise use a prompt excerpt or update time. Add an SSH host with its address, port, account, and password or private key. Encrypted private keys accept a passphrase. Saved connections are collected again whenever DSH opens. A failed host connection pauses automatic reconnection until Refresh is selected. Other hosts and individual CLI readers continue refreshing. Credentials reside in mode-0600 files under `$DSH_HOME/host-cli`, with a mode-0700 directory. The first connection records the SSH host key and later connections reject a changed key. Forgetting a connection removes its saved credential.

Pin sessions from a tool card, the session switcher, or a transcript. The overview shows pinned transcripts under their respective CLI, and the detail view shows other pinned transcripts beside the selected session when space permits. Visible pinned transcripts refresh automatically at the configured interval. Pins are scoped to the selected host and stay available while the CLI sessions panel is open.

The collector executes from memory using Python's standard library. It reads the account's process table and existing session files. Current processes and saved sessions have distinct records. A process association requires an explicit session ID or an open session file. Process presence alone leaves generation and approval state unknown. A container reports its visible process namespace. See the [deployment guide](../../../deploy/research/README.md) for host visibility.

## Host inspection API

The DSH Host Connection authenticates `/api/host-cli`. Responses use `Cache-Control: no-store`. `GET ?op=hosts` returns public connection metadata and the refresh interval. `GET ?host=<id>&op=scan` starts one process-table observation and four parallel CLI readers, returning `{scan, host}` with `host.version = 1`. `GET ?host=<id>&scan=<scan>&tool=<tool>` awaits that CLI's result independently. Session rows include an opaque `key`, native `id`, title, source path, format, and update time.

`GET ?host=<id>&scan=<scan>&tool=<tool>&session=<key>` reads a bounded context page. The returned `before` cursor requests an earlier page. Source paths come exclusively from the Host's last successful CLI collection, so a failed refresh or expired scan does not invalidate its known session keys. `POST` saves a validated SSH connection, and `POST ?host=<id>&op=forget` forgets it and cancels its pending collection. Mutations require a same-origin request. Responses expose public connection fields. The private collector uses JSON lines over local pipes or SSH, with the same observation and detail types for every host.

The collector bounds each CLI to 30 recent sessions and discovery to 4,000 filesystem entries. Context pages are capped at 192 KiB and individual text fields are clipped. Oversized or incomplete JSONL records have a bounded raw-text preview with an earlier-page cursor. SQLite uses a native read-only connection with `query_only`, a short lock timeout, and a query deadline. Database and WAL contents remain unchanged. SQLite may update its shared-memory reader-lock state. A WAL without an existing shared-memory sibling reports unavailable rather than creating one. Collection state stays in memory, and original transcripts remain on the inspected account.

Host configuration accepts `hostCliDirectory`, `hostCliPython`, `hostCliTimeoutMs`, and `hostCliRefreshMs`. Defaults are the private state directory above, `python3`, 20 seconds per collection, and 15 seconds between refreshes. The refresh interval accepts 5–300 seconds. CLI roots respect `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, and `XDG_DATA_HOME`. `DSH_HOST_CLI_HOME` selects the observed home in a read-only container mount.

## Model Experience

The panel contributes no tools, prompts, or tokens to model requests.

## Known Limitations and Deferred Work

OpenCode reads both generations of SQLite session tables and falls back to legacy JSON when the database has no recognized session table. AGY reads plaintext transcript or full-transcript JSONL when present, including sessions without a separate database file. Versions that retain only private protobuf records expose metadata and an explicit context limitation. CLI context is the recorded history available from that tool. Complete per-request model inputs require tool support. Approvals and active generation remain unknown without native evidence. Windows process discovery and older binary session formats are deferred. Artifact previews require an accessible file in a state-service store.
