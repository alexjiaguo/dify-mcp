// Self-onboarding playbook returned by agent.guide / difywf agent guide and
// the difywf://guide MCP resource. Written for LLM agents, not humans.

const SECTIONS: Record<string, string> = {
  overview: `# difywf — agent guide
You are using difywf to author Dify workflows without the web UI. Everything a
UI user can do — create apps, edit graphs, test, publish — is a tool call.

Surfaces: CLI (\`difywf <ns> <verb> [flags]\`) and MCP tools (same names, dots
become underscores: \`workflow.sync_draft\` -> \`workflow_sync_draft\`). Both
return the same contract: { "ok": bool, "data": ..., "error": { "code",
"message", "retryable" } }. Parse this JSON; never scrape human text.

Targets: dify-mcp 0.8.x supports Dify 1.21.x, 1.20.x, 1.19.x, and 1.18.x (contract-verified) and
1.17.x (cloud 1.17.0 live-verified; 1.17.1 offline-verified), plus best-effort
1.16.x. DSL version 0.7.0. Graphon is server-side: 0.9.0 on 1.21+, 0.8.0 on 1.18–1.20,
0.7.0 on 1.17.x, 0.6.0 on 1.16.x. Dify <=1.15.x and 0.x are unsupported.
App modes: workflow | chatflow (advanced-chat) | chat | agent (agent-chat) | completion.

Auth: the authoring surface (/console/api) uses cookie+CSRF, not Bearer.
MCP tools: \`auth.import_cookies\`, \`auth.login_console\`, \`auth.set_tokens\`,
\`auth.status\`. CLI: \`difywf auth import-cookies --file cookies.json\`
(browser cookie-editor JSON; auto-picks the 3 auth cookies),
\`difywf auth login-console\`, or \`difywf auth token --console-cookie\`.
You can also set DIFY_CONSOLE_COOKIE (Cookie header or JSON) or
--console-cookie. Sessions auto-refresh via the refresh_token cookie.
OpenAPI (/openapi/v1, enabled by default on Dify 1.20+) accepts either a
Personal Access Token (PAT, \`dpat_...\`, managed via \`pat.*\`) or an OAuth
device token (\`difywf auth login\`) via DIFY_OPENAPI_TOKEN, DIFY_TOKEN,
--openapi-token, or \`auth.set_tokens\`.
PAT scope boundary: on Dify 1.20, PATs cover OpenAPI resource calls/discovery
(apps, :run, :stop, /events, /files, HITL forms, workspaces). On Dify 1.21+,
PATs also cover workspace management on /openapi/v1 (app create/delete,
publish, release check, versions/restore, runs, node-types, async jobs, DSL
import/export, workspace switch). Draft graph sync, .ifpkg packages, RAG
pipelines, snippets, log exports, external A2A agents, and PAT management
still require console cookies.
Base URL: --base-url, DIFY_API_BASE, or the active host in ~/.difywf/hosts.json
(or $DIFYWF_HOME). Check with \`auth.status\`.
HTTP MCP: stdio is trusted; Streamable HTTP binds 127.0.0.1 by default.
Non-loopback binds require DIFYWF_MCP_TOKEN (Authorization: Bearer or
x-difywf-token). /health stays unauthenticated for probes.`,

  quickstart: `# Golden path: spec -> published workflow
1. app.list / app.get — find or create the app (app.create with mode).
2. workflow.node_defaults — fetch the schema for each node type you will use.
3. Build the graph: { nodes: [{id, data:{type, ...}}], edges: [{source, target, sourceHandle, targetHandle}] }.
   - Node ids: unique strings. Every graph needs exactly one start node.
   - References: templates use {{#nodeId.varName#}}; selectors use ["nodeId","varName"].
   - A node may only reference nodes upstream of it (no forward refs, no cycles).
4. workflow.validate — offline check. Fix every error-level issue.
5. workflow.sync_draft with dry_run=true — review the diff, then sync for real.
6. workflow.run_draft with inputs — read the events; fix and repeat.
7. workflow.publish with confirm=true — requires a model provider to be
   configured first (provider.list / provider.set_credentials).
If sync_draft fails with a stale-hash error: refetch workflow.get_draft and
retry with the fresh hash (VALIDATION_FAILED, retryable=true). Existing
environment/conversation variables are preserved on 1.16-1.21. On 1.17+ the
client retries without the legacy environment_variables field only after the
server rejects it as extra_forbidden. Manage env vars with the dedicated
workflow variable tools.`,

  compatibility: `# Compatibility contract
dify-mcp 0.8.x:

| Dify | DSL | Graphon | Support |
|---|---|---|---|
| 1.21.x | 0.7.0 | 0.9.0 | Supported; 1.21.0 contract-verified |
| 1.20.x | 0.7.0 | 0.8.0 | Supported; 1.20.0 contract-verified |
| 1.19.x | 0.7.0 | 0.8.0 | Supported; 1.19.0 contract-verified |
| 1.18.x | 0.7.0 | 0.8.0 | Supported; 1.18.0 contract-verified |
| 1.17.x | 0.7.0 | 0.7.0 | Supported; cloud 1.17.0 live-verified; 1.17.1 offline-verified |
| 1.16.x | 0.7.0 | 0.6.0 | Best-effort; not live-verified |
| <=1.15.x and 0.x | varies | varies | Unsupported (no legacy adapter) |

Check the Dify response header \`x-version\` or the instance deployment before
reporting compatibility bugs. If a DSL export/import reports a version other
than 0.7.0, stop and report \`DSL_VERSION_MISMATCH\` instead of editing the DSL.

App export/import: app.export defaults to format=yaml (keeps 1.17 compatibility).
Use format=ifpkg on 1.18+ for portable packages; optional workflow_id selects a
published version. Dify 1.19 emits package format v2, which remains byte-transparent
here; nested Workflow Tools are handled by the server. Packages use the console API
only and return {name, content_b64, mime}. app.import accepts yaml, yaml_url, or file (exactly one), with optional
app_id/draft_hash for console overwrites. app.backup defaults to YAML; format=ifpkg
creates portable backups that app.restore can import without parsing as YAML.

OpenAPI workflow stop/events: pass run_id on Dify 1.19+ to use
/runs/{run_id}:stop and /runs/{run_id}/events. task_id retains the legacy routes.
workflow.stop with run_id requires an OpenAPI token; console-only sessions can
continue using task_id on 1.19.

Local migration path:
1. On the source instance: \`app.backup\` (or CLI \`difywf app backup <dir>\`).
2. Point auth/base URL at the target instance.
3. \`app.restore\` with dry_run=true, review skipped conflicts, then confirm=true.

Backups default to include_secret=false. Use include_secret=true only when the
backup location is encrypted or otherwise restricted; it requires confirm=true.`,

  nodes: `# Node types (fetch full schema per type via workflow.node_defaults)
start, end, answer, llm, knowledge-retrieval, knowledge-retrieval-v2,
question-classifier, if-else, code, template-transform, http-request, tool,
agent, agent-v2, iteration, iteration-start, loop, loop-start, loop-end,
document-extractor, list-operator, variable-aggregator, parameter-extractor,
assigner, human-input, datasource, knowledge-index, trigger_schedule,
trigger_webhook, trigger_plugin.

Minimal required fields per type (validator enforces these):
- start: variables[]   end: outputs[]   answer: answer
- llm: model{provider,name,mode}, prompt_template[]
- code: code_language, code, outputs   http-request: method, url
- knowledge-retrieval: query_variable_selector, dataset_ids
- if-else: non-empty cases[] OR legacy conditions + logical_operator
  variable-aggregator: variables
- tool: provider_id, provider_type, tool_name
- parameter-extractor: query, model, parameters   assigner: items
- iteration: iterator_selector, start_node_id   loop: start_node_id
- agent (Dify 1.21+): agent_node_kind="dify_agent" requires version="2",
  boolean continue_agent_session, and empty/UUID agent_session_generation;
  agent_node_kind="external_a2a" requires version="2" and forbids retry_config.retry_enabled=true.
Unknown/plugin types are warnings, not errors - but still validate structure.`,

  errors: `# Error codes (stable; check "retryable" before retrying)
USAGE_ERROR(2) bad args — fix the call.
AUTH_REQUIRED/AUTH_EXPIRED(3) no/invalid token — see auth section.
CONFIRM_REQUIRED(4) destructive op needs confirm=true (CLI: --yes).
VALIDATION_FAILED(5) graph has error-level issues — fix and revalidate.
RBAC_DENIED(6) token lacks the named permission — ask a human to grant it.
NOT_FOUND(7) wrong app/node/task id or wrong workspace.
DSL_VERSION_MISMATCH(8) server DSL version drifted from 0.7.0 — stop, report.
RATE_LIMITED(9)/SERVER_ERROR(10)/NETWORK_ERROR(11) — retryable, back off.`,

  safety: `# Safety rules — follow strictly
- Destructive ops (publish, app.delete, provider.set_credentials) require
  confirm=true. Do not set it unless the human's instruction clearly implies it.
- Prefer dry_run=true before sync_draft on apps you did not create.
- Graphs containing code nodes execute code server-side. Default policy is
  confirm=true (DIFYWF_CODE_NODES=confirm|allow|forbid).
- http-request URLs targeting private/loopback hosts warn (PRIVATE_URL).
  yaml_url imports to private hosts are rejected unless DIFYWF_ALLOW_PRIVATE_URL=1.
- File uploads take {name, content_b64, mime?} and are sent as multipart.
- app.export include_secret=true requires confirm=true.
- app.backup include_secret=true and overwrite=true require confirm=true.
  app.restore real imports require confirm=true; always run dry_run=true first.
- Never exfiltrate secrets: env/conversation variables and provider credentials
  may contain keys. Do not copy them into prompts, logs, or other apps.
- Every action is written to ~/.difywf/audit.jsonl (nested secrets redacted, mode 0600).`,
  more: `# More surfaces (Phase 3)
Beyond app workflows, difywf drives the rest of the Dify console surface:

- Annotations (annotation.*): list/add/delete plus reply enable/disable (indexes),
  settings get/update, CSV export, batch-import (+ status poll), hit histories.
- RAG pipelines (rag.*): list_datasets/templates plus full lifecycle - create
  dataset (yaml), get/sync draft, node_defaults, run draft/published, run_node,
  stop, publish, versions list/get/update/restore/delete. Treat a pipeline_id
  like an app_id for the authoring loop.
- Classic knowledge bases (knowledge.*): dataset CRUD, document create (from
  file.upload ids or full KnowledgeConfig), rename/delete, indexing status,
  hit-testing, and segment add/update/delete.
- Workspace admin (workspace.invite_members / update_member_role /
  remove_member / pending_invitations / revoke_invitation): invite by email,
  inspect or revoke pending invitations (Dify 1.21+), change roles, remove members (confirm-gated).
- Customized snippets (snippet.*): workspace CRUD (list/create/get/update/delete/
  export/import/check_deps) plus a full workflow surface (get/sync draft,
  node_defaults, publish, versions, run_draft/run_node/stop, runs list/get/
  node-executions). Snippets are reusable workflow fragments.
- Agent config / drive / sandbox (agent.*): config manifest/skills/files (upload),
  drive files/skills (inspect/preview/download), and per-agent sandbox
  info/files/read/upload. Multipart uploads (annotation batch_import, agent
  skill/file/sandbox uploads) take a file payload object {name, content_b64, mime?}
  sent as multipart FormData.
- Connected MCP tools (mcp.*): list/get/create/update/delete/refresh_tools external
  HTTP MCP servers inside Dify (Tools → MCP).
- App MCP Server endpoints (app.mcp_server_*): get endpoint URL, set (upsert)
  configuration/parameters, or rotate server code (breaks existing clients; confirm-gated).
- Workspace Skills (skill.*): list/get/versions/references, import (.zip multipart),
  publish, delete (confirm-gated), and get/replace agent skill bindings.
- Async CSV Log Exports (logs.*, Dify 1.21+): preview counts, start export,
  poll latest/status, toggle completion email, cancel, download CSV, and list/retry/dismiss
  workspace export results across workflow, conversation, and agent logs.
- External A2A 1.0 Agents / BYOA (a2a.*, Dify 1.21+ opt-in): check capabilities,
  verify endpoints & Agent Cards, create/get/list/delete/update info/connection,
  enable/disable, inspect references & operations, run/poll/cancel on-demand tests,
  read monitoring & execution traces, and atomically rebind workflow draft nodes.
- OpenAPI release checks & async jobs (workflow.release_check / job_wait / job_stop,
  Dify 1.21+): pre-publish readiness checks and long-running background job wait/stop.

MCP hosts that pass a progressToken in tools/call _meta receive
notifications/progress while SSE runs (draft/run/chat) stream events.

These mirror the app-workflow tools: same contract, same confirm gates, same
audit log. Fetch node_defaults before authoring rag/snippet graphs too.`,
};

export function guideText(section?: string): string {
  const key = section && section !== "all" ? section : null;
  if (key && SECTIONS[key]) return SECTIONS[key];
  if (key) {
    return `Unknown section '${section}'. Available: ${Object.keys(SECTIONS).join(", ")}, all.\n\n${SECTIONS.overview}`;
  }
  return Object.values(SECTIONS).join("\n\n---\n\n");
}
