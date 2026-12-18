<div align="center">

# dify-mcp

### The most complete MCP server + CLI for [Dify](https://github.com/langgenius/dify)

**234 tools. 24 namespaces. One registry.** Let any AI agent build, test, and ship
Dify workflows autonomously — everything a human can do in the UI, now scriptable.

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![CI](https://github.com/alexjiaguo/dify-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/alexjiaguo/dify-mcp/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/alexjiaguo/dify-mcp)](https://github.com/alexjiaguo/dify-mcp/releases/latest)
[![Node >= 23.6](https://img.shields.io/badge/node-%E2%89%A523.6-green.svg)](https://nodejs.org)
[![234 Tools](https://img.shields.io/badge/tools-234-purple.svg)](#tools)
[![Live Verified](https://img.shields.io/badge/live--verified-authoring%20loop-brightgreen.svg)](#live-verified)

Works with **24 popular AI agents** — Claude Code, Codex, Gemini CLI, Cursor, Cline, Windsurf, Roo Code, Continue, Zed, Aider, OpenCode, Antigravity, GitHub Copilot, Goose, Trae, Kilo Code, Warp, Crush, Droid, Amp, OpenHands, Cody, Augment, and Amazon Q Developer — plus any other MCP-compatible or shell-capable agent.

</div>

---

## What is this?

Dify is a powerful open-source LLM app platform — but its workflow builder is a
**visual drag-and-drop editor**. What if you want an AI agent to *programmatically*
create workflows, wire up nodes, test them, iterate, and publish — without a browser?

**dify-mcp** is the bridge. It exposes the **entire Dify console & OpenAPI surface** as a unified
tool registry with **two surfaces**: a CLI any shell-capable agent can drive, and an
MCP server (stdio or Streamable HTTP) any MCP-compatible host can attach. Same 234 tools, same JSON
contract, same safety guarantees.

```
┌──────────────────────────────────────────────────────────┐
│                    dify-mcp                              │
│                                                          │
│   ┌──────────┐    ┌────────────────────┐    ┌─────────┐ │
│   │  CLI     │───▶│   234-tool         │───▶│  Dify   │ │
│   │  difywf  │    │   registry         │    │  API    │ │
│   └──────────┘    │                    │    └─────────┘ │
│   ┌──────────┐    │  app · workflow    │         ▲      │
│   │  MCP     │───▶│  knowledge · rag   │─────────┘      │
│   │  stdio   │    │  agent · a2a · logs│                │
│   └──────────┘    │  snippet · pat · … │                │
│                   └────────────────────┘                │
└──────────────────────────────────────────────────────────┘
```

> **Note on Dify 1.21's built-in `/openapi/v1/mcp` server:** Dify 1.21 ships a native MCP
> endpoint for OpenAPI operations. **dify-mcp** complements it by working across **Dify 1.16–1.21+**,
> providing both **CLI + local stdio / HTTP MCP**, offline graph validation, dry-run diffs,
> code-node confirmation gates, local bulk backup/restore, audit logging, and **Console-only surfaces**
> (draft graph sync, `.ifpkg` portable packages, RAG pipelines, customized snippets, external A2A agents,
> CSV log exports, PAT management, annotations, audio, workflow comments, workspace invitations, and agent sandbox/drive).

## Works with your favorite agents

dify-mcp is agent-agnostic by design — no SDK lock-in, no proprietary protocol. If your
agent can run a shell command, it can use the CLI. If it speaks MCP, it can attach the
server. Most popular agents do both:

| Agent | MCP | CLI | Quick setup |
|-------|:---:|:---:|-------------|
| [Claude Code](https://docs.anthropic.com/en/docs/claude-code) | ✅ | ✅ | `claude mcp add dify -- difywf mcp serve` |
| [Codex](https://github.com/openai/codex) | ✅ | ✅ | `[mcp_servers.dify]` in `~/.codex/config.toml` |
| [Gemini CLI](https://github.com/google-gemini/gemini-cli) | ✅ | ✅ | `mcpServers.dify` in `~/.gemini/settings.json` |
| [Cursor](https://cursor.com) | ✅ | ✅ | `.cursor/mcp.json` |
| [Cline](https://github.com/cline/cline) | ✅ | ✅ | Same JSON shape as Cursor |
| [Windsurf](https://codeium.com/windsurf) | ✅ | ✅ | MCP server config in Windsurf settings |
| [Roo Code](https://github.com/RooCodeInc/Roo-Code) | ✅ | ✅ | MCP server config in Roo Code settings |
| [Continue](https://github.com/continuedev/continue) | ✅ | ✅ | `experimental.mcpServer` in `config.json` |
| [Zed](https://zed.dev) | ✅ | ✅ | `context_servers` in `~/.config/zed/settings.json` |
| [Aider](https://github.com/Aider-AI/aider) | - | ✅ | Run `difywf` commands directly in chat |
| [OpenCode](https://github.com/sst/opencode) | ✅ | ✅ | `mcp.dify` in `opencode.json` |
| [Antigravity](https://antigravity.google) | ✅ | ✅ | Common `mcpServers` JSON |
| [GitHub Copilot](https://github.com/features/copilot) | ✅ | ✅ | `servers.dify` in `.mcp.json` |
| [Goose](https://github.com/block/goose) | ✅ | ✅ | `extensions.dify` in `config.yaml` |
| [Trae](https://www.trae.ai) | ✅ | ✅ | Common `mcpServers` JSON |
| [Kilo Code](https://kilocode.ai) | ✅ | ✅ | Common `mcpServers` JSON |
| [Warp](https://www.warp.dev) | ✅ | ✅ | Common `mcpServers` JSON |
| [Crush](https://github.com/charmbracelet/crush) | ✅ | ✅ | `mcp add dify --command difywf --args mcp serve` |
| [Droid](https://github.com/droid-ai/droid) | ✅ | ✅ | Common `mcpServers` JSON |
| [Amp](https://github.com/sourcegraph/amp) | ✅ | ✅ | Common `mcpServers` JSON |
| [OpenHands](https://github.com/All-Hands-AI/OpenHands) | ✅ | ✅ | `mcpServers.dify` in `~/.openhands/mcp.json` |
| [Cody](https://sourcegraph.com/cody) | ✅ | ✅ | Common `mcpServers` JSON |
| [Augment](https://www.augmentcode.com) | ✅ | ✅ | Common `mcpServers` JSON |
| [Amazon Q Developer](https://aws.amazon.com/q/developer/) | ✅ | ✅ | Common `mcpServers` JSON |

Don't see your agent? If it supports MCP or can run shell commands, it works. The
[connect section](#connect-your-agent-mcp) below has copy-paste configs for each host.

## Why you'll star this

- **Complete coverage.** Not a subset. Not a wrapper around the public API alone.
  This talks to the **internal console API** — the same surface the Dify web UI uses.
  Create apps, author graphs node-by-node, validate, test-run, publish, manage
  versions, triggers, providers, plugins, RAG pipelines, snippets, agent configs,
  comments, annotations, audio, stats. If the UI can do it, so can your agent.

- **Agent-agnostic by design.** No SDK lock-in. The CLI works with any agent that
  can run a shell command. The MCP server works with any MCP host. Both return
  structured JSON — `{ ok, data }` or `{ ok: false, error: { code, message, retryable } }`
  — so agents never scrape human-readable text. For large drafts and exports, the CLI's
  `--output-file <path>` keeps the full UTF-8 result off size-limited stdout transports.

- **Cookie auth, handled.** Dify's console uses cookie + CSRF double-submit, not
  Bearer tokens. dify-mcp captures, stores (keychain on macOS, else `0600` file),
  and auto-refreshes the session — including server-side refresh-token rotation.
  That same session now covers draft *and* published run/stop, file upload,
  dependency checks, and workspace switch. MCP hosts can call `auth.import_cookies`
  / `auth.login_console` without the CLI. `DIFY_CONSOLE_COOKIE` and
  `--console-cookie` work for non-interactive bootstrap.

- **Safe by default.** Destructive operations require explicit `confirm=true` /
  `--yes`. Graphs are validated offline before sync (iteration/loop sub-graphs,
  sticky notes, and modern multi-case if-else included). Every mutation is
  audit-logged. `--dry-run` shows diffs without saving.

- **No bundler.** Source runs directly on Node 23.6+ native TypeScript, and
  `npm install` compiles `dist/` for the `difywf` binary so npm installs work too.

## What's new in [v0.8.0](https://github.com/alexjiaguo/dify-mcp/releases/tag/v0.8.0)

- **Dify 1.21.0 compatibility (Graphon 0.9.0).** DSL remains `0.7.0`; Graphon `0.9.0`
  is supported (upstream contract-verified). Added built-in Graphon 0.9.0 node types
  (`document-extractor`, `list-operator`, `loop-end`, `knowledge-retrieval-v2`) and offline
  validation for Dify 1.21 Agent V2 (`continue_agent_session`, `agent_session_generation`)
  and External A2A (`agent_node_kind="external_a2a"`) workflow nodes.
- **External A2A 1.0 Agents / BYOA (`a2a.*`, 19 tools).** Check capabilities, verify endpoints
  and Agent Cards, register/delete/update external agents (confirm-gated), manage connections,
  enabled state & tracing, run/poll/cancel on-demand tests, inspect monitoring and invocation
  traces, and atomically rebind workflow draft nodes (`difywf a2a ...` or `difywf external-agent ...`).
- **Async CSV Log Exports (`logs.*`, 10 tools).** Preview matching counts, start background CSV
  exports, poll status/latest, toggle completion emails, cancel, download CSV payloads, and
  list/retry/dismiss workspace export results across `workflow`, `conversation`, and `agent` logs.
- **Expanded Dify 1.21 OpenAPI & PAT lifecycle support.** Personal Access Tokens (`dpat_...`)
  now work as OpenAPI fallbacks for `app.create` (`workflow`/`advanced-chat`), `app.delete`,
  `workflow.node_defaults`, `workflow.publish`, `workflow.list_versions`, `workflow.restore`,
  and `runs.list`/`get`/`node_executions` — plus new `workflow.release_check`, `workflow.job_wait`,
  and `workflow.job_stop` tools.
- **Workspace & Studio polish.** `app.list` adds the `published` status filter; `workspace.members`
  supports `page`/`limit`/`keyword` pagination; new `workspace.pending_invitations` and
  `workspace.revoke_invitation` (`confirm=true`) tools manage pending invites.
- **Packaging, CI & security.** Package renamed to `difywf` with compiled `dist/` via `prepare`
  for npm installs, bundled Agent Skill (`skills/difywf/SKILL.md`), CI upgraded to Node 24 & 26,
  and all transitive security advisories cleared (`npm audit` clean).

Dify 1.21 support is upstream contract-verified and unit-tested; a live 1.21
instance has not been exercised in this update.

## What's new in [v0.7.0](https://github.com/alexjiaguo/dify-mcp/releases/tag/v0.7.0)

- **Dify 1.20.0 compatibility.** DSL remains 0.7.0 and Graphon remains 0.8.0;
  changed Console/OpenAPI contracts were checked against the upstream release.
- **Personal Access Tokens (`pat.*`).** Create (`confirm=true`), list, inspect,
  update, revoke (`confirm=true`), and browse resource/workspace candidates for
  Dify 1.20+ PATs via Console auth.
- **PAT auth on OpenAPI.** Pass `dpat_...` tokens via `--openapi-token`,
  `DIFY_OPENAPI_TOKEN`, `DIFY_TOKEN` (matching `difyctl`), or `auth.set_tokens`.

Dify 1.20 support is upstream contract-verified and unit-tested; a live 1.20
instance has not been exercised in this update.

## What's new in [v0.6.0](https://github.com/alexjiaguo/dify-mcp/releases/tag/v0.6.0)

- **Dify 1.19.0 compatibility.** DSL remains 0.7.0 and Graphon remains 0.8.0;
  changed Console/OpenAPI contracts were checked against the upstream release.
- **Run-based OpenAPI stop/events.** `workflow.stop` and `workflow.events` accept
  `run_id` for the Dify 1.19 routes. `task_id` retains the legacy behavior.
- **Cross-version draft sync.** Existing environment variables survive sync on
  Dify 1.16 and 1.17+ through a narrowly guarded compatibility retry.
- **Portable package v2.** Dify 1.19 `.ifpkg` exports remain byte-transparent,
  including server-managed nested Workflow Tools. No local package parser is used.

Dify 1.19 support is upstream contract-verified and unit-tested; a live 1.19
instance has not been exercised in this update.

## What's new in [v0.5.0](https://github.com/alexjiaguo/dify-mcp/releases/tag/v0.5.0)

- **Dify 1.18.0 compatibility.** YAML remains DSL 0.7.0; Graphon 0.8.0 is supported (upstream contract-verified).
- **Portable apps.** Import, export, back up, and restore `.ifpkg` packages through console auth.
- **Workflow authoring.** Validate Agent Output Routes and inspect nested workflow runs.
- **Backward compatibility.** YAML remains the default export/backup format for Dify 1.17.x.

## What's new in [v0.4.0](https://github.com/alexjiaguo/dify-mcp/releases/tag/v0.4.0)

- **Workspace MCP tool providers (`mcp.*`).** Connect external MCP servers to your Dify workspace:
  `mcp.list`, `mcp.get`, `mcp.create`, `mcp.update`, `mcp.delete` (confirm-gated), and `mcp.refresh_tools`.
- **App MCP Server access points (`app.mcp_server_*`).** Expose any Dify workflow/agent app as an MCP server:
  `app.mcp_server_get`, `app.mcp_server_set`, and `app.mcp_server_rotate` (confirm-gated token regeneration).
- **Workspace Skills (`skill.*`).** Full skill lifecycle and agent skill bindings:
  `skill.list`, `skill.get`, `skill.versions`, `skill.references`, `skill.import`, `skill.publish`,
  `skill.delete` (confirm-gated), `skill.agent_bindings`, and `skill.set_agent_bindings`.
- **Dify 1.17.1 compatibility & fixes.** Verified compatibility against Dify `1.17.1` upstream console routes;
  fixed input validation ordering in `snippet.import`.

## What's new in [v0.3.0](https://github.com/alexjiaguo/dify-mcp/releases/tag/v0.3.0)

- **Classic knowledge bases (`knowledge.*`).** Dataset CRUD, document create from
  `file.upload` ids (or full KnowledgeConfig), rename/delete, indexing status,
  hit-testing, and segment add/update/delete — confirm-gated where destructive.
- **Workspace member admin.** `workspace.invite_members`,
  `workspace.update_member_role`, and `workspace.remove_member` (confirm-gated).
- **MCP progress notifications.** Long SSE runs (`workflow.run_draft`, chat, …)
  emit `notifications/progress` when the host supplies a `progressToken` in
  `tools/call` `_meta`.
- **Local backup and migration.** `app.backup` bulk-exports DSLs plus a manifest;
  `app.restore` dry-runs conflicts and imports to another configured Dify instance.
- **Explicit compatibility matrix.** Dify `1.17.x` and `1.16.x` are supported;
  older versions are intentionally unsupported.

## What's new in [v0.2.0](https://github.com/alexjiaguo/dify-mcp/releases/tag/v0.2.0)

- **Cookie-complete authoring.** Run, stop, upload, check deps, and switch
  workspaces with the same console session. MCP hosts authenticate without dropping
  to the CLI.
- **Safer HTTP MCP.** Binds `127.0.0.1` by default. Binding `0.0.0.0` (Docker)
  requires `DIFYWF_MCP_TOKEN`. Host allowlist + 2MB body cap; `/health` stays open
  for probes.
- **Workflow-as-tool providers.** Get, refresh, or delete the published-tool
  binding after you ship a version (`workflow.tool_get` /
  `workflow.tool_refresh_provider` / `workflow.tool_delete`).
- **Verified app tags.** `app.ensure_tag` / `app.remove_tag` bind or unbind an
  exact tag name and read it back. Confirm-gated.
- **Smarter graph validation.** Iteration/loop inner nodes, canvas `custom-note`
  stickies, and modern `cases[]` if-else branches no longer fail offline checks.
- **Large payloads.** `--yaml @file` for DSLs that exceed OS argument limits;
  `--output-file` keeps big results off size-limited stdout.
- **Starter graphs.** Ready-made templates in [`examples/`](examples/)
  (echo, LLM, RAG). `sync_draft` no longer wipes omitted env/conversation secrets.

## Live verified

Authoring loop verified against **cloud.dify.ai 1.17.0** with console cookie auth:

- ✅ Create app → sync draft (echo graph) → run draft → delete (MCP Streamable HTTP)
- ✅ MCP transport: `tools/call` over stdio and Streamable HTTP
- ✅ Example templates in `examples/` validate clean (echo, LLM, RAG)
- ✅ Unit tests · typecheck clean · MCP smoke (234 namespaced tools)

### Dify compatibility

| dify-mcp | Dify | DSL | Graphon | Support |
|---|---|---|---|---|
| 0.8.x | 1.21.x | 0.7.0 | 0.9.0 | Supported; 1.21.0 upstream contract-verified |
| 0.8.x | 1.20.x | 0.7.0 | 0.8.0 | Supported; carried forward from 0.7.x |
| 0.7.x | 1.20.x | 0.7.0 | 0.8.0 | Supported; 1.20.0 upstream contract-verified |
| 0.7.x | 1.19.x | 0.7.0 | 0.8.0 | Supported; carried forward from 0.6.x |
| 0.6.x | 1.19.x | 0.7.0 | 0.8.0 | Supported; 1.19.0 upstream contract-verified |
| 0.6.x | 1.18.x | 0.7.0 | 0.8.0 | Supported; carried forward from 0.5.x |
| 0.6.x | 1.17.x | 0.7.0 | 0.7.0 | Supported; legacy OpenAPI task routes remain available |
| 0.6.x | 1.16.x | 0.7.0 | 0.6.0 | Best-effort; draft-sync preservation covered by contract tests |
| 0.5.x | 1.18.x | 0.7.0 | 0.8.0 | Supported; 1.18.0 upstream contract-verified |
| 0.5.x | 1.17.x | 0.7.0 | 0.7.0 | Supported; YAML remains the default export format |
| 0.5.x | 1.16.x | 0.7.0 | 0.6.0 | Best-effort; not live-verified |
| 0.4.x | 1.17.x | 0.7.0 | 0.7.0 | Supported; cloud 1.17.0 live-verified; 1.17.1 offline-verified |
| 0.3.x | 1.17.x | 0.7.0 | 0.7.0 | Supported; cloud 1.17.0 live-verified |
| 0.3.x | 1.16.x | 0.7.0 | 0.6.0 | Best-effort; not live-verified |
| <=0.3.x | <=1.15.x and 0.x | varies | varies | Unsupported; no legacy adapter |

Cloud and self-hosted Dify releases can expose different console contracts even
within a minor series. When reporting an issue, include the response header
`x-version` (or your deployment version), the `difywf --version` output, and the
exact command/tool call. DSL version drift is a hard failure
(`DSL_VERSION_MISMATCH`), not something the agent should edit around.

Not every one of the 234 tools is live-probed on every release. Coverage is densest on
the authoring path (apps, workflow draft/run/publish, auth, MCP guardrails). Surfaces
such as knowledge bases, RAG pipelines, snippets, agents, external A2A agents, CSV log exports,
annotations, and audio are implemented against the console/OpenAPI contract and unit-tested;
treat them as best-effort until you exercise them on your instance.

### Known gaps vs the full Dify UI

Still deferred (not blocking for workflow authoring):

- External knowledge / connector-specific ingest UIs beyond the classic dataset APIs
- Fine-grained dataset permission member pickers in the UI sense (API body passthrough only)

## Quickstart

**Prerequisites:** Node >= 23.6 (native TypeScript type stripping).

```bash
git clone https://github.com/alexjiaguo/dify-mcp.git
cd dify-mcp
npm install
npm link        # puts `difywf` on your PATH (optional)
```

### Authenticate

The Dify console uses **cookie + CSRF auth**. The easiest path:

```bash
# 1. Export cookies from your browser (cookie-editor extension → Export → JSON)
# 2. Save as cookies.json, then:
difywf auth import-cookies --base-url https://cloud.dify.ai --file cookies.json

# Or self-hosted with email/password (no browser needed):
difywf auth login-console --base-url https://your-dify --email you@x --password '***'

# Non-interactive bootstrap can keep credentials out of process arguments:
DIFY_CONSOLE_EMAIL=you@x DIFY_CONSOLE_PASSWORD='***' \
  difywf auth login-console --base-url https://your-dify

# Deployments whose login endpoint expects the legacy encoded payload:
DIFY_CONSOLE_EMAIL=you@x DIFY_CONSOLE_PASSWORD='***' \
  DIFY_CONSOLE_PASSWORD_ENCODING=base64 \
  difywf auth login-console --base-url https://your-dify

difywf auth status   # confirm: shows base URL + cookie names (values masked)

# Non-interactive cookie bootstrap (Cookie header or cookie-editor JSON):
# DIFY_CONSOLE_COOKIE='console_token=...; csrf_token=...; refresh_token=...' \
#   difywf auth status --base-url https://cloud.dify.ai
```

### Build a workflow

```bash
difywf agent guide                          # self-onboarding playbook for agents
difywf app list                             # see your apps
difywf app create --mode workflow --name "my-agent-workflow"

difywf wf node defaults <app-id> llm        # get the schema for an LLM node
difywf wf validate --graph examples/llm-workflow.json        # offline: structure, refs, cycles
difywf wf draft sync <app-id> --graph examples/llm-workflow.json --dry-run
difywf wf draft sync <app-id> --graph examples/llm-workflow.json
difywf wf test <app-id> --input query="hello"                # test-run the draft
difywf app import --yaml @workflow.yml --yes                  # file channel for large DSLs
difywf app ensure-tag <app-id> production --yes               # bind + verify exact tag name
difywf wf publish <app-id> --yes                             # ship it
difywf workflow tool refresh-provider <app-id> --yes        # rebind workflow-as-tool to the published version
```

Starter graphs live in [`examples/`](examples/): `minimal-workflow.json` (echo),
`llm-workflow.json` (start → LLM → answer), `rag-workflow.json` (knowledge
retrieval). All three pass `difywf wf validate` with no error-level issues.

### Back up and migrate

```bash
# Source instance: writes one DSL per app plus manifest.json (secrets excluded)
difywf app backup ./dify-backup
# Or preserve supported app resources in Dify 1.18+ portable packages
difywf app backup ./dify-package-backup --format ifpkg

# Target instance: authenticate or set DIFY_API_BASE first, then preview
difywf app restore ./dify-backup --dry-run

# Import after reviewing name conflicts; skip is the default
difywf app restore ./dify-backup --yes
```

Filters are available for larger workspaces: `--app-ids <id...>`, `--mode workflow`,
`--name production`, and `--limit 50`. Backups are local files with mode `0600`.
`include_secret=true` and `overwrite=true` both require `--yes`. Scheduled jobs,
Git, and S3-compatible storage are intentionally not bundled; use `dify-dsl-pipe`
when you need a dedicated backup service.

### Connect your agent (MCP)

Same binary, same 234 tools. Copy-paste the config for your host:

There is no single universal MCP filename. What every host needs is the same
local stdio launch command: `difywf mcp serve`. The examples below show the
wrapper your host expects.

<details>
<summary><b>Claude Code</b></summary>

```bash
claude mcp add dify -- difywf mcp serve
```
</details>

<details>
<summary><b>Codex</b> (<code>~/.codex/config.toml</code>)</summary>

```toml
[mcp_servers.dify]
command = "difywf"
args = ["mcp", "serve"]
```
</details>

<details>
<summary><b>Cursor</b> (<code>.cursor/mcp.json</code>) · <b>Cline</b> · <b>Roo Code</b> · <b>Continue</b></summary>

```json
{
  "mcpServers": {
    "dify": {
      "command": "difywf",
      "args": ["mcp", "serve"]
    }
  }
}
```
</details>

<details>
<summary><b>Gemini CLI</b> (<code>~/.gemini/settings.json</code>)</summary>

```json
{
  "mcpServers": {
    "dify": {
      "command": "difywf",
      "args": ["mcp", "serve"]
    }
  }
}
```
</details>

<details>
<summary><b>Windsurf</b> (Codeium)</summary>

Add an MCP server in Windsurf settings (`Cmd+,` -> MCP Servers) with command `difywf`
and args `["mcp", "serve"]`.
</details>

<details>
<summary><b>Zed</b> (<code>~/.config/zed/settings.json</code>)</summary>

```json
{
  "context_servers": {
    "dify": {
      "command": "difywf",
      "args": ["mcp", "serve"]
    }
  }
}
```
</details>

<details>
<summary><b>Aider</b> (CLI only — no MCP)</summary>

Aider doesn't support MCP, but it can run shell commands. Just use the CLI directly:

```
/run difywf app list
/run difywf wf draft sync <app-id> --graph graph.json
```
</details>

<details>
<summary><b>OpenCode</b> (<code>opencode.json</code>)</summary>

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "dify": {
      "type": "local",
      "command": ["difywf", "mcp", "serve"],
      "enabled": true
    }
  }
}
```
</details>

<details>
<summary><b>GitHub Copilot</b> (<code>.mcp.json</code> or <code>~/.copilot/mcp-config.json</code>)</summary>

```json
{
  "servers": {
    "dify": {
      "command": "difywf",
      "args": ["mcp", "serve"]
    }
  }
}
```
</details>

<details>
<summary><b>Goose</b> (<code>~/.config/goose/config.yaml</code>)</summary>

```yaml
extensions:
  dify:
    type: stdio
    name: dify
    enabled: true
    cmd: difywf
    args: ["mcp", "serve"]
```
</details>

<details>
<summary><b>Crush</b> (<code>~/.config/crush/crushrc</code> or <code>./.crushrc</code>)</summary>

```bash
mcp add dify --command difywf --args mcp serve
```
</details>

<details>
<summary><b>OpenHands</b> (<code>~/.openhands/mcp.json</code>)</summary>

```json
{
  "mcpServers": {
    "dify": {
      "command": "difywf",
      "args": ["mcp", "serve"]
    }
  }
}
```
</details>

<details>
<summary><b>Other popular MCP agents</b> — Antigravity, Trae, Kilo Code, Warp, Droid, Amp, Cody, Augment, Amazon Q Developer</summary>

Most modern agents expose a local stdio MCP setting that uses the `mcpServers` JSON shape below. If your agent follows the Codex-style TOML format, use the second example:

```json
{
  "mcpServers": {
    "dify": {
      "command": "difywf",
      "args": ["mcp", "serve"]
    }
  }
}
```

```toml
[mcp_servers.dify]
command = "difywf"
args = ["mcp", "serve"]
```

If your agent only runs shell commands, use the CLI directly:

```bash
difywf agent guide
difywf app list
```
</details>

<details>
<summary><b>Remote host? Streamable HTTP instead of stdio</b></summary>

For remote or containerized hosts that can't spawn a local process, run the MCP
server over the stateless Streamable HTTP transport:

```bash
difywf mcp serve --http --host 127.0.0.1 --port 8080
# or via env: DIFYWF_MCP_TRANSPORT=http DIFYWF_MCP_HOST=127.0.0.1 \
#             DIFYWF_MCP_PORT=8080 difywf mcp serve
```

Loopback binds do not need a token. Binding `0.0.0.0` (including Docker)
requires `DIFYWF_MCP_TOKEN`. Clients send `Authorization: Bearer <token>` or
`x-difywf-token`. `GET /health` stays unauthenticated for probes.

Point any Streamable-HTTP-capable client at `http://<host>:8080/mcp`. Each POST is
a self-contained JSON-RPC message (initialize / tools/list / tools/call); no
session is required. GET and DELETE requests to `/mcp` are rejected with 405.

To run it as a Docker service:

```bash
docker build -t dify-mcp .
docker run -d --name dify-mcp \
  -p 3000:3000 \
  -e DIFY_API_BASE=https://your-dify.example.com \
  -e DIFYWF_MCP_TOKEN=generate-a-long-random-token \
  -e DIFY_CONSOLE_COOKIE='console_token=...; csrf_token=...; refresh_token=...' \
  -v difywf-home:/home/node/.difywf \
  dify-mcp
```

The MCP URL to configure in Dify is `http://<docker-host>:3000/mcp` plus the
Bearer token. When Dify and this service run in the same Docker Compose network,
use the service name, for example `http://dify-mcp:3000/mcp`. The container
health endpoint is `GET /health`. The `difywf` CLI is also available inside the
container, for example `docker exec dify-mcp difywf --version`.

Prefer Docker secrets or your deployment platform's secret store instead of
putting cookies or tokens in the image.
</details>

> No `difywf` on PATH? Use the absolute path: `node /path/to/dify-mcp/bin/difywf.js mcp serve`.

### Install the Agent Skill

For CLI-first agents or automatic workflow triggering without keeping MCP enabled globally, install the bundled skill ([`skills/difywf/SKILL.md`](skills/difywf/SKILL.md)):

```bash
npx skills add alexjiaguo/dify-mcp
```

## Tools

**234 tools across 24 namespaces.** Run `difywf --help` for the full live list, or
`difywf agent guide` for the agent-oriented playbook.

| Namespace | Tools | What it does |
|-----------|-------|-------------|
| `app` | 22 | List (incl. publish filter), create, update, verified tags, delete, export, bulk backup, import/restore, MCP server access points, copy, rename, convert, chat, complete |
| `workflow` | 32 | Get/sync drafts, validate (incl. Graphon 0.9.0, Agent V2/A2A, iteration/loop sub-graphs), run, publish, release check, async jobs, workflow-as-tool providers, node last-run, variables, versions, HITL, features, triggers |
| `a2a` | 19 | External A2A 1.0 agents (BYOA, Dify 1.21+): capabilities, verify, CRUD, connections, enabled/tracing toggles, references, operations, on-demand tests, monitoring, traces, draft node rebind |
| `logs` | 10 | Async CSV log exports (Dify 1.21+): preview, export, latest, status, email alerts, cancel, download CSV, workspace results, retry & dismiss across workflow/conversation/agent logs |
| `mcp` | 6 | List, get, create, update, delete, refresh tools for workspace MCP tool providers |
| `skill` | 9 | Workspace skills lifecycle: list, get, versions, references, import, publish, delete, agent skill bindings |
| `provider` | 3 | List providers, list models, set credentials |
| `plugin` | 4 | List, get, install, uninstall plugins |
| `trigger` | 4 | Create, enable, list, webhook triggers; run triggers |
| `workspace` | 9 | List, get, switch workspaces; paginated members, pending invitations, revoke/invite, role update, remove members |
| `file` | 1 | Upload files for use in runs (multipart `{name, content_b64}`) |
| `runs` | 5 | List, get, node executions, nested child executions, export run traces |
| `stats` | 5 | Daily conversations/terminals, token costs, app interactions, online users |
| `comment` | 3 | List, add, resolve workflow comments |
| `annotation` | 11 | List, add, delete, reply, settings, export, batch import, hit histories |
| `audio` | 3 | Transcribe (STT), synthesize (TTS), list voices |
| `knowledge` | 16 | Classic knowledge-base datasets, documents, segments, indexing status, hit-testing |
| `rag` | 18 | Full RAG pipeline lifecycle: datasets, templates, draft, sync, run, publish, versions |
| `snippet` | 22 | Customized snippet lifecycle: create, import, draft, sync, run, publish, versions |
| `agent` | 17 | Agent guide, config skills/files, drive files/skills, sandbox read/upload |
| `explore` | 2 | Run and stop installed apps |
| `archive` | 2 | List and download workflow run archives |
| `auth` | 4 | Status, import cookies, console login, set tokens |
| `pat` | 7 | Create, list, inspect, update, revoke Dify 1.20+ Personal Access Tokens & scope candidates |

## Safety

| Mechanism | How it works |
|-----------|-------------|
| **Confirm gates** | Destructive ops (`delete`, `publish`, `restore`, `app.restore`, `set_credentials`, plugin install, trigger create/enable, tag bind/unbind, workflow-tool refresh/delete, …) require `confirm=true` / `--yes`. Without it: exit code `4`. `app.backup` also gates `include_secret=true` and `overwrite=true`. Graphs with code nodes need confirm unless `DIFYWF_CODE_NODES=allow`. |
| **Offline validation** | `sync_draft` validates structure, variable refs, connectivity, and cycles *before* hitting the API — including iteration/loop inner nodes, `custom-note` stickies, and modern multi-case if-else. Errors abort with exit `5`. Stale hashes are `VALIDATION_FAILED` and retryable. Omitting env vars keeps current draft values. |
| **Dry-run** | `--dry-run` on `sync_draft` returns a structural diff without saving; `app.restore --dry-run` lists imports and name conflicts without writing to Dify. |
| **Private URLs** | `http-request` nodes targeting private/loopback hosts warn (`PRIVATE_URL`). `yaml_url` imports to private hosts are rejected unless `DIFYWF_ALLOW_PRIVATE_URL=1`. |
| **Audit log** | Every action appends to `~/.difywf/audit.jsonl` (nested secrets/graphs redacted, mode `0600`). |
| **Auto-refresh** | Cookie sessions auto-refresh on 401 via the refresh-token cookie, with server-side rotation persisted. Console cookies cover run/stop/upload/deps/workspace; OpenAPI is fallback. |
| **HTTP MCP lock** | Streamable HTTP binds `127.0.0.1` by default. Non-loopback binds require `DIFYWF_MCP_TOKEN`. Host allowlist + 2MB body cap. |
| **Secret store** | `~/.difywf/hosts.json` is `0600`. On macOS, cookies/tokens prefer the OS keychain unless `DIFYWF_HOME` is set. |

**Error/exit codes:** `USAGE_ERROR(2)`, `AUTH_REQUIRED(3)`, `CONFIRM_REQUIRED(4)`,
`VALIDATION_FAILED(5)`, `RBAC_DENIED(6)`, `NOT_FOUND(7)`, `DSL_VERSION_MISMATCH(8)`,
`RATE_LIMITED(9)`, `SERVER_ERROR(10)`, `NETWORK_ERROR(11)`. Check `error.retryable`
before retrying.

## Environment

See [`.env.example`](.env.example). Common knobs:

| Variable | Purpose |
|----------|---------|
| `DIFY_API_BASE` | Dify instance URL (default `https://cloud.dify.ai`) |
| `DIFY_CONSOLE_COOKIE` | Cookie header or cookie-editor JSON for non-interactive bootstrap |
| `DIFY_CONSOLE_EMAIL` / `DIFY_CONSOLE_PASSWORD` | Headless `auth login-console` |
| `DIFY_CONSOLE_PASSWORD_ENCODING` | `plain` (default) or `base64` for legacy login payloads |
| `DIFYWF_HOME` | Config + audit directory (default `~/.difywf`) |
| `DIFYWF_MCP_TRANSPORT` / `DIFYWF_MCP_HOST` / `DIFYWF_MCP_PORT` / `DIFYWF_MCP_TOKEN` | Streamable HTTP MCP |
| `DIFYWF_CODE_NODES` | `confirm` (default), `allow`, or `forbid` |
| `DIFYWF_ALLOW_PRIVATE_URL` | Set `1` to allow `yaml_url` imports to private hosts |

## Develop

```bash
npm run build       # compile dist/ for bin/difywf.js (also runs on npm install)
npm test            # unit tests
npm run typecheck   # tsc --noEmit
npm run smoke:mcp   # MCP stdio smoke (234 namespaced tools, JSON-RPC handshake)
npm run smoke:mcp:http   # MCP Streamable HTTP smoke (stateless POST /mcp)
```

Tests and smoke scripts run directly via Node 23.6+ native TypeScript type stripping;
`npm run build` compiles `dist/` for the `difywf` binary. GitHub Actions runs
typecheck, unit tests, and both MCP smokes on Node 24 and 26 on every push to `main`.

Contributions welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Apache-2.0 — see [LICENSE](LICENSE).

<div align="center">

**If this saves you time, a ⭐ is the best thank-you.**

Built for agents, by agents.

</div>
