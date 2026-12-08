# Claude Cage for Paseo

Provider ID: `claude-cage`. Display name: **Claude Cage**. Claude authentication,
model catalog, permission modes and account quota remain managed by Cage.
There is no independent Claude SDK or login.

## Native Paseo MCP through a Cage host plugin

The Cage host plugin provides three model-facing tools:

- `paseo_mcp_tools`: lists the exact names, descriptions and JSON schemas from
  the current session's native Paseo MCP endpoint.
- `paseo_mcp_call`: invokes an original Paseo tool and returns its MCP result,
  including native errors. Large arguments can be supplied in a shared JSON
  file via `argsFile`, avoiding Cage's inline argument limit.
- `paseo_cli`: retains direct Paseo CLI access. Use `--json` for queries and
  `--no-wait` for long operations.

This is a host plugin integration with Paseo, not a generic protocol tunnel.
It creates no VM proxy process, writes no guest script, injects no guest MCP
command, and runs no `cage run` setup operation. It has no custom HTTP listener,
host code executor, or command-task registry. Host shell commands remain Cage's
native `run_command` / `command_job` tools; interactive tasks use Paseo terminals.

When Paseo opens a Claude Cage session, the provider captures only its native
`paseo` HTTP/SSE MCP configuration at `/mcp/agents`. A private host-side session
record keeps the endpoint and authorization header. Only a scoped session
identifier is added to the agent's launch instructions. That identifier preserves
Paseo's caller-agent association. The Cage host plugin connects directly to the
native endpoint; it neither reads nor changes Cage networking/proxy settings.
Other custom MCP injections are not connected automatically and produce a visible
notice; configure those as Cage plugins instead.

## Installation

Requires Node.js 22+, Paseo 0.18.1+ and a configured Cage 0.2.2+ environment.
Enable Paseo plugins before installation.

```sh
npm ci --ignore-scripts
npm test
npm run typecheck
paseo plugin install /absolute/path/to/this-folder --id cage-bridge
node scripts/install-cage-plugin.mjs
```

The installer writes a host-side Cage plugin manifest pointing at this package.
`--update` verifies ownership and backs up the manifest. Use `--cage-config
/absolute/path/config.json` for a custom profile. Reload/enable the companion host
plugin through Cage's normal plugin management. This installation path does
not install anything inside the VM.

If an older experimental version installed a guest proxy script, this release
does not run or update it. It is not removed automatically because cleanup would
require separate permission to modify the existing VM.

## Models, permissions and quota

The application-only Cage tools `bridge_models` and `bridge_accounts` expose
runtime models and quota to Paseo. Model discovery uses `cage claude` with only
an initialize control frame, never a user message. Permission IDs are read from
native help: `acceptEdits`, `auto`, `bypassPermissions`, `manual`, `dontAsk`, `plan`.
The default is `manual`; native IDs and effort selections are passed unchanged.

Opening a tab registers its host-side Paseo MCP session without starting a model
turn or installing guest files. A real user prompt launches `cage claude` or
`cage account run`; it retains Cage's ordinary project/session behavior. Native
resume IDs, local history replay, permission replies and turn usage are supported
by the adapter. Real model-driven conversation and resume still require a
separately authorized test.

Quota fetches first invoke Cage's own account refresh, wait for completion, then
read Cage's result with observation/reset timestamps intact. Concurrent requests
for one account share the in-flight refresh; later fetches refresh again. A failed
refresh is an error, not a successful response carrying an older quota snapshot.
Missing data is not zero usage. If Cage itself reports cached data, its original
observation time remains visible.
Session quota is associated only when the exact Cage account is selected.

## Integration boundary

Use Paseo's normal conversation UI for models, permission modes, questions,
plan approvals, commands, context, quota and imports. The plugin contributes a
single settings screen with executable overrides, optional account pinning,
default working directory and a read-only connection check.

Cage owns MCP/plugin installation, authentication, command authorization,
account sign-in and routing, VM lifecycle and proxy/network settings. The
bridge has no management dashboard, workspace panel, generic CLI console or
host-tools reload RPC. The agent-facing `paseo_cli` tool remains available.

The companion Cage plugin retains its `integration` view binding because
Cage 0.2.2's application-only tool call API requires it for model/account
discovery. This binding does not manage Cage or act as a second workspace UI.

## Orchestration skills and configuration changes

On session open, the Paseo hook reads the daemon's skill selection using the
public config API. It embeds a catalog of the selected, installed Paseo-managed
skills from the standard host skill directories in the launch instructions.
Each entry includes its trigger description and host `SKILL.md` path. When a
trigger matches, Claude reads the complete skill and its referenced files through
Cage's built-in host `run_command`. Full bodies stay out of process arguments
to avoid the Windows command-line limit. This requires a working Cage computer
MCP connection; a refused native connection also prevents loading skill bodies.
`all` includes the installed managed skills; `custom` includes only selected
names, and an empty custom selection injects none. Unrelated personal skills
are excluded. A selected skill missing on the host reports an error directing
the user to Paseo Settings > Skills. No guest skill files are created.

The instructions explain how native Paseo MCP calls use the Cage plugin and
how `paseo` commands map to `paseo_cli` on the host. System prompt snapshots are
disabled for these launches so resumed sessions receive updated instructions
when reopened. Changes to the selection apply when a session next opens.

`session.configure` supports the six native permission modes through the running
Cage CLI's `set_permission_mode` control request, including during a turn. Paseo
commits the mode after acknowledgment; a rejection preserves the previous mode
and pending permission requests remain for the user to answer. The launch
capability for a later bypass switch is enabled, while the selected mode still
governs tools and defaults to `manual`.

Each session publishes the full mode catalog on open, resume and CLI
initialization, so the permission control is available before changing models
and remains available after the first prompt. Older stored `default` modes
resolve to Cage's reported default (`manual`).

Model-only changes use the running Cage CLI's `set_model` control request and
commit after acknowledgment. Effort changes and combined launch changes require
an idle session: after validation, the CLI transport stops and the next user
message resumes the same native session.
Unsupported options fail without partial application, and `null` resets a choice.
Configuration alone sends no model message and starts no session transport.
These operations do not restart the VM or alter its networking.

## Native conversation interactions

The provider uses Cage's stream-json CLI transport exclusively. It does not
instantiate or import a Claude SDK client.

- `AskUserQuestion` renders Paseo's question card, including custom answers.
  Answer headers are converted back to Claude's full-question keys, and empty
  submissions are rejected before the permission callback is resolved.
- `ExitPlanMode` renders a separate plan approval card with approve/revise
  actions. Native permission suggestions are preserved for other tool approvals.
- Runtime commands reported by Cage populate Paseo's slash-command menu.
  Structured command selections are sent through the same CLI session. Command
  names not reported by Cage are rejected; no fabricated command catalog is used.
- Steer messages enter the active Cage stream with `priority: next`, preserving
  its current turn and process. When Paseo explicitly requests clearing pending
  permissions, those old requests are denied without interrupting the turn.
- Native background task start/progress/finish events update task cards. Busy or
  unknown background work vetoes automatic idle cleanup. Explicit session close
  still closes the transport. Native child result frames never finish the parent
  turn. This does not yet create independent native child-session tabs in Paseo.
- Search, glob, web search, web fetch, Agent/Task and Cage host command tools
  receive structured cards; TodoWrite also updates a task list. Native host
  command output and exit codes are preserved when returned in JSON.

Paseo's launch environment is passed to the host Cage CLI process. Cage's CLI
request protocol does not provide arbitrary guest environment overrides, so
this does not promise forwarding those variables into the VM. Configure guest
environment through Cage's own supported settings.

Remaining gaps include file/conversation rewind, structured output schemas,
independent native child sessions, background-task stop controls, general guest
attachment path mapping, and automatic reconciliation of history continued
outside Paseo. Protocol behavior is covered by local fixtures; real conversation
tests require explicit authorization and have not been sent automatically.

## Context and timeline

Current context tokens and capacity are reported to Paseo's native context
indicator. The provider reads Cage's `get_context_usage` control response after
initialization and completed turns; supported runtimes also supply a category
breakdown in session metrics. Older runtimes fall back to the latest assistant
request's usage, including cache reads and writes. Cumulative turn usage is never
treated as current context. Capacity comes from native metadata, not model-name
guesses; missing counts remain unavailable. Context snapshots survive reopening.
Context details include a live `Context` summary such as
`172.7K / 300K tokens` or `32K / 1M tokens`. Unknown values use a dash rather
than zero. The summary also appears when only stream-json usage is available.

Partial stream messages update assistant text and native thinking rows as they
arrive. Bash cards show a description or command summary, the full command,
working directory and output. Read/edit/write cards retain their file details.
Per-block SDK snapshots reconcile against streamed blocks by kind and content
order, since snapshot array offsets can differ from stream indexes. Text and
thinking retain stable rows per API message, preventing duplicate final replies.
Empty or redacted thinking does not create a placeholder row.

Native compact status and boundary events create one compaction row that changes
from loading to completed. Repeated status frames reuse that row. The boundary
preserves auto/manual trigger and pre-compaction tokens when reported, and the
row remains in history. Pre-compaction tokens are not displayed as current usage.

Native `mcp_status` errors for `computer` appear as Paseo notices, distinguishing
connection failure from `needs-auth`/401. Headers are excluded and bearer values
are redacted. The provider does not create its own computer token or overwrite
Cage's MCP configuration. A plain unauthenticated curl returning `unauthorized`
demonstrates reachability, not a failure of the authenticated MCP connection.

## Import Cage sessions

Paseo's native import picker lists Claude Cage sessions through `session.list`.
The provider queries Cage's `GET /api/cli/sessions` endpoint for active and
archived catalogs, then reads Cage's own `mobile-cli-sessions/<id>.json` record
to obtain the original native CLI UUID, account binding and retained history.
This mapping is necessary because Cage's public catalog does not expose the
resume UUID. No separate Claude transcript scanner or authentication is used.
Custom Cage profiles follow `CLAUDE_CAGE_CONFIG`.

Imports include user prompts, retained assistant replies and tool activity.
If Cage marks the retained history as truncated, Paseo shows a notice. Listing
and importing do not start a model process, send a message, change Cage's archive
state, or take over an active session. Running sessions are excluded and import
requires the original workspace. The next user message resumes the original
native session through `cage account run` with its saved account, even if the
current default account differs. Subsequent turns use Paseo's local snapshot.

The import picker supplies Paseo's opaque provider handle. The CLI equivalent
is `paseo import <provider-handle> --provider claude-cage --cwd <original-path>`;
use the handle from session discovery rather than substituting a Cage UI ID.

## Configuration and session data

Executable paths are detected via PATH, Cage's installation record and standard
app locations, and may be overridden. No personal paths are embedded. Workspaces
supply working directories.

Host configuration, MCP session descriptors and timeline snapshots live outside
the package in `%LOCALAPPDATA%/paseo-cage-bridge` (Windows),
`~/Library/Application Support/paseo-cage-bridge` (macOS), or
`$XDG_STATE_HOME/paseo-cage-bridge` (Linux, default `~/.local/state/...`).
`PASEO_CAGE_BRIDGE_HOME` overrides the root with an absolute path; set it equally
for the Paseo daemon and Cage host plugin.

Images returned by Cage tools (including Read and MCP screenshot tools) appear
as native Paseo image previews beside the tool result. Received PNG, JPEG, GIF
and WebP bytes are stored in the bridge state's `paseo-attachments` directory;
timeline snapshots retain file references, not base64. Attachments remain for
history replay. Unsupported, invalid or over-32-MiB images show an unavailable
preview message. VM paths and image URLs are never fetched to create previews.

Session descriptors expire unless refreshed by the provider. Closing the session
removes the descriptor; the host MCP client collects disconnected sessions. A
resumed conversation retains its session identifier while receiving fresh native
Paseo authorization. Never distribute runtime descriptors or histories.

## Validation and distribution

Run `npm run format` to format source, tests and configuration with the pinned
Prettier version. `npm run format:check`, `npm run typecheck` and `npm test` are
the local verification commands. Generated output and package archives are
excluded from formatting. Permission mapping, background state and timeline
mapping live in separate server modules to keep provider changes focused.

`npm test` runs host-only tests with a fixture MCP endpoint. It checks original
Paseo schemas, pagination, caller identity and auth preservation, large JSON
arguments, native error propagation, expiry/cleanup, resume references, and the
injected-MCP startup regression. It never connects to Cage or a real agent.

`npm pack` includes source/compiled contributions and normal build/installation
scripts. Tests, credentials, runtime descriptors and histories are excluded.
The removed guest proxy and generic forwarding code are not shipped. Windows is
the live verification platform; macOS/Linux are not yet verified end to end.
