# Claude Cage

Use Paseo's normal conversation interface. The plugin adds one settings screen
for executable paths, an optional account binding, default directory and a
read-only connection check. Manage MCP plugins, authentication, VM and networking
in Cage. There is no separate dashboard or command console.

Use Cage-managed Claude sessions in Paseo with runtime model names, native
permission modes and Cage account quota snapshots.

The companion Cage host plugin provides native Paseo MCP tool discovery and
calls, plus Paseo CLI access. It connects directly from the host to Paseo's
session-scoped MCP endpoint, preserving the original tool schemas, results and
caller-agent identity. Connection headers remain on the host.

The provider injects installed Paseo orchestration skills according to the
daemon's selection. Permission modes switch in the running CLI after native
acknowledgment. Model and effort changes apply while idle. Context usage,
streamed thinking, and commands with their output appear in Paseo.

Native questions and plan approvals use Paseo's interactive cards. Commands
reported by Cage appear in the slash menu, and steer messages continue the
current turn. Background task events update cards and protect their runtime from
automatic idle cleanup. Search, web, Todo and native host commands have structured
timeline details. Independent child-session tabs and rewind are not yet supported.

Paseo's import picker lists idle Cage sessions, including archived ones. Import
replays Cage's retained history and preserves the original account and native
resume UUID without sending a prompt or changing Cage's archive state. It reads
Cage's session catalog API and its own local session mapping records, not a
separate Claude login or transcript store.

No generic MCP tunnel or VM proxy is installed. This version creates no guest
scripts, host execution service or new HTTP listener, and does not change Cage's
network or proxy settings. Host commands use Cage's built-in tools. Other custom
MCP injections require Cage plugins and produce a notice rather than silently
connecting through the host.

Requires Node.js 22+, Paseo 0.18.1+ and Cage 0.2.2+. Paths are discovered or set in
settings; private session descriptors and histories stay outside the package.
Model discovery initializes Cage's managed CLI without user messages. Actual
conversation/resume validation requires an authorized model-driven test.
