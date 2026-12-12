import { readFileSync } from "node:fs";
import { ContextManagementError, parseContextEditRequest } from "./context-management";
import type { SkillMarketplace } from "./skill-marketplace";
import { BackgroundOutputError, type BackgroundOutputService } from "./background-output";
import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { bundledFilePath } from "../runtime/bundled-assets";
import { AGENT_STATUS_TYPE } from "../subagent/notifications";
import type {
  ProviderTimeoutSettingsDto,
  ProviderTimeoutSettingsPatchDto,
  ActiveSessionDto,
  AgentConfigurationPatch,
  AgentDto,
  AgentResourceDto,
  AuthFlowEventDto,
  AuthLoginRequestDto,
  AuthLogoutRequestDto,
  AuthProvidersResponseDto,
  AuthRespondRequestDto,
  ApiUsageSettingsDto,
  SessionTitleSettingsDto,
  ApiUsageSettingsPatchDto,
  ApiUsageRecordDto,
  CompactionSettingsDto,
  CompactionSettingsPatchDto,
  ConfigScope,
  ModelOptionDto,
  NetworkProxySettingsDto,
  NetworkProxySettingsPatchDto,
  NetworkProxyTestRequestDto,
  NetworkProxyTestResultDto,
  PublicConfigurationEvent,
  RuntimeRestartRequestDto,
  SessionSummaryDto,
  UpdateCheckDto,
} from "./contracts";
import { createGlobalAgent, listGlobalAgents, readGlobalAgent, writeGlobalAgent, listGlobalSkills, readGlobalSkill, writeGlobalSkill, patchGlobalSkill, deleteGlobalSkill } from "./agent-resources";
import type { DirectoryService } from "./directories";
import { DirectoryServiceError, fileServiceError } from "./directories";
import { resolveFileReferences, validateFileReferences } from "./file-references";
import { sessionDeliverables } from "./session-deliverables";
import { rawFileHeaders, parseByteRange, RawFileRangeError, type RawFileDescriptor } from "./raw-file";
import { FileOperationError, FileOperationService } from "./file-operations";
import { HTML_PREVIEW_PATH, HtmlPreviewService } from "./html-preview";
import {
  UnknownSessionError, SessionBusyError, SessionLifecycleConflictError, WorkspaceBusyError,
  SessionRegistryShuttingDownError, type ActiveSessionRegistry,
} from "./active-sessions";
import { SessionHistoryConflictError, type DeletionFileGuard } from "./session-deletion";
import { WorkspaceError, requireWorkspaceDirectory, type WorkspaceService } from "./workspaces";
import { flattenMessageTree } from "./session-tree";
import { ExtensionGuardError } from "../runtime/extensions-guard";
import type { ConfigFileService } from "./config-files";
import { ConfigPathError, ConfigServiceError } from "./config-files";
import type { Logger } from "../runtime/logger";
import { SubagentSessionNotFoundError, type SubagentSessionService } from "./subagent-sessions";
import { AuthGatewayError, type AuthGateway } from "./auth-gateway";
import { FileWatchPathError, UnknownFileWatchLeaseError } from "./file-watcher";
import {
  ConfigurationUnavailableError,
  type LiveConfiguration,
} from "../runtime/live-configuration";
import { ModelRequestError } from "../runtime/model-request-error";
import { isLlmRetryControl, LlmRetryError } from "../runtime/llm-recovery";
import { ProviderDeletionError, type ProviderDeletionService } from "./provider-deletion";
import { DAEMON_CONTROL_PATH, DAEMON_TOKEN_HEADER } from "../cli/server-process";
import {
  DESKTOP_ACCESS_HEADER,
  rejectUnauthorizedDesktopRequest,
  type DesktopAccessControl,
} from "./desktop-access";
import { projectApiUsageRecord } from "./api-usage";
import { projectSessionTimeline } from "./session-timeline";
import { pageTranscript, readTranscriptEntry, TranscriptCursorError, windowTranscript } from "./transcript-history";
import { EventChannels } from "./event-channel";
import type { UpdateController } from "../runtime/update-contract";
import { NpmUpdateError } from "../runtime/npm-update";
import { parseUpdateAction, updateEvents } from "./update-events";
import {
  ConfigurationProjectWatchRequestError,
  type ConfigurationProjectWatches,
  type ConfigurationRefreshRequest,
  type ProjectWatchReplacement,
} from "./configuration-project-watches";
import type {
  RuntimeRestartCoordinator,
  RuntimeRestartReservation,
} from "./runtime-restart";

export interface DaemonControl {
  token: string;
  runtimeId: string;
  requestShutdown: () => void;
  reserveRestart?(): Promise<RuntimeRestartReservation>;
}

export interface RouteServices {
  bootId: string;
  webuiDist: string;
  listAllSessions: () => Promise<SessionSummaryDto[]>;
  listAgents: (cwd?: string) => Promise<AgentDto[]>;
  patchAgent: (name: string, patch: AgentConfigurationPatch) => Promise<AgentResourceDto>;
  getCompactionSettings: () => Promise<CompactionSettingsDto>;
  getProviderTimeoutSettings: () => Promise<ProviderTimeoutSettingsDto>;
  patchProviderTimeoutSettings: (patch: ProviderTimeoutSettingsPatchDto) => Promise<ProviderTimeoutSettingsDto>;
  patchCompactionSettings: (patch: CompactionSettingsPatchDto) => Promise<CompactionSettingsDto>;
  getApiUsageSettings: () => Promise<ApiUsageSettingsDto>;
  getSessionTitleSettings?: () => Promise<SessionTitleSettingsDto>;
  patchSessionTitleSettings?: (patch: SessionTitleSettingsDto) => Promise<SessionTitleSettingsDto>;
  patchApiUsageSettings: (patch: ApiUsageSettingsPatchDto) => Promise<ApiUsageSettingsDto>;
  getNetworkProxySettings: () => Promise<NetworkProxySettingsDto>;
  patchNetworkProxySettings: (patch: NetworkProxySettingsPatchDto) => Promise<NetworkProxySettingsDto>;
  testNetworkProxy: (
    request: NetworkProxyTestRequestDto,
    callerSignal?: AbortSignal,
  ) => Promise<NetworkProxyTestResultDto>;
  listModels: () => Promise<ModelOptionDto[]>;
  checkForUpdate: () => Promise<UpdateCheckDto>;
  update?: UpdateController;
  version?: string;
  renameSession: (sessionId: string, name: string) => Promise<void>;
  deleteSession: (sessionId: string, force: boolean, files?: DeletionFileGuard, expectedCwds?: readonly string[]) => Promise<void>;
  workspaces?: WorkspaceService;
  listConfigProjects: () => Promise<{ home: string; projects: Array<{ cwd: string }> }>;
  directories: DirectoryService;
  registry: ActiveSessionRegistry;
  config: ConfigFileService;
  subagentSessions: Pick<SubagentSessionService, "summaries" | "snapshot" | "statistics" | "trackUsage">;
  auth?: AuthGateway;
  providerDeletion?: ProviderDeletionService;
  configuration: Pick<LiveConfiguration, "generation" | "error" | "skillPolicy" | "subscribe">
    & Partial<Pick<LiveConfiguration, "availabilityEpoch">>;
  configurationProjectWatches: ConfigurationProjectWatches;
  logger: Logger;
  daemonControl?: DaemonControl;
  runtimeRestart?: Pick<RuntimeRestartCoordinator, "request">;
  skillMarketplace?: SkillMarketplace;
  backgroundOutput?: BackgroundOutputService;
  desktopAccess?: DesktopAccessControl;
}

export type RouteHandler = ((request: Request) => Promise<Response>) & {
  beginShutdown?: () => void;
  close?: () => Promise<void>;
  /** Authenticated scoped GET/HEAD only; the server must still validate Host/authority. */
  allowsOpaquePreviewOrigin?: (request: Request) => boolean;
};

const SSE_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
};

/**
 * Pure request routing for the Web panel. All process/filesystem access goes
 * through injected services so vitest can run every route against fakes.
 */
export function createRouteHandler(services: RouteServices): RouteHandler {
  let closing = false;
  const htmlPreviews = new HtmlPreviewService(services.directories);
  const files = new FileOperationService({ isKnownCwd: async (cwd) => {
    if (services.registry.list().some((session) => session.cwd === cwd)) return true;
    return (await services.listAllSessions()).some((session) => session.cwd === cwd);
  } });
  const channels = new EventChannels({ bootId: services.bootId, open(path) {
    if (path === "/api/config/events") return configurationEvents(services.bootId, services.configuration, services.configurationProjectWatches);
    if (path === "/api/update/events" && services.update) return updateEvents(services.update);
    const session = path.match(/^\/api\/sessions\/([^/]+)\/events$/);
    if (session) return sessionEvents(services, decodeURIComponent(session[1]!));
    const auth = path.match(/^\/api\/auth\/flows\/([^/]+)\/events$/);
    if (auth && services.auth) return authFlowSse(services, decodeURIComponent(auth[1]!));
    throw new Error("Unknown event source");
  } });
  const handler: RouteHandler = async (req) => {
    try {
      const url = new URL(req.url);
      const path = url.pathname;

      if (path === DAEMON_CONTROL_PATH && (req.method === "GET" || req.method === "POST")) {
        const control = services.daemonControl;
        if (!control || req.headers.get(DAEMON_TOKEN_HEADER) !== control.token) {
          return errorResponse(404, "Not found");
        }
        if (req.method === "GET") return jsonResponse({ runtimeId: control.runtimeId, busy: {
          code: "RUNTIME_BUSY", activeSessions: services.registry.activeWorkCount(),
          authFlowActive: services.auth ? services.auth.activeFlow() !== null : false,
        } });
        if (req.body !== null) {
          const value = await jsonBody<unknown>(req);
          if (!value || typeof value !== "object" || Array.isArray(value)) return errorResponse(400, "Invalid update control.");
          const body = value as Record<string, unknown>;
          if (body.action !== "prepare-update" || typeof body.force !== "boolean"
            || Object.keys(body).some(key => key !== "action" && key !== "force")) return errorResponse(400, "Invalid update control.");
          const busy = { code: "RUNTIME_BUSY" as const, activeSessions: services.registry.activeWorkCount(),
            authFlowActive: services.auth ? services.auth.activeFlow() !== null : false };
          if (!body.force && (busy.activeSessions > 0 || busy.authFlowActive)) return jsonResponse(busy, 409);
          // No yield between this final sample and the owner's synchronous admission fence.
        }
        control.requestShutdown();
        return jsonResponse({ ok: true });
      }

      const unauthorized = rejectUnauthorizedDesktopRequest(req, services.desktopAccess);
      if (unauthorized) return unauthorized;
      if (closing && !["GET", "HEAD"].includes(req.method)) return errorResponse(503, "The runtime is stopping.");

      if (path === "/api/events" && req.method === "GET") return channels.open();
      const channelMatch = path.match(/^\/api\/events\/([a-f0-9-]+)$/);
      if (channelMatch && req.method === "PUT") {
        const body = await jsonBody<unknown>(req);
        try {
          const result = await channels.replace(channelMatch[1]!, body);
          return result ? jsonResponse(result) : errorResponse(404, "Event channel is no longer connected");
        } catch {
          return errorResponse(400, "Invalid event subscriptions");
        }
      }

      if (req.method === "GET" && path === "/api/status") {
        return jsonResponse({
          bootId: services.bootId,
          version: services.version,
          agentDir: services.config.globalRoot,
          homeDir: services.directories.homeDir,
          sessions: await services.listAllSessions(),
          activeSessions: services.registry.listActive(),
        });
      }

      if (req.method === "POST" && path === "/api/runtime/restart") {
        const body = runtimeRestartBody(await jsonBody<unknown>(req));
        if (!services.runtimeRestart) {
          return jsonResponse({ code: "RUNTIME_RESTARTING" }, 409);
        }
        const result = await services.runtimeRestart.request(body);
        return jsonResponse(result, "accepted" in result ? 202 : 409);
      }

      if (req.method === "GET" && path === "/api/update-check") {
        return jsonResponse(await services.checkForUpdate());
      }
      if (path === "/api/update" && req.method === "GET" && services.update) return jsonResponse(services.update.snapshot());
      if (path === "/api/update/events" && req.method === "GET" && services.update) return updateEvents(services.update);
      if (path === "/api/update/action" && req.method === "POST" && services.update) {
        const request = parseUpdateAction(await jsonBody<unknown>(req));
        if (closing) return errorResponse(503, "The runtime is stopping.");
        if (services.desktopAccess) return errorResponse(409, "Use the Desktop update controls.", { code: "UPDATE_UNAVAILABLE" });
        const result = await services.update.action(request);
        return jsonResponse(result, "code" in result ? 409 : 202);
      }

      if (req.method === "GET" && path === "/api/agents") {
        return jsonResponse(await services.listAgents(url.searchParams.get("cwd") ?? undefined));
      }

      if (req.method === "GET" && path === "/api/settings/compaction") {
        return jsonResponse(await services.getCompactionSettings());
      }
      if (req.method === "GET" && path === "/api/settings/provider-timeout") {
        return jsonResponse(await services.getProviderTimeoutSettings());
      }
      if (req.method === "PATCH" && path === "/api/settings/provider-timeout") {
        return jsonResponse(await services.patchProviderTimeoutSettings(await jsonBody<ProviderTimeoutSettingsPatchDto>(req)));
      }
      if (req.method === "PATCH" && path === "/api/settings/compaction") {
        return jsonResponse(await services.patchCompactionSettings(
          await jsonBody<CompactionSettingsPatchDto>(req),
        ));
      }
      if (req.method === "GET" && path === "/api/settings/api-usage") {
        return jsonResponse(await services.getApiUsageSettings());
      }
      if (req.method === "GET" && path === "/api/settings/session-title" && services.getSessionTitleSettings) {
        return jsonResponse(await services.getSessionTitleSettings());
      }
      if (req.method === "PATCH" && path === "/api/settings/session-title" && services.patchSessionTitleSettings) {
        return jsonResponse(await services.patchSessionTitleSettings(await jsonBody<SessionTitleSettingsDto>(req)));
      }
      if (req.method === "PATCH" && path === "/api/settings/api-usage") {
        return jsonResponse(await services.patchApiUsageSettings(
          await jsonBody<ApiUsageSettingsPatchDto>(req),
        ));
      }
      if (req.method === "GET" && path === "/api/settings/network-proxy") {
        return jsonResponse(await services.getNetworkProxySettings());
      }
      if (req.method === "PATCH" && path === "/api/settings/network-proxy") {
        return jsonResponse(await services.patchNetworkProxySettings(
          await jsonBody<NetworkProxySettingsPatchDto>(req),
        ));
      }
      if (req.method === "POST" && path === "/api/settings/network-proxy/test") {
        return jsonResponse(await services.testNetworkProxy(
          await jsonBody<NetworkProxyTestRequestDto>(req),
          req.signal,
        ));
      }

      const agentConfigMatch = path.match(/^\/api\/agents\/([^/]+)$/);
      if (req.method === "PATCH" && agentConfigMatch) {
        const patch = await jsonBody<AgentConfigurationPatch>(req);
        return jsonResponse(await services.patchAgent(decodeURIComponent(agentConfigMatch[1]!), patch));
      }

      if (req.method === "GET" && path === "/api/agent-resources") {
        return jsonResponse(await listGlobalAgents(services.config));
      }

      const agentResourceMatch = path.match(/^\/api\/agent-resources\/([^/]+)$/);
      if (agentResourceMatch && req.method === "GET") {
        return jsonResponse(await readGlobalAgent(services.config, decodeURIComponent(agentResourceMatch[1]!)));
      }
      if (agentResourceMatch && req.method === "PUT") {
        const body = await jsonBody<{ content: string }>(req);
        return jsonResponse(await writeGlobalAgent(services.config, decodeURIComponent(agentResourceMatch[1]!), body.content));
      }

      if (req.method === "POST" && path === "/api/agent-resources") {
        const body = await jsonBody<{ name: string }>(req);
        return jsonResponse(await createGlobalAgent(services.config, body.name));
      }

      if (req.method === "GET" && path === "/api/skill-marketplace" && services.skillMarketplace) {
        return jsonResponse(await services.skillMarketplace.catalog(url.searchParams.get("q") ?? "", url.searchParams.get("view") ?? "all-time", req.signal));
      }
      if (req.method === "GET" && path === "/api/skill-marketplace/detail" && services.skillMarketplace) {
        return jsonResponse(await services.skillMarketplace.detail(requireQuery(url, "id"), req.signal));
      }
      if (req.method === "GET" && path === "/api/skill-marketplace/description" && services.skillMarketplace) {
        const description = await services.skillMarketplace.description(requireQuery(url, "id"), req.signal);
        return jsonResponse(url.searchParams.get("summary") === "1" ? { summary: description.summary } : description);
      }
      if (req.method === "POST" && path === "/api/skill-marketplace/install" && services.skillMarketplace) {
        return jsonResponse(await services.skillMarketplace.install(await jsonBody<unknown>(req), req.signal));
      }
      if (req.method === "GET" && path === "/api/skill-resources") {
        return jsonResponse(await listGlobalSkills(services.config, {
          skillPolicy: services.configuration.skillPolicy,
        }));
      }
      const skillResourceMatch = path.match(/^\/api\/skill-resources\/([^/]+)$/);
      if (skillResourceMatch && req.method === "GET") {
        const encodedName = skillResourceMatch[1];
        if (!encodedName) return errorResponse(404, "Not found");
        return jsonResponse(await readGlobalSkill(
          services.config,
          decodeURIComponent(encodedName),
          { skillPolicy: services.configuration.skillPolicy },
        ));
      }
      if (skillResourceMatch && req.method === "PUT") {
        const encodedName = skillResourceMatch[1];
        if (!encodedName) return errorResponse(404, "Not found");
        const body = await jsonBody<{ content: string }>(req);
        return jsonResponse(await writeGlobalSkill(
          services.config,
          decodeURIComponent(encodedName),
          body.content,
          { skillPolicy: services.configuration.skillPolicy },
        ));
      }
      if (skillResourceMatch && req.method === "PATCH") {
        const body = await jsonBody<unknown>(req);
        if (!isObject(body) || Object.keys(body).length !== 1 || typeof body.enabled !== "boolean") {
          throw new BodyError("Skill state requires only an enabled boolean");
        }
        return jsonResponse(await patchGlobalSkill(services.config, decodeURIComponent(skillResourceMatch[1]!), body.enabled, {
          skillPolicy: services.configuration.skillPolicy,
        }));
      }
      if (skillResourceMatch && req.method === "DELETE") {
        return jsonResponse(await deleteGlobalSkill(services.config, decodeURIComponent(skillResourceMatch[1]!), {
          skillPolicy: services.configuration.skillPolicy,
        }));
      }

      if (req.method === "GET" && path === "/api/models") {
        return jsonResponse({ models: await services.listModels() });
      }

      if (req.method === "GET" && path === "/api/directories/roots") {
        return jsonResponse({ roots: services.directories.listRoots() });
      }

      if (req.method === "GET" && path === "/api/directories") {
        return jsonResponse(services.directories.list(url.searchParams.get("path") ?? undefined));
      }

      if (req.method === "POST" && path === "/api/directories") {
        const body = await jsonBody<{ path: string }>(req);
        if (typeof body.path !== "string" || !body.path) return errorResponse(400, "path is required");
        return jsonResponse({ path: services.directories.createDirectory(body.path) });
      }

      if (req.method === "GET" && path === "/api/entries") {
        return jsonResponse(services.directories.listEntries(url.searchParams.get("path") ?? undefined));
      }

      if (req.method === "GET" && path === "/api/file") {
        return jsonResponse(services.directories.readFile(requireQuery(url, "path")));
      }

      if (req.method === "POST" && path === HTML_PREVIEW_PATH) {
        fileQuery(url, []);
        const body = await jsonBody<unknown>(req);
        if (!isObject(body) || Object.keys(body).length !== 1 || typeof body.path !== "string") {
          throw new BodyError("HTML preview requires only a path string");
        }
        return jsonResponse(htmlPreviews.create(body.path));
      }
      const previewRelease = path.match(/^\/api\/file\/preview\/([a-f0-9]{64})$/u);
      if (req.method === "DELETE" && previewRelease) {
        fileQuery(url, []);
        htmlPreviews.release(previewRelease[1]!);
        return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
      }
      if (path.startsWith(`${HTML_PREVIEW_PATH}/`)) {
        const previewResource = await htmlPreviews.resource(req);
        if (previewResource) return previewResource;
      }

      if (req.method === "GET" && path === "/api/file/raw") {
        fileQuery(url, ["path", "download", "revision"]);
        const download = url.searchParams.get("download");
        if (download !== null && download !== "1") throw new BodyError("download must be 1");
        return await rawFileResponse(services.directories, requireQuery(url, "path"), req.headers.get("range"), download === "1");
      }

      if (req.method === "PUT" && path === "/api/file/upload") {
        fileQuery(url, ["cwd", "directory", "name"]);
        if (req.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/octet-stream") {
          throw new BodyError("Content-Type must be application/octet-stream", 415);
        }
        return jsonResponse(await files.upload({ cwd: requireQuery(url, "cwd"), directory: requireQuery(url, "directory"), name: requireQuery(url, "name") }, {
          body: req.body, signal: req.signal, contentLength: req.headers.get("content-length"),
        }), 201);
      }

      if (req.method === "POST" && path === "/api/file/rename") {
        fileQuery(url, []);
        const body = await jsonBody<unknown>(req);
        if (!isObject(body) || Object.keys(body).some((key) => !["cwd", "path", "name"].includes(key))
          || typeof body.cwd !== "string" || typeof body.path !== "string" || typeof body.name !== "string") {
          throw new BodyError("Rename requires cwd, path and name strings");
        }
        return jsonResponse(await files.rename({ cwd: body.cwd, path: body.path, name: body.name }, req.signal));
      }

      if (req.method === "POST" && path === "/api/sessions") {
        const body = await jsonBody<{ cwd: string }>(req);
        return await createSession(services, body);
      }

      if (req.method === "POST" && path === "/api/sessions/open") {
        const body = await jsonBody<{ path: string }>(req);
        return await openSession(services, body);
      }

      const workspaceAction = path.match(/^\/api\/workspaces\/(validate|rename|relocate)$/);
      if (services.workspaces && (req.method === "POST" && workspaceAction || req.method === "DELETE" && path === "/api/workspaces")) {
        const body = await jsonBody<unknown>(req);
        const action = workspaceAction?.[1] ?? "delete";
        const extra = action === "rename" ? "name" : action === "relocate" ? "directory" : undefined;
        if (!isObject(body) || typeof body.cwd !== "string" || !body.cwd
          || (body.force !== undefined && typeof body.force !== "boolean")
          || (extra && (typeof body[extra] !== "string" || !body[extra]))
          || Object.keys(body).some((key) => key !== "cwd" && key !== "force" && key !== extra
            && !(action === "delete" && key === "expectedCwds"))) {
          throw new BodyError("Invalid workspace operation");
        }
        if (action === "validate") return jsonResponse(await services.workspaces.validate(body.cwd));
        const cwd = body.cwd;
        const workspaces = services.workspaces;
        if (action === "delete") return jsonResponse(await workspaces.delete(cwd, body.force === true,
          (cwds, run) => files.withWorkspaceMutation(cwds, run), deletionExpectedCwds(body.expectedCwds)));
        const scopes = action === "rename" ? [cwd, join(dirname(cwd), body.name as string)]
          : action === "relocate" ? [cwd, body.directory as string] : [cwd];
        return jsonResponse(await files.withWorkspaceMutation(scopes, () => {
          if (action === "rename") return workspaces.rename(cwd, body.name as string, body.force === true);
          return workspaces.relocate(cwd, body.directory as string, body.force === true);
        }));
      }

      if (req.method === "GET" && path === "/api/active-sessions") {
        return jsonResponse({ sessions: services.registry.listActive() });
      }

      const deleteMatch = path.match(/^\/api\/sessions\/([^/]+)$/);
      if (req.method === "DELETE" && deleteMatch) {
        const body = await jsonBody<unknown>(req);
        if (!isObject(body) || Object.keys(body).some((key) => key !== "force" && key !== "expectedCwds")
          || ("force" in body && typeof body.force !== "boolean")) {
          throw new BodyError("Session deletion requires an object with optional boolean force");
        }
        await services.deleteSession(deleteMatch[1]!, body.force === true,
          (cwds, run) => files.withWorkspaceMutation(cwds, run), deletionExpectedCwds(body.expectedCwds));
        return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
      }

      const touchMatch = path.match(/^\/api\/sessions\/([^/]+)\/touch$/);
      if (req.method === "POST" && touchMatch) {
        if (services.workspaces) requireWorkspaceDirectory(services.directories, await services.registry.getCwd(touchMatch[1]!));
        await services.registry.touch(touchMatch[1]!);
        return jsonResponse({ ok: true });
      }

      const statisticsMatch = path.match(/^\/api\/sessions\/([^/]+)\/statistics$/);
      if (req.method === "GET" && statisticsMatch) {
        return jsonResponse(await services.subagentSessions.statistics(statisticsMatch[1]!));
      }

      const childSnapshotMatch = path.match(/^\/api\/sessions\/([^/]+)\/subagents\/([^/]+)\/snapshot$/);
      if (req.method === "GET" && childSnapshotMatch) {
        const parent = decodeURIComponent(childSnapshotMatch[1]!);
        const child = decodeURIComponent(childSnapshotMatch[2]!);
        const snapshot = await services.subagentSessions.snapshot(parent, child);
        const retry = services.registry.retryState(parent, child);
        return jsonResponse(windowTranscript(`${parent}/${child}`, {
          ...snapshot,
          subagents: services.registry.retrySummaries(parent, snapshot.subagents),
          automaticRetry: retry.automaticRetry,
          llmRecovery: retry.llmRecovery,
        }));
      }

      const historyMatch = path.match(/^\/api\/sessions\/([^/]+)(?:\/subagents\/([^/]+))?\/history(?:\/([^/]+))?$/);
      if (req.method === "GET" && historyMatch) {
        const parent = decodeURIComponent(historyMatch[1]!);
        const child = historyMatch[2] === undefined ? undefined : decodeURIComponent(historyMatch[2]);
        const source = child === undefined
          ? await services.registry.snapshot(parent)
          : await services.subagentSessions.snapshot(parent, child);
        if (historyMatch[3] !== undefined) {
          const entry = readTranscriptEntry(source, decodeURIComponent(historyMatch[3]));
          return entry === undefined ? errorResponse(404, "Transcript entry is no longer available") : jsonResponse(entry);
        }
        return jsonResponse(pageTranscript(child === undefined ? parent : `${parent}/${child}`, source, url.searchParams.get("cursor") ?? undefined));
      }

      const sessionMatch = path.match(/^\/api\/sessions\/([^/]+)\/snapshot$/);
      if (req.method === "GET" && sessionMatch) {
        const sessionId = sessionMatch[1]!;
        const [snapshot, subagents, apiUsage] = await Promise.all([
          services.registry.snapshot(sessionId),
          services.subagentSessions.summaries(sessionId),
          services.subagentSessions.statistics(sessionId),
        ]);
        return jsonResponse(windowTranscript(sessionId, {
          ...snapshot, subagents: services.registry.retrySummaries(sessionId, subagents), apiUsage,
        }));
      }

      const eventsMatch = path.match(/^\/api\/sessions\/([^/]+)\/events$/);
      if (req.method === "GET" && eventsMatch) {
        return sessionEvents(services, eventsMatch[1]!);
      }

      const deliveryMatch = path.match(/^\/api\/sessions\/([^/]+)\/deliverables$/);
      if (req.method === "GET" && deliveryMatch) {
        fileQuery(url, []);
        const id = decodeURIComponent(deliveryMatch[1]!);
        const source = services.registry.deliverySource(id, req.signal);
        return jsonResponse(await sessionDeliverables(source, req.signal));
      }

      const fileReferencesMatch = path.match(/^\/api\/sessions\/([^/]+)\/file-references\/resolve$/);
      if (req.method === "POST" && fileReferencesMatch) {
        fileQuery(url, []);
        const references = validateFileReferences(await jsonBody<unknown>(req));
        const cwd = await services.registry.getCwd(fileReferencesMatch[1]!);
        return jsonResponse(await resolveFileReferences(cwd, references, req.signal));
      }

      const fileWatchesMatch = path.match(/^\/api\/sessions\/([^/]+)\/file-watches\/([^/]+)$/);
      if (req.method === "PUT" && fileWatchesMatch) {
        const body = await jsonBody<{ revision: unknown; directories: unknown }>(req);
        if (!Number.isSafeInteger(body.revision) || (body.revision as number) < 0) {
          return errorResponse(400, "revision must be a non-negative safe integer");
        }
        if (!Array.isArray(body.directories) || !body.directories.every((directory) => typeof directory === "string")) {
          return errorResponse(400, "directories must be an array of paths");
        }
        const applied = services.registry.replaceFileWatchLease(
          fileWatchesMatch[1]!,
          fileWatchesMatch[2]!,
          body.revision as number,
          body.directories as string[],
        );
        return jsonResponse({ ok: true, applied });
      }

      const outputMatch = path.match(/^\/api\/sessions\/([^/]+)\/background\/([^/]+)\/output$/);
      if (req.method === "GET" && outputMatch) {
        fileQuery(url, ["cursor", "limit"]);
        const input: { cursor?: number; limit?: number } = {};
        for (const key of ["cursor", "limit"] as const) {
          const text = url.searchParams.get(key);
          if (text === null) continue;
          if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) throw new BackgroundOutputError(400, "SHELL_OUTPUT_INVALID");
          input[key] = Number(text);
        }
        if (!services.backgroundOutput) throw new BackgroundOutputError();
        return jsonResponse(await services.backgroundOutput.read(decodeURIComponent(outputMatch[1]!), decodeURIComponent(outputMatch[2]!), input));
      }

      const outputWatches = path.match(/^\/api\/sessions\/([^/]+)\/background-output-watches\/([^/]+)$/);
      if (req.method === "PUT" && outputWatches) {
        fileQuery(url, []);
        const body = await jsonBody<unknown>(req);
        if (!isObject(body) || Object.keys(body).length !== 2 || !Number.isSafeInteger(body.revision)
          || (body.revision as number) < 0 || !Array.isArray(body.taskIds) || body.taskIds.length > 16
          || !body.taskIds.every((id) => typeof id === "string")) throw new BackgroundOutputError(400, "SHELL_OUTPUT_INVALID");
        if (!services.backgroundOutput) throw new BackgroundOutputError();
        return jsonResponse(await services.backgroundOutput.replaceLease(decodeURIComponent(outputWatches[1]!), decodeURIComponent(outputWatches[2]!), body.revision as number, body.taskIds));
      }

      const messagesMatch = path.match(/^\/api\/sessions\/([^/]+)\/messages$/);
      if (req.method === "POST" && messagesMatch) {
        const body = await jsonBody<{ message: string }>(req);
        if (!body.message || typeof body.message !== "string") {
          return errorResponse(400, "message is required");
        }
        if (services.workspaces) requireWorkspaceDirectory(services.directories, await services.registry.getCwd(messagesMatch[1]!));
        const disposition = await services.registry.prompt(messagesMatch[1]!, body.message);
        return jsonResponse(disposition === "handled" ? { ok: true, handled: true } : { ok: true });
      }

      const retryMatch = path.match(/^\/api\/sessions\/([^/]+)\/retry$/);
      const backgroundMatch = path.match(/^\/api\/sessions\/([^/]+)\/background(?:\/([^/]+)\/cancel)?$/);
      if (backgroundMatch && (req.method === "GET" || req.method === "POST")) {
        const root = decodeURIComponent(backgroundMatch[1]!);
        const taskId = backgroundMatch[2] ? decodeURIComponent(backgroundMatch[2]) : undefined;
        if (req.method === "GET" && !taskId) {
          return jsonResponse({ tasks: await services.registry.backgroundTasks(root) });
        }
        if (req.method === "POST") {
          const body = await jsonBody<unknown>(req);
          if (!isObject(body) || Object.keys(body).length !== 0) {
            return errorResponse(400, "Background controls accept an empty object.");
          }
          if (taskId) await services.registry.cancelBackground(root, taskId);
          else await services.registry.promoteBackground(root);
          return jsonResponse({ ok: true });
        }
      }
      if (req.method === "POST" && retryMatch) {
        const body = await jsonBody<unknown>(req);
        if (!isObject(body) || Object.keys(body).length !== 2
          || typeof body.targetSessionId !== "string" || !body.targetSessionId.trim()
          || typeof body.failureId !== "string" || !body.failureId.trim()) {
          return errorResponse(400, "targetSessionId and failureId are required; no other fields are accepted.");
        }
        const root = retryMatch[1]!;
        if (services.workspaces) requireWorkspaceDirectory(services.directories, await services.registry.getCwd(root));
        return jsonResponse(await services.registry.retry(root, body.targetSessionId, body.failureId), 202);
      }

      const commandsMatch = path.match(/^\/api\/sessions\/([^/]+)\/commands$/);
      if (req.method === "GET" && commandsMatch) {
        const commands = await services.registry.getCommands(commandsMatch[1]!);
        return jsonResponse({
          commands: commands.map((command) => ({
            name: command.name.startsWith("skill:") ? command.name.slice("skill:".length) : command.name,
            source: command.source,
            ...(command.description !== undefined ? { description: command.description } : {}),
            ...(command.requiresPrefix !== undefined ? { requiresPrefix: command.requiresPrefix } : {}),
          })),
        });
      }

      const contextMatch = path.match(/^\/api\/sessions\/([^/]+)\/context(?:\/(item|preview|apply))?$/);
      if (contextMatch) {
        const id = contextMatch[1]!;
        const action = contextMatch[2];
        if (req.method === "GET" && !action) return jsonResponse(await services.registry.getContext(id));
        if (req.method === "GET" && action === "item") {
          const revision = url.searchParams.get("revision");
          const itemId = url.searchParams.get("itemId");
          const view = url.searchParams.get("view");
          const rawOffset = url.searchParams.get("offset") ?? "0";
          const offset = Number(rawOffset);
          if (!revision || revision.length > 256 || !itemId || itemId.length > 512 || (view !== "original" && view !== "current")
            || !/^\d+$/.test(rawOffset) || !Number.isSafeInteger(offset)) throw new ContextManagementError("CONTEXT_INVALID");
          return jsonResponse(await services.registry.getContextItem(id, revision, itemId, view, offset));
        }
        if (req.method === "POST" && (action === "preview" || action === "apply")) {
          const body = parseContextEditRequest(await jsonBody<unknown>(req));
          return jsonResponse(await (action === "preview" ? services.registry.previewContext(id, body) : services.registry.applyContext(id, body)));
        }
        return errorResponse(405, "Method not allowed");
      }

      const treeMatch = path.match(/^\/api\/sessions\/([^/]+)\/tree$/);
      if (req.method === "GET" && treeMatch) {
        const { tree, ...state } = await services.registry.getTree(treeMatch[1]!);
        return jsonResponse({ tree: flattenMessageTree(tree, { preview: url.searchParams.get("preview") === "1" }), ...state });
      }

      const treeNavigateMatch = path.match(/^\/api\/sessions\/([^/]+)\/tree\/navigate$/);
      if (req.method === "POST" && treeNavigateMatch) {
        const body = await jsonBody<{
          entryId: unknown;
          summarize?: unknown;
          customInstructions?: unknown;
        }>(req);
        if (typeof body.entryId !== "string" || !body.entryId) return errorResponse(400, "entryId is required");
        if (body.summarize !== undefined && typeof body.summarize !== "boolean") {
          return errorResponse(400, "summarize must be a boolean");
        }
        if (body.customInstructions !== undefined && typeof body.customInstructions !== "string") {
          return errorResponse(400, "customInstructions must be a string");
        }
        const options = {
          ...(body.summarize !== undefined ? { summarize: body.summarize } : {}),
          ...(body.customInstructions !== undefined ? { customInstructions: body.customInstructions } : {}),
        };
        return jsonResponse(await services.registry.navigateTree(
          treeNavigateMatch[1]!,
          body.entryId,
          Object.keys(options).length > 0 ? options : undefined,
        ));
      }

      const compactMatch = path.match(/^\/api\/sessions\/([^/]+)\/compact$/);
      if (req.method === "POST" && compactMatch) {
        const body = await jsonBody<{ customInstructions?: unknown }>(req);
        if (body.customInstructions !== undefined && typeof body.customInstructions !== "string") {
          return errorResponse(400, "customInstructions must be a string");
        }
        return jsonResponse(await services.registry.compact(compactMatch[1]!, body.customInstructions));
      }

      const sessionNameMatch = path.match(/^\/api\/sessions\/([^/]+)\/name$/);
      if (req.method === "PUT" && sessionNameMatch) {
        const body = await jsonBody<{ name: unknown }>(req);
        if (typeof body.name !== "string") return errorResponse(400, "name (string) is required");
        await services.renameSession(sessionNameMatch[1]!, body.name);
        return jsonResponse({ ok: true });
      }

      const actionMatch = path.match(/^\/api\/sessions\/([^/]+)\/(abort|stop|restart)$/);
      if (req.method === "POST" && actionMatch) {
        const id = actionMatch[1]!;
        const action = actionMatch[2]!;
        if (action === "abort") {
          await services.registry.abort(id);
        } else if (action === "stop") {
          await services.registry.stop(id);
        } else {
          return jsonResponse(await services.registry.restart(id));
        }
        return jsonResponse({ ok: true });
      }

      if (path === "/api/config" && req.method === "GET") {
        return jsonResponse(
          await services.config.list(configFileParams(url)),
        );
      }

      if (path === "/api/config/events" && req.method === "GET") {
        return configurationEvents(services.bootId, services.configuration, services.configurationProjectWatches);
      }

      const projectWatchMatch = path.match(/^\/api\/config\/project-watches\/([^/]+)$/);
      if (projectWatchMatch && req.method === "PUT") {
        const body = await jsonBody<ProjectWatchReplacement>(req);
        const leaseId = projectWatchMatch[1];
        if (!leaseId) return errorResponse(404, "Not found");
        return jsonResponse(await services.configurationProjectWatches.replace(
          decodeURIComponent(leaseId),
          body,
        ));
      }

      if (path === "/api/config/refresh" && req.method === "POST") {
        const body = await jsonBody<ConfigurationRefreshRequest>(req);
        return jsonResponse(await services.configurationProjectWatches.refresh(body));
      }

      if (path === "/api/config/file" && req.method === "GET") {
        const params = configFileParams(url);
        return jsonResponse({
          path: params.path,
          content: await services.config.read({ scope: params.scope, cwd: params.cwd, path: requireQuery(url, "path") }),
        });
      }

      if (path === "/api/config/file" && req.method === "PUT") {
        const body = await jsonBody<{ scope: ConfigScope; cwd?: string; path: string; content: string }>(req);
        const configuration = await services.config.write(body);
        return jsonResponse({
          ok: true,
          ...(configuration && typeof configuration === "object" ? { configuration } : {}),
        });
      }

      if (path === "/api/config/directory" && req.method === "POST") {
        const body = await jsonBody<{ scope: ConfigScope; cwd?: string; path?: string }>(req);
        await services.config.createDirectory(body);
        return jsonResponse({ ok: true });
      }

      if (path === "/api/config/projects" && req.method === "GET") {
        return jsonResponse(await services.listConfigProjects());
      }

      if (services.auth) {
        const providerDeleteMatch = path.match(/^\/api\/auth\/providers\/([^/]+)$/);
        if (req.method === "DELETE" && providerDeleteMatch) {
          if (!services.providerDeletion) return errorResponse(404, "Not found");
          const providerId = providerDeleteMatch[1];
          if (!providerId) return errorResponse(404, "Not found");
          return jsonResponse(await services.providerDeletion.delete(decodeURIComponent(providerId)));
        }
        if (req.method === "GET" && path === "/api/auth/providers") {
          const providers = await services.auth.listProviders();
          return jsonResponse({ providers } satisfies AuthProvidersResponseDto);
        }

        if (req.method === "POST" && path === "/api/auth/login") {
          const body = await jsonBody<AuthLoginRequestDto>(req);
          if (
            !body.providerId ||
            (body.type !== "api_key" && body.type !== "oauth")
          ) {
            return errorResponse(400, "providerId and type (api_key|oauth) are required");
          }
          const flowId = randomUUID();
          try {
            await services.auth.preflight({ flowId, providerId: body.providerId, type: body.type });
          } catch (err) {
            if (err instanceof AuthGatewayError) {
              if (err.status === 409) {
                return errorResponse(409, err.message, { activeFlowId: services.auth.activeFlow() });
              }
              return errorResponse(err.status, err.message);
            }
            throw err;
          }
          void services.auth
            .runFlow({ flowId, providerId: body.providerId, type: body.type })
            .catch((err) => {
              services.logger.error(`auth flow ${flowId} crashed`, { error: String(err) });
            });
          return jsonResponse({ flowId } as { flowId: string }, 202);
        }

        if (req.method === "GET" && path.startsWith("/api/auth/flows/") && path.endsWith("/events")) {
          const flowId = decodeURIComponent(
            path.slice("/api/auth/flows/".length, -"/events".length),
          );
          const store = services.auth.store();
          if (!store.get(flowId)) return errorResponse(404, `unknown flow: ${flowId}`);
          return authFlowSse(services, flowId);
        }

        if (req.method === "POST" && path.startsWith("/api/auth/flows/") && path.endsWith("/respond")) {
          const flowId = decodeURIComponent(
            path.slice("/api/auth/flows/".length, -"/respond".length),
          );
          const store = services.auth.store();
          const rec = store.get(flowId);
          if (!rec) return errorResponse(404, `unknown flow: ${flowId}`);
          if (rec.terminated) return errorResponse(410, "flow already terminated");
          if (!rec.pendingPrompt) {
            return errorResponse(409, "no prompt pending", { expected: null });
          }
          const body = await jsonBody<AuthRespondRequestDto>(req);
          if (typeof body.value !== "string") return errorResponse(400, "value (string) is required");
          const ok = store.resolveRespond(flowId, body.value);
          if (!ok) return errorResponse(409, "no prompt pending");
          return jsonResponse({ ok: true });
        }

        if (req.method === "POST" && path.startsWith("/api/auth/flows/") && path.endsWith("/cancel")) {
          const flowId = decodeURIComponent(
            path.slice("/api/auth/flows/".length, -"/cancel".length),
          );
          const store = services.auth.store();
          if (!store.get(flowId)) return errorResponse(404, `unknown flow: ${flowId}`);
          store.cancel(flowId);
          return jsonResponse({ ok: true });
        }

        if (req.method === "POST" && path === "/api/auth/logout") {
          const body = await jsonBody<AuthLogoutRequestDto>(req);
          if (!body.providerId) return errorResponse(400, "providerId is required");
          try {
            await services.auth.logout(body.providerId);
          } catch (err) {
            if (err instanceof AuthGatewayError) return errorResponse(err.status, err.message);
            throw err;
          }
          return jsonResponse({ ok: true });
        }
      }

      if (req.method === "GET") {
        const assetPath = path === "/" ? "index.html" : path.replace(/^\//, "");
        const file =
          bundledFilePath(`webui/dist/${assetPath}`) ?? join(services.webuiDist, assetPath);
        try {
          const content = readFileSync(file);
          return new Response(content, { headers: { "Content-Type": contentType(file) } });
        } catch {
          return new Response("Not found", { status: 404 });
        }
      }

      return new Response("Not found", { status: 404 });
    } catch (error) {
      if (error instanceof NpmUpdateError) return errorResponse(error.status, error.message, { code: error.code });
      if (error instanceof BackgroundOutputError) return errorResponse(error.status, error.message, { code: error.code });
      if (error instanceof ContextManagementError) return errorResponse(error.status, error.message, { code: error.code });
      if (/^\/api\/sessions\/[^/]+\/context(?:\/|$)/.test(new URL(req.url).pathname)) {
        if (error instanceof UnknownSessionError) return errorResponse(404, "Root session context is unavailable.", { code: "CONTEXT_UNAVAILABLE" });
        if (error instanceof SessionLifecycleConflictError || error instanceof SessionRegistryShuttingDownError) {
          const conflict = new ContextManagementError("CONTEXT_BUSY");
          return errorResponse(conflict.status, conflict.message, { code: conflict.code });
        }
        if (error instanceof BodyError) {
          const invalid = new ContextManagementError(error.status === 413 ? "CONTEXT_TOO_LARGE" : "CONTEXT_INVALID");
          return errorResponse(error.status, invalid.message, { code: invalid.code });
        }
      }
      if (error instanceof FileOperationError) return errorResponse(error.status, error.message, { code: error.code });
      if (error instanceof WorkspaceError) return errorResponse(error.status, error.message, { code: error.code, cwd: error.cwd });
      if (error instanceof WorkspaceBusyError) return errorResponse(409, error.message, { code: error.code, affectedCwds: error.affectedCwds });
      if (error instanceof ConfigPathError) return errorResponse(403, error.message);
      if (error instanceof ConfigServiceError) {
        return errorResponse(error.status, error.message, error.code ? { code: error.code } : undefined);
      }
      if (error instanceof DirectoryServiceError) return errorResponse(error.status, error.message);
      if (error instanceof ExtensionGuardError) return errorResponse(400, error.message);
      if (error instanceof UnknownSessionError) return errorResponse(404, error.message);
      if (error instanceof TranscriptCursorError) return errorResponse(409, error.message, { code: "HISTORY_CHANGED" });
      if (error instanceof SessionBusyError) return errorResponse(409, error.message, { code: error.code, affectedCwds: error.affectedCwds });
      if (error instanceof SessionHistoryConflictError) return errorResponse(409,
        error.message || "Session history identities cannot be verified. Check the recorded session paths before retrying.", { code: error.code });
      if (error instanceof SessionLifecycleConflictError
        || error instanceof SessionRegistryShuttingDownError) {
        return errorResponse(409, "Session history or lifecycle changed. Refresh and try again.");
      }
      if (error instanceof UnknownFileWatchLeaseError) return errorResponse(404, error.message);
      if (error instanceof FileWatchPathError) return errorResponse(400, error.message);
      if (error instanceof SubagentSessionNotFoundError) return errorResponse(404, error.message);
      if (error instanceof BodyError) return errorResponse(error.status, error.message);
      if (error instanceof ConfigurationProjectWatchRequestError) {
        return errorResponse(error.status, error.message);
      }
      if (error instanceof ConfigurationUnavailableError) {
        return configurationUnavailableResponse(error);
      }
      if (error instanceof ModelRequestError) {
        return errorResponse(409, error.message, { code: error.code });
      }
      if (error instanceof LlmRetryError) return errorResponse(409, error.message, { code: error.code });
      if (error instanceof ProviderDeletionError) {
        return errorResponse(error.status, error.message);
      }
      if (error instanceof SessionStartError) {
        const cause = error.originalError;
        services.logger.error("session start failed", {
          error: cause instanceof Error ? (cause.stack ?? cause.message) : String(cause),
        });
        return cause instanceof ConfigurationUnavailableError
          ? configurationUnavailableResponse(cause)
          : errorResponse(
          500,
          "Unable to start the session. Check the EasyResearch log and verify the project and model settings.",
          { code: "SESSION_START_FAILED" },
        );
      }
      return errorResponse(500, "Internal server error");
    }
  };
  handler.allowsOpaquePreviewOrigin = (request) => services.desktopAccess !== undefined
    && request.headers.get("origin") === "null"
    && request.headers.get(DESKTOP_ACCESS_HEADER) === services.desktopAccess.token
    && htmlPreviews.isValidResourceRequest(request);
  handler.close = async () => {
    closing = true;
    htmlPreviews.close();
    services.backgroundOutput?.close();
    const results = await Promise.allSettled([files.close(), channels.close(), services.skillMarketplace?.close(), services.update?.close()]);
    const errors = results.filter((result): result is PromiseRejectedResult => result.status === "rejected").map((result) => result.reason);
    if (errors.length) throw new AggregateError(errors, "Route cleanup failed");
  };
  handler.beginShutdown = () => { closing = true; };
  return handler;
}

async function createSession(
  services: RouteServices,
  body: { cwd: string },
): Promise<Response> {
  if (!body.cwd) throw new BodyError("cwd is required");
  const cwd = requireWorkspaceDirectory(services.directories, body.cwd);
  try {
    return jsonResponse(await services.registry.create({ cwd }));
  } catch (error) {
    if (error instanceof ExtensionGuardError) throw error;
    throw new SessionStartError(error);
  }
}

async function openSession(
  services: RouteServices,
  body: { path: string },
): Promise<Response> {
  if (!body.path) throw new BodyError("path is required");
  const sessions = await services.listAllSessions();
  const session = sessions.find((s) => s.path === body.path);
  if (!session) throw new UnknownSessionError(`Unknown session path: ${body.path}`);
  requireWorkspaceDirectory(services.directories, session.cwd);
  try {
    const dto: ActiveSessionDto = await services.registry.open({
      cwd: session.cwd,
      sessionPath: session.path,
      sessionId: session.id,
    });
    return jsonResponse(dto);
  } catch (error) {
    if (error instanceof ExtensionGuardError || error instanceof UnknownSessionError
      || error instanceof SessionHistoryConflictError || error instanceof SessionLifecycleConflictError
      || error instanceof SessionRegistryShuttingDownError) throw error;
    throw new SessionStartError(error);
  }
}

class SessionStartError extends Error {
  constructor(readonly originalError: unknown) {
    super("Session runtime construction failed");
  }
}

/**
 * Validate the single-range request, then let Bun derive wire length and ranges
 * from the file it opens. Slicing the body or setting range metadata here would
 * mix an earlier path stat with a replacement file opened after this returns.
 */
async function rawFileResponse(directories: DirectoryService, path: string, rangeHeader: string | null, download = false): Promise<Response> {
  const descriptor = directories.describeFile(path);
  try {
    parseByteRange(rangeHeader, descriptor.size);
    return new Response(await directories.readFileBody(path, null), {
      headers: {
        ...rawFileHeaders(descriptor.mimeType, basename(path), download),
        // Bun adds this header itself when it applies a Range request.
        ...(rangeHeader === null ? { "Accept-Ranges": "bytes" } : {}),
      },
    });
  } catch (error) {
    if (error instanceof RawFileRangeError) return rangeErrorResponse(descriptor);
    throw error;
  }
}

/** Bun opens file-backed bodies after the route's try/catch has returned. */
export function rawFileErrorResponse(error: unknown): Response {
  if (error && typeof error === "object" && "path" in error && typeof error.path === "string"
    && "syscall" in error && (error.syscall === "open" || error.syscall === "read")) {
    const failure = fileServiceError(error, error.path);
    if (failure) return errorResponse(failure.status, failure.message);
  }
  return errorResponse(500, "Internal server error");
}

function rangeErrorResponse(descriptor: RawFileDescriptor): Response {
  return new Response(JSON.stringify({ error: "Invalid byte range" }), {
    status: 416,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Range": `bytes */${descriptor.size}`,
      "Cache-Control": "no-store",
    },
  });
}

function sessionEvents(services: RouteServices, id: string): Response {
  const { registry, logger, subagentSessions } = services;
  const encoder = new TextEncoder();
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  let unsubscribe: (() => void) | null = null;
  let fileWatchLeaseId: string | null = null;
  let snapshotAcquired = false;
  let initialized = false;
  let cancelled = false;
  let deleted = false;
  const preBarrierSupplements: unknown[] = [];
  const postBarrierEvents: unknown[] = [];
  const send = (controller: ReadableStreamDefaultController<Uint8Array>, event: unknown): void => {
    controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
  };
  const publishOrQueue = (event: unknown): void => {
    if (cancelled || deleted) return;
    if (isObject(event) && (event.type === "session_deleted" || event.type === "session_relocated")) {
      // Terminal deletion wins even when a now-invalid hydration never resolves.
      deleted = true;
      preBarrierSupplements.length = 0;
      postBarrierEvents.length = 0;
      if (controllerRef) send(controllerRef, event);
      return;
    }
    if (!initialized) {
      if (snapshotAcquired) postBarrierEvents.push(event);
      else if (isPreBarrierSupplement(event)) preBarrierSupplements.push(event);
      return;
    }
    if (controllerRef) send(controllerRef, event);
  };
  let usageRefreshTail = Promise.resolve();
  const refreshUsage = (record: ApiUsageRecordDto): void => {
    usageRefreshTail = usageRefreshTail
      .then(async () => {
        if (cancelled || deleted) return;
        const statistics = await subagentSessions.trackUsage(id, record);
        publishOrQueue({ type: "api_usage_changed", statistics });
      })
      .catch(() => {
        logger.warn("api usage projection refresh failed", { sessionId: id });
      });
  };
  const disconnect = (): void => {
    if (cancelled) return;
    cancelled = true;
    preBarrierSupplements.length = 0;
    postBarrierEvents.length = 0;
    const stopListening = unsubscribe;
    unsubscribe = null;
    const leaseId = fileWatchLeaseId;
    fileWatchLeaseId = null;
    if (leaseId) {
      services.backgroundOutput?.releaseLease(id, leaseId);
      registry.releaseFileWatchLease(id, leaseId);
    }
    stopListening?.();
    controllerRef = null;
    logger.info("sse disconnected", { sessionId: id });
  };
  try {
    unsubscribe = registry.subscribe(id, (event) => {
      if (cancelled) return;
      const enrichedPrivateEvent = withApiUsageRecord(event, id);
      const publicEvent = publicSessionEvent(enrichedPrivateEvent);
      if (publicEvent === undefined) return;
      publishOrQueue(publicEvent);
      const usageRecord = trackedUsageRecord(publicEvent);
      if (usageRecord !== undefined) refreshUsage(usageRecord);
    });
    fileWatchLeaseId = registry.acquireFileWatchLease(id);
    services.backgroundOutput?.acquireLease(id, fileWatchLeaseId);
  } catch {
    if (fileWatchLeaseId) {
      services.backgroundOutput?.releaseLease(id, fileWatchLeaseId);
      registry.releaseFileWatchLease(id, fileWatchLeaseId);
      fileWatchLeaseId = null;
    }
    unsubscribe?.();
    unsubscribe = null;
    throw new UnknownSessionError(`Unknown session: ${id}`);
  }
  logger.info("sse connected", { sessionId: id });
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      Promise.all([
        registry.snapshot(id, () => {
          snapshotAcquired = true;
        }),
        subagentSessions.summaries(id),
        subagentSessions.statistics(id),
      ]).then(
        ([snapshot, subagents, apiUsage]) => {
          if (cancelled || deleted) return;
          send(controller, { type: "snapshot", ...windowTranscript(id, {
            ...snapshot, subagents: registry.retrySummaries(id, subagents), apiUsage,
          }), fileWatchLeaseId });
          // Retry replacements have an authoritative snapshot. A pre-barrier
          // available/cleared frame must not roll it back after hydration.
          for (const event of preBarrierSupplements) {
            if (!isLlmRetryStateEnvelope(event)) send(controller, event);
          }
          for (const event of postBarrierEvents) send(controller, event);
          preBarrierSupplements.length = 0;
          postBarrierEvents.length = 0;
          initialized = true;
        },
        async (error) => {
          // Stop can invalidate hydration before the owned unlink finishes.
          await registry.deletionCompletion(id)?.catch(() => {});
          if (cancelled || deleted) return;
          send(controller, { type: "error", error: String(error) });
          disconnect();
          controller.close();
        },
      );
    },
    cancel() {
      // Browser disconnect only unsubscribes; the registry entry keeps running.
      disconnect();
    },
  });
  return new Response(stream, { headers: SSE_HEADERS });
}

function trackedUsageRecord(event: unknown): ApiUsageRecordDto | undefined {
  if (!isObject(event)) return undefined;
  if (
    (event.type === "entry_appended" || event.type === "timeline_entry_appended")
    && isObject(event.apiUsageRecord)
  ) {
    return event.apiUsageRecord as unknown as ApiUsageRecordDto;
  }
  if (event.type !== "subagent_supervisor" || !isObject(event.event)) return undefined;
  const childEvent = event.event;
  return (childEvent.type === "entry_appended" || childEvent.type === "timeline_entry_appended")
    && isObject(childEvent.apiUsageRecord)
    ? childEvent.apiUsageRecord as unknown as ApiUsageRecordDto
    : undefined;
}

function withApiUsageRecord(event: unknown, rootSessionId: string): unknown {
  if (!isObject(event)) return event;
  if (event.type === "entry_appended") {
    const apiUsageRecord = projectApiUsageRecord(rootSessionId, event.entry);
    return apiUsageRecord === undefined ? event : { ...event, apiUsageRecord };
  }
  if (event.type !== "subagent_supervisor" || !isObject(event.event)) return event;
  const childEvent = event.event;
  if (childEvent.type !== "entry_appended") return event;
  const childSessionId = typeof event.childSessionId === "string" ? event.childSessionId : undefined;
  if (!childSessionId) return event;
  const apiUsageRecord = projectApiUsageRecord(childSessionId, childEvent.entry);
  return apiUsageRecord === undefined
    ? event
    : { ...event, event: { ...childEvent, apiUsageRecord } };
}

function authFlowSse(services: RouteServices, flowId: string): Response {
  const encoder = new TextEncoder();
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  let unsubscribe: (() => void) | null = null;
  let closed = false;
  const store = services.auth!.store();
  const rec = store.get(flowId);
  const send = (controller: ReadableStreamDefaultController<Uint8Array>, event: AuthFlowEventDto) => {
    controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
  };
  const finish = (): void => {
    if (closed) return;
    closed = true;
    const stop = unsubscribe;
    unsubscribe = null;
    stop?.();
    try {
      controllerRef?.close();
    } catch {
      // already closed
    }
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      // `subscribe` replays buffered notifies + pending prompt + the terminal
      // event (when the flow already terminated), then forwards live. A
      // terminal `done`/`error` closes the stream.
      unsubscribe = store.subscribe(flowId, (event) => {
        if (closed) return;
        send(controller, event);
        if (event.type === "done" || event.type === "error") finish();
      });
      // Defensive: a terminated flow must close even without a terminal event.
      if (rec?.terminated) finish();
    },
    cancel() {
      finish();
      controllerRef = null;
    },
  });
  return new Response(stream, { headers: SSE_HEADERS });
}

function configurationEvents(
  bootId: string,
  configuration: Pick<LiveConfiguration, "generation" | "error" | "subscribe">
    & Partial<Pick<LiveConfiguration, "availabilityEpoch">>,
  projectWatches: ConfigurationProjectWatches,
): Response {
  const encoder = new TextEncoder();
  const projectWatchLeaseId = projectWatches.acquireLease();
  let unsubscribe: (() => void) | null = null;
  let initialized = false;
  let cancelled = false;
  const send = (
    controller: ReadableStreamDefaultController<Uint8Array>,
    event: PublicConfigurationEvent,
  ): void => {
    controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      try {
        unsubscribe = configuration.subscribe((event) => {
          if (cancelled || !initialized) return;
          const { projectWatchLeaseId: _projectWatchLeaseId, ...sourceEvent } = event;
          send(controller, { ...sourceEvent, bootId });
        });
        const error = configuration.error;
        if (error !== null) {
          send(controller, {
            type: "config.error",
            bootId,
            generation: configuration.generation,
            availabilityEpoch: configuration.availabilityEpoch ?? 0,
            message: error,
            projectWatchLeaseId,
          });
        } else {
          send(controller, {
            type: "config.updated",
            bootId,
            generation: configuration.generation,
            availabilityEpoch: configuration.availabilityEpoch ?? 0,
            agentsChanged: true,
            modelsChanged: true,
            skillsChanged: true,
            runtimeChanged: true,
            projectWatchLeaseId,
          });
        }
        initialized = true;
      } catch (error) {
        void projectWatches.releaseLease(projectWatchLeaseId).catch(() => {});
        throw error;
      }
    },
    cancel() {
      if (cancelled) return;
      cancelled = true;
      const stop = unsubscribe;
      unsubscribe = null;
      stop?.();
      return projectWatches.releaseLease(projectWatchLeaseId);
    },
  });
  return new Response(stream, { headers: SSE_HEADERS });
}

function isPreBarrierSupplement(event: unknown): boolean {
  if (!event || typeof event !== "object") return false;
  const value = event as { type?: unknown };
  if (
    value.type === "file.watcher.updated" ||
    value.type === "background_output_changed" ||
    value.type === "agent_start" ||
    value.type === "agent_settled" ||
    value.type === "session_activity_changed" ||
    value.type === "session_deactivated" ||
    value.type === "session_branch_changed" ||
    value.type === "api_usage_changed" ||
    value.type === "runtime_configuration_applied" ||
    value.type === "error" ||
    value.type === "timeline_entry_appended"
    || value.type === "llm_retry_state"
  ) {
    return true;
  }
  return isSubagentSupervisorEvent(event);
}

function isLlmRetryStateEnvelope(value: unknown): boolean {
  return isObject(value) && (value.type === "llm_retry_state"
    || (value.type === "subagent_supervisor" && isObject(value.event) && value.event.type === "llm_retry_state"));
}

function publicSessionEvent(event: unknown): unknown | undefined {
  if (isObject(event) && event.type === "entry_appended") {
    if (isObject(event.entry) && event.entry.type === "usage") {
      return isObject(event.apiUsageRecord)
        ? { type: "entry_appended", entry: { type: "usage", id: event.entry.id }, apiUsageRecord: event.apiUsageRecord }
        : undefined;
    }
    const timelineEntry = projectSessionTimeline([event.entry])[0];
    if (timelineEntry && timelineEntry.kind !== "message") {
      return {
        type: "timeline_entry_appended",
        entry: timelineEntry,
        ...(isObject(event.apiUsageRecord) ? { apiUsageRecord: event.apiUsageRecord } : {}),
      };
    }
    if (isObject(event.entry) && (event.entry.customType === AGENT_STATUS_TYPE || isLlmRetryControl(event.entry))) return undefined;
  }
  if (!event || typeof event !== "object" || (event as { type?: unknown }).type !== "subagent_supervisor") {
    return event;
  }
  if (!isSubagentSupervisorEvent(event)) return undefined;
  const value = event as Record<string, unknown>;
  const nestedEvent = isObject(value.event) ? publicSessionEvent(value.event) : undefined;
  return {
    type: "subagent_supervisor",
    launchId: value.launchId,
    ownerSessionId: value.ownerSessionId,
    toolCallId: value.toolCallId,
    agent: value.agent,
    agentId: value.agentId,
    childSessionId: value.childSessionId,
    status: value.status,
    ...(typeof value.latestMessage === "string" ? { latestMessage: value.latestMessage } : {}),
    ...(value.automaticRetry === undefined ? {} : { automaticRetry: value.automaticRetry }),
    ...(value.llmRecovery === undefined ? {} : { llmRecovery: value.llmRecovery }),
    ...(nestedEvent === undefined ? {} : { event: nestedEvent }),
  };
}

function isSubagentSupervisorEvent(event: unknown): boolean {
  if (!isObject(event) || event.type !== "subagent_supervisor") return false;
  if (event.status !== "working" && event.status !== "complete" && event.status !== "error") return false;
  return [
    event.launchId,
    event.ownerSessionId,
    event.toolCallId,
    event.agent,
    event.agentId,
    event.childSessionId,
  ].every((value) => typeof value === "string" && value.trim().length > 0);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function deletionExpectedCwds(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((cwd) => typeof cwd === "string"
    && !cwd.includes("\0") && isAbsolute(cwd) && resolve(cwd) === cwd)) {
    throw new BodyError("expectedCwds must be an array of exact absolute workspace paths");
  }
  return value;
}

function runtimeRestartBody(value: unknown): RuntimeRestartRequestDto {
  if (
    !isObject(value)
    || Object.keys(value).length !== 1
    || typeof value.force !== "boolean"
  ) {
    throw new BodyError("Runtime restart request must contain only boolean force");
  }
  return { force: value.force };
}

function configFileParams(url: URL): { scope: ConfigScope; cwd?: string; path?: string } {
  const scope = (url.searchParams.get("scope") ?? "global") as ConfigScope;
  const cwd = url.searchParams.get("cwd") ?? undefined;
  const path = url.searchParams.get("path") ?? undefined;
  return { scope, cwd, path };
}

class BodyError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

function requireQuery(url: URL, name: string): string {
  const value = url.searchParams.get(name);
  if (!value) throw new BodyError(`${name} query parameter is required`);
  return value;
}

function fileQuery(url: URL, allowed: readonly string[]): void {
  const seen = new Set<string>();
  for (const key of url.searchParams.keys()) {
    if (!allowed.includes(key) || seen.has(key)) throw new BodyError("Invalid file query parameters");
    seen.add(key);
  }
}

async function jsonBody<T>(req: Request): Promise<T> {
  const mediaType = req.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") {
    throw new BodyError("Content-Type must be application/json", 415);
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    throw new BodyError("Malformed JSON body");
  }
  if (body === null || typeof body !== "object") throw new BodyError("Malformed JSON body");
  return body as T;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function errorResponse(status: number, message: string, extra: Record<string, unknown> = {}): Response {
  return new Response(JSON.stringify({ error: message, ...extra }), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function configurationUnavailableResponse(error: ConfigurationUnavailableError): Response {
  return errorResponse(503, error.message, { code: "CONFIGURATION_UNAVAILABLE" });
}

function contentType(file: string): string {
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  if (file.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (file.endsWith(".mjs")) return "text/javascript; charset=utf-8";
  if (file.endsWith(".css")) return "text/css; charset=utf-8";
  if (file.endsWith(".svg")) return "image/svg+xml";
  if (file.endsWith(".png")) return "image/png";
  if (file.endsWith(".json")) return "application/json; charset=utf-8";
  return "application/octet-stream";
}
