// Client for the official external surface /openapi/v1 (OAuth device token or Dify 1.20+ PAT auth).
// Stable + typed surface: apps list/describe/create/delete, run/stop, task/run events, jobs,
// release/versions/runs, node-types, DSL, workspaces. See PRD section 7.3.

import { apiCall, readSse, type RequestOpts } from "../core/http.ts";
import type { Result } from "../core/contract.ts";
import { isFilePayload, toFormData } from "../core/multipart.ts";

export class OpenapiClient {
  base: string;
  token: string;
  constructor(base: string, token: string) {
    this.base = base;
    this.token = token;
  }

  private call<T = unknown>(path: string, opts: RequestOpts = {}): Promise<Result<T>> {
    return apiCall<T>(`${this.base}/openapi/v1`, path, { ...opts, token: this.token });
  }

  listApps(q?: { page?: number; limit?: number; mode?: string; name?: string }): Promise<Result<unknown>> {
    return this.call("apps", { query: { page: q?.page, limit: q?.limit, mode: q?.mode, name: q?.name } });
  }

  getApp(appId: string): Promise<Result<unknown>> {
    return this.call(`apps/${appId}`);
  }

  createApp(
    workspaceId: string,
    mode: "workflow" | "advanced-chat",
    body: Record<string, unknown>,
  ): Promise<Result<unknown>> {
    return this.call(`workspaces/${workspaceId}/apps/${mode}`, { body });
  }

  deleteApp(appId: string): Promise<Result<unknown>> {
    return this.call(`apps/${appId}`, { method: "DELETE" });
  }

  runApp(appId: string, inputs: Record<string, unknown>): Promise<Result<unknown[]>> {
    return readSse(`${this.base}/openapi/v1`, `apps/${appId}:run`, { token: this.token, body: { inputs } });
  }

  stopTask(appId: string, taskId: string): Promise<Result<unknown>> {
    return this.call(`apps/${appId}/tasks/${taskId}:stop`, { method: "POST" });
  }

  stopRun(appId: string, runId: string): Promise<Result<unknown>> {
    return this.call(`apps/${appId}/runs/${runId}:stop`, { method: "POST" });
  }

  taskEvents(appId: string, taskId: string): Promise<Result<unknown[]>> {
    return readSse(`${this.base}/openapi/v1`, `apps/${appId}/tasks/${taskId}/events`, { token: this.token });
  }

  runEvents(appId: string, runId: string): Promise<Result<unknown[]>> {
    return readSse(`${this.base}/openapi/v1`, `apps/${appId}/runs/${runId}/events`, { token: this.token });
  }

  exportDsl(appId: string, includeSecret = false, _workflowId?: string): Promise<Result<string>> {
    return this.call<string>(`apps/${appId}/dsl`, {
      raw: true,
      query: { include_secret: includeSecret ? "true" : "false" },
    });
  }

  uploadFile(appId: string, body: Record<string, unknown>): Promise<Result<unknown>> {
    const payload = isFilePayload(body) ? toFormData(body) : body;
    return this.call(`apps/${appId}/files`, { body: payload });
  }

  importDsl(workspaceId: string, payload: Record<string, unknown>): Promise<Result<unknown>> {
    return this.call(`workspaces/${workspaceId}/apps/imports`, { body: payload });
  }

  confirmImport(workspaceId: string, importId: string): Promise<Result<unknown>> {
    return this.call(`workspaces/${workspaceId}/apps/imports/${importId}:confirm`, { method: "POST" });
  }

  checkDependencies(appId: string): Promise<Result<unknown>> {
    return this.call(`apps/${appId}/dependencies:check`, { method: "POST" });
  }

  listWorkspaces(): Promise<Result<unknown>> {
    return this.call("workspaces");
  }

  getWorkspace(workspaceId: string): Promise<Result<unknown>> {
    return this.call(`workspaces/${workspaceId}`);
  }
  switchWorkspace(workspaceId: string): Promise<Result<unknown>> {
    return this.call(`workspaces/${workspaceId}:switch`, { method: "POST" });
  }
  listMembers(workspaceId: string): Promise<Result<unknown>> {
    return this.call(`workspaces/${workspaceId}/members`);
  }
  hitlFormGet(appId: string, formToken: string): Promise<Result<unknown>> {
    return this.call(`apps/${appId}/human-input-forms/${formToken}`);
  }
  hitlFormSubmit(appId: string, formToken: string, body: Record<string, unknown>): Promise<Result<unknown>> {
    return this.call(`apps/${appId}/human-input-forms/${formToken}:submit`, { body });
  }

  // --- Dify 1.21+ OpenAPI workflow, node-types, release & async job endpoints ---
  listNodeTypes(): Promise<Result<unknown>> {
    return this.call("node-types");
  }
  getNodeType(nodeType: string): Promise<Result<unknown>> {
    return this.call(`node-types/${nodeType}`);
  }
  checkRelease(appId: string): Promise<Result<unknown>> {
    return this.call(`apps/${appId}/release:check`);
  }
  publish(appId: string, body: Record<string, unknown> = {}): Promise<Result<unknown>> {
    return this.call(`apps/${appId}:publish`, { body });
  }
  listVersions(appId: string, q?: { page?: number; limit?: number; named_only?: boolean }): Promise<Result<unknown>> {
    return this.call(`apps/${appId}/versions`, { query: q });
  }
  restoreVersion(appId: string, versionId: string): Promise<Result<unknown>> {
    return this.call(`apps/${appId}/versions/${versionId}:restore`, { method: "POST" });
  }
  listRuns(
    appId: string,
    q?: { last_id?: string; limit?: number; status?: string; triggered_from?: string },
  ): Promise<Result<unknown>> {
    return this.call(`apps/${appId}/runs`, { query: q });
  }
  getRun(appId: string, runId: string): Promise<Result<unknown>> {
    return this.call(`apps/${appId}/runs/${runId}`);
  }
  runNodeExecutions(appId: string, runId: string): Promise<Result<unknown>> {
    return this.call(`apps/${appId}/runs/${runId}/nodes`);
  }
  waitJob(appId: string, jobId: string, waitSeconds?: number): Promise<Result<unknown>> {
    return this.call(`apps/${appId}/jobs/${jobId}:wait`, { query: { wait_seconds: waitSeconds } });
  }
  stopJob(appId: string, jobId: string): Promise<Result<unknown>> {
    return this.call(`apps/${appId}/jobs/${jobId}:stop`, { method: "POST" });
  }
}
