// Single source of truth: every operation is a Tool with a pure async run fn.
// CLI and MCP are thin adapters over this registry. Confirm-gated tools never
// prompt; they require confirm=true (CLI --yes) per call.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { err, ok, type Err, type Result } from "../core/contract.ts";
import { maskToken, resolveConfig, storeWorkspace, type Config, type Flags } from "../core/config.ts";
import type { QueryValue } from "../core/http.ts";
import { OpenapiClient } from "../api/openapi.ts";
import { ConsoleClient } from "../api/console.ts";
import { graphHasCodeNodes, validateGraph, type Graph, type GraphEdge } from "../graph/validate.ts";
import { guideText } from "./guide.ts";
import { consoleLogin, parseAuthCookiesFromInput, refreshConsoleCookies, storeCookies, storeToken } from "../core/auth.ts";
import { isPrivateUrl } from "../core/private-url.ts";
import { redactArgs } from "../core/redact.ts";
import { difywfHome } from "../core/paths.ts";
import { isFilePayload } from "../core/multipart.ts";

/** Optional MCP progress reporter (CLI leaves this undefined). */
export type ProgressReporter = (update: {
  progress: number;
  total?: number;
  message?: string;
}) => void | Promise<void>;

export type ToolCtx = {
  cfg: Config;
  openapi: OpenapiClient | null;
  console: ConsoleClient | null;
  onProgress?: ProgressReporter;
};
export type Tool = {
  name: string;
  summary: string;
  schema: Record<string, unknown>;
  needs?: "openapi" | "console";
  confirm?: boolean;
  run: (args: Record<string, unknown>, ctx: ToolCtx) => Promise<Result<unknown>>;
};

export class ToolError extends Error {
  code: Err["code"];
  retryable: boolean;
  details?: unknown;
  constructor(code: Err["code"], message: string, retryable = false, details?: unknown) {
    super(message);
    this.code = code;
    this.retryable = retryable;
    this.details = details;
  }
}

export function makeCtx(flags: Flags): ToolCtx {
  const cfg = resolveConfig(flags);
  const onProgress =
    typeof flags._onProgress === "function" ? (flags._onProgress as ProgressReporter) : undefined;
  const onEvent = onProgress
    ? async (event: unknown, index: number): Promise<void> => {
        const message =
          event && typeof event === "object" && "event" in event
            ? String((event as Record<string, unknown>).event)
            : `event_${index + 1}`;
        await onProgress({ progress: index + 1, message });
      }
    : undefined;
  const refreshCb = cfg.consoleCookies
    ? async (cookies: Record<string, string>): Promise<Record<string, string> | null> => {
        const r = await refreshConsoleCookies(cfg.baseUrl, cookies);
        if (r.ok) {
          storeCookies(cfg.baseUrl, r.data);
          return r.data;
        }
        return null;
      }
    : undefined;
  return {
    cfg,
    openapi: cfg.baseUrl && cfg.openapiToken ? new OpenapiClient(cfg.baseUrl, cfg.openapiToken) : null,
    console:
      cfg.baseUrl && (cfg.consoleToken || cfg.consoleCookies)
        ? new ConsoleClient(cfg.baseUrl, cfg.consoleToken, cfg.consoleCookies, refreshCb, onEvent)
        : null,
    onProgress,
  };
}

function needClient(ctx: ToolCtx, kind: "openapi" | "console"): OpenapiClient | ConsoleClient {
  const client = kind === "openapi" ? ctx.openapi : ctx.console;
  if (!ctx.cfg.baseUrl) {
    throw new ToolError("USAGE_ERROR", "no base URL; pass --base-url, set DIFY_API_BASE, or run `difywf auth login`");
  }
  if (!client) {
    throw new ToolError(
      "AUTH_REQUIRED",
      kind === "openapi"
        ? "no OpenAPI token; set DIFY_OPENAPI_TOKEN or run `difywf auth login`"
        : "no console session; import cookies (`difywf auth import-cookies` / auth.import_cookies), set DIFY_CONSOLE_COOKIE, or run `difywf auth login-console`",
    );
  }
  return client;
}

function consoleFirst<T>(
  ctx: ToolCtx,
  consoleFn: (c: ConsoleClient) => Promise<Result<T>>,
  openapiFn: (o: OpenapiClient) => Promise<Result<T>>,
  missing = "this tool needs console cookies or an OpenAPI token",
): Promise<Result<T>> {
  if (ctx.console) return consoleFn(ctx.console);
  if (ctx.openapi) return openapiFn(ctx.openapi);
  throw new ToolError("AUTH_REQUIRED", missing);
}

function codeNodePolicy(): "allow" | "confirm" | "forbid" {
  const v = (process.env.DIFYWF_CODE_NODES ?? "confirm").toLowerCase();
  if (v === "allow" || v === "forbid") return v;
  return "confirm";
}

function assertGraphPolicies(graph: Graph, args: Record<string, unknown>, dryRun: boolean): Result<unknown> | null {
  if (dryRun) return null;
  if (!graphHasCodeNodes(graph)) return null;
  const policy = codeNodePolicy();
  if (policy === "forbid") {
    return err("VALIDATION_FAILED", "graph contains code nodes; DIFYWF_CODE_NODES=forbid");
  }
  if (policy === "confirm" && args.confirm !== true) {
    return err(
      "CONFIRM_REQUIRED",
      "graph contains code nodes that execute server-side; pass confirm=true (or set DIFYWF_CODE_NODES=allow)",
    );
  }
  return null;
}

function draftFields(data: unknown): {
  graph?: Graph;
  features?: unknown;
  environment_variables?: unknown;
  conversation_variables?: unknown;
  hash?: string;
} {
  const d = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
  return {
    graph: d.graph && typeof d.graph === "object" ? (d.graph as Graph) : undefined,
    features: d.features,
    environment_variables: d.environment_variables,
    conversation_variables: d.conversation_variables,
    hash: typeof d.hash === "string" ? d.hash : undefined,
  };
}

function envVarsForbidden(result: Result<unknown>): boolean {
  if (result.ok || result.error.code !== "USAGE_ERROR") return false;
  const details = JSON.stringify(result.error);
  return details.includes("extra_forbidden") && details.includes("environment_variables");
}

function assertPublicYamlUrl(url: string | undefined): void {
  if (!url || !isPrivateUrl(url)) return;
  if (process.env.DIFYWF_ALLOW_PRIVATE_URL === "1") return;
  throw new ToolError(
    "VALIDATION_FAILED",
    "yaml_url targets a private/loopback host; set DIFYWF_ALLOW_PRIVATE_URL=1 to allow",
  );
}

// Prefer the console (cookie-auth) surface; fall back to OpenAPI. Used by tools
// both surfaces support (apps list/get/export, workspaces) so a user with only
// console cookies isn't blocked by a missing OpenAPI management token.
function clientAny(ctx: ToolCtx): OpenapiClient | ConsoleClient {
  const c = ctx.console ?? ctx.openapi;
  if (!c) {
    throw new ToolError("AUTH_REQUIRED", "no console or openapi credential; run `difywf auth login[-console]` or `difywf auth login`");
  }
  return c;
}

type AppRow = { id: string; name: string; mode?: string };

const DSL_VERSION = "0.7.0";

function assertDslVersion(yaml: string): void {
  const match = /^version:[ \t]*(?:"([^"]+)"|'([^']+)'|([^\s#\r\n]+))[ \t]*(?:#.*)?$/m.exec(yaml);
  const version = match?.[1] ?? match?.[2] ?? match?.[3];
  if (version !== DSL_VERSION) {
    throw new ToolError(
      "DSL_VERSION_MISMATCH",
      version
        ? `DSL version ${version} is unsupported; expected ${DSL_VERSION}`
        : `DSL version is missing; expected ${DSL_VERSION}`,
    );
  }
}

function resultRows(data: unknown): Record<string, unknown>[] {
  const rows = Array.isArray(data)
    ? data
    : data && typeof data === "object"
      ? (data as Record<string, unknown>).data ?? (data as Record<string, unknown>).items
      : undefined;
  if (!Array.isArray(rows)) return [];
  return rows.filter((row): row is Record<string, unknown> => !!row && typeof row === "object");
}

function appRow(row: Record<string, unknown>): AppRow | undefined {
  const id = str(row.id);
  const name = str(row.name);
  if (!id || !name) return undefined;
  return { id, name, mode: str(row.mode) };
}

async function listAllApps(ctx: ToolCtx): Promise<Result<AppRow[]>> {
  const client = clientAny(ctx);
  const rows: AppRow[] = [];
  for (let page = 1; ; page++) {
    const result = await client.listApps({ page, limit: 100 });
    if (!result.ok) return result;
    const pageRows = resultRows(result.data).flatMap((row) => {
      const app = appRow(row);
      return app ? [app] : [];
    });
    rows.push(...pageRows);
    const payload = result.data && typeof result.data === "object" ? result.data as Record<string, unknown> : {};
    const hasMore = payload.has_more === true || payload.hasMore === true;
    if (!hasMore) break;
  }
  return ok(rows);
}

function backupFilename(app: AppRow, format: "yaml" | "ifpkg" = "yaml"): string {
  const safe = (value: string) => value.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return `${safe(app.name).slice(0, 80) || "app"}-${safe(app.id) || "app"}.${format === "ifpkg" ? "ifpkg" : "yml"}`;
}

const S = (desc: string) => ({ type: "string", description: desc });
const O = (desc: string) => ({ type: "object", description: desc });
const B = (desc: string) => ({ type: "boolean", description: desc });
const CONFIRM = B("required for destructive ops; pass true (CLI --yes) to proceed");

export const tools: Tool[] = [
  {
    name: "agent.guide",
    summary: "Self-onboarding playbook for agents: golden path, node types, error codes, safety rules.",
    schema: { type: "object", properties: { section: S("overview|quickstart|compatibility|nodes|errors|safety|all") } },
    run: async (args) => ok(guideText(typeof args.section === "string" ? args.section : undefined)),
  },
  {
    name: "auth.status",
    summary: "Show resolved base URL, workspace, and which tokens are configured (masked).",
    schema: { type: "object", properties: {} },
    run: async (_args, ctx) =>
      ok({
        base_url: ctx.cfg.baseUrl || null,
        workspace: ctx.cfg.workspaceId ?? null,
        openapi_token: maskToken(ctx.cfg.openapiToken),
        console_token: maskToken(ctx.cfg.consoleToken),
        console_cookies: ctx.cfg.consoleCookies ? Object.keys(ctx.cfg.consoleCookies) : null,
      }),
  },
  {
    name: "auth.import_cookies",
    summary: "Store console session cookies (cookie-editor JSON or Cookie header). MCP equivalent of `difywf auth import-cookies`.",
    schema: {
      type: "object",
      properties: { cookies: { description: "cookie-editor JSON, {cookies:[]}, Cookie header, or name/value object" }, base_url: S("Dify base URL if not already configured") },
      required: ["cookies"],
    },
    run: async (args, ctx) => {
      const base = str(args.base_url) ?? ctx.cfg.baseUrl;
      if (!base) throw new ToolError("USAGE_ERROR", "no base URL; pass base_url or set DIFY_API_BASE");
      const cookies = parseAuthCookiesFromInput(args.cookies);
      if (!Object.keys(cookies).length) {
        throw new ToolError("USAGE_ERROR", "no auth cookies found; expected access_token/console_token, csrf_token, refresh_token");
      }
      storeCookies(base, cookies);
      return ok({ stored: true, base_url: base, cookies: Object.keys(cookies) });
    },
  },
  {
    name: "auth.login_console",
    summary: "Email/password console login; stores rotated session cookies.",
    schema: {
      type: "object",
      properties: {
        email: S("console email"),
        password: S("console password"),
        password_encoding: { type: "string", enum: ["plain", "base64"] },
        base_url: S("Dify base URL if not already configured"),
      },
      required: ["email", "password"],
    },
    run: async (args, ctx) => {
      const base = str(args.base_url) ?? ctx.cfg.baseUrl;
      if (!base) throw new ToolError("USAGE_ERROR", "no base URL; pass base_url or set DIFY_API_BASE");
      const encoding = str(args.password_encoding) === "base64" ? "base64" : "plain";
      const result = await consoleLogin(base, req(args, "email"), req(args, "password"), encoding);
      if (!result.ok) return result;
      storeCookies(base, result.data);
      return ok({ stored: true, base_url: base, cookies: Object.keys(result.data) });
    },
  },
  {
    name: "auth.set_tokens",
    summary: "Store an OpenAPI (device token or Dify 1.20+ PAT) and/or console bearer token for this base URL.",
    schema: {
      type: "object",
      properties: {
        openapi_token: S("OpenAPI device token or Dify 1.20+ PAT (dpat_...)"),
        console_token: S("console bearer token (legacy)"),
        base_url: S("Dify base URL if not already configured"),
      },
    },
    run: async (args, ctx) => {
      const base = str(args.base_url) ?? ctx.cfg.baseUrl;
      if (!base) throw new ToolError("USAGE_ERROR", "no base URL; pass base_url or set DIFY_API_BASE");
      if (str(args.openapi_token)) storeToken(base, "openapi_token", str(args.openapi_token)!);
      if (str(args.console_token)) storeToken(base, "console_token", str(args.console_token)!);
      if (!str(args.openapi_token) && !str(args.console_token)) {
        throw new ToolError("USAGE_ERROR", "pass openapi_token and/or console_token");
      }
      return ok({ stored: true, base_url: base });
    },
  },
  {
    name: "app.list",
    summary: "List apps in the workspace. Console auth supports the Dify 1.21+ published status filter.",
    needs: "openapi",
    schema: {
      type: "object",
      properties: {
        page: { type: "number" },
        limit: { type: "number" },
        mode: S("filter by app mode"),
        name: S("search by name"),
        published: B("filter workflow/advanced-chat apps by publish status (Dify 1.21+ Console only)"),
      },
    },
    run: async (args, ctx) => {
      const published = bool(args.published);
      return consoleFirst(
        ctx,
        (c) =>
          c.listApps({
            page: num(args.page),
            limit: num(args.limit),
            mode: str(args.mode),
            name: str(args.name),
            published,
          }),
        (o) => {
          if (published !== undefined) {
            throw new ToolError("USAGE_ERROR", "published filter requires console authentication");
          }
          return o.listApps({
            page: num(args.page),
            limit: num(args.limit),
            mode: str(args.mode),
            name: str(args.name),
          });
        },
        "app.list needs console cookies or an OpenAPI token",
      );
    },
  },
  {
    name: "app.get",
    summary: "Describe one app.",
    needs: "openapi",
    schema: { type: "object", properties: { app_id: { ...S("app uuid"), ...{ } } }, required: ["app_id"] },
    run: async (args, ctx) => (clientAny(ctx)).getApp(req(args, "app_id")),
  },
  {
    name: "app.create",
    summary: "Create an app. mode: chat | agent-chat | advanced-chat | workflow | completion. OpenAPI PAT supports workflow and advanced-chat on Dify 1.21+.",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["chat", "agent-chat", "advanced-chat", "workflow", "completion"] },
        name: S("app name"), description: S("max 400 chars"), icon: S("emoji"), icon_type: S("emoji|image|link"), icon_background: S("hex color"),
        workspace_id: S("workspace uuid (required for OpenAPI fallback when no default workspace is set)"),
      },
      required: ["mode", "name"],
    },
    run: async (args, ctx) => {
      const mode = req(args, "mode");
      return consoleFirst(
        ctx,
        (c) => c.createApp(pick(args, ["mode", "name", "description", "icon", "icon_type", "icon_background"])),
        (o) => {
          if (mode !== "workflow" && mode !== "advanced-chat") {
            throw new ToolError("USAGE_ERROR", `OpenAPI app.create only supports workflow or advanced-chat (got '${mode}')`);
          }
          const ws = str(args.workspace_id) ?? ctx.cfg.workspaceId;
          if (!ws) throw new ToolError("USAGE_ERROR", "workspace_id is required for OpenAPI app.create");
          return o.createApp(ws, mode, pick(args, ["name", "description", "icon", "icon_type", "icon_background"]));
        },
        "app.create needs console cookies or an OpenAPI token (Dify 1.21+)",
      );
    },
  },
  {
    name: "app.update",
    summary: "Update app metadata (name, description, icon).",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), name: S(""), description: S(""), icon: S(""), icon_type: S(""), icon_background: S("") }, required: ["app_id"] },
    run: async (args, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).updateApp(req(args, "app_id"), pick(args, ["name", "description", "icon", "icon_type", "icon_background"])),
  },
  {
    name: "app.list_tags",
    summary: "List the exact tags currently bound to one app.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid") }, required: ["app_id"] },
    run: async (args, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).getAppTags(req(args, "app_id")),
  },
  {
    name: "app.ensure_tag",
    summary: "Create an app tag if needed, bind it to an app, and verify exact-name readback. Requires confirm=true.",
    needs: "console",
    confirm: true,
    schema: {
      type: "object",
      properties: { app_id: S("app uuid"), tag: S("exact app tag name"), confirm: CONFIRM },
      required: ["app_id", "tag", "confirm"],
    },
    run: async (args, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).ensureAppTag(req(args, "app_id"), req(args, "tag")),
  },
  {
    name: "app.remove_tag",
    summary: "Unbind one exact-name tag from an app and verify readback. Requires confirm=true.",
    needs: "console",
    confirm: true,
    schema: {
      type: "object",
      properties: { app_id: S("app uuid"), tag: S("exact app tag name"), confirm: CONFIRM },
      required: ["app_id", "tag", "confirm"],
    },
    run: async (args, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).removeAppTag(req(args, "app_id"), req(args, "tag")),
  },
  {
    name: "app.delete",
    summary: "Delete an app. Destructive; requires confirm=true. Prefers Console; falls back to OpenAPI on Dify 1.21+.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { app_id: S("app uuid"), confirm: CONFIRM }, required: ["app_id", "confirm"] },
    run: async (args, ctx) => {
      const id = req(args, "app_id");
      return consoleFirst(
        ctx,
        (c) => c.deleteApp(id),
        (o) => o.deleteApp(id),
        "app.delete needs console cookies or an OpenAPI token (Dify 1.21+)",
      );
    },
  },
  {
    name: "app.export",
    summary: "Export an app as YAML DSL or a Dify 1.18+ .ifpkg package (format v2 on 1.19+). include_secret requires confirm=true.",
    schema: {
      type: "object",
      properties: {
        app_id: S("app uuid"),
        format: { type: "string", enum: ["yaml", "ifpkg"], description: "default yaml for backward compatibility" },
        workflow_id: S("optional published workflow id; console only"),
        include_secret: B("include env-var secrets in the export"),
        confirm: CONFIRM,
      },
      required: ["app_id"],
    },
    run: async (args, ctx) => {
      const includeSecret = args.include_secret === true;
      if (includeSecret && args.confirm !== true) {
        return err("CONFIRM_REQUIRED", "include_secret=true exports credentials; pass confirm=true to proceed");
      }
      const format = str(args.format) ?? "yaml";
      if (format !== "yaml" && format !== "ifpkg") return err("USAGE_ERROR", "format must be yaml or ifpkg");
      const workflowId = str(args.workflow_id);
      if (format === "ifpkg") {
        const client = needClient(ctx, "console");
        return (client as ConsoleClient).exportPackage(req(args, "app_id"), includeSecret, workflowId);
      }
      const result = await clientAny(ctx).exportDsl(req(args, "app_id"), includeSecret, workflowId);
      if (result.ok) assertDslVersion(result.data);
      return result;
    },
  },
  {
    name: "app.backup",
    summary: "Bulk-export app DSL files to a local backup directory. include_secret and overwrite require confirm=true.",
    schema: {
      type: "object",
      properties: {
        path: S("local backup directory"),
        app_ids: { type: "array", items: { type: "string" }, description: "optional app id filter" },
        mode: S("optional app mode filter"),
        name: S("optional case-insensitive app name substring filter"),
        limit: { type: "number", description: "maximum apps to back up" },
        format: { type: "string", enum: ["yaml", "ifpkg"], description: "default yaml" },
        include_secret: B("include env-var secrets; requires confirm=true"),
        overwrite: B("replace existing files; requires confirm=true"),
        confirm: CONFIRM,
      },
      required: ["path"],
    },
    run: async (args, ctx) => {
      const includeSecret = args.include_secret === true;
      const overwrite = args.overwrite === true;
      if ((includeSecret || overwrite) && args.confirm !== true) {
        return err(
          "CONFIRM_REQUIRED",
          "include_secret=true and overwrite=true both require confirm=true (CLI: --yes)",
        );
      }
      const dir = path.resolve(req(args, "path"));
      if (fs.existsSync(dir) && !fs.statSync(dir).isDirectory()) {
        return err("USAGE_ERROR", `backup path is not a directory: ${dir}`);
      }
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

      const listed = await listAllApps(ctx);
      if (!listed.ok) return listed;
      let apps = listed.data;
      const requestedIds = Array.isArray(args.app_ids)
        ? args.app_ids.filter((id): id is string => typeof id === "string" && id.length > 0)
        : [];
      if (requestedIds.length) {
        const requested = new Set(requestedIds);
        apps = apps.filter((app) => requested.has(app.id));
        const missing = requestedIds.filter((id) => !apps.some((app) => app.id === id));
        if (missing.length) return err("NOT_FOUND", `app(s) not found: ${missing.join(", ")}`);
      }
      if (str(args.mode)) apps = apps.filter((app) => app.mode === str(args.mode));
      if (str(args.name)) {
        const needle = str(args.name)!.toLowerCase();
        apps = apps.filter((app) => app.name.toLowerCase().includes(needle));
      }
      const limit = num(args.limit);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
        return err("USAGE_ERROR", "limit must be a positive integer");
      }
      if (limit !== undefined) apps = apps.slice(0, limit);

      const format = str(args.format) ?? "yaml";
      if (format !== "yaml" && format !== "ifpkg") return err("USAGE_ERROR", "format must be yaml or ifpkg");
      if (format === "ifpkg") needClient(ctx, "console");
      const files = apps.map((app) => ({ app, file: backupFilename(app, format) }));
      if (!overwrite) {
        const existing = files.filter(({ file }) => fs.existsSync(path.join(dir, file)));
        if (fs.existsSync(path.join(dir, "manifest.json"))) existing.push({ app: { id: "manifest", name: "manifest" }, file: "manifest.json" });
        if (existing.length) {
          return err("USAGE_ERROR", `backup file(s) already exist; pass overwrite=true to replace: ${existing.map((x) => x.file).join(", ")}`);
        }
      }

      const manifestFiles: Array<Record<string, unknown>> = [];
      for (const { app, file } of files) {
        const exported = format === "ifpkg"
          ? await (needClient(ctx, "console") as ConsoleClient).exportPackage(app.id, includeSecret)
          : await clientAny(ctx).exportDsl(app.id, includeSecret);
        if (!exported.ok) return exported;
        if (format === "yaml") assertDslVersion(exported.data as string);
        const content = format === "ifpkg"
          ? Buffer.from((exported.data as { content_b64: string }).content_b64, "base64")
          : exported.data as string;
        fs.writeFileSync(path.join(dir, file), content, { mode: 0o600 });
        try {
          fs.chmodSync(path.join(dir, file), 0o600);
        } catch {
          // Windows and unusual filesystems may reject chmod; content is still written.
        }
        manifestFiles.push({ app_id: app.id, name: app.name, mode: app.mode ?? null, file });
      }
      const manifest = {
        created_at: new Date().toISOString(),
        base_url: ctx.cfg.baseUrl,
        include_secret: includeSecret,
        app_count: manifestFiles.length,
        files: manifestFiles,
      };
      fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2), { mode: 0o600 });
      try {
        fs.chmodSync(path.join(dir, "manifest.json"), 0o600);
      } catch {
        // Some filesystems reject chmod; the caller still gets a complete backup.
      }
      return ok({ backup_path: dir, app_count: manifestFiles.length, files: manifestFiles });
    },
  },
  {
    name: "workflow.get_draft",
    summary: "Get the draft workflow graph, features, variables, and current hash.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid") }, required: ["app_id"] },
    run: async (args, ctx) => (needClient(ctx, "console") as ConsoleClient).getDraft(req(args, "app_id")),
  },
  {
    name: "workflow.node_defaults",
    summary: "Get the default config schema for one node type (or all). Prefers Console (needs app_id); OpenAPI fallback queries server /node-types.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid (required for Console; optional for OpenAPI)"), node_type: S("e.g. llm, code, if-else") } },
    run: async (args, ctx) => {
      const nt = str(args.node_type);
      return consoleFirst(
        ctx,
        (c) => c.nodeDefaults(req(args, "app_id"), nt),
        (o) => (nt ? o.getNodeType(nt) : o.listNodeTypes()),
        "workflow.node_defaults needs console cookies or an OpenAPI token",
      );
    },
  },
  {
    name: "workflow.validate",
    summary: "Offline graph validation: structure, required fields, variable refs, connectivity, cycles.",
    schema: {
      type: "object",
      properties: {
        graph: O("the graph object {nodes, edges}"),
        graph_json: S("graph as a JSON string"),
        app_id: S("optional; fetch server node defaults for per-type schema checks"),
      },
    },
    run: async (args, ctx) => {
      const graph = parseGraphArg(args);
      let defaults: Record<string, unknown> | undefined;
      if (str(args.app_id) && ctx.console) {
        const d = await ctx.console.nodeDefaults(str(args.app_id)!);
        if (d.ok) defaults = defaultsToMap(d.data);
      }
      const issues = validateGraph(graph, { defaults });
      const errors = issues.filter((i) => i.level === "error");
      return ok({ valid: errors.length === 0, error_count: errors.length, warning_count: issues.length - errors.length, issues });
    },
  },
  {
    name: "workflow.sync_draft",
    summary: "Validate and save the draft graph. Supports dry_run diff. Optimistic-concurrency via hash. Existing env/conversation variables are preserved across Dify 1.16-1.21; manage env vars with the dedicated workflow variable tools.",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        app_id: S("app uuid"), graph: O("{nodes, edges}"), graph_json: S("graph as a JSON string"),
        features: O("app features"),
        conversation_variables: { type: "array" },
        hash: S("current draft hash; fetched automatically when omitted"),
        dry_run: B("validate + return diff without saving"),
        confirm: CONFIRM,
      },
      required: ["app_id"],
    },
    run: async (args, ctx) => {
      const client = needClient(ctx, "console") as ConsoleClient;
      const graph = parseGraphArg(args);
      const issues = validateGraph(graph);
      const errors = issues.filter((i) => i.level === "error");
      if (errors.length > 0) return err("VALIDATION_FAILED", `${errors.length} error-level issue(s)`, { details: issues });
      const dryRun = args.dry_run === true;
      const policy = assertGraphPolicies(graph, args, dryRun);
      if (policy) return policy;
      const current = await client.getDraft(req(args, "app_id"));
      if (dryRun) return dryRunBaseline(current, graph, issues);
      const fields = current.ok ? draftFields(current.data) : {};
      // Cloud SyncDraftWorkflowPayload requires graph+features. Conversation
      // variables are optional there and rejected as extra_forbidden when sent as
      // [] on an uninitialized draft — only include them when the caller or the
      // current draft actually has them.
      const body: Record<string, unknown> = {
        graph,
        features: args.features ?? fields.features ?? {},
      };
      const envVars = fields.environment_variables;
      const convVars = args.conversation_variables ?? fields.conversation_variables;
      const hash = str(args.hash) ?? fields.hash;
      if (envVars !== undefined) body.environment_variables = envVars;
      if (convVars !== undefined) body.conversation_variables = convVars;
      if (hash !== undefined) body.hash = hash;
      const appId = req(args, "app_id");
      const result = await client.syncDraft(appId, body);
      if (result.ok || envVars === undefined || !envVarsForbidden(result)) return result;
      // Dify 1.16 needs the current list to avoid clearing it. Dify 1.17+
      // rejects the field before saving and preserves variables when omitted.
      const modernBody = { ...body };
      delete modernBody.environment_variables;
      return client.syncDraft(appId, modernBody);
    },
  },
  {
    name: "workflow.run_draft",
    summary: "Run the draft workflow with inputs; returns the SSE event list.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), inputs: O("input variables") }, required: ["app_id", "inputs"] },
    run: async (args, ctx) => (needClient(ctx, "console") as ConsoleClient).runDraft(req(args, "app_id"), obj(args, "inputs")),
  },
  {
    name: "workflow.run",
    summary: "Run the published app with inputs; returns the SSE event list. Console cookies first; OpenAPI token fallback.",
    schema: { type: "object", properties: { app_id: S("app uuid"), inputs: O("input variables") }, required: ["app_id", "inputs"] },
    run: async (args, ctx) =>
      consoleFirst(
        ctx,
        (c) => c.runPublished(req(args, "app_id"), obj(args, "inputs")),
        (o) => o.runApp(req(args, "app_id"), obj(args, "inputs")),
      ),
  },
  {
    name: "workflow.events",
    summary: "Fetch events for a run. Use run_id for the Dify 1.19+ OpenAPI route or task_id for older versions; cookie-only sessions fall back to the console run record.",
    schema: { type: "object", properties: { app_id: S("app uuid"), run_id: S("workflow run id (Dify 1.19+)"), task_id: S("legacy task id") }, required: ["app_id"] },
    run: async (args, ctx) => {
      const appId = req(args, "app_id");
      const runId = str(args.run_id);
      if (runId) {
        if (ctx.openapi) return ctx.openapi.runEvents(appId, runId);
        if (ctx.console) return ctx.console.getRun(appId, runId);
        throw new ToolError("AUTH_REQUIRED", "workflow.events needs an OpenAPI token or console cookies");
      }
      if (ctx.openapi) return ctx.openapi.taskEvents(req(args, "app_id"), req(args, "task_id"));
      if (ctx.console) return ctx.console.getRun(req(args, "app_id"), req(args, "task_id"));
      throw new ToolError("AUTH_REQUIRED", "workflow.events needs an OpenAPI token or console cookies");
    },
  },
  {
    name: "workflow.run_node",
    summary: "Run a single draft node for debugging.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), node_id: S("node id"), inputs: O("input variables"), mode: { type: "string", enum: ["node", "iteration", "loop"] } }, required: ["app_id", "node_id", "inputs"] },
    run: async (args, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).runNode(req(args, "app_id"), req(args, "node_id"), obj(args, "inputs"), (str(args.mode) as "node" | "iteration" | "loop") ?? "node"),
  },
  {
    name: "workflow.stop",
    summary: "Stop a run. Use run_id for the Dify 1.19+ OpenAPI route or task_id for the legacy console/OpenAPI route.",
    schema: { type: "object", properties: { app_id: S("app uuid"), run_id: S("workflow run id (Dify 1.19+; OpenAPI token required)"), task_id: S("legacy task id") }, required: ["app_id"] },
    run: async (args, ctx) => {
      const runId = str(args.run_id);
      if (runId) {
        const client = needClient(ctx, "openapi") as OpenapiClient;
        return client.stopRun(req(args, "app_id"), runId);
      }
      return consoleFirst(
        ctx,
        (c) => c.stopTask(req(args, "app_id"), req(args, "task_id")),
        (o) => o.stopTask(req(args, "app_id"), req(args, "task_id")),
      );
    },
  },
  {
    name: "workflow.node_last_run",
    summary: "Get the last draft run result for one node (debugging).",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), node_id: S("node id") }, required: ["app_id", "node_id"] },
    run: async (args, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).nodeLastRun(req(args, "app_id"), req(args, "node_id")),
  },
  {
    name: "workflow.publish",
    summary: "Publish the current draft. Destructive; requires confirm=true. Prefers Console; falls back to OpenAPI on Dify 1.21+.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { app_id: S("app uuid"), marked_name: S("version name, max 20 chars"), marked_comment: S("max 100 chars"), confirm: CONFIRM }, required: ["app_id", "confirm"] },
    run: async (args, ctx) => {
      const id = req(args, "app_id");
      const body = pick(args, ["marked_name", "marked_comment"]);
      return consoleFirst(
        ctx,
        (c) => c.publish(id, body),
        (o) => o.publish(id, body),
        "workflow.publish needs console cookies or an OpenAPI token (Dify 1.21+)",
      );
    },
  },
  {
    name: "workflow.release_check",
    summary: "Check whether a workflow/chatflow draft is ready to publish via OpenAPI (Dify 1.21+).",
    needs: "openapi",
    schema: { type: "object", properties: { app_id: S("app uuid") }, required: ["app_id"] },
    run: async (args, ctx) => (needClient(ctx, "openapi") as OpenapiClient).checkRelease(req(args, "app_id")),
  },
  {
    name: "workflow.job_wait",
    summary: "Wait for a background OpenAPI execution job to finish or pause (Dify 1.21+).",
    needs: "openapi",
    schema: {
      type: "object",
      properties: {
        app_id: S("app uuid"),
        job_id: S("background job uuid"),
        wait_seconds: { type: "number", description: "max seconds to wait before returning current state" },
      },
      required: ["app_id", "job_id"],
    },
    run: async (args, ctx) =>
      (needClient(ctx, "openapi") as OpenapiClient).waitJob(req(args, "app_id"), req(args, "job_id"), num(args.wait_seconds)),
  },
  {
    name: "workflow.job_stop",
    summary: "Ask a running background OpenAPI execution job to stop (Dify 1.21+).",
    needs: "openapi",
    schema: {
      type: "object",
      properties: { app_id: S("app uuid"), job_id: S("background job uuid") },
      required: ["app_id", "job_id"],
    },
    run: async (args, ctx) =>
      (needClient(ctx, "openapi") as OpenapiClient).stopJob(req(args, "app_id"), req(args, "job_id")),
  },
  {
    name: "workflow.tool_get",
    summary: "Get a workflow-as-tool provider by workflow app id or workflow tool id, including its synced status.",
    needs: "console",
    schema: {
      type: "object",
      properties: { app_id: S("workflow app uuid"), workflow_tool_id: S("workflow tool provider uuid") },
      anyOf: [{ required: ["app_id"] }, { required: ["workflow_tool_id"] }],
    },
    run: async (args, ctx) => {
      const appId = str(args.app_id);
      const toolId = str(args.workflow_tool_id);
      if (!appId && !toolId) throw new ToolError("USAGE_ERROR", "pass app_id or workflow_tool_id");
      return (needClient(ctx, "console") as ConsoleClient).getWorkflowTool({ appId, toolId });
    },
  },
  {
    name: "workflow.tool_refresh_provider",
    summary: "Create or update a workflow-as-tool provider so it targets the app's current published version; verifies synced=true.",
    needs: "console",
    confirm: true,
    schema: {
      type: "object",
      properties: { app_id: S("published workflow app uuid"), confirm: CONFIRM },
      required: ["app_id", "confirm"],
    },
    run: async (args, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).refreshWorkflowToolProvider(req(args, "app_id")),
  },
  {
    name: "workflow.tool_delete",
    summary: "Delete a workflow-as-tool provider. Destructive; requires confirm=true.",
    needs: "console",
    confirm: true,
    schema: {
      type: "object",
      properties: { workflow_tool_id: S("workflow tool provider uuid"), confirm: CONFIRM },
      required: ["workflow_tool_id", "confirm"],
    },
    run: async (args, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).deleteWorkflowTool(req(args, "workflow_tool_id")),
  },
  {
    name: "provider.list",
    summary: "List model providers configured in the workspace.",
    needs: "console",
    schema: { type: "object", properties: {} },
    run: async (_args, ctx) => (needClient(ctx, "console") as ConsoleClient).listProviders(),
  },
  {
    name: "provider.models",
    summary: "List models for one provider.",
    needs: "console",
    schema: { type: "object", properties: { provider: S("e.g. openai") }, required: ["provider"] },
    run: async (args, ctx) => (needClient(ctx, "console") as ConsoleClient).providerModels(req(args, "provider")),
  },
  {
    name: "provider.set_credentials",
    summary: "Set provider API credentials. Sensitive; requires confirm=true.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { provider: S("e.g. openai"), credentials: O("provider credential fields"), confirm: CONFIRM }, required: ["provider", "credentials", "confirm"] },
    run: async (args, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).setProviderCredentials(req(args, "provider"), obj(args, "credentials")),
  },
  {
    name: "plugin.list",
    summary: "List installed plugins in the workspace.",
    needs: "console",
    schema: { type: "object", properties: {} },
    run: async (_args, ctx) => (needClient(ctx, "console") as ConsoleClient).listPlugins(),
  },
  {
    name: "plugin.get",
    summary: "Fetch a plugin manifest by unique identifier.",
    needs: "console",
    schema: { type: "object", properties: { plugin_unique_identifier: S("plugin unique identifier") }, required: ["plugin_unique_identifier"] },
    run: async (args, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).getPlugin(req(args, "plugin_unique_identifier")),
  },
  {
    name: "plugin.install",
    summary: "Install plugins from the marketplace (or pkg). Requires confirm=true.",
    needs: "console",
    confirm: true,
    schema: {
      type: "object",
      properties: {
        identifiers: { type: "array", items: { type: "string" }, description: "plugin_unique_identifiers" },
        source: { type: "string", enum: ["marketplace", "pkg"] },
        confirm: CONFIRM,
      },
      required: ["identifiers", "confirm"],
    },
    run: async (args, ctx) => {
      const ids = Array.isArray(args.identifiers)
        ? args.identifiers.filter((x): x is string => typeof x === "string" && x.length > 0)
        : [];
      if (!ids.length) throw new ToolError("USAGE_ERROR", "pass identifiers[]");
      const source = str(args.source) === "pkg" ? "pkg" : "marketplace";
      return (needClient(ctx, "console") as ConsoleClient).installPlugins(ids, source);
    },
  },
  {
    name: "plugin.uninstall",
    summary: "Uninstall a plugin by installation id. Destructive; requires confirm=true.",
    needs: "console",
    confirm: true,
    schema: {
      type: "object",
      properties: { plugin_installation_id: S("plugin installation uuid"), confirm: CONFIRM },
      required: ["plugin_installation_id", "confirm"],
    },
    run: async (args, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).uninstallPlugin(req(args, "plugin_installation_id")),
  },
  // ============ P1: features, variables, versions ============
  {
    name: "workflow.get_features",
    summary: "Get the draft workflow features (file upload, suggested questions, TTS, STT, sensitive words).",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid") }, required: ["app_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).getFeatures(req(a, "app_id")),
  },
  {
    name: "workflow.set_features",
    summary: "Replace the draft workflow features object. Requires confirm=true.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { app_id: S("app uuid"), features: O("features object"), confirm: CONFIRM }, required: ["app_id", "features", "confirm"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).setFeatures(req(a, "app_id"), obj(a, "features")),
  },
  {
    name: "workflow.list_env_vars",
    summary: "List draft environment variables.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid") }, required: ["app_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).listEnvVars(req(a, "app_id")),
  },
  {
    name: "workflow.list_conv_vars",
    summary: "List draft conversation variables.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid") }, required: ["app_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).listConvVars(req(a, "app_id")),
  },
  {
    name: "workflow.create_variable",
    summary: "Create a draft environment/conversation variable. Requires confirm=true.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { app_id: S("app uuid"), variable: O("variable definition {name, value_type, value, description}"), variable_type: S("env or conversation (default: env)"), confirm: CONFIRM }, required: ["app_id", "variable", "confirm"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).createVariable(req(a, "app_id"), obj(a, "variable"), str(a.variable_type)),
  },
  {
    name: "workflow.update_variable",
    summary: "Update a draft variable by id. Can overwrite secrets; requires confirm=true.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { app_id: S("app uuid"), variable_id: S("variable uuid"), variable: O("variable definition"), confirm: CONFIRM }, required: ["app_id", "variable_id", "variable", "confirm"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).updateVariable(req(a, "app_id"), req(a, "variable_id"), obj(a, "variable")),
  },
  {
    name: "workflow.delete_variable",
    summary: "Delete a draft variable. Destructive; requires confirm=true.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { app_id: S("app uuid"), variable_id: S("variable uuid"), confirm: CONFIRM }, required: ["app_id", "variable_id", "confirm"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).deleteVariable(req(a, "app_id"), req(a, "variable_id")),
  },
  {
    name: "workflow.list_versions",
    summary: "List published workflow versions. Prefers Console; falls back to OpenAPI on Dify 1.21+.",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        app_id: S("app uuid"),
        page: { type: "number" },
        limit: { type: "number" },
        named_only: B("only named versions (OpenAPI)"),
      },
      required: ["app_id"],
    },
    run: async (a, ctx) => {
      const id = req(a, "app_id");
      return consoleFirst(
        ctx,
        (c) => c.listVersions(id),
        (o) => o.listVersions(id, { page: num(a.page), limit: num(a.limit), named_only: bool(a.named_only) }),
        "workflow.list_versions needs console cookies or an OpenAPI token (Dify 1.21+)",
      );
    },
  },
  {
    name: "workflow.get_version",
    summary: "Get one published workflow version.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), workflow_id: S("workflow version id") }, required: ["app_id", "workflow_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).getVersion(req(a, "app_id"), req(a, "workflow_id")),
  },
  {
    name: "workflow.restore",
    summary: "Restore a published version as the draft. Overwrites the current draft; requires confirm=true. Prefers Console; falls back to OpenAPI on Dify 1.21+.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { app_id: S("app uuid"), workflow_id: S("workflow version id"), confirm: CONFIRM }, required: ["app_id", "workflow_id", "confirm"] },
    run: async (a, ctx) => {
      const appId = req(a, "app_id");
      const wfId = req(a, "workflow_id");
      return consoleFirst(
        ctx,
        (c) => c.restoreVersion(appId, wfId),
        (o) => o.restoreVersion(appId, wfId),
        "workflow.restore needs console cookies or an OpenAPI token (Dify 1.21+)",
      );
    },
  },
  {
    name: "workflow.delete_version",
    summary: "Delete a published workflow version. Destructive; requires confirm=true.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { app_id: S("app uuid"), workflow_id: S("workflow version id"), confirm: CONFIRM }, required: ["app_id", "workflow_id", "confirm"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).deleteVersion(req(a, "app_id"), req(a, "workflow_id")),
  },
  // ============ P1: app metadata + import ============
  {
    name: "app.copy",
    summary: "Duplicate an app. Requires confirm=true.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { app_id: S("app uuid"), confirm: CONFIRM }, required: ["app_id", "confirm"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).copyApp(req(a, "app_id")),
  },
  {
    name: "app.rename",
    summary: "Rename an app.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), name: S("new name") }, required: ["app_id", "name"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).renameApp(req(a, "app_id"), req(a, "name")),
  },
  {
    name: "app.set_icon",
    summary: "Set an app icon.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), icon: S("emoji or url"), icon_type: S("emoji|image"), icon_background: S("hex color") }, required: ["app_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).setAppIcon(req(a, "app_id"), pick(a, ["icon", "icon_type", "icon_background"])),
  },
  {
    name: "app.convert",
    summary: "Convert an app to workflow mode. Requires confirm=true.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { app_id: S("app uuid"), name: S(""), icon: S(""), icon_type: S(""), icon_background: S(""), confirm: CONFIRM }, required: ["app_id", "confirm"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).convertApp(req(a, "app_id"), pick(a, ["name", "icon", "icon_type", "icon_background"])),
  },
  {
    name: "app.import",
    summary: "Import YAML DSL or a Dify 1.18+ .ifpkg package (format v2 on 1.19+). Handles pending confirmation; requires confirm=true.",
    confirm: true,
    schema: {
      type: "object",
      properties: {
        workspace_id: S("target workspace; required only for OpenAPI fallback"),
        yaml: S("DSL YAML content"),
        yaml_url: S("...or YAML URL"),
        file: O("console-only .ifpkg package {name, content_b64, mime?}"),
        app_id: S("optional app to overwrite; console only"),
        draft_hash: S("optional overwrite concurrency guard; console only"),
        name: S("override name"),
        description: S(""),
        confirm: CONFIRM,
      },
      required: ["confirm"],
    },
    run: async (a, ctx) => {
      const body: Record<string, unknown> = {};
      const yaml = str(a.yaml);
      const file = isFilePayload(a.file) ? a.file : null;
      if (a.file !== undefined && !file) throw new ToolError("USAGE_ERROR", "file must be {name, content_b64, mime?}");
      if ([yaml, str(a.yaml_url), file?.name].filter(Boolean).length !== 1) {
        throw new ToolError("USAGE_ERROR", "pass exactly one of yaml, yaml_url, or file");
      }
      if (file && !file.name.toLowerCase().endsWith(".ifpkg")) {
        throw new ToolError("USAGE_ERROR", "package filename must end in .ifpkg");
      }
      if (file && !ctx.console) throw new ToolError("AUTH_REQUIRED", "package import requires console authentication");
      if (file) {
        body.app_id = str(a.app_id);
        body.draft_hash = str(a.draft_hash);
        body.name = str(a.name);
        body.description = str(a.description);
      } else if (yaml) {
        assertDslVersion(yaml);
        body.mode = "yaml-content";
        body.yaml_content = yaml;
        if (ctx.console) {
          body.app_id = str(a.app_id);
          body.draft_hash = str(a.draft_hash);
        }
      }
      else if (str(a.yaml_url)) { body.mode = "yaml-url"; body.yaml_url = str(a.yaml_url); }
      assertPublicYamlUrl(str(a.yaml_url));
      if (str(a.name)) body.name = str(a.name);
      if (str(a.description)) body.description = str(a.description);
      const consoleClient = ctx.console;
      const openapiClient = ctx.openapi;
      if (!consoleClient && !openapiClient) {
        throw new ToolError("AUTH_REQUIRED", "app.import needs console cookies or an OpenAPI token");
      }
      const wid = str(a.workspace_id);
      if (!consoleClient && !wid) {
        throw new ToolError("USAGE_ERROR", "workspace_id is required for OpenAPI app.import");
      }
      const imp = file
        ? await consoleClient!.importPackage(file, {
            app_id: str(a.app_id), draft_hash: str(a.draft_hash), name: str(a.name), description: str(a.description),
          })
        : consoleClient
        ? await consoleClient.importDsl(body)
        : await openapiClient!.importDsl(wid!, body);
      if (!imp.ok) return imp;
      const data = (imp.data ?? {}) as Record<string, unknown>;
      const importId = str(data.import_id) ?? str(data.id);
      const pending = data.status === "pending"
        || data.status === "completed_but_needs_plugin_install"
        || data.result === "pending"
        || (importId && data.result === undefined && !str(data.app_id));
      if (importId && pending) {
        const conf = consoleClient
          ? await consoleClient.confirmImport(importId)
          : await openapiClient!.confirmImport(wid!, importId);
        return conf.ok ? ok({ imported: true, confirmed: true, ...(conf.data as Record<string, unknown> ?? {}) }) : conf;
      }
      return ok({ imported: true, confirmed: false, ...data });
    },
  },
  {
    name: "app.restore",
    summary: "Import app DSL files from a local backup directory. Dry-run is safe; real restore requires confirm=true.",
    schema: {
      type: "object",
      properties: {
        path: S("local backup directory"),
        workspace_id: S("target workspace; required only for OpenAPI fallback"),
        on_conflict: { type: "string", enum: ["skip", "create"], description: "default skip; requires a difywf manifest" },
        dry_run: B("list the restore plan without importing"),
        confirm: CONFIRM,
      },
      required: ["path"],
    },
    run: async (args, ctx) => {
      const dryRun = args.dry_run === true;
      if (!dryRun && args.confirm !== true) {
        return err("CONFIRM_REQUIRED", "app.restore creates apps; pass confirm=true (CLI: --yes) or use dry_run=true");
      }
      const onConflict = str(args.on_conflict) === "create" ? "create" : "skip";
      const dir = path.resolve(req(args, "path"));
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
        return err("USAGE_ERROR", `restore path is not a directory: ${dir}`);
      }
      const appFiles = fs.readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && (/\.ya?ml$/i.test(entry.name) || /\.ifpkg$/i.test(entry.name)))
        .map((entry) => entry.name)
        .sort();
      if (!appFiles.length) return ok({ restore_path: dir, dry_run: dryRun, imported: [], skipped: [], failed: [] });

      const manifestPath = path.join(dir, "manifest.json");
      const manifestFiles: Array<Record<string, unknown>> = [];
      let manifestFound = false;
      if (fs.existsSync(manifestPath)) {
        manifestFound = true;
        try {
          const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
          if (Array.isArray(manifest.files)) {
            for (const file of manifest.files) {
              if (file && typeof file === "object") manifestFiles.push(file as Record<string, unknown>);
            }
          }
        } catch {
          return err("USAGE_ERROR", `invalid backup manifest: ${manifestPath}`);
        }
      }

      const listed = await listAllApps(ctx);
      if (!listed.ok) return listed;
      const existingNames = new Set(listed.data.map((app) => app.name.toLowerCase()));
      const imported: Array<Record<string, unknown>> = [];
      const skipped: Array<Record<string, unknown>> = [];
      const failed: Array<Record<string, unknown>> = [];

      for (const file of appFiles) {
        const isPackage = file.toLowerCase().endsWith(".ifpkg");
        const yaml = isPackage ? undefined : fs.readFileSync(path.join(dir, file), "utf8");
        if (yaml) assertDslVersion(yaml);
        const meta = manifestFiles.find((item) => str(item.file) === file);
        const name = str(meta?.name);
        const conflict = !!name && existingNames.has(name.toLowerCase());
        if (conflict && onConflict === "skip") {
          skipped.push({ file, reason: "name_conflict", name });
          continue;
        }
        if (dryRun) {
          imported.push({ file, name: name ?? null, action: conflict ? "create_conflicting_name" : "create" });
          continue;
        }

        const importTool = tools.find((tool) => tool.name === "app.import")!;
        let result: Result<unknown>;
        try {
          result = await importTool.run({
            ...(isPackage
              ? { file: { name: file, content_b64: fs.readFileSync(path.join(dir, file)).toString("base64"), mime: "application/zip" } }
              : { yaml }),
            name,
            workspace_id: str(args.workspace_id), confirm: true,
          }, ctx);
        } catch (e) {
          if (!(e instanceof ToolError)) throw e;
          failed.push({ file, name: name ?? null, error: { code: e.code, message: e.message, retryable: e.retryable } });
          continue;
        }
        if (result.ok) {
          const data = (result.data ?? {}) as Record<string, unknown>;
          imported.push({ file, name: name ?? null, app_id: str(data.app_id) ?? null });
        } else {
          failed.push({ file, name: name ?? null, error: result.error });
        }
      }

      const summary = { restore_path: dir, dry_run: dryRun, manifest_found: manifestFound, imported, skipped, failed };
      if (failed.length) {
        return err("SERVER_ERROR", `${failed.length} of ${appFiles.length} app import(s) failed`, {
          details: summary,
        });
      }
      return ok(summary);
    },
  },
  {
    name: "app.check_deps",
    summary: "Check plugin dependencies for an app being imported. Console cookies first; OpenAPI token fallback.",
    schema: { type: "object", properties: { app_id: S("app uuid") }, required: ["app_id"] },
    run: async (a, ctx) =>
      consoleFirst(
        ctx,
        (c) => c.checkDependencies(req(a, "app_id")),
        (o) => o.checkDependencies(req(a, "app_id")),
      ),
  },
  {
    name: "app.chat",
    summary: "Send a chat/agent message (SSE). Console cookies.",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        app_id: S("app uuid"),
        query: S("user message"),
        inputs: O("input variables"),
        conversation_id: S("existing conversation id"),
        files: { type: "array" },
      },
      required: ["app_id", "query"],
    },
    run: async (a, ctx) => {
      const body: Record<string, unknown> = {
        query: req(a, "query"),
        inputs: a.inputs && typeof a.inputs === "object" ? a.inputs : {},
      };
      if (str(a.conversation_id)) body.conversation_id = str(a.conversation_id);
      if (Array.isArray(a.files)) body.files = a.files;
      return (needClient(ctx, "console") as ConsoleClient).chatMessages(req(a, "app_id"), body);
    },
  },
  {
    name: "app.complete",
    summary: "Run a completion-mode app (SSE). Console cookies.",
    needs: "console",
    schema: {
      type: "object",
      properties: { app_id: S("app uuid"), inputs: O("input variables"), query: S("optional query text") },
      required: ["app_id", "inputs"],
    },
    run: async (a, ctx) => {
      const body: Record<string, unknown> = { inputs: obj(a, "inputs") };
      if (str(a.query)) body.query = str(a.query);
      return (needClient(ctx, "console") as ConsoleClient).completionMessages(req(a, "app_id"), body);
    },
  },
  // ============ P1: triggers ============
  {
    name: "trigger.list",
    summary: "List triggers for an app.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid") }, required: ["app_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).listTriggers(req(a, "app_id")),
  },
  {
    name: "trigger.create",
    summary: "Create a trigger (schedule/webhook) for an app. Requires confirm=true.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { app_id: S("app uuid"), trigger: O("trigger definition"), confirm: CONFIRM }, required: ["app_id", "trigger", "confirm"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).createTrigger(req(a, "app_id"), obj(a, "trigger")),
  },
  {
    name: "trigger.enable",
    summary: "Enable or disable triggers for an app. Requires confirm=true.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { app_id: S("app uuid"), enabled: B("true to enable"), confirm: CONFIRM }, required: ["app_id", "enabled", "confirm"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).enableTrigger(req(a, "app_id"), { enabled: a.enabled === true }),
  },
  {
    name: "trigger.webhook",
    summary: "Get the webhook trigger URL for an app.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid") }, required: ["app_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).webhookTrigger(req(a, "app_id")),
  },
  {
    name: "workflow.trigger_run",
    summary: "Run a specific trigger.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), inputs: O("trigger inputs") }, required: ["app_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).triggerRun(req(a, "app_id"), a.inputs && typeof a.inputs === "object" ? a.inputs as Record<string, unknown> : {}),
  },
  {
    name: "workflow.trigger_run_all",
    summary: "Run all triggers for an app.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid") }, required: ["app_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).triggerRunAll(req(a, "app_id"), {}),
  },
  // ============ P1: workspaces, files, HITL (OpenAPI) ============
  {
    name: "workspace.list",
    summary: "List workspaces you can access.",
    needs: "openapi",
    schema: { type: "object", properties: {} },
    run: async (_a, ctx) => (clientAny(ctx)).listWorkspaces(),
  },
  {
    name: "workspace.get",
    summary: "Describe one workspace (or the current workspace when workspace_id is omitted on console).",
    schema: { type: "object", properties: { workspace_id: S("workspace id") } },
    run: async (a, ctx) => {
      if (ctx.console) return ctx.console.getWorkspace(str(a.workspace_id));
      if (ctx.openapi) return ctx.openapi.getWorkspace(req(a, "workspace_id"));
      throw new ToolError("AUTH_REQUIRED", "workspace.get needs console cookies or an OpenAPI token");
    },
  },
  {
    name: "workspace.switch",
    summary: "Switch the active workspace and persist workspace_id in the local store.",
    schema: { type: "object", properties: { workspace_id: S("workspace id") }, required: ["workspace_id"] },
    run: async (a, ctx) => {
      const id = req(a, "workspace_id");
      const result = await consoleFirst(
        ctx,
        (c) => c.switchWorkspace(id),
        (o) => o.switchWorkspace(id),
      );
      if (result.ok && ctx.cfg.baseUrl) storeWorkspace(ctx.cfg.baseUrl, id);
      return result;
    },
  },
  {
    name: "workspace.members",
    summary: "List workspace members (supports page, limit, keyword pagination on Dify 1.21+ Console).",
    schema: {
      type: "object",
      properties: {
        workspace_id: S("workspace id"),
        page: { type: "number" },
        limit: { type: "number" },
        keyword: S("search members by name or email (Dify 1.21+ Console)"),
      },
    },
    run: async (a, ctx) => {
      if (ctx.console) {
        const q = { page: num(a.page), limit: num(a.limit), keyword: str(a.keyword) };
        const hasQuery = q.page !== undefined || q.limit !== undefined || q.keyword !== undefined;
        return hasQuery ? ctx.console.listMembers(str(a.workspace_id), q) : ctx.console.listMembers(str(a.workspace_id));
      }
      if (ctx.openapi) return ctx.openapi.listMembers(req(a, "workspace_id"));
      throw new ToolError("AUTH_REQUIRED", "workspace.members needs console cookies or an OpenAPI token");
    },
  },
  {
    name: "workspace.pending_invitations",
    summary: "List pending workspace member invitations with roles and expiry timestamps (Dify 1.21+).",
    needs: "console",
    schema: { type: "object", properties: { workspace_id: S("workspace uuid (defaults to configured workspace)") } },
    run: async (a, ctx) => {
      const ws = str(a.workspace_id) ?? ctx.cfg.workspaceId;
      if (!ws) throw new ToolError("USAGE_ERROR", "workspace_id is required (or configure a default workspace)");
      return (needClient(ctx, "console") as ConsoleClient).listPendingInvitations(ws);
    },
  },
  {
    name: "workspace.revoke_invitation",
    summary: "Revoke a pending workspace invitation by email (Dify 1.21+). confirm=true required.",
    needs: "console",
    confirm: true,
    schema: {
      type: "object",
      properties: {
        workspace_id: S("workspace uuid (defaults to configured workspace)"),
        email: S("invited email address to revoke"),
        confirm: CONFIRM,
      },
      required: ["email", "confirm"],
    },
    run: async (a, ctx) => {
      const ws = str(a.workspace_id) ?? ctx.cfg.workspaceId;
      if (!ws) throw new ToolError("USAGE_ERROR", "workspace_id is required (or configure a default workspace)");
      return (needClient(ctx, "console") as ConsoleClient).revokePendingInvitation(ws, req(a, "email"));
    },
  },
  {
    name: "workspace.invite_members",
    summary: "Invite members by email. Body: {emails: string[], role, language?}. confirm=true required.",
    needs: "console",
    confirm: true,
    schema: {
      type: "object",
      properties: {
        emails: { type: "array", items: { type: "string" }, description: "email addresses to invite" },
        role: S("role: owner | admin | editor | normal | dataset_operator"),
        language: S("invite email language, e.g. en-US"),
        confirm: CONFIRM,
      },
      required: ["emails", "role", "confirm"],
    },
    run: async (a, ctx) => {
      const emails = a.emails;
      if (!Array.isArray(emails) || !emails.every((e) => typeof e === "string" && e)) {
        throw new ToolError("USAGE_ERROR", "emails must be a non-empty string array");
      }
      const body: Record<string, unknown> = { emails, role: req(a, "role") };
      if (str(a.language)) body.language = str(a.language);
      return (needClient(ctx, "console") as ConsoleClient).inviteMembers(body);
    },
  },
  {
    name: "workspace.update_member_role",
    summary: "Update a workspace member's role. confirm=true required.",
    needs: "console",
    confirm: true,
    schema: {
      type: "object",
      properties: { member_id: S("member uuid"), role: S("new role"), confirm: CONFIRM },
      required: ["member_id", "role", "confirm"],
    },
    run: async (a, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).updateMemberRole(req(a, "member_id"), req(a, "role")),
  },
  {
    name: "workspace.remove_member",
    summary: "Remove a workspace member. confirm=true required.",
    needs: "console",
    confirm: true,
    schema: {
      type: "object",
      properties: { member_id: S("member uuid"), confirm: CONFIRM },
      required: ["member_id", "confirm"],
    },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).removeMember(req(a, "member_id")),
  },
  {
    name: "file.upload",
    summary: "Upload a file. Console uses POST /files/upload (app_id optional). OpenAPI requires app_id. Pass {name, content_b64, mime?} for multipart.",
    schema: { type: "object", properties: { app_id: S("app uuid (required for OpenAPI)"), file: O("file metadata or {name, content_b64, mime?}") }, required: ["file"] },
    run: async (a, ctx) => {
      if (ctx.console) return ctx.console.uploadFile(obj(a, "file"));
      if (ctx.openapi) {
        if (!str(a.app_id)) throw new ToolError("USAGE_ERROR", "app_id is required for OpenAPI file.upload");
        return ctx.openapi.uploadFile(str(a.app_id)!, obj(a, "file"));
      }
      throw new ToolError("AUTH_REQUIRED", "file.upload needs console cookies or an OpenAPI token");
    },
  },
  {
    name: "workflow.hitl_preview",
    summary: "Preview a human-input form node before submission.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), node_id: S("human-input node id"), inputs: O("preview inputs") }, required: ["app_id", "node_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).hitlPreview(req(a, "app_id"), req(a, "node_id"), a.inputs && typeof a.inputs === "object" ? a.inputs as Record<string, unknown> : {}),
  },
  {
    name: "workflow.hitl_submit",
    summary: "Submit a human-input form node.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), node_id: S("human-input node id"), form_data: O("form values") }, required: ["app_id", "node_id", "form_data"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).hitlSubmit(req(a, "app_id"), req(a, "node_id"), obj(a, "form_data")),
  },
  // ============ P2: runs, stats ============
  {
    name: "runs.list",
    summary: "List workflow runs. Prefers Console; falls back to OpenAPI on Dify 1.21+.",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        app_id: S("app uuid"),
        page: { type: "number" },
        last_id: S("cursor run id (OpenAPI)"),
        limit: { type: "number" },
        status: S("filter by status"),
        triggered_from: S("debugging | app-run (OpenAPI)"),
      },
      required: ["app_id"],
    },
    run: async (a, ctx) => {
      const id = req(a, "app_id");
      return consoleFirst(
        ctx,
        (c) => c.listRuns(id, { page: num(a.page), limit: num(a.limit), status: str(a.status) }),
        (o) => o.listRuns(id, { last_id: str(a.last_id), limit: num(a.limit), status: str(a.status), triggered_from: str(a.triggered_from) }),
        "runs.list needs console cookies or an OpenAPI token (Dify 1.21+)",
      );
    },
  },
  {
    name: "runs.get",
    summary: "Get one workflow run. Prefers Console; falls back to OpenAPI on Dify 1.21+.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), run_id: S("run id") }, required: ["app_id", "run_id"] },
    run: async (a, ctx) => {
      const appId = req(a, "app_id");
      const runId = req(a, "run_id");
      return consoleFirst(
        ctx,
        (c) => c.getRun(appId, runId),
        (o) => o.getRun(appId, runId),
        "runs.get needs console cookies or an OpenAPI token (Dify 1.21+)",
      );
    },
  },
  {
    name: "runs.node_executions",
    summary: "Get node executions for a run. Prefers Console; falls back to OpenAPI on Dify 1.21+.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), run_id: S("run id") }, required: ["app_id", "run_id"] },
    run: async (a, ctx) => {
      const appId = req(a, "app_id");
      const runId = req(a, "run_id");
      return consoleFirst(
        ctx,
        (c) => c.runNodeExecutions(appId, runId),
        (o) => o.runNodeExecutions(appId, runId),
        "runs.node_executions needs console cookies or an OpenAPI token (Dify 1.21+)",
      );
    },
  },
  {
    name: "runs.export",
    summary: "Export a run's full trace.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), run_id: S("run id") }, required: ["app_id", "run_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).exportRun(req(a, "app_id"), req(a, "run_id")),
  },
  {
    name: "runs.node_children",
    summary: "List nested child executions for a workflow tool node (Dify 1.18+).",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), run_id: S("run id"), node_execution_id: S("node execution id") }, required: ["app_id", "run_id", "node_execution_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).runNodeChildren(req(a, "app_id"), req(a, "run_id"), req(a, "node_execution_id")),
  },
  {
    name: "stats.daily_conversations",
    summary: "Daily conversation count stats.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), start: S("ISO start"), end: S("ISO end") }, required: ["app_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).stats(req(a, "app_id"), "daily-conversations", { start: str(a.start), end: str(a.end) }),
  },
  {
    name: "stats.daily_terminals",
    summary: "Daily terminal count stats.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), start: S("ISO start"), end: S("ISO end") }, required: ["app_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).stats(req(a, "app_id"), "daily-terminals", { start: str(a.start), end: str(a.end) }),
  },
  {
    name: "stats.token_costs",
    summary: "Token cost stats.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), start: S("ISO start"), end: S("ISO end") }, required: ["app_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).stats(req(a, "app_id"), "token-costs", { start: str(a.start), end: str(a.end) }),
  },
  {
    name: "stats.average_app_interactions",
    summary: "Average app interaction stats.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), start: S("ISO start"), end: S("ISO end") }, required: ["app_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).stats(req(a, "app_id"), "average-app-interactions", { start: str(a.start), end: str(a.end) }),
  },
  {
    name: "stats.online_users",
    summary: "List online users across workflows.",
    needs: "console",
    schema: { type: "object", properties: { page: { type: "number" }, limit: { type: "number" } } },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).onlineUsers({ page: num(a.page), limit: num(a.limit) }),
  },
  // ============ P2: comments, annotations, audio ============
  {
    name: "comment.list",
    summary: "List workflow comments.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid") }, required: ["app_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).listComments(req(a, "app_id")),
  },
  {
    name: "comment.add",
    summary: "Add a workflow comment.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), comment: O("comment body") }, required: ["app_id", "comment"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).addComment(req(a, "app_id"), obj(a, "comment")),
  },
  {
    name: "comment.resolve",
    summary: "Resolve a workflow comment.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), comment_id: S("comment id") }, required: ["app_id", "comment_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).resolveComment(req(a, "app_id"), req(a, "comment_id")),
  },
  {
    name: "annotation.list",
    summary: "List annotation replies.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid") }, required: ["app_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).listAnnotations(req(a, "app_id")),
  },
  {
    name: "annotation.add",
    summary: "Add an annotation reply.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), annotation: O("annotation body") }, required: ["app_id", "annotation"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).addAnnotation(req(a, "app_id"), obj(a, "annotation")),
  },
  {
    name: "annotation.delete",
    summary: "Delete an annotation. Destructive; requires confirm=true.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { app_id: S("app uuid"), annotation_id: S("annotation id"), confirm: CONFIRM }, required: ["app_id", "annotation_id", "confirm"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).deleteAnnotation(req(a, "app_id"), req(a, "annotation_id")),
  },
  {
    name: "audio.transcribe",
    summary: "Transcribe audio to text (speech-to-text).",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), file: O("audio file reference") }, required: ["app_id", "file"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).audioToText(req(a, "app_id"), obj(a, "file")),
  },
  {
    name: "audio.synthesize",
    summary: "Synthesize audio from text (text-to-speech).",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), body: O("tts body: text, voice, ...") }, required: ["app_id", "body"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).textToAudio(req(a, "app_id"), obj(a, "body")),
  },
  {
    name: "audio.voices",
    summary: "List available TTS voices.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), language: S("language code, e.g. en-US or zh-Hans") }, required: ["app_id", "language"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).listVoices(req(a, "app_id"), req(a, "language")),
  },
  // ============ P2: rag, knowledge, explore, archive (read-only / run) ============
  {
    name: "rag.list_datasets",
    summary: "List RAG pipeline datasets.",
    needs: "console",
    schema: { type: "object", properties: {} },
    run: async (_a, ctx) => (needClient(ctx, "console") as ConsoleClient).listRagDatasets(),
  },
  {
    name: "rag.list_templates",
    summary: "List RAG pipeline templates.",
    needs: "console",
    schema: { type: "object", properties: {} },
    run: async (_a, ctx) => (needClient(ctx, "console") as ConsoleClient).listRagTemplates(),
  },
  // --- classic knowledge base (datasets / documents / segments) ---
  {
    name: "knowledge.list_datasets",
    summary: "List classic knowledge-base datasets (same console /datasets list as rag.list_datasets).",
    needs: "console",
    schema: {
      type: "object",
      properties: { page: { type: "number" }, limit: { type: "number" }, keyword: S("search keyword") },
    },
    run: async (a, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).listRagDatasets({
        page: num(a.page),
        limit: num(a.limit),
        keyword: str(a.keyword),
      }),
  },
  {
    name: "knowledge.create_dataset",
    summary: "Create a classic knowledge dataset. Pass name plus optional description/indexing_technique/permission/provider.",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        name: S("dataset name"),
        description: S("optional description"),
        indexing_technique: S("high_quality | economy"),
        permission: S("only_me | all_team_members | partial_members"),
        provider: S("vendor | external"),
        body: O("full create body (overrides individual fields when set)"),
      },
      required: ["name"],
    },
    run: async (a, ctx) => {
      const body: Record<string, unknown> =
        a.body && typeof a.body === "object" && !Array.isArray(a.body)
          ? { ...(a.body as Record<string, unknown>) }
          : { name: req(a, "name") };
      if (!body.name) body.name = req(a, "name");
      for (const key of ["description", "indexing_technique", "permission", "provider"] as const) {
        if (str(a[key]) && body[key] === undefined) body[key] = str(a[key]);
      }
      return (needClient(ctx, "console") as ConsoleClient).createDataset(body);
    },
  },
  {
    name: "knowledge.get_dataset",
    summary: "Get one knowledge dataset by id.",
    needs: "console",
    schema: { type: "object", properties: { dataset_id: S("dataset uuid") }, required: ["dataset_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).getDataset(req(a, "dataset_id")),
  },
  {
    name: "knowledge.update_dataset",
    summary: "Patch a knowledge dataset (name, description, retrieval_model, ...).",
    needs: "console",
    schema: {
      type: "object",
      properties: { dataset_id: S("dataset uuid"), body: O("PATCH body") },
      required: ["dataset_id", "body"],
    },
    run: async (a, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).updateDataset(req(a, "dataset_id"), obj(a, "body")),
  },
  {
    name: "knowledge.delete_dataset",
    summary: "Delete a knowledge dataset. confirm=true required.",
    needs: "console",
    confirm: true,
    schema: {
      type: "object",
      properties: { dataset_id: S("dataset uuid"), confirm: CONFIRM },
      required: ["dataset_id", "confirm"],
    },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).deleteDataset(req(a, "dataset_id")),
  },
  {
    name: "knowledge.list_documents",
    summary: "List documents in a knowledge dataset.",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        dataset_id: S("dataset uuid"),
        page: { type: "number" },
        limit: { type: "number" },
        keyword: S("search keyword"),
        status: S("indexing status filter"),
      },
      required: ["dataset_id"],
    },
    run: async (a, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).listDocuments(req(a, "dataset_id"), {
        page: num(a.page),
        limit: num(a.limit),
        keyword: str(a.keyword),
        status: str(a.status),
      }),
  },
  {
    name: "knowledge.get_document",
    summary: "Get one document in a knowledge dataset.",
    needs: "console",
    schema: {
      type: "object",
      properties: { dataset_id: S("dataset uuid"), document_id: S("document uuid") },
      required: ["dataset_id", "document_id"],
    },
    run: async (a, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).getDocument(req(a, "dataset_id"), req(a, "document_id")),
  },
  {
    name: "knowledge.create_document",
    summary:
      "Create documents in a dataset. Pass KnowledgeConfig via body, or shortcut file_ids (from file.upload) + indexing_technique.",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        dataset_id: S("dataset uuid"),
        body: O("full KnowledgeConfig body"),
        file_ids: { type: "array", items: { type: "string" }, description: "upload_file ids from file.upload" },
        indexing_technique: S("high_quality | economy (with file_ids shortcut)"),
        name: S("optional document name (file_ids shortcut)"),
      },
      required: ["dataset_id"],
    },
    run: async (a, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).createDocument(
        req(a, "dataset_id"),
        buildKnowledgeDocumentBody(a),
      ),
  },
  {
    name: "knowledge.delete_document",
    summary: "Delete a document from a dataset. confirm=true required.",
    needs: "console",
    confirm: true,
    schema: {
      type: "object",
      properties: { dataset_id: S("dataset uuid"), document_id: S("document uuid"), confirm: CONFIRM },
      required: ["dataset_id", "document_id", "confirm"],
    },
    run: async (a, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).deleteDocument(req(a, "dataset_id"), req(a, "document_id")),
  },
  {
    name: "knowledge.rename_document",
    summary: "Rename a document in a dataset.",
    needs: "console",
    schema: {
      type: "object",
      properties: { dataset_id: S("dataset uuid"), document_id: S("document uuid"), name: S("new name") },
      required: ["dataset_id", "document_id", "name"],
    },
    run: async (a, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).renameDocument(
        req(a, "dataset_id"),
        req(a, "document_id"),
        req(a, "name"),
      ),
  },
  {
    name: "knowledge.indexing_status",
    summary: "Get indexing status for a dataset (or one document when document_id is set).",
    needs: "console",
    schema: {
      type: "object",
      properties: { dataset_id: S("dataset uuid"), document_id: S("optional document uuid") },
      required: ["dataset_id"],
    },
    run: async (a, ctx) => {
      const c = needClient(ctx, "console") as ConsoleClient;
      const docId = str(a.document_id);
      return docId
        ? c.documentIndexingStatus(req(a, "dataset_id"), docId)
        : c.datasetIndexingStatus(req(a, "dataset_id"));
    },
  },
  {
    name: "knowledge.hit_testing",
    summary: "Run retrieval hit-testing against a dataset. Body needs at least {query}.",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        dataset_id: S("dataset uuid"),
        query: S("query text (shortcut when body omitted)"),
        body: O("full HitTestingPayload"),
      },
      required: ["dataset_id"],
    },
    run: async (a, ctx) => {
      const body =
        a.body && typeof a.body === "object" && !Array.isArray(a.body)
          ? (a.body as Record<string, unknown>)
          : { query: req(a, "query") };
      if (!nonEmptyStr(body.query) && str(a.query)) body.query = str(a.query);
      if (!nonEmptyStr(body.query)) throw new ToolError("USAGE_ERROR", "query or body.query is required");
      return (needClient(ctx, "console") as ConsoleClient).hitTesting(req(a, "dataset_id"), body);
    },
  },
  {
    name: "knowledge.list_segments",
    summary: "List segments of a document.",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        dataset_id: S("dataset uuid"),
        document_id: S("document uuid"),
        page: { type: "number" },
        limit: { type: "number" },
        keyword: S("search keyword"),
        enabled: S("true | false"),
      },
      required: ["dataset_id", "document_id"],
    },
    run: async (a, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).listSegments(req(a, "dataset_id"), req(a, "document_id"), {
        page: num(a.page),
        limit: num(a.limit),
        keyword: str(a.keyword),
        enabled: str(a.enabled),
      }),
  },
  {
    name: "knowledge.add_segment",
    summary: "Add a segment to a document. Body: {content, keywords?, answer?} or content shortcut.",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        dataset_id: S("dataset uuid"),
        document_id: S("document uuid"),
        content: S("segment text (shortcut)"),
        keywords: { type: "array", items: { type: "string" } },
        answer: S("optional Q&A answer"),
        body: O("full segment create body"),
      },
      required: ["dataset_id", "document_id"],
    },
    run: async (a, ctx) => {
      let body: Record<string, unknown>;
      if (a.body && typeof a.body === "object" && !Array.isArray(a.body)) {
        body = { ...(a.body as Record<string, unknown>) };
      } else {
        body = { content: req(a, "content") };
      }
      if (!nonEmptyStr(body.content) && str(a.content)) body.content = str(a.content);
      if (!nonEmptyStr(body.content)) throw new ToolError("USAGE_ERROR", "content or body.content is required");
      if (Array.isArray(a.keywords) && body.keywords === undefined) body.keywords = a.keywords;
      if (str(a.answer) && body.answer === undefined) body.answer = str(a.answer);
      return (needClient(ctx, "console") as ConsoleClient).addSegment(
        req(a, "dataset_id"),
        req(a, "document_id"),
        body,
      );
    },
  },
  {
    name: "knowledge.update_segment",
    summary: "Update a segment (content, keywords, enabled, ...).",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        dataset_id: S("dataset uuid"),
        document_id: S("document uuid"),
        segment_id: S("segment uuid"),
        body: O("PATCH body"),
      },
      required: ["dataset_id", "document_id", "segment_id", "body"],
    },
    run: async (a, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).updateSegment(
        req(a, "dataset_id"),
        req(a, "document_id"),
        req(a, "segment_id"),
        obj(a, "body"),
      ),
  },
  {
    name: "knowledge.delete_segments",
    summary: "Delete one or more segments. confirm=true required.",
    needs: "console",
    confirm: true,
    schema: {
      type: "object",
      properties: {
        dataset_id: S("dataset uuid"),
        document_id: S("document uuid"),
        segment_ids: { type: "array", items: { type: "string" }, description: "segment uuids to delete" },
        confirm: CONFIRM,
      },
      required: ["dataset_id", "document_id", "segment_ids", "confirm"],
    },
    run: async (a, ctx) => {
      const ids = a.segment_ids;
      if (!Array.isArray(ids) || !ids.length || !ids.every((id) => typeof id === "string" && id)) {
        throw new ToolError("USAGE_ERROR", "segment_ids must be a non-empty string array");
      }
      return (needClient(ctx, "console") as ConsoleClient).deleteSegments(
        req(a, "dataset_id"),
        req(a, "document_id"),
        ids as string[],
      );
    },
  },
  {
    name: "explore.run",
    summary: "Run an installed (explore) app.",
    needs: "console",
    schema: { type: "object", properties: { installed_app_id: S("installed app id"), inputs: O("run inputs") }, required: ["installed_app_id", "inputs"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).runInstalledApp(req(a, "installed_app_id"), obj(a, "inputs")),
  },
  {
    name: "explore.stop",
    summary: "Stop a running installed app task.",
    needs: "console",
    schema: { type: "object", properties: { installed_app_id: S("installed app id"), task_id: S("task id") }, required: ["installed_app_id", "task_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).stopInstalledApp(req(a, "installed_app_id"), req(a, "task_id")),
  },
  {
    name: "archive.list",
    summary: "List workflow run archives.",
    needs: "console",
    schema: { type: "object", properties: { page: { type: "number" }, limit: { type: "number" } } },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).listRunArchives({ page: num(a.page), limit: num(a.limit) }),
  },
  {
    name: "archive.download",
    summary: "Request a run archive download.",
    needs: "console",
    schema: { type: "object", properties: { body: O("download request body") }, required: ["body"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).downloadRunArchive(obj(a, "body")),
  },

  // ============ P3: annotation completion ============
  {
    name: "annotation.reply_action",
    summary: "Enable/disable annotation reply (enable triggers server-side indexing). confirm=true required.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { app_id: S("app uuid"), action: { type: "string", enum: ["enable", "disable"] }, confirm: CONFIRM }, required: ["app_id", "action", "confirm"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).annotationReplyAction(req(a, "app_id"), req(a, "action")),
  },
  {
    name: "annotation.reply_status",
    summary: "Poll an annotation-reply enable/disable indexing job.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), action: S("enable|disable"), job_id: S("job id") }, required: ["app_id", "action", "job_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).annotationReplyStatus(req(a, "app_id"), req(a, "action"), req(a, "job_id")),
  },
  {
    name: "annotation.get_settings",
    summary: "Get annotation reply settings (score threshold, embedding provider/model).",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid") }, required: ["app_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).getAnnotationSetting(req(a, "app_id")),
  },
  {
    name: "annotation.update_settings",
    summary: "Update annotation reply settings; re-indexes. confirm=true required.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { app_id: S("app uuid"), setting_id: S("annotation setting id"), settings: O("settings body"), confirm: CONFIRM }, required: ["app_id", "setting_id", "confirm"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).updateAnnotationSetting(req(a, "app_id"), req(a, "setting_id"), obj(a, "settings")),
  },
  {
    name: "annotation.export",
    summary: "Export annotations (CSV).",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid") }, required: ["app_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).exportAnnotations(req(a, "app_id")),
  },
  {
    name: "annotation.batch_import",
    summary: "Batch-import annotations from CSV (multipart file payload). confirm=true required.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { app_id: S("app uuid"), file: O("CSV file payload {name, content_b64}"), confirm: CONFIRM }, required: ["app_id", "file", "confirm"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).batchImportAnnotations(req(a, "app_id"), obj(a, "file")),
  },
  {
    name: "annotation.import_status",
    summary: "Poll a batch-import job.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), job_id: S("job id") }, required: ["app_id", "job_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).annotationImportStatus(req(a, "app_id"), req(a, "job_id")),
  },
  {
    name: "annotation.hit_histories",
    summary: "List hit histories for one annotation.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), annotation_id: S("annotation id") }, required: ["app_id", "annotation_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).annotationHitHistories(req(a, "app_id"), req(a, "annotation_id")),
  },
  // ============ P3: RAG pipeline full lifecycle ============
  {
    name: "rag.create_dataset",
    summary: "Create a RAG pipeline dataset from DSL yaml_content.",
    needs: "console",
    schema: { type: "object", properties: { body: O("payload: {yaml_content, ...}") }, required: ["body"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).createRagDataset(obj(a, "body")),
  },
  {
    name: "rag.create_empty_dataset",
    summary: "Create an empty RAG pipeline dataset.",
    needs: "console",
    schema: { type: "object", properties: { body: O("payload: {name, description?, ...}") }, required: ["body"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).createEmptyRagDataset(obj(a, "body")),
  },
  {
    name: "rag.get_template",
    summary: "Get one RAG pipeline template.",
    needs: "console",
    schema: { type: "object", properties: { template_id: S("template id") }, required: ["template_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).getRagTemplate(req(a, "template_id")),
  },
  {
    name: "rag.get_draft",
    summary: "Get a RAG pipeline's draft workflow graph, features, hash.",
    needs: "console",
    schema: { type: "object", properties: { pipeline_id: S("pipeline id") }, required: ["pipeline_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).getRagDraft(req(a, "pipeline_id")),
  },
  {
    name: "rag.sync_draft",
    summary: "Validate and save a RAG pipeline's draft graph. Pass graph or graph_json.",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        pipeline_id: S("pipeline id"), graph: O("{nodes, edges}"), graph_json: S("graph as a JSON string"),
        features: O("features"), hash: S("current draft hash"), dry_run: B("validate + return diff without saving"), confirm: CONFIRM,
      },
      required: ["pipeline_id"],
    },
    run: async (a, ctx) => {
      const client = needClient(ctx, "console") as ConsoleClient;
      const graph = parseGraphArg(a);
      const issues = validateGraph(graph);
      const errors = issues.filter((i) => i.level === "error");
      if (errors.length > 0) return err("VALIDATION_FAILED", `${errors.length} error-level issue(s)`, { details: issues });
      const dryRun = a.dry_run === true;
      const policy = assertGraphPolicies(graph, a, dryRun);
      if (policy) return policy;
      const current = await client.getRagDraft(req(a, "pipeline_id"));
      if (dryRun) return dryRunBaseline(current, graph, issues);
      const fields = current.ok ? draftFields(current.data) : {};
      const body: Record<string, unknown> = {
        graph,
        features: a.features ?? fields.features ?? {},
      };
      const hash = str(a.hash) ?? fields.hash;
      if (hash !== undefined) body.hash = hash;
      return client.syncRagDraft(req(a, "pipeline_id"), body);
    },
  },
  {
    name: "rag.node_defaults",
    summary: "Get default node config schema for a RAG pipeline (or all types).",
    needs: "console",
    schema: { type: "object", properties: { pipeline_id: S("pipeline id"), block_type: S("node type") }, required: ["pipeline_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).ragNodeDefaults(req(a, "pipeline_id"), str(a.block_type)),
  },
  {
    name: "rag.run_draft",
    summary: "Run a RAG pipeline's draft workflow.",
    needs: "console",
    schema: { type: "object", properties: { pipeline_id: S("pipeline id"), inputs: O("run inputs") }, required: ["pipeline_id", "inputs"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).runRagDraft(req(a, "pipeline_id"), obj(a, "inputs")),
  },
  {
    name: "rag.run_published",
    summary: "Run a RAG pipeline's published workflow.",
    needs: "console",
    schema: { type: "object", properties: { pipeline_id: S("pipeline id"), inputs: O("run inputs") }, required: ["pipeline_id", "inputs"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).runRagPublished(req(a, "pipeline_id"), obj(a, "inputs")),
  },
  {
    name: "rag.run_node",
    summary: "Run a single draft node in a RAG pipeline for debugging.",
    needs: "console",
    schema: { type: "object", properties: { pipeline_id: S("pipeline id"), node_id: S("node id"), inputs: O("input variables") }, required: ["pipeline_id", "node_id", "inputs"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).runRagNode(req(a, "pipeline_id"), req(a, "node_id"), obj(a, "inputs")),
  },
  {
    name: "rag.stop",
    summary: "Stop a running RAG pipeline task.",
    needs: "console",
    schema: { type: "object", properties: { pipeline_id: S("pipeline id"), task_id: S("task id") }, required: ["pipeline_id", "task_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).stopRagTask(req(a, "pipeline_id"), req(a, "task_id")),
  },
  {
    name: "rag.publish",
    summary: "Publish a RAG pipeline's draft. confirm=true required.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { pipeline_id: S("pipeline id"), body: O("publish body (marked_name, etc.)"), confirm: CONFIRM }, required: ["pipeline_id", "confirm"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).publishRag(req(a, "pipeline_id"), a.body && typeof a.body === "object" ? a.body as Record<string, unknown> : {}),
  },
  {
    name: "rag.list_versions",
    summary: "List published RAG pipeline workflow versions.",
    needs: "console",
    schema: { type: "object", properties: { pipeline_id: S("pipeline id") }, required: ["pipeline_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).listRagVersions(req(a, "pipeline_id")),
  },
  {
    name: "rag.get_version",
    summary: "Get one published RAG pipeline workflow version.",
    needs: "console",
    schema: { type: "object", properties: { pipeline_id: S("pipeline id"), workflow_id: S("workflow version id") }, required: ["pipeline_id", "workflow_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).getRagVersion(req(a, "pipeline_id"), req(a, "workflow_id")),
  },
  {
    name: "rag.update_version",
    summary: "Update (PATCH) a published RAG pipeline workflow version's metadata.",
    needs: "console",
    schema: { type: "object", properties: { pipeline_id: S("pipeline id"), workflow_id: S("workflow version id"), body: O("update body") }, required: ["pipeline_id", "workflow_id", "body"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).updateRagVersion(req(a, "pipeline_id"), req(a, "workflow_id"), obj(a, "body")),
  },
  {
    name: "rag.restore",
    summary: "Restore a published RAG pipeline version as draft. confirm=true required.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { pipeline_id: S("pipeline id"), workflow_id: S("workflow version id"), confirm: CONFIRM }, required: ["pipeline_id", "workflow_id", "confirm"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).restoreRagVersion(req(a, "pipeline_id"), req(a, "workflow_id")),
  },
  {
    name: "rag.delete_version",
    summary: "Delete a published RAG pipeline version. confirm=true required.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { pipeline_id: S("pipeline id"), workflow_id: S("workflow version id"), confirm: CONFIRM }, required: ["pipeline_id", "workflow_id", "confirm"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).deleteRagVersion(req(a, "pipeline_id"), req(a, "workflow_id")),
  },
  // ============ P3: customized snippets (lifecycle + workflow) ============
  {
    name: "snippet.list",
    summary: "List customized snippets in the workspace.",
    needs: "console",
    schema: { type: "object", properties: { page: { type: "number" }, limit: { type: "number" }, keyword: S("search keyword") } },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).listSnippets({ page: num(a.page), limit: num(a.limit), keyword: str(a.keyword) }),
  },
  {
    name: "snippet.create",
    summary: "Create a customized snippet (type: node|workflow).",
    needs: "console",
    schema: { type: "object", properties: { body: O("payload: {type, name, description?, icon_info?, input_fields?}") }, required: ["body"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).createSnippet(obj(a, "body")),
  },
  {
    name: "snippet.get",
    summary: "Describe one customized snippet.",
    needs: "console",
    schema: { type: "object", properties: { snippet_id: S("snippet id") }, required: ["snippet_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).getSnippet(req(a, "snippet_id")),
  },
  {
    name: "snippet.update",
    summary: "Update a customized snippet (PATCH).",
    needs: "console",
    schema: { type: "object", properties: { snippet_id: S("snippet id"), body: O("update body") }, required: ["snippet_id", "body"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).updateSnippet(req(a, "snippet_id"), obj(a, "body")),
  },
  {
    name: "snippet.delete",
    summary: "Delete a customized snippet. confirm=true required.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { snippet_id: S("snippet id"), confirm: CONFIRM }, required: ["snippet_id", "confirm"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).deleteSnippet(req(a, "snippet_id")),
  },
  {
    name: "snippet.export",
    summary: "Export a customized snippet as DSL.",
    needs: "console",
    schema: { type: "object", properties: { snippet_id: S("snippet id") }, required: ["snippet_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).exportSnippet(req(a, "snippet_id")),
  },
  {
    name: "snippet.import",
    summary: "Import a customized snippet from DSL (2-step confirm flow). confirm=true required.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { yaml: S("DSL YAML content"), yaml_url: S("...or YAML URL"), name: S("override name"), confirm: CONFIRM }, required: ["confirm"] },
    run: async (a, ctx) => {
      const body: Record<string, unknown> = {};
      if (str(a.yaml)) { body.mode = "yaml-content"; body.yaml_content = str(a.yaml); }
      else if (str(a.yaml_url)) { body.mode = "yaml-url"; body.yaml_url = str(a.yaml_url); }
      else throw new ToolError("USAGE_ERROR", "pass yaml (content) or yaml_url");
      assertPublicYamlUrl(str(a.yaml_url));
      const c = needClient(ctx, "console") as ConsoleClient;
      if (str(a.name)) body.name = str(a.name);
      const imp = await c.importSnippet(body);
      if (!imp.ok) return imp;
      const data = (imp.data ?? {}) as Record<string, unknown>;
      const importId = str(data.import_id) ?? str(data.id);
      const pending = data.status === "pending" || data.result === "pending" || (importId && data.result === undefined);
      if (importId && pending) {
        const conf = await c.confirmSnippetImport(importId);
        return conf.ok ? ok({ imported: true, confirmed: true, ...((conf.data as Record<string, unknown>) ?? {}) }) : conf;
      }
      return ok({ imported: true, confirmed: false, ...data });
    },
  },
  {
    name: "snippet.import_confirm",
    summary: "Confirm a snippet import explicitly by import_id. Requires confirm=true.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { import_id: S("import id"), confirm: CONFIRM }, required: ["import_id", "confirm"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).confirmSnippetImport(req(a, "import_id")),
  },
  {
    name: "snippet.check_deps",
    summary: "Check plugin dependencies for a snippet.",
    needs: "console",
    schema: { type: "object", properties: { snippet_id: S("snippet id") }, required: ["snippet_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).checkSnippetDeps(req(a, "snippet_id")),
  },
  {
    name: "snippet.get_draft",
    summary: "Get a snippet's draft workflow graph, features, hash.",
    needs: "console",
    schema: { type: "object", properties: { snippet_id: S("snippet id") }, required: ["snippet_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).getSnippetDraft(req(a, "snippet_id")),
  },
  {
    name: "snippet.sync_draft",
    summary: "Validate and save a snippet's draft graph. Pass graph or graph_json.",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        snippet_id: S("snippet id"), graph: O("{nodes, edges}"), graph_json: S("graph as a JSON string"),
        features: O("features"), hash: S("current draft hash"), dry_run: B("validate + return diff without saving"), confirm: CONFIRM,
      },
      required: ["snippet_id"],
    },
    run: async (a, ctx) => {
      const client = needClient(ctx, "console") as ConsoleClient;
      const graph = parseGraphArg(a);
      const issues = validateGraph(graph);
      const errors = issues.filter((i) => i.level === "error");
      if (errors.length > 0) return err("VALIDATION_FAILED", `${errors.length} error-level issue(s)`, { details: issues });
      const dryRun = a.dry_run === true;
      const policy = assertGraphPolicies(graph, a, dryRun);
      if (policy) return policy;
      const current = await client.getSnippetDraft(req(a, "snippet_id"));
      if (dryRun) return dryRunBaseline(current, graph, issues);
      const fields = current.ok ? draftFields(current.data) : {};
      const body: Record<string, unknown> = {
        graph,
        features: a.features ?? fields.features ?? {},
      };
      const hash = str(a.hash) ?? fields.hash;
      if (hash !== undefined) body.hash = hash;
      return client.syncSnippetDraft(req(a, "snippet_id"), body);
    },
  },
  {
    name: "snippet.node_defaults",
    summary: "Get default node config schema for a snippet workflow.",
    needs: "console",
    schema: { type: "object", properties: { snippet_id: S("snippet id") }, required: ["snippet_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).snippetNodeDefaults(req(a, "snippet_id")),
  },
  {
    name: "snippet.publish",
    summary: "Publish a snippet's draft workflow. confirm=true required.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { snippet_id: S("snippet id"), body: O("publish body"), confirm: CONFIRM }, required: ["snippet_id", "confirm"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).publishSnippet(req(a, "snippet_id"), a.body && typeof a.body === "object" ? a.body as Record<string, unknown> : {}),
  },
  {
    name: "snippet.list_versions",
    summary: "List published snippet workflow versions.",
    needs: "console",
    schema: { type: "object", properties: { snippet_id: S("snippet id") }, required: ["snippet_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).listSnippetVersions(req(a, "snippet_id")),
  },
  {
    name: "snippet.restore",
    summary: "Restore a published snippet version as draft. confirm=true required.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { snippet_id: S("snippet id"), workflow_id: S("workflow version id"), confirm: CONFIRM }, required: ["snippet_id", "workflow_id", "confirm"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).restoreSnippetVersion(req(a, "snippet_id"), req(a, "workflow_id")),
  },
  {
    name: "snippet.update_version",
    summary: "Update (PATCH) a published snippet workflow version's metadata.",
    needs: "console",
    schema: { type: "object", properties: { snippet_id: S("snippet id"), workflow_id: S("workflow version id"), body: O("update body") }, required: ["snippet_id", "workflow_id", "body"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).updateSnippetVersion(req(a, "snippet_id"), req(a, "workflow_id"), obj(a, "body")),
  },
  {
    name: "snippet.run_draft",
    summary: "Run a snippet's draft workflow with inputs.",
    needs: "console",
    schema: { type: "object", properties: { snippet_id: S("snippet id"), inputs: O("run inputs") }, required: ["snippet_id", "inputs"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).runSnippetDraft(req(a, "snippet_id"), obj(a, "inputs")),
  },
  {
    name: "snippet.run_node",
    summary: "Run a single draft node in a snippet workflow for debugging.",
    needs: "console",
    schema: { type: "object", properties: { snippet_id: S("snippet id"), node_id: S("node id"), inputs: O("input variables") }, required: ["snippet_id", "node_id", "inputs"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).runSnippetNode(req(a, "snippet_id"), req(a, "node_id"), obj(a, "inputs")),
  },
  {
    name: "snippet.stop",
    summary: "Stop a running snippet workflow task.",
    needs: "console",
    schema: { type: "object", properties: { snippet_id: S("snippet id"), task_id: S("task id") }, required: ["snippet_id", "task_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).stopSnippetTask(req(a, "snippet_id"), req(a, "task_id")),
  },
  {
    name: "snippet.list_runs",
    summary: "List snippet workflow runs.",
    needs: "console",
    schema: { type: "object", properties: { snippet_id: S("snippet id"), page: { type: "number" }, limit: { type: "number" } }, required: ["snippet_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).listSnippetRuns(req(a, "snippet_id"), { page: num(a.page), limit: num(a.limit) }),
  },
  {
    name: "snippet.get_run",
    summary: "Get one snippet workflow run.",
    needs: "console",
    schema: { type: "object", properties: { snippet_id: S("snippet id"), run_id: S("run id") }, required: ["snippet_id", "run_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).getSnippetRun(req(a, "snippet_id"), req(a, "run_id")),
  },
  {
    name: "snippet.run_node_executions",
    summary: "Get node executions for a snippet workflow run.",
    needs: "console",
    schema: { type: "object", properties: { snippet_id: S("snippet id"), run_id: S("run id") }, required: ["snippet_id", "run_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).snippetRunNodeExecutions(req(a, "snippet_id"), req(a, "run_id")),
  },
  // ============ P3: agent config / drive / sandbox ============
  {
    name: "agent.config_manifest",
    summary: "Get the agent config manifest for an app.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid") }, required: ["app_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).agentConfigManifest(req(a, "app_id")),
  },
  {
    name: "agent.config_skills",
    summary: "List agent config skills for an app.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid") }, required: ["app_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).agentConfigSkills(req(a, "app_id")),
  },
  {
    name: "agent.config_skill_upload",
    summary: "Upload a skill to an app's agent config (multipart). confirm=true required.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { app_id: S("app uuid"), file: O("skill file payload"), confirm: CONFIRM }, required: ["app_id", "file", "confirm"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).agentConfigSkillUpload(req(a, "app_id"), obj(a, "file")),
  },
  {
    name: "agent.config_skill_inspect",
    summary: "Inspect one agent config skill by name.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), name: S("skill name") }, required: ["app_id", "name"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).agentConfigSkillInspect(req(a, "app_id"), req(a, "name")),
  },
  {
    name: "agent.config_skill_preview",
    summary: "Preview a skill file for an app's agent config.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), name: S("skill name") }, required: ["app_id", "name"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).agentConfigSkillPreview(req(a, "app_id"), req(a, "name")),
  },
  {
    name: "agent.config_files",
    summary: "List agent config files for an app.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid") }, required: ["app_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).agentConfigFiles(req(a, "app_id")),
  },
  {
    name: "agent.config_file_upload",
    summary: "Upload a file to an app's agent config (multipart). confirm=true required.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { app_id: S("app uuid"), file: O("file payload"), confirm: CONFIRM }, required: ["app_id", "file", "confirm"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).agentConfigFileUpload(req(a, "app_id"), obj(a, "file")),
  },
  {
    name: "agent.drive_files",
    summary: "List agent drive files for an app.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid") }, required: ["app_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).agentDriveFiles(req(a, "app_id")),
  },
  {
    name: "agent.drive_skills",
    summary: "List agent drive skills for an app.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid") }, required: ["app_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).agentDriveSkills(req(a, "app_id")),
  },
  {
    name: "agent.drive_skill_inspect",
    summary: "Inspect one agent drive skill by path.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), skill_path: S("skill path") }, required: ["app_id", "skill_path"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).agentDriveSkillInspect(req(a, "app_id"), req(a, "skill_path")),
  },
  {
    name: "agent.drive_preview",
    summary: "Preview a drive file (truncated text). Params: {key, node_id?}.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), params: O("query: {key, node_id?}") }, required: ["app_id", "params"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).agentDrivePreview(req(a, "app_id"), obj(a, "params")),
  },
  {
    name: "agent.drive_download",
    summary: "Get a signed download URL for a drive file. Params: {key, node_id?}.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app uuid"), params: O("query: {key, node_id?}") }, required: ["app_id", "params"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).agentDriveDownload(req(a, "app_id"), obj(a, "params")),
  },
  {
    name: "agent.sandbox_info",
    summary: "Get sandbox info for an agent.",
    needs: "console",
    schema: { type: "object", properties: { agent_id: S("agent id") }, required: ["agent_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).agentSandboxInfo(req(a, "agent_id")),
  },
  {
    name: "agent.sandbox_files",
    summary: "List files in an agent's sandbox.",
    needs: "console",
    schema: { type: "object", properties: { agent_id: S("agent id") }, required: ["agent_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).agentSandboxFiles(req(a, "agent_id")),
  },
  {
    name: "agent.sandbox_read",
    summary: "Read a file in an agent's sandbox. Params: {conversation_id, path}.",
    needs: "console",
    schema: { type: "object", properties: { agent_id: S("agent id"), params: O("query: {conversation_id, path}") }, required: ["agent_id", "params"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).agentSandboxRead(req(a, "agent_id"), obj(a, "params")),
  },
  {
    name: "agent.sandbox_upload",
    summary: "Upload a file to an agent's sandbox (multipart). confirm=true required.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { agent_id: S("agent id"), file: O("file payload"), confirm: CONFIRM }, required: ["agent_id", "file", "confirm"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).agentSandboxUpload(req(a, "agent_id"), obj(a, "file")),
  },

  // --- workspace MCP tool providers (Tools → MCP) ---
  {
    name: "mcp.list",
    summary: "List connected workspace MCP tool providers (Tools → MCP).",
    needs: "console",
    schema: { type: "object", properties: {} },
    run: async (_a, ctx) => (needClient(ctx, "console") as ConsoleClient).listMcpProviders(),
  },
  {
    name: "mcp.get",
    summary: "Get a workspace MCP tool provider by provider_id.",
    needs: "console",
    schema: { type: "object", properties: { provider_id: S("MCP provider id") }, required: ["provider_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).getMcpProvider(req(a, "provider_id")),
  },
  {
    name: "mcp.create",
    summary: "Connect an external MCP server to Dify (Tools → MCP). Body: {name, server_url, server_identifier, ...}.",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        name: S("display name"),
        server_url: S("MCP server SSE/HTTP URL"),
        server_identifier: S("unique server identifier"),
        icon: S("emoji icon"),
        icon_type: S("icon type"),
        icon_background: S("icon background"),
        headers: O("custom headers map"),
        configuration: O("timeout / sse_read_timeout config"),
        authentication: O("authentication configuration"),
        body: O("full create payload override"),
      },
    },
    run: async (a, ctx) => {
      const c = needClient(ctx, "console") as ConsoleClient;
      if (a.body && typeof a.body === "object") return c.createMcpProvider(a.body as Record<string, unknown>);
      const name = req(a, "name");
      const server_url = req(a, "server_url");
      const server_identifier = req(a, "server_identifier");
      const payload: Record<string, unknown> = { name, server_url, server_identifier };
      if (str(a.icon)) payload.icon = str(a.icon);
      if (str(a.icon_type)) payload.icon_type = str(a.icon_type);
      if (str(a.icon_background)) payload.icon_background = str(a.icon_background);
      if (a.headers && typeof a.headers === "object") payload.headers = a.headers as Record<string, unknown>;
      if (a.configuration && typeof a.configuration === "object") payload.configuration = a.configuration as Record<string, unknown>;
      if (a.authentication && typeof a.authentication === "object") payload.authentication = a.authentication as Record<string, unknown>;
      return c.createMcpProvider(payload);
    },
  },
  {
    name: "mcp.update",
    summary: "Update an existing MCP tool provider. Body: {provider_id, name, server_url, ...}.",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        provider_id: S("MCP provider id"),
        name: S("display name"),
        server_url: S("MCP server SSE/HTTP URL"),
        server_identifier: S("unique server identifier"),
        icon: S("emoji icon"),
        icon_type: S("icon type"),
        icon_background: S("icon background"),
        headers: O("custom headers map"),
        configuration: O("timeout / sse_read_timeout config"),
        authentication: O("authentication configuration"),
        body: O("full update payload override"),
      },
      required: ["provider_id"],
    },
    run: async (a, ctx) => {
      const c = needClient(ctx, "console") as ConsoleClient;
      if (a.body && typeof a.body === "object") {
        const b = { ...(a.body as Record<string, unknown>) };
        if (!b.provider_id) b.provider_id = req(a, "provider_id");
        return c.updateMcpProvider(b);
      }
      const provider_id = req(a, "provider_id");
      const payload: Record<string, unknown> = { provider_id };
      if (str(a.name)) payload.name = str(a.name);
      if (str(a.server_url)) payload.server_url = str(a.server_url);
      if (str(a.server_identifier)) payload.server_identifier = str(a.server_identifier);
      if (str(a.icon)) payload.icon = str(a.icon);
      if (str(a.icon_type)) payload.icon_type = str(a.icon_type);
      if (str(a.icon_background)) payload.icon_background = str(a.icon_background);
      if (a.headers && typeof a.headers === "object") payload.headers = a.headers as Record<string, unknown>;
      if (a.configuration && typeof a.configuration === "object") payload.configuration = a.configuration as Record<string, unknown>;
      if (a.authentication && typeof a.authentication === "object") payload.authentication = a.authentication as Record<string, unknown>;
      return c.updateMcpProvider(payload);
    },
  },
  {
    name: "mcp.delete",
    summary: "Delete a workspace MCP tool provider. confirm=true required.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { provider_id: S("MCP provider id"), confirm: CONFIRM }, required: ["provider_id", "confirm"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).deleteMcpProvider(req(a, "provider_id")),
  },
  {
    name: "mcp.refresh_tools",
    summary: "Refresh tools list from a connected MCP server.",
    needs: "console",
    schema: { type: "object", properties: { provider_id: S("MCP provider id") }, required: ["provider_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).refreshMcpProviderTools(req(a, "provider_id")),
  },

  // --- app MCP server access point (App → Access Point → MCP Server) ---
  {
    name: "app.mcp_server_get",
    summary: "Get the MCP Server endpoint configuration and URL for a Dify app.",
    needs: "console",
    schema: { type: "object", properties: { app_id: S("app id") }, required: ["app_id"] },
    run: async (a, ctx) => {
      const c = needClient(ctx, "console") as ConsoleClient;
      const res = await c.getAppMcpServer(req(a, "app_id"));
      if (!res.ok) return res;
      const d = (res.data ?? {}) as Record<string, unknown>;
      const serverCode = str(d.server_code);
      const base = ctx.cfg.baseUrl || "https://cloud.dify.ai";
      const url = serverCode ? `${base.replace(/\/+$/, "")}/mcp/server/${serverCode}/mcp` : undefined;
      return ok({ ...d, url });
    },
  },
  {
    name: "app.mcp_server_set",
    summary: "Create or update the MCP Server configuration for an app (upsert).",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        app_id: S("app id"),
        description: S("server description"),
        parameters: O("server parameters config"),
        status: S("server status: active or inactive"),
        body: O("override payload"),
      },
      required: ["app_id"],
    },
    run: async (a, ctx) => {
      const c = needClient(ctx, "console") as ConsoleClient;
      const appId = req(a, "app_id");
      const existing = await c.getAppMcpServer(appId);
      const payload: Record<string, unknown> = a.body && typeof a.body === "object" ? { ...(a.body as Record<string, unknown>) } : {};
      if (str(a.description)) payload.description = str(a.description);
      if (a.parameters && typeof a.parameters === "object") payload.parameters = a.parameters;
      if (!payload.parameters) payload.parameters = {};
      if (str(a.status)) payload.status = str(a.status);

      if (existing.ok && existing.data && typeof existing.data === "object" && (existing.data as Record<string, unknown>).id) {
        payload.id = (existing.data as Record<string, unknown>).id;
        const res = await c.updateAppMcpServer(appId, payload);
        if (!res.ok) return res;
      } else {
        const res = await c.createAppMcpServer(appId, payload);
        if (!res.ok) return res;
      }
      const refreshed = await c.getAppMcpServer(appId);
      if (!refreshed.ok) return refreshed;
      const d = (refreshed.data ?? {}) as Record<string, unknown>;
      const serverCode = str(d.server_code);
      const base = ctx.cfg.baseUrl || "https://cloud.dify.ai";
      const url = serverCode ? `${base.replace(/\/+$/, "")}/mcp/server/${serverCode}/mcp` : undefined;
      return ok({ ...d, url });
    },
  },
  {
    name: "app.mcp_server_rotate",
    summary: "Regenerate server code/URL for an app's MCP server endpoint. Breaks existing clients. confirm=true required.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { app_id: S("app id"), confirm: CONFIRM }, required: ["app_id", "confirm"] },
    run: async (a, ctx) => {
      const c = needClient(ctx, "console") as ConsoleClient;
      const appId = req(a, "app_id");
      const res = await c.refreshAppMcpServer(appId);
      if (!res.ok) return res;
      const d = (res.data ?? {}) as Record<string, unknown>;
      const serverCode = str(d.server_code);
      const base = ctx.cfg.baseUrl || "https://cloud.dify.ai";
      const url = serverCode ? `${base.replace(/\/+$/, "")}/mcp/server/${serverCode}/mcp` : undefined;
      return ok({ ...d, url });
    },
  },

  // --- workspace skills (Skills) ---
  {
    name: "skill.list",
    summary: "List workspace-level skills. Query: {page?, limit?, keyword?, tag?}.",
    needs: "console",
    schema: { type: "object", properties: { page: { type: "number", description: "page number" }, limit: { type: "number", description: "items per page" }, keyword: S("keyword"), tag: S("tag") } },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).listSkills({
      page: num(a.page),
      limit: num(a.limit),
      keyword: str(a.keyword),
      tag: str(a.tag),
    }),
  },
  {
    name: "skill.get",
    summary: "Get a workspace skill by skill_id.",
    needs: "console",
    schema: { type: "object", properties: { skill_id: S("skill id") }, required: ["skill_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).getSkill(req(a, "skill_id")),
  },
  {
    name: "skill.versions",
    summary: "List published versions for a workspace skill.",
    needs: "console",
    schema: { type: "object", properties: { skill_id: S("skill id") }, required: ["skill_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).listSkillVersions(req(a, "skill_id")),
  },
  {
    name: "skill.references",
    summary: "List agents and workflows referencing a workspace skill.",
    needs: "console",
    schema: { type: "object", properties: { skill_id: S("skill id") }, required: ["skill_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).getSkillReferences(req(a, "skill_id")),
  },
  {
    name: "skill.import",
    summary: "Import a workspace skill package (.zip). Pass file payload {name, content_b64, mime?}.",
    needs: "console",
    schema: { type: "object", properties: { file: O("file payload {name, content_b64, mime?}"), body: O("override payload") } },
    run: async (a, ctx) => {
      const c = needClient(ctx, "console") as ConsoleClient;
      if (a.body && typeof a.body === "object") return c.importSkill(a.body as Record<string, unknown>);
      if (a.file && typeof a.file === "object") return c.importSkill(a.file as Record<string, unknown>);
      throw new ToolError("USAGE_ERROR", "pass file payload {name, content_b64, mime?} or body");
    },
  },
  {
    name: "skill.publish",
    summary: "Publish a draft version of a workspace skill. Body: {publish_note?}.",
    needs: "console",
    schema: { type: "object", properties: { skill_id: S("skill id"), publish_note: S("release notes"), body: O("publish body") }, required: ["skill_id"] },
    run: async (a, ctx) => {
      const c = needClient(ctx, "console") as ConsoleClient;
      const body = a.body && typeof a.body === "object" ? (a.body as Record<string, unknown>) : (str(a.publish_note) ? { publish_note: str(a.publish_note) } : {});
      return c.publishSkill(req(a, "skill_id"), body);
    },
  },
  {
    name: "skill.delete",
    summary: "Delete a workspace skill. confirm=true required.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { skill_id: S("skill id"), confirmation_name: S("skill name confirmation if required"), confirm: CONFIRM }, required: ["skill_id", "confirm"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).deleteSkill(req(a, "skill_id"), str(a.confirmation_name)),
  },
  {
    name: "skill.agent_bindings",
    summary: "List workspace skills bound to an Agent app.",
    needs: "console",
    schema: { type: "object", properties: { agent_id: S("agent app id") }, required: ["agent_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).getAgentSkillBindings(req(a, "agent_id")),
  },
  {
    name: "skill.set_agent_bindings",
    summary: "Replace all workspace skill bindings for an Agent app. confirm=true required.",
    needs: "console",
    confirm: true,
    schema: {
      type: "object",
      properties: { agent_id: S("agent app id"), skill_ids: { type: "array", items: { type: "string" }, description: "ordered skill IDs" }, confirm: CONFIRM },
      required: ["agent_id", "skill_ids", "confirm"],
    },
    run: async (a, ctx) => {
      const c = needClient(ctx, "console") as ConsoleClient;
      const ids = Array.isArray(a.skill_ids) ? (a.skill_ids as unknown[]).map(String).filter(Boolean) : [];
      return c.replaceAgentSkillBindings(req(a, "agent_id"), ids);
    },
  },

  // --- personal access tokens (Dify 1.20+) ---
  {
    name: "pat.list",
    summary: "List Personal Access Tokens for the current console account (Dify 1.20+).",
    needs: "console",
    schema: {
      type: "object",
      properties: { page: { type: "number" }, limit: { type: "number" } },
    },
    run: async (a, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).listPersonalAccessTokens({
        page: num(a.page),
        limit: num(a.limit),
      }),
  },
  {
    name: "pat.get",
    summary: "Get details and saved scopes of a Personal Access Token (Dify 1.20+).",
    needs: "console",
    schema: {
      type: "object",
      properties: { token_id: S("PAT uuid") },
      required: ["token_id"],
    },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).getPersonalAccessToken(req(a, "token_id")),
  },
  {
    name: "pat.create",
    summary: "Create a Personal Access Token (Dify 1.20+). Returns the one-time dpat_ secret; confirm=true required.",
    needs: "console",
    confirm: true,
    schema: {
      type: "object",
      properties: {
        name: S("token display name (1-255 chars)"),
        expiration: { type: "string", enum: ["30_days", "90_days", "180_days", "365_days", "never"], description: "default 90_days" },
        resource_scope: O("{ mode: 'all'|'selected'|'none', resources?: [{ resource_type, resource_id }] }"),
        workspace_scope: O("{ mode: 'all'|'selected'|'none', workspace_ids?: [uuid] }"),
        idempotency_key: S("optional Idempotency-Key header for safe retries"),
        confirm: CONFIRM,
      },
      required: ["name", "confirm"],
    },
    run: async (a, ctx) => {
      const body = pick(a, ["name", "expiration", "resource_scope", "workspace_scope"]);
      return (needClient(ctx, "console") as ConsoleClient).createPersonalAccessToken(body, str(a.idempotency_key));
    },
  },
  {
    name: "pat.update",
    summary: "Update a Personal Access Token name and/or scopes (Dify 1.20+). Requires current version for optimistic locking.",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        token_id: S("PAT uuid"),
        name: S("token display name (1-255 chars)"),
        version: { type: "number", description: "current PAT version (>=1)" },
        resource_scope: O("supply together with workspace_scope, or omit both to preserve scopes"),
        workspace_scope: O("supply together with resource_scope, or omit both to preserve scopes"),
      },
      required: ["token_id", "name", "version"],
    },
    run: async (a, ctx) => {
      const hasRes = a.resource_scope !== undefined;
      const hasWs = a.workspace_scope !== undefined;
      if (hasRes !== hasWs) {
        throw new ToolError("USAGE_ERROR", "supply both resource_scope and workspace_scope, or omit both to preserve scopes");
      }
      const version = num(a.version);
      if (version === undefined || !Number.isInteger(version) || version < 1) {
        throw new ToolError("USAGE_ERROR", "version must be an integer >= 1");
      }
      const body: Record<string, unknown> = { name: req(a, "name"), version };
      if (hasRes && hasWs) {
        body.resource_scope = obj(a, "resource_scope");
        body.workspace_scope = obj(a, "workspace_scope");
      }
      return (needClient(ctx, "console") as ConsoleClient).updatePersonalAccessToken(req(a, "token_id"), body);
    },
  },
  {
    name: "pat.revoke",
    summary: "Revoke a Personal Access Token immediately (Dify 1.20+). confirm=true required.",
    needs: "console",
    confirm: true,
    schema: {
      type: "object",
      properties: { token_id: S("PAT uuid"), confirm: CONFIRM },
      required: ["token_id", "confirm"],
    },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).revokePersonalAccessToken(req(a, "token_id")),
  },
  {
    name: "pat.resources",
    summary: "List account-visible app/dataset candidates for PAT resource scoping (Dify 1.20+).",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        cursor: { type: "number" },
        limit: { type: "number" },
        keyword: S("search keyword"),
        resource_type: { type: "string", enum: ["app", "dataset"] },
      },
    },
    run: async (a, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).listPatResourceCandidates({
        cursor: num(a.cursor),
        limit: num(a.limit),
        keyword: str(a.keyword),
        resource_type: str(a.resource_type),
      }),
  },
  {
    name: "pat.workspaces",
    summary: "List account-visible workspace candidates for PAT workspace scoping (Dify 1.20+).",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        cursor: { type: "number" },
        limit: { type: "number" },
        keyword: S("search keyword"),
      },
    },
    run: async (a, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).listPatWorkspaceCandidates({
        cursor: num(a.cursor),
        limit: num(a.limit),
        keyword: str(a.keyword),
      }),
  },

  // ============ Dify 1.21: Async CSV Log Exports ============
  {
    name: "logs.preview",
    summary: "Preview matching log/CSV row counts before starting a CSV log export (Dify 1.21+).",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["workflow", "conversation", "agent"], description: "export surface" },
        target_id: S("app uuid (workflow/conversation) or agent uuid (agent)"),
        keyword: S("search keyword (workflow/conversation)"),
        status: S("execution status filter (workflow)"),
        created_at__after: S("ISO datetime lower bound (workflow)"),
        created_at__before: S("ISO datetime upper bound (workflow)"),
        start: S("start timestamp (conversation/agent)"),
        end: S("end timestamp (conversation/agent)"),
        sources: { type: "array", items: { type: "string" }, description: "log sources (agent)" },
        end_user_ids: { type: "array", items: { type: "string" }, description: "end-user UUID filters" },
        account_ids: { type: "array", items: { type: "string" }, description: "account UUID filters" },
        filters: O("additional query parameters forwarded as-is"),
      },
      required: ["kind", "target_id"],
    },
    run: async (a, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).previewLogExport(
        logExportKind(a),
        req(a, "target_id"),
        buildLogExportQuery(a),
      ),
  },
  {
    name: "logs.export",
    summary: "Start an asynchronous CSV export of workflow, conversation, or agent logs (Dify 1.21+).",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["workflow", "conversation", "agent"], description: "export surface" },
        target_id: S("app uuid (workflow/conversation) or agent uuid (agent)"),
        body: O("full export request payload (overrides shorthand filter fields)"),
        keyword: S("search keyword (workflow/conversation)"),
        status: S("execution status filter (workflow)"),
        created_at__after: S("ISO datetime lower bound (workflow)"),
        created_at__before: S("ISO datetime upper bound (workflow)"),
        start: S("start timestamp (conversation/agent)"),
        end: S("end timestamp (conversation/agent)"),
        sources: { type: "array", items: { type: "string" }, description: "log sources (agent)" },
        end_user_ids: { type: "array", items: { type: "string" }, description: "end-user UUID filters" },
        account_ids: { type: "array", items: { type: "string" }, description: "account UUID filters" },
      },
      required: ["kind", "target_id"],
    },
    run: async (a, ctx) => {
      const body =
        a.body && typeof a.body === "object" && !Array.isArray(a.body)
          ? (a.body as Record<string, unknown>)
          : buildLogExportBody(a);
      return (needClient(ctx, "console") as ConsoleClient).createLogExport(logExportKind(a), req(a, "target_id"), body);
    },
  },
  {
    name: "logs.latest",
    summary: "Get the caller's latest CSV log export task for an app or agent (Dify 1.21+).",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["workflow", "conversation", "agent"] },
        target_id: S("app uuid or agent uuid"),
      },
      required: ["kind", "target_id"],
    },
    run: async (a, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).latestLogExport(logExportKind(a), req(a, "target_id")),
  },
  {
    name: "logs.status",
    summary: "Get status and progress for one CSV log export task (Dify 1.21+).",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["workflow", "conversation", "agent"] },
        target_id: S("app uuid or agent uuid"),
        task_id: S("export task uuid"),
      },
      required: ["kind", "target_id", "task_id"],
    },
    run: async (a, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).getLogExport(logExportKind(a), req(a, "target_id"), req(a, "task_id")),
  },
  {
    name: "logs.set_email",
    summary: "Toggle completion email notification for an active CSV log export task (Dify 1.21+).",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["workflow", "conversation", "agent"] },
        target_id: S("app uuid or agent uuid"),
        task_id: S("export task uuid"),
        enabled: B("true to receive email when export completes"),
      },
      required: ["kind", "target_id", "task_id", "enabled"],
    },
    run: async (a, ctx) => {
      const enabled = bool(a.enabled);
      if (enabled === undefined) throw new ToolError("USAGE_ERROR", "enabled must be a boolean");
      return (needClient(ctx, "console") as ConsoleClient).setLogExportEmail(
        logExportKind(a),
        req(a, "target_id"),
        req(a, "task_id"),
        enabled,
      );
    },
  },
  {
    name: "logs.cancel",
    summary: "Cancel a pending or running CSV log export task (Dify 1.21+).",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["workflow", "conversation", "agent"] },
        target_id: S("app uuid or agent uuid"),
        task_id: S("export task uuid"),
      },
      required: ["kind", "target_id", "task_id"],
    },
    run: async (a, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).cancelLogExport(logExportKind(a), req(a, "target_id"), req(a, "task_id")),
  },
  {
    name: "logs.download",
    summary: "Download a ready CSV log export file as {name, content_b64, mime} (Dify 1.21+).",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["workflow", "conversation", "agent"] },
        target_id: S("app uuid or agent uuid"),
        task_id: S("export task uuid"),
        workspace_id: S("optional workspace uuid if downloading outside active workspace"),
      },
      required: ["kind", "target_id", "task_id"],
    },
    run: async (a, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).downloadLogExport(
        logExportKind(a),
        req(a, "target_id"),
        req(a, "task_id"),
        str(a.workspace_id),
      ),
  },
  {
    name: "logs.results",
    summary: "List the caller's ready and failed CSV log export notifications across the workspace (Dify 1.21+).",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        workspace_id: S("workspace uuid (defaults to configured workspace)"),
        account_id: S("caller account uuid"),
        offset: { type: "number", description: "pagination offset (default 0)" },
      },
      required: ["account_id"],
    },
    run: async (a, ctx) => {
      const ws = str(a.workspace_id) ?? ctx.cfg.workspaceId;
      if (!ws) throw new ToolError("USAGE_ERROR", "workspace_id is required (or configure a default workspace)");
      return (needClient(ctx, "console") as ConsoleClient).listLogExportResults({
        workspace_id: ws,
        account_id: req(a, "account_id"),
        offset: num(a.offset),
      });
    },
  },
  {
    name: "logs.retry",
    summary: "Retry a failed CSV log export task with its original filters (Dify 1.21+).",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["workflow", "conversation", "agent"] },
        target_id: S("app uuid or agent uuid"),
        task_id: S("failed export task uuid"),
        workspace_id: S("workspace uuid (defaults to configured workspace)"),
        account_id: S("caller account uuid"),
      },
      required: ["kind", "target_id", "task_id", "account_id"],
    },
    run: async (a, ctx) => {
      const ws = str(a.workspace_id) ?? ctx.cfg.workspaceId;
      if (!ws) throw new ToolError("USAGE_ERROR", "workspace_id is required (or configure a default workspace)");
      return (needClient(ctx, "console") as ConsoleClient).retryLogExportResult(
        logExportKind(a),
        req(a, "target_id"),
        req(a, "task_id"),
        { workspace_id: ws, account_id: req(a, "account_id") },
      );
    },
  },
  {
    name: "logs.dismiss",
    summary: "Dismiss a terminal CSV log export result notification (Dify 1.21+).",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["workflow", "conversation", "agent"] },
        target_id: S("app uuid or agent uuid"),
        task_id: S("export task uuid"),
        workspace_id: S("workspace uuid (defaults to configured workspace)"),
        account_id: S("caller account uuid"),
      },
      required: ["kind", "target_id", "task_id", "account_id"],
    },
    run: async (a, ctx) => {
      const ws = str(a.workspace_id) ?? ctx.cfg.workspaceId;
      if (!ws) throw new ToolError("USAGE_ERROR", "workspace_id is required (or configure a default workspace)");
      return (needClient(ctx, "console") as ConsoleClient).dismissLogExportResult(
        logExportKind(a),
        req(a, "target_id"),
        req(a, "task_id"),
        { workspace_id: ws, account_id: req(a, "account_id") },
      );
    },
  },

  // ============ Dify 1.21: External Agents (BYOA / A2A 1.0, opt-in) ============
  {
    name: "a2a.capabilities",
    summary: "Check whether External Agents (BYOA / A2A 1.0) are enabled and inspect supported capabilities (Dify 1.21+).",
    needs: "console",
    schema: { type: "object", properties: {} },
    run: async (_a, ctx) => (needClient(ctx, "console") as ConsoleClient).externalAgentCapabilities(),
  },
  {
    name: "a2a.list",
    summary: "List registered External A2A 1.0 agents in the workspace (Dify 1.21+).",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        page: { type: "number" },
        limit: { type: "number" },
        keyword: S("search keyword"),
        enabled: B("filter by enabled state"),
        connected_by_me: B("only agents connected by the current account"),
        sort_by: S("updated_at | created_at | name"),
        sort_order: S("asc | desc"),
        tag_ids: { type: "array", items: { type: "string" }, description: "shared Agent tag UUIDs" },
      },
    },
    run: async (a, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).listExternalAgents({
        page: num(a.page),
        limit: num(a.limit),
        keyword: str(a.keyword),
        enabled: bool(a.enabled),
        connected_by_me: bool(a.connected_by_me),
        sort_by: str(a.sort_by),
        sort_order: str(a.sort_order),
        tag_ids: strList(a.tag_ids),
      }),
  },
  {
    name: "a2a.get",
    summary: "Get details and saved connection metadata for one External A2A agent (Dify 1.21+).",
    needs: "console",
    schema: { type: "object", properties: { agent_id: S("external agent uuid") }, required: ["agent_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).getExternalAgent(req(a, "agent_id")),
  },
  {
    name: "a2a.verify",
    summary: "Verify an external A2A 1.0 endpoint, Agent Card, and credentials to obtain a verification_id (Dify 1.21+).",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        endpoint: S("A2A agent endpoint URL"),
        auth_type: S("none | bearer | api_key | ... (per Dify ExternalAuthType)"),
        credential_action: S("keep | replace | remove"),
        credential: S("write-only credential secret (redacted in audit logs)"),
        agent_id: S("existing external agent uuid when verifying a connection update"),
        expected_connection_revision_id: S("optimistic concurrency revision uuid when updating"),
      },
      required: ["endpoint", "auth_type"],
    },
    run: async (a, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).verifyExternalAgent(
        pick(a, ["endpoint", "auth_type", "credential_action", "credential", "agent_id", "expected_connection_revision_id"]),
      ),
  },
  {
    name: "a2a.create",
    summary: "Register a verified External A2A 1.0 agent in the workspace (Dify 1.21+). confirm=true required.",
    needs: "console",
    confirm: true,
    schema: {
      type: "object",
      properties: {
        verification_id: S("verification uuid returned by a2a.verify"),
        metadata: O("optional local display overrides {name, description, role, icon, ...}"),
        idempotency_key: S("unique idempotency key (auto-generated UUID if omitted)"),
        confirm: CONFIRM,
      },
      required: ["verification_id", "confirm"],
    },
    run: async (a, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).createExternalAgent({
        verification_id: req(a, "verification_id"),
        ...(a.metadata && typeof a.metadata === "object" ? { metadata: a.metadata } : {}),
        idempotency_key: str(a.idempotency_key) ?? crypto.randomUUID(),
      }),
  },
  {
    name: "a2a.delete",
    summary: "Delete an External A2A agent from the workspace (Dify 1.21+). Destructive; confirm=true required.",
    needs: "console",
    confirm: true,
    schema: { type: "object", properties: { agent_id: S("external agent uuid"), confirm: CONFIRM }, required: ["agent_id", "confirm"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).deleteExternalAgent(req(a, "agent_id")),
  },
  {
    name: "a2a.references",
    summary: "List apps and workflow nodes currently referencing an External A2A agent (Dify 1.21+).",
    needs: "console",
    schema: { type: "object", properties: { agent_id: S("external agent uuid") }, required: ["agent_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).externalAgentReferences(req(a, "agent_id")),
  },
  {
    name: "a2a.update_info",
    summary: "Update local display metadata for an External A2A agent (Dify 1.21+).",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        agent_id: S("external agent uuid"),
        expected_revision: { type: "number", description: "current metadata_revision (>= 1)" },
        changes: O("metadata fields to update"),
      },
      required: ["agent_id", "expected_revision", "changes"],
    },
    run: async (a, ctx) => {
      const rev = num(a.expected_revision);
      if (rev === undefined || !Number.isInteger(rev) || rev < 1) {
        throw new ToolError("USAGE_ERROR", "expected_revision must be an integer >= 1");
      }
      return (needClient(ctx, "console") as ConsoleClient).updateExternalAgentInfo(req(a, "agent_id"), {
        expected_revision: rev,
        changes: obj(a, "changes"),
      });
    },
  },
  {
    name: "a2a.update_connection",
    summary: "Apply a verified connection/Agent Card update to an External A2A agent (Dify 1.21+). confirm=true required.",
    needs: "console",
    confirm: true,
    schema: {
      type: "object",
      properties: {
        agent_id: S("external agent uuid"),
        verification_id: S("verification uuid returned by a2a.verify"),
        expected_revision_id: S("current active_connection_revision_id"),
        idempotency_key: S("unique idempotency key (auto-generated UUID if omitted)"),
        confirm: CONFIRM,
      },
      required: ["agent_id", "verification_id", "expected_revision_id", "confirm"],
    },
    run: async (a, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).updateExternalAgentConnection(req(a, "agent_id"), {
        verification_id: req(a, "verification_id"),
        expected_revision_id: req(a, "expected_revision_id"),
        idempotency_key: str(a.idempotency_key) ?? crypto.randomUUID(),
      }),
  },
  {
    name: "a2a.set_enabled",
    summary: "Enable or disable an External A2A agent for workflow execution (Dify 1.21+). confirm=true required.",
    needs: "console",
    confirm: true,
    schema: {
      type: "object",
      properties: { agent_id: S("external agent uuid"), enabled: B("true to enable, false to disable"), confirm: CONFIRM },
      required: ["agent_id", "enabled", "confirm"],
    },
    run: async (a, ctx) => {
      const enabled = bool(a.enabled);
      if (enabled === undefined) throw new ToolError("USAGE_ERROR", "enabled must be a boolean");
      return (needClient(ctx, "console") as ConsoleClient).setExternalAgentEnabled(req(a, "agent_id"), enabled);
    },
  },
  {
    name: "a2a.set_tracing",
    summary: "Enable or disable trace collection for an External A2A agent (Dify 1.21+).",
    needs: "console",
    schema: {
      type: "object",
      properties: { agent_id: S("external agent uuid"), enabled: B("true to enable tracing") },
      required: ["agent_id", "enabled"],
    },
    run: async (a, ctx) => {
      const enabled = bool(a.enabled);
      if (enabled === undefined) throw new ToolError("USAGE_ERROR", "enabled must be a boolean");
      return (needClient(ctx, "console") as ConsoleClient).setExternalAgentTracing(req(a, "agent_id"), enabled);
    },
  },
  {
    name: "a2a.operation",
    summary: "Get the receipt for an External A2A agent mutation operation (Dify 1.21+).",
    needs: "console",
    schema: { type: "object", properties: { operation_id: S("operation uuid") }, required: ["operation_id"] },
    run: async (a, ctx) => (needClient(ctx, "console") as ConsoleClient).getExternalAgentOperation(req(a, "operation_id")),
  },
  {
    name: "a2a.test_run",
    summary: "Start an on-demand test invocation against an External A2A agent (Dify 1.21+).",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        agent_id: S("external agent uuid"),
        body: O("full ExternalTestPayload (overrides shorthand fields)"),
        task_text: S("task prompt sent to the external agent"),
        page_session_id: S("test session id (auto-generated UUID if omitted)"),
        expected_generation: { type: "number", description: "test_display_generation from a2a.get (default 1)" },
        idempotency_key: S("unique idempotency key (auto-generated UUID if omitted)"),
        input_lease_ids: { type: "array", items: { type: "string" } },
        outputs: { type: "array", items: { type: "object" }, description: "declared output fields" },
        policy: O("optional wait policy"),
      },
      required: ["agent_id"],
    },
    run: async (a, ctx) => {
      let payload: Record<string, unknown>;
      if (a.body && typeof a.body === "object" && !Array.isArray(a.body)) {
        payload = a.body as Record<string, unknown>;
      } else {
        payload = {
          page_session_id: str(a.page_session_id) ?? crypto.randomUUID(),
          expected_generation: num(a.expected_generation) ?? 1,
          idempotency_key: str(a.idempotency_key) ?? crypto.randomUUID(),
          task_text: req(a, "task_text"),
          ...pick(a, ["input_lease_ids", "outputs", "policy"]),
        };
      }
      return (needClient(ctx, "console") as ConsoleClient).runExternalAgentTest(req(a, "agent_id"), payload);
    },
  },
  {
    name: "a2a.test_status",
    summary: "Poll the status, outputs, and statistics of an External A2A test invocation (Dify 1.21+).",
    needs: "console",
    schema: {
      type: "object",
      properties: { agent_id: S("external agent uuid"), invocation_id: S("test invocation uuid") },
      required: ["agent_id", "invocation_id"],
    },
    run: async (a, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).getExternalAgentTest(req(a, "agent_id"), req(a, "invocation_id")),
  },
  {
    name: "a2a.test_cancel",
    summary: "Cancel an in-progress External A2A test invocation (Dify 1.21+).",
    needs: "console",
    schema: {
      type: "object",
      properties: { agent_id: S("external agent uuid"), invocation_id: S("test invocation uuid") },
      required: ["agent_id", "invocation_id"],
    },
    run: async (a, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).cancelExternalAgentTest(req(a, "agent_id"), req(a, "invocation_id")),
  },
  {
    name: "a2a.monitoring",
    summary: "Read production dispatch metrics for an External A2A agent (Dify 1.21+).",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        agent_id: S("external agent uuid"),
        query: O("optional monitoring query filters (e.g. start, end, app_id)"),
      },
      required: ["agent_id"],
    },
    run: async (a, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).externalAgentMonitoring(
        req(a, "agent_id"),
        a.query && typeof a.query === "object" && !Array.isArray(a.query)
          ? (a.query as Record<string, QueryValue>)
          : undefined,
      ),
  },
  {
    name: "a2a.trace",
    summary: "Inspect structured execution trace steps for an External A2A invocation (Dify 1.21+).",
    needs: "console",
    schema: {
      type: "object",
      properties: {
        invocation_id: S("external invocation uuid"),
        query: O("optional trace pagination/filter query"),
      },
      required: ["invocation_id"],
    },
    run: async (a, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).externalAgentTrace(
        req(a, "invocation_id"),
        a.query && typeof a.query === "object" && !Array.isArray(a.query)
          ? (a.query as Record<string, QueryValue>)
          : undefined,
      ),
  },
  {
    name: "a2a.trace_step",
    summary: "Read redacted raw payload data for one step in an External A2A invocation trace (Dify 1.21+).",
    needs: "console",
    schema: {
      type: "object",
      properties: { invocation_id: S("external invocation uuid"), step_key: S("trace step key") },
      required: ["invocation_id", "step_key"],
    },
    run: async (a, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).externalAgentTraceStep(req(a, "invocation_id"), req(a, "step_key")),
  },
  {
    name: "a2a.rebind_node",
    summary: "Atomically rebind an External A2A workflow draft node to another External A2A agent (Dify 1.21+). confirm=true required.",
    needs: "console",
    confirm: true,
    schema: {
      type: "object",
      properties: {
        app_id: S("workflow/chatflow app uuid"),
        node_id: S("draft node id"),
        target_agent_id: S("target external agent uuid"),
        expected_hash: S("current draft workflow hash"),
        include_matching: B("rebind other draft nodes sharing the same binding (default true)"),
        confirm: CONFIRM,
      },
      required: ["app_id", "node_id", "target_agent_id", "expected_hash", "confirm"],
    },
    run: async (a, ctx) =>
      (needClient(ctx, "console") as ConsoleClient).rebindExternalAgentNode(req(a, "app_id"), req(a, "node_id"), {
        target_agent_id: req(a, "target_agent_id"),
        expected_hash: req(a, "expected_hash"),
        ...(bool(a.include_matching) !== undefined ? { include_matching: bool(a.include_matching) } : {}),
      }),
  },
];

export async function runTool(tool: Tool, args: Record<string, unknown>, flags: Flags): Promise<Result<unknown>> {
  let result: Result<unknown>;
  if (tool.confirm && args.confirm !== true) {
    result = err("CONFIRM_REQUIRED", `'${tool.name}' is destructive; pass confirm=true (CLI: --yes) to proceed`);
  } else {
    try {
      result = await tool.run(args, makeCtx(flags));
    } catch (e) {
      if (e instanceof ToolError) {
        result = err(e.code, e.message, { retryable: e.retryable, details: e.details });
      } else {
        throw e;
      }
    }
  }
  audit(String(flags._surface ?? "cli"), tool.name, args, result);
  return result;
}

function dryRunBaseline(
  current: Result<unknown>,
  graph: Graph,
  issues: ReturnType<typeof validateGraph>,
): Result<unknown> {
  if (!current.ok) {
    // Brand-new apps have no draft yet — graph is already validated; no baseline to diff.
    if (
      current.error.code === "NOT_FOUND" &&
      /not.?initializ|need to be initialized/i.test(current.error.message)
    ) {
      return ok({ dry_run: true, diff: null, issues });
    }
    return current;
  }
  const fields = draftFields(current.data);
  return ok({ dry_run: true, diff: fields.graph ? graphDiff(fields.graph, graph) : null, issues });
}

function audit(surface: string, tool: string, args: Record<string, unknown>, result: Result<unknown>): void {
  try {
    // Unit tests that forget DIFYWF_HOME must not append to ~/.difywf/audit.jsonl.
    if (process.env.NODE_TEST_CONTEXT && !process.env.DIFYWF_HOME) return;
    const dir = difywfHome();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // ignore platforms that cannot chmod
    }
    const file = path.join(dir, "audit.jsonl");
    if (!fs.existsSync(file)) fs.writeFileSync(file, "", { mode: 0o600 });
    const entry = {
      ts: new Date().toISOString(),
      surface,
      tool,
      ok: result.ok,
      code: result.ok ? null : result.error.code,
      args: redactArgs(args),
    };
    fs.appendFileSync(file, JSON.stringify(entry) + "\n", { mode: 0o600 });
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // ignore platforms that cannot chmod
    }
  } catch {
    // never break a tool call because audit logging failed
  }
}

function graphDiff(a: Graph, b: Graph): unknown {
  const an = new Map((a.nodes ?? []).map((n) => [n.id, n]));
  const bn = new Map((b.nodes ?? []).map((n) => [n.id, n]));
  const edgeKey = (e: GraphEdge) => `${e.source}->${e.target}:${e.sourceHandle ?? ""}`;
  const ae = new Set((a.edges ?? []).map(edgeKey));
  const be = new Set((b.edges ?? []).map(edgeKey));
  return {
    nodes: {
      added: [...bn.keys()].filter((id) => !an.has(id)),
      removed: [...an.keys()].filter((id) => !bn.has(id)),
      changed: [...bn.keys()].filter((id) => an.has(id) && JSON.stringify(an.get(id)) !== JSON.stringify(bn.get(id))),
    },
    edges: { added: [...be].filter((x) => !ae.has(x)), removed: [...ae].filter((x) => !be.has(x)) },
  };
}

function parseGraphArg(args: Record<string, unknown>): Graph {
  if (args.graph && typeof args.graph === "object") return args.graph as Graph;
  if (typeof args.graph_json === "string") {
    try {
      return JSON.parse(args.graph_json) as Graph;
    } catch {
      throw new ToolError("USAGE_ERROR", "graph_json is not valid JSON");
    }
  }
  throw new ToolError("USAGE_ERROR", "pass graph (object) or graph_json (string)");
}

function defaultsToMap(data: unknown): Record<string, unknown> {
  if (Array.isArray(data)) {
    const map: Record<string, unknown> = {};
    for (const item of data) {
      if (item && typeof item === "object") {
        const t = (item as Record<string, unknown>).type;
        if (typeof t === "string") map[t] = item;
      }
    }
    return map;
  }
  return data && typeof data === "object" ? (data as Record<string, unknown>) : {};
}

function buildKnowledgeDocumentBody(a: Record<string, unknown>): Record<string, unknown> {
  if (a.body && typeof a.body === "object" && !Array.isArray(a.body)) {
    return a.body as Record<string, unknown>;
  }
  const fileIds = a.file_ids;
  if (Array.isArray(fileIds) && fileIds.length && fileIds.every((id) => typeof id === "string" && id)) {
    const body: Record<string, unknown> = {
      indexing_technique: str(a.indexing_technique) ?? "high_quality",
      data_source: {
        info_list: {
          data_source_type: "upload_file",
          file_info_list: { file_ids: fileIds },
        },
      },
      process_rule: { mode: "automatic" },
    };
    if (str(a.name)) body.name = str(a.name);
    return body;
  }
  throw new ToolError("USAGE_ERROR", "pass body (KnowledgeConfig) or file_ids from file.upload");
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const nonEmptyStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const num = (v: unknown): number | undefined => (typeof v === "number" ? v : typeof v === "string" && v && !Number.isNaN(Number(v)) ? Number(v) : undefined);
const bool = (v: unknown): boolean | undefined =>
  typeof v === "boolean" ? v : v === "true" ? true : v === "false" ? false : undefined;
const strList = (v: unknown): string[] | undefined => {
  if (Array.isArray(v)) {
    const out = v.filter((x): x is string => typeof x === "string" && x.length > 0);
    return out.length ? out : undefined;
  }
  if (typeof v === "string" && v) return [v];
  return undefined;
};
function logExportKind(args: Record<string, unknown>): "workflow" | "conversation" | "agent" {
  const k = req(args, "kind");
  if (k === "workflow" || k === "conversation" || k === "agent") return k;
  throw new ToolError("USAGE_ERROR", `kind must be workflow | conversation | agent (got '${k}')`);
}
function buildLogExportQuery(args: Record<string, unknown>): Record<string, QueryValue> {
  const extra =
    args.filters && typeof args.filters === "object" && !Array.isArray(args.filters)
      ? (args.filters as Record<string, QueryValue>)
      : {};
  return {
    ...extra,
    ...(str(args.keyword) !== undefined ? { keyword: str(args.keyword) } : {}),
    ...(str(args.status) !== undefined ? { status: str(args.status) } : {}),
    ...(str(args.created_at__after) !== undefined ? { created_at__after: str(args.created_at__after) } : {}),
    ...(str(args.created_at__before) !== undefined ? { created_at__before: str(args.created_at__before) } : {}),
    ...(str(args.start) !== undefined ? { start: str(args.start) } : {}),
    ...(str(args.end) !== undefined ? { end: str(args.end) } : {}),
    ...(strList(args.sources) ? { sources: strList(args.sources) } : {}),
    ...(strList(args.end_user_ids) ? { end_user_ids: strList(args.end_user_ids) } : {}),
    ...(strList(args.account_ids) ? { account_ids: strList(args.account_ids) } : {}),
  };
}
function buildLogExportBody(args: Record<string, unknown>): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const k of ["keyword", "status", "created_at__after", "created_at__before", "start", "end"] as const) {
    const v = str(args[k]);
    if (v !== undefined) body[k] = v;
  }
  for (const k of ["sources", "end_user_ids", "account_ids"] as const) {
    const v = strList(args[k]);
    if (v) body[k] = v;
  }
  return body;
}
const req = (args: Record<string, unknown>, key: string): string => {
  const v = str(args[key]);
  if (!v) throw new ToolError("USAGE_ERROR", `missing required argument '${key}'`);
  return v;
};
const obj = (args: Record<string, unknown>, key: string): Record<string, unknown> => {
  const v = args[key];
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new ToolError("USAGE_ERROR", `argument '${key}' must be an object`);
  return v as Record<string, unknown>;
};
const pick = (args: Record<string, unknown>, keys: string[]): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (args[k] !== undefined) out[k] = args[k];
  return out;
};
