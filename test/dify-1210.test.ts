import { test } from "node:test";
import assert from "node:assert/strict";
import { ConsoleClient } from "../src/api/console.ts";
import { OpenapiClient } from "../src/api/openapi.ts";
import { validateGraph, type Graph } from "../src/graph/validate.ts";
import { redactArgs } from "../src/core/redact.ts";
import { runTool, tools, type ToolCtx } from "../src/tools/registry.ts";
import type { Result } from "../src/core/contract.ts";

const find = (name: string) => tools.find((tool) => tool.name === name)!;
const ctx = (consoleClient: unknown, openapi: unknown = null): ToolCtx => ({
  cfg: { baseUrl: "https://dify.example", openapiToken: "dpat_test", consoleToken: "t", workspaceId: "ws-1" },
  console: consoleClient as ToolCtx["console"],
  openapi: openapi as ToolCtx["openapi"],
});
const success = async (data: unknown = { result: "success" }): Promise<Result<unknown>> => ({ ok: true, data });

function mockFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return handler(url, init);
  }) as typeof fetch;
  return () => { globalThis.fetch = original; };
}

test("Graphon 0.9.0 built-in node types validate without UNKNOWN_NODE_TYPE warnings", () => {
  const graph: Graph = {
    nodes: [
      { id: "s", data: { type: "start", variables: [] } },
      { id: "doc", data: { type: "document-extractor" } },
      { id: "lo", data: { type: "list-operator" } },
      { id: "kr2", data: { type: "knowledge-retrieval-v2" } },
      { id: "lp", data: { type: "loop", start_node_id: "lps" } },
      { id: "lps", parentId: "lp", data: { type: "loop-start" } },
      { id: "lpe", parentId: "lp", data: { type: "loop-end" } },
      { id: "e", data: { type: "end", outputs: [] } },
    ],
    edges: [
      { source: "s", target: "doc" },
      { source: "doc", target: "lo" },
      { source: "lo", target: "kr2" },
      { source: "kr2", target: "lp" },
      { source: "lp", target: "e" },
    ],
  };
  const issues = validateGraph(graph);
  assert.deepEqual(issues, []);
});

test("Dify 1.21 Agent V2 and External A2A node validation enforces version, session fields, and retry rules", () => {
  const wrap = (data: Record<string, unknown>): Graph => ({
    nodes: [
      { id: "s", data: { type: "start", variables: [] } },
      { id: "a", data },
      { id: "e", data: { type: "end", outputs: [] } },
    ],
    edges: [{ source: "s", target: "a" }, { source: "a", target: "e" }],
  });

  // Valid dify_agent v2 with session continuation
  assert.deepEqual(
    validateGraph(wrap({
      type: "agent",
      version: "2",
      agent_node_kind: "dify_agent",
      continue_agent_session: true,
      agent_session_generation: "550e8400-e29b-41d4-a716-446655440000",
    })).filter((i) => i.level === "error"),
    [],
  );

  // Valid external_a2a v2 without generic retries
  assert.deepEqual(
    validateGraph(wrap({
      type: "agent",
      version: "2",
      agent_node_kind: "external_a2a",
      agent_task: "Summarize report",
      retry_config: { retry_enabled: false },
    })).filter((i) => i.level === "error"),
    [],
  );

  // Invalid dify_agent cases
  for (const bad of [
    { type: "agent", version: "1", agent_node_kind: "dify_agent" },
    { type: "agent", version: "2", agent_node_kind: "dify_agent", continue_agent_session: "yes" },
    { type: "agent", version: "2", agent_node_kind: "dify_agent", agent_session_generation: "not-a-uuid" },
    { type: "agent", version: "2", agent_node_kind: "unknown_kind" },
    { type: "agent", version: "1", agent_node_kind: "external_a2a" },
    { type: "agent", version: "2", agent_node_kind: "external_a2a", retry_config: { retry_enabled: true } },
  ]) {
    const errs = validateGraph(wrap(bad)).filter((i) => i.code === "INVALID_AGENT_NODE");
    assert.ok(errs.length > 0, `expected INVALID_AGENT_NODE for ${JSON.stringify(bad)}`);
  }
});

test("Dify 1.21 app.list published filter and workspace member pagination & pending invitations", async () => {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const restore = mockFetch(async (url, init) => {
    calls.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined });
    return Response.json({ ok: true });
  });
  try {
    const client = new ConsoleClient("https://dify.example", undefined, {
      access_token: "sess",
      csrf_token: "csrf-1",
    });

    assert.ok((await find("app.list").run({ mode: "workflow", published: false }, ctx(client))).ok);
    assert.ok((await find("workspace.members").run({ page: 2, limit: 25, keyword: "alice" }, ctx(client))).ok);
    assert.ok((await find("workspace.pending_invitations").run({}, ctx(client))).ok);
    assert.ok((await find("workspace.revoke_invitation").run({ email: "bob@example.com", confirm: true }, ctx(client))).ok);

    assert.equal(calls[0].url, "https://dify.example/console/api/apps?mode=workflow&published=false");
    assert.equal(calls[1].url, "https://dify.example/console/api/workspaces/current/members?page=2&limit=25&keyword=alice");
    assert.equal(calls[2].url, "https://dify.example/console/api/workspaces/ws-1/members/pending-invitations");
    assert.equal(calls[3].method, "POST");
    assert.equal(calls[3].url, "https://dify.example/console/api/workspaces/ws-1/members/pending-invitations/revoke");
    assert.deepEqual(JSON.parse(calls[3].body!), { email: "bob@example.com" });

    // Confirm gate on revoke_invitation
    const denied = await runTool(find("workspace.revoke_invitation"), { email: "bob@example.com" }, {});
    assert.equal(denied.ok, false);
    if (!denied.ok) assert.equal(denied.error.code, "CONFIRM_REQUIRED");

    // OpenAPI app.list rejects Console-only published filter
    const open = new OpenapiClient("https://dify.example", "dpat_test");
    await assert.rejects(
      () => find("app.list").run({ published: true }, ctx(null, open)),
      /published filter requires console authentication/i,
    );
  } finally {
    restore();
  }
});

test("Dify 1.21 CSV log export tools cover workflow, conversation, agent, and workspace results", async () => {
  const calls: Array<{ url: string; method: string; body?: string; accept?: string }> = [];
  const restore = mockFetch(async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      url,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? init.body : undefined,
      accept: headers.Accept,
    });
    if (url.endsWith("/file") || url.includes("/file?")) {
      return new Response("id,status\n1,succeeded\n", {
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": 'attachment; filename="workflow-logs.csv"',
        },
      });
    }
    return Response.json({ ok: true });
  });
  try {
    const client = new ConsoleClient("https://dify.example", undefined, {
      access_token: "sess",
      csrf_token: "csrf-1",
    });

    assert.ok(
      (await find("logs.preview").run(
        { kind: "workflow", target_id: "app-1", status: "failed", end_user_ids: ["u1", "u2"] },
        ctx(client),
      )).ok,
    );
    assert.ok(
      (await find("logs.export").run(
        { kind: "conversation", target_id: "app-2", keyword: "refund", start: "2026-12-01 00:00" },
        ctx(client),
      )).ok,
    );
    assert.ok((await find("logs.latest").run({ kind: "agent", target_id: "ag-1" }, ctx(client))).ok);
    assert.ok((await find("logs.status").run({ kind: "workflow", target_id: "app-1", task_id: "t-1" }, ctx(client))).ok);
    assert.ok(
      (await find("logs.set_email").run({ kind: "agent", target_id: "ag-1", task_id: "t-2", enabled: true }, ctx(client))).ok,
    );
    assert.ok(
      (await find("logs.cancel").run({ kind: "conversation", target_id: "app-2", task_id: "t-3" }, ctx(client))).ok,
    );
    const dl = await find("logs.download").run(
      { kind: "workflow", target_id: "app-1", task_id: "t-1", workspace_id: "ws-1" },
      ctx(client),
    );
    assert.ok(dl.ok);
    if (dl.ok) {
      const payload = dl.data as { name: string; content_b64: string; mime: string };
      assert.equal(payload.name, "workflow-logs.csv");
      assert.equal(payload.mime, "text/csv");
      assert.equal(Buffer.from(payload.content_b64, "base64").toString("utf8"), "id,status\n1,succeeded\n");
    }
    assert.ok((await find("logs.results").run({ account_id: "acc-1", offset: 10 }, ctx(client))).ok);
    assert.ok(
      (await find("logs.retry").run({ kind: "workflow", target_id: "app-1", task_id: "t-1", account_id: "acc-1" }, ctx(client))).ok,
    );
    assert.ok(
      (await find("logs.dismiss").run({ kind: "agent", target_id: "ag-1", task_id: "t-2", account_id: "acc-1" }, ctx(client))).ok,
    );

    assert.equal(
      calls[0].url,
      "https://dify.example/console/api/apps/app-1/workflow-log-exports/preview?status=failed&end_user_ids=u1&end_user_ids=u2",
    );
    assert.equal(calls[1].method, "POST");
    assert.equal(calls[1].url, "https://dify.example/console/api/apps/app-2/conversation-log-exports");
    assert.deepEqual(JSON.parse(calls[1].body!), { keyword: "refund", start: "2026-12-01 00:00" });
    assert.equal(calls[2].url, "https://dify.example/console/api/agent/ag-1/log-exports/latest");
    assert.equal(calls[3].url, "https://dify.example/console/api/apps/app-1/workflow-log-exports/t-1");
    assert.equal(calls[4].method, "PUT");
    assert.equal(calls[4].url, "https://dify.example/console/api/agent/ag-1/log-exports/t-2");
    assert.deepEqual(JSON.parse(calls[4].body!), { enabled: true });
    assert.equal(calls[5].method, "POST");
    assert.equal(calls[5].url, "https://dify.example/console/api/apps/app-2/conversation-log-exports/t-3/cancel");
    assert.equal(calls[6].url, "https://dify.example/console/api/apps/app-1/workflow-log-exports/t-1/file?workspace_id=ws-1");
    assert.match(calls[6].accept ?? "", /text\/csv/);
    assert.equal(
      calls[7].url,
      "https://dify.example/console/api/workspaces/current/log-exports/results?workspace_id=ws-1&account_id=acc-1&offset=10",
    );
    assert.equal(calls[8].method, "POST");
    assert.equal(
      calls[8].url,
      "https://dify.example/console/api/workspaces/current/log-exports/results/workflow/app-1/t-1?workspace_id=ws-1&account_id=acc-1",
    );
    assert.equal(calls[9].method, "DELETE");
    assert.equal(
      calls[9].url,
      "https://dify.example/console/api/workspaces/current/log-exports/results/agent/ag-1/t-2?workspace_id=ws-1&account_id=acc-1",
    );
  } finally {
    restore();
  }
});

test("Dify 1.21 External A2A agent tools route to Console API with confirm gates and credential redaction", async () => {
  // Confirm gates
  for (const [name, args] of [
    ["a2a.create", { verification_id: "v1" }],
    ["a2a.delete", { agent_id: "ag-1" }],
    ["a2a.update_connection", { agent_id: "ag-1", verification_id: "v2", expected_revision_id: "rev-1" }],
    ["a2a.set_enabled", { agent_id: "ag-1", enabled: false }],
    ["a2a.rebind_node", { app_id: "app-1", node_id: "n1", target_agent_id: "ag-2", expected_hash: "h1" }],
  ] as const) {
    const res = await runTool(find(name), args as Record<string, unknown>, {});
    assert.equal(res.ok, false, `${name} should enforce confirm=true`);
    if (!res.ok) assert.equal(res.error.code, "CONFIRM_REQUIRED");
  }

  // Redaction of external agent credentials in audit logs
  const redacted = redactArgs({ endpoint: "https://a2a.example", auth_type: "bearer", credential: "sec_123" });
  assert.equal(redacted.credential, "[redacted]");
  assert.equal(redacted.endpoint, "https://a2a.example");

  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const restore = mockFetch(async (url, init) => {
    calls.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined });
    return Response.json({ ok: true });
  });
  try {
    const client = new ConsoleClient("https://dify.example", undefined, {
      access_token: "sess",
      csrf_token: "csrf-1",
    });

    assert.ok((await find("a2a.capabilities").run({}, ctx(client))).ok);
    assert.ok((await find("a2a.list").run({ page: 1, limit: 10, enabled: true, tag_ids: ["t1", "t2"] }, ctx(client))).ok);
    assert.ok((await find("a2a.get").run({ agent_id: "ag-1" }, ctx(client))).ok);
    assert.ok((await find("a2a.verify").run({ endpoint: "https://a2a.example", auth_type: "bearer", credential: "tok" }, ctx(client))).ok);
    assert.ok((await find("a2a.create").run({ verification_id: "v1", idempotency_key: "k1", confirm: true }, ctx(client))).ok);
    assert.ok((await find("a2a.delete").run({ agent_id: "ag-1", confirm: true }, ctx(client))).ok);
    assert.ok((await find("a2a.references").run({ agent_id: "ag-1" }, ctx(client))).ok);
    assert.ok((await find("a2a.update_info").run({ agent_id: "ag-1", expected_revision: 2, changes: { name: "Renamed" } }, ctx(client))).ok);
    assert.ok(
      (await find("a2a.update_connection").run(
        { agent_id: "ag-1", verification_id: "v2", expected_revision_id: "r1", idempotency_key: "k2", confirm: true },
        ctx(client),
      )).ok,
    );
    assert.ok((await find("a2a.set_enabled").run({ agent_id: "ag-1", enabled: false, confirm: true }, ctx(client))).ok);
    assert.ok((await find("a2a.set_tracing").run({ agent_id: "ag-1", enabled: true }, ctx(client))).ok);
    assert.ok((await find("a2a.operation").run({ operation_id: "op-1" }, ctx(client))).ok);
    assert.ok(
      (await find("a2a.test_run").run(
        { agent_id: "ag-1", task_text: "hello", page_session_id: "ps-1", expected_generation: 1, idempotency_key: "k3" },
        ctx(client),
      )).ok,
    );
    assert.ok((await find("a2a.test_status").run({ agent_id: "ag-1", invocation_id: "inv-1" }, ctx(client))).ok);
    assert.ok((await find("a2a.test_cancel").run({ agent_id: "ag-1", invocation_id: "inv-1" }, ctx(client))).ok);
    assert.ok((await find("a2a.monitoring").run({ agent_id: "ag-1", query: { days: 7 } }, ctx(client))).ok);
    assert.ok((await find("a2a.trace").run({ invocation_id: "inv-1", query: { offset: 0 } }, ctx(client))).ok);
    assert.ok((await find("a2a.trace_step").run({ invocation_id: "inv-1", step_key: "step-0" }, ctx(client))).ok);
    assert.ok(
      (await find("a2a.rebind_node").run(
        { app_id: "app-1", node_id: "n-1", target_agent_id: "ag-2", expected_hash: "h-1", include_matching: false, confirm: true },
        ctx(client),
      )).ok,
    );

    assert.equal(calls.length, 19);
    assert.equal(calls[0].url, "https://dify.example/console/api/external-agents/capabilities");
    assert.equal(calls[1].url, "https://dify.example/console/api/external-agents?page=1&limit=10&enabled=true&tag_ids=t1&tag_ids=t2");
    assert.equal(calls[2].url, "https://dify.example/console/api/external-agents/ag-1");
    assert.equal(calls[3].url, "https://dify.example/console/api/external-agents/verify");
    assert.equal(calls[4].method, "POST");
    assert.equal(calls[4].url, "https://dify.example/console/api/external-agents");
    assert.equal(calls[5].method, "DELETE");
    assert.equal(calls[5].url, "https://dify.example/console/api/external-agents/ag-1");
    assert.equal(calls[6].url, "https://dify.example/console/api/external-agents/ag-1/references");
    assert.equal(calls[7].method, "PATCH");
    assert.equal(calls[7].url, "https://dify.example/console/api/external-agents/ag-1/info");
    assert.equal(calls[8].method, "PUT");
    assert.equal(calls[8].url, "https://dify.example/console/api/external-agents/ag-1/connection");
    assert.equal(calls[9].method, "PUT");
    assert.equal(calls[9].url, "https://dify.example/console/api/external-agents/ag-1/enabled");
    assert.equal(calls[10].method, "PUT");
    assert.equal(calls[10].url, "https://dify.example/console/api/external-agents/ag-1/tracing");
    assert.equal(calls[11].url, "https://dify.example/console/api/external-agent-operations/op-1");
    assert.equal(calls[12].method, "POST");
    assert.equal(calls[12].url, "https://dify.example/console/api/external-agents/ag-1/tests");
    assert.equal(calls[13].url, "https://dify.example/console/api/external-agents/ag-1/tests/inv-1");
    assert.equal(calls[14].method, "POST");
    assert.equal(calls[14].url, "https://dify.example/console/api/external-agents/ag-1/tests/inv-1/cancel");
    assert.equal(calls[15].url, "https://dify.example/console/api/external-agents/ag-1/monitoring?days=7");
    assert.equal(calls[16].url, "https://dify.example/console/api/external-agent-invocations/inv-1/trace?offset=0");
    assert.equal(calls[17].url, "https://dify.example/console/api/external-agent-invocations/inv-1/trace/steps/step-0");
    assert.equal(calls[18].method, "POST");
    assert.equal(calls[18].url, "https://dify.example/console/api/apps/app-1/workflows/draft/external-agent-bindings/n-1/rebind");
    assert.deepEqual(JSON.parse(calls[18].body!), {
      target_agent_id: "ag-2",
      expected_hash: "h-1",
      include_matching: false,
    });
  } finally {
    restore();
  }
});

test("Dify 1.21 OpenAPI PAT fallbacks and new release_check / job_wait / job_stop endpoints", async () => {
  const calls: Array<{ url: string; method: string; body?: string; auth?: string }> = [];
  const restore = mockFetch(async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      url,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? init.body : undefined,
      auth: headers.Authorization,
    });
    return Response.json({ ok: true });
  });
  try {
    const openapi = new OpenapiClient("https://dify.example", "dpat_121_token");

    assert.ok((await find("app.create").run({ mode: "workflow", name: "PAT App" }, ctx(null, openapi))).ok);
    assert.ok((await find("app.delete").run({ app_id: "app-1", confirm: true }, ctx(null, openapi))).ok);
    assert.ok((await find("workflow.node_defaults").run({}, ctx(null, openapi))).ok);
    assert.ok((await find("workflow.node_defaults").run({ node_type: "llm" }, ctx(null, openapi))).ok);
    assert.ok((await find("workflow.release_check").run({ app_id: "app-1" }, ctx(null, openapi))).ok);
    assert.ok((await find("workflow.publish").run({ app_id: "app-1", marked_name: "v1", confirm: true }, ctx(null, openapi))).ok);
    assert.ok((await find("workflow.list_versions").run({ app_id: "app-1", named_only: true }, ctx(null, openapi))).ok);
    assert.ok((await find("workflow.restore").run({ app_id: "app-1", workflow_id: "ver-1", confirm: true }, ctx(null, openapi))).ok);
    assert.ok((await find("runs.list").run({ app_id: "app-1", triggered_from: "app-run", limit: 5 }, ctx(null, openapi))).ok);
    assert.ok((await find("runs.get").run({ app_id: "app-1", run_id: "run-1" }, ctx(null, openapi))).ok);
    assert.ok((await find("runs.node_executions").run({ app_id: "app-1", run_id: "run-1" }, ctx(null, openapi))).ok);
    assert.ok((await find("workflow.job_wait").run({ app_id: "app-1", job_id: "job-1", wait_seconds: 15 }, ctx(null, openapi))).ok);
    assert.ok((await find("workflow.job_stop").run({ app_id: "app-1", job_id: "job-1" }, ctx(null, openapi))).ok);

    assert.equal(calls.length, 13);
    assert.ok(calls.every((c) => c.auth === "Bearer dpat_121_token"));
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].url, "https://dify.example/openapi/v1/workspaces/ws-1/apps/workflow");
    assert.equal(calls[1].method, "DELETE");
    assert.equal(calls[1].url, "https://dify.example/openapi/v1/apps/app-1");
    assert.equal(calls[2].url, "https://dify.example/openapi/v1/node-types");
    assert.equal(calls[3].url, "https://dify.example/openapi/v1/node-types/llm");
    assert.equal(calls[4].url, "https://dify.example/openapi/v1/apps/app-1/release:check");
    assert.equal(calls[5].method, "POST");
    assert.equal(calls[5].url, "https://dify.example/openapi/v1/apps/app-1:publish");
    assert.equal(calls[6].url, "https://dify.example/openapi/v1/apps/app-1/versions?named_only=true");
    assert.equal(calls[7].method, "POST");
    assert.equal(calls[7].url, "https://dify.example/openapi/v1/apps/app-1/versions/ver-1:restore");
    assert.equal(calls[8].url, "https://dify.example/openapi/v1/apps/app-1/runs?limit=5&triggered_from=app-run");
    assert.equal(calls[9].url, "https://dify.example/openapi/v1/apps/app-1/runs/run-1");
    assert.equal(calls[10].url, "https://dify.example/openapi/v1/apps/app-1/runs/run-1/nodes");
    assert.equal(calls[11].url, "https://dify.example/openapi/v1/apps/app-1/jobs/job-1:wait?wait_seconds=15");
    assert.equal(calls[12].method, "POST");
    assert.equal(calls[12].url, "https://dify.example/openapi/v1/apps/app-1/jobs/job-1:stop");

    // OpenAPI app.create rejects unsupported mode
    await assert.rejects(
      () => find("app.create").run({ mode: "chat", name: "Not Supported" }, ctx(null, openapi)),
      /only supports workflow or advanced-chat/i,
    );
  } finally {
    restore();
  }
});
