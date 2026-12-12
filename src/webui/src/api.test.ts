import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as apiModule from "./api";
import {
  ApiError,
  abortSession,
  checkForUpdate,
  connectConfigurationEvents,
  connectSessionEvents,
  createConfigDirectory,
  createSession,
  getCompactionSettings,
  getNetworkProxySettings,
  getSessionCommands,
  getSessionTree,
  getSnapshot,
  listAgents,
  listConfig,
  listConfigProjects,
  listDirectories,
  listModels,
  listStatus,
  navigateSessionTree,
  openSession,
  patchAgent,
  patchCompactionSettings,
  patchNetworkProxySettings,
  readConfigFile,
  replaceFileWatchDirectories,
  restartRuntime,
  restartSession,
  sendPrompt,
  stopSession,
  testNetworkProxy,
  touchSession,
  writeConfigFile,
} from "./api";

type RawByteReader = (path: string, options: { maxBytes: number; signal?: AbortSignal }) => Promise<ArrayBuffer>;
type CompactSession = (id: string, customInstructions?: string) => Promise<{ state: "queued" | "running" }>;
type GetApiUsageSettings = () => Promise<{ showApiUsageDetails: boolean }>;
type PatchApiUsageSettings = (patch: { showApiUsageDetails: boolean }) => Promise<{ showApiUsageDetails: boolean }>;
type GetApiUsageStatistics = (id: string) => Promise<{ rootSessionId: string; total: { totalTokens: number } }>;
type ListDirectoryRoots = () => Promise<Array<{ name: string; path: string }>>;
type ReplaceConfigurationProjectWatches = (
  leaseId: string,
  request: { revision: number; cwds: string[] },
) => Promise<{ applied: boolean; revision: number }>;
type RefreshConfigurationResources = (request?: { projectCwds?: string[] }) => Promise<{
  generation: number;
  error: string | null;
}>;
type NetworkProxySettings = {
  configured: { all?: string; llm?: string; search?: string };
  appliedConfigured: { all?: string; llm?: string; search?: string };
  sources: {
    all: "configured" | "environment" | "direct";
    llm: "configured" | "all" | "environment" | "direct";
    search: "configured" | "all" | "environment" | "direct";
  };
  errors: Array<{
    code: "NETWORK_PROXY_INVALID";
    field: "settings" | "all" | "llm" | "search";
  }>;
  restartRequired: boolean;
};

function rawByteReader(): RawByteReader {
  const reader = (apiModule as typeof apiModule & { readRawFileBytes?: RawByteReader }).readRawFileBytes;
  if (!reader) throw new Error("readRawFileBytes is not implemented");
  return reader;
}

function compactSession(): CompactSession {
  const compact = (apiModule as typeof apiModule & { compactSession?: CompactSession }).compactSession;
  if (!compact) throw new Error("compactSession is not implemented");
  return compact;
}

function apiUsageMethods() {
  const module = apiModule as typeof apiModule & {
    getApiUsageSettings?: GetApiUsageSettings;
    patchApiUsageSettings?: PatchApiUsageSettings;
    getApiUsageStatistics?: GetApiUsageStatistics;
  };
  if (!module.getApiUsageSettings || !module.patchApiUsageSettings || !module.getApiUsageStatistics) {
    throw new Error("API usage methods are not implemented");
  }
  return module;
}

function configurationResourceMethods() {
  const module = apiModule as typeof apiModule & {
    replaceConfigurationProjectWatches?: ReplaceConfigurationProjectWatches;
    refreshConfigurationResources?: RefreshConfigurationResources;
  };
  if (!module.replaceConfigurationProjectWatches || !module.refreshConfigurationResources) {
    throw new Error("Configuration resource methods are not implemented");
  }
  return module;
}

describe("api transport", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
    fetchMock.mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 })));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("listStatus GETs /api/status", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          bootId: "boot-a",
          agentDir: "/a",
          homeDir: "/home/user",
          sessions: [],
          activeSessions: [],
        }),
        {
          status: 200,
        },
      ),
    );
    const result = await listStatus();
    expect(fetchMock).toHaveBeenCalledWith("/api/status", expect.objectContaining({ method: "GET" }));
    expect(result.bootId).toBe("boot-a");
    expect(result.agentDir).toBe("/a");
  });

  it.each([undefined, false, true])(
    "deletes an encoded session with explicit JSON force %s and accepts 204",
    async (force) => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
      await expect(apiModule.deleteSession("root/one ?", force)).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith("/api/sessions/root%2Fone%20%3F", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ force: force ?? false }),
      });
    },
  );

  it("preserves a busy deletion conflict without automatically forcing it", async () => {
    const details = { code: "SESSION_BUSY", error: "Session has active work" };
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(details), { status: 409 }));
    const error = await apiModule.deleteSession("s1").catch((error: unknown) => error);
    expect(error).toBeInstanceOf(ApiError);
    expect(apiModule.parseSessionBusyError(error)).toEqual(details);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    for (const other of [
      new ApiError(500, details),
      new ApiError(409, { code: "OTHER_CONFLICT", error: "Conflict" }),
      new ApiError(409, { code: "SESSION_BUSY", error: false }),
      new ApiError(409, null),
      new Error("SESSION_BUSY"),
    ])
      expect(apiModule.parseSessionBusyError(other)).toBeNull();
  });

  it.each(["session", "workspace"])(
    "sends only explicitly acknowledged scopes for forced %s deletion",
    async (target) => {
      const scopes = ["/paper", "/migrated/paper"];
      const cases: Array<[boolean, string[] | undefined]> = [
        [true, scopes],
        [true, []],
        [true, undefined],
        [false, scopes],
      ];
      for (const [force, expectedCwds] of cases) {
        fetchMock.mockResolvedValueOnce(
          target === "session"
            ? new Response(null, { status: 204 })
            : new Response(JSON.stringify({ cwd: "/paper", sessionIds: [] }), { status: 200 }),
        );
        if (target === "session") await apiModule.deleteSession("root", force, expectedCwds);
        else await apiModule.deleteWorkspace("/paper", force, expectedCwds);
        const request = fetchMock.mock.lastCall?.[1] as RequestInit;
        expect(request.method).toBe("DELETE");
        expect(JSON.parse(request.body as string)).toEqual({
          ...(target === "workspace" ? { cwd: "/paper" } : {}),
          force,
          ...(force && expectedCwds !== undefined ? { expectedCwds } : {}),
        });
      }
      expect(fetchMock).toHaveBeenCalledTimes(4);
    },
  );

  it.each(["SESSION_BUSY", "WORKSPACE_BUSY"] as const)(
    "validates %s affected scopes before force confirmation",
    (code) => {
      const parse = code === "SESSION_BUSY" ? apiModule.parseSessionBusyError : apiModule.parseWorkspaceBusyError;
      const details = { code, error: "Active migrated work", affectedCwds: ["/old/paper", "/new/paper", "/new/paper"] };
      expect(parse(new ApiError(409, details))).toEqual({ ...details, affectedCwds: ["/old/paper", "/new/paper"] });
      expect(parse(new ApiError(409, { code, error: "busy" }))).toEqual({ code, error: "busy" });
      expect(parse(new ApiError(409, { code, error: "busy", affectedCwds: [] }))?.affectedCwds).toEqual([]);
      for (const affectedCwds of [null, {}, "/new/paper", ["/new/paper", {}], [false], [""], ["  "]]) {
        const error = new ApiError(409, { code, error: "Scope response is invalid", affectedCwds });
        expect(parse(error)).toBeNull();
        expect(apiModule.isWorkspaceBusy(error)).toBe(false);
        expect(error.message).toBe("Scope response is invalid");
      }
      expect(parse(new ApiError(500, details))).toBeNull();
      expect(parse(new ApiError(409, [details]))).toBeNull();
    },
  );

  it.each(["session", "workspace"])(
    "keeps persistent %s history conflicts distinct and never retries",
    async (target) => {
      const details = { code: "SESSION_HISTORY_CONFLICT", error: "Recorded child identity conflicts" };
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(details), { status: 409 }));
      const error = await (target === "session"
        ? apiModule.deleteSession("s1")
        : apiModule.deleteWorkspace("/paper", false)
      ).catch((failure: unknown) => failure);
      expect(apiModule.parseSessionHistoryConflict(error)).toEqual(details);
      expect(apiModule.parseSessionBusyError(error)).toBeNull();
      expect(apiModule.parseWorkspaceBusyError(error)).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(apiModule.parseSessionHistoryConflict(new ApiError(500, details))).toBeNull();
      expect(apiModule.parseSessionHistoryConflict(new ApiError(409, { ...details, error: {} }))).toBeNull();
      expect(apiModule.parseSessionHistoryConflict(new Error(details.error))).toBeNull();
    },
  );

  it("listStatus bypasses caches and forwards the expected-restart abort signal", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ bootId: "boot-a", agentDir: "/a", homeDir: "/home/user", sessions: [], activeSessions: [] }),
        { status: 200 },
      ),
    );
    const controller = new AbortController();

    await listStatus({ signal: controller.signal });

    expect(fetchMock).toHaveBeenCalledWith("/api/status", {
      method: "GET",
      cache: "no-store",
      signal: controller.signal,
    });
  });

  it("checkForUpdate GETs the same-origin update endpoint", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ latestVersion: "0.0.62" }), { status: 200 }));

    await expect(checkForUpdate()).resolves.toEqual({ latestVersion: "0.0.62" });
    expect(fetchMock).toHaveBeenCalledWith("/api/update-check", expect.objectContaining({ method: "GET" }));
  });

  it("listModels GETs /api/models", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          models: [
            {
              provider: "openai",
              id: "gpt-4o",
              reasoning: true,
              thinkingLevelMap: { xhigh: null, max: null },
              available: true,
              authRequired: false,
            },
          ],
        }),
        { status: 200 },
      ),
    );
    const models = await listModels();
    expect(fetchMock).toHaveBeenCalledWith("/api/models", expect.objectContaining({ method: "GET" }));
    expect(models[0]?.id).toBe("gpt-4o");
    expect(models[0]?.reasoning).toBe(true);
    expect(models[0]?.thinkingLevelMap).toEqual({ xhigh: null, max: null });
  });

  it("patchAgent PATCHes one encoded global Agent and returns the authoritative row", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          name: "reviewer/strict",
          description: "Reviews strictly",
          enabled: true,
          builtin: false,
          source: "global",
          filePath: "/agent/agents/reviewer-strict.md",
          model: "openai/gpt-4o",
          effectiveTools: [],
          effectiveSkills: [],
          missingSkills: [],
        }),
        { status: 200 },
      ),
    );
    const agent = await patchAgent("reviewer/strict", { model: "openai/gpt-4o", thinking: null });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/agents/reviewer%2Fstrict");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body as string)).toEqual({ model: "openai/gpt-4o", thinking: null });
    expect(agent).toMatchObject({ name: "reviewer/strict", source: "global", model: "openai/gpt-4o" });
  });

  it("reads and patches the focused global compaction setting", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ triggerPercent: 70, globalEnabled: true }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ triggerPercent: 80, globalEnabled: true }), { status: 200 }),
      );

    await expect(getCompactionSettings()).resolves.toEqual({ triggerPercent: 70, globalEnabled: true });
    await expect(patchCompactionSettings({ triggerPercent: 80 })).resolves.toEqual({
      triggerPercent: 80,
      globalEnabled: true,
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/settings/compaction");
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe("/api/settings/compaction");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body as string)).toEqual({ triggerPercent: 80 });
  });

  it("reads and patches API-usage visibility and gets encoded session statistics", async () => {
    const totals = {
      records: 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      reasoning: 0,
      totalTokens: 0,
      cacheHitRate: null,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ showApiUsageDetails: false }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ showApiUsageDetails: true }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            rootSessionId: "root/1",
            total: totals,
            sessions: [],
            partial: false,
            warnings: [],
          }),
          { status: 200 },
        ),
      );
    const methods = apiUsageMethods();

    await expect(methods.getApiUsageSettings()).resolves.toEqual({ showApiUsageDetails: false });
    await expect(methods.patchApiUsageSettings({ showApiUsageDetails: true })).resolves.toEqual({
      showApiUsageDetails: true,
    });
    await expect(methods.getApiUsageStatistics("root/1")).resolves.toMatchObject({
      rootSessionId: "root/1",
      total: { totalTokens: 0 },
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/settings/api-usage");
    const [patchUrl, patchInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(patchUrl).toBe("/api/settings/api-usage");
    expect(JSON.parse(patchInit.body as string)).toEqual({ showApiUsageDetails: true });
    expect(fetchMock.mock.calls[2]?.[0]).toBe("/api/sessions/root%2F1/statistics");
  });

  it("bypasses HTTP caches when hydrating API-usage visibility", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ showApiUsageDetails: true }), { status: 200 }));

    await expect(apiUsageMethods().getApiUsageSettings()).resolves.toEqual({ showApiUsageDetails: true });

    expect(fetchMock).toHaveBeenCalledWith("/api/settings/api-usage", {
      method: "GET",
      cache: "no-store",
    });
  });

  it("uses the exact typed Network settings, candidate-test, and runtime-restart routes", async () => {
    const current: NetworkProxySettings = {
      configured: { all: "http://all.example" },
      appliedConfigured: {},
      sources: { all: "configured", llm: "all", search: "all" },
      errors: [],
      restartRequired: true,
    };
    const saved: NetworkProxySettings = {
      ...current,
      configured: { all: "http://next.example", search: "https://search.example" },
    };
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify(current), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(saved), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: false, outcome: "target-response", status: 503, elapsedMs: 42 }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ accepted: true, bootId: "boot-current" }), { status: 202 }));
    await expect(getNetworkProxySettings()).resolves.toEqual(current);
    await expect(
      patchNetworkProxySettings({
        all: "http://next.example",
        llm: null,
        search: "https://search.example",
      }),
    ).resolves.toEqual(saved);
    await expect(testNetworkProxy({ scope: "search", proxyUrl: "https://search.example" })).resolves.toEqual({
      ok: false,
      outcome: "target-response",
      status: 503,
      elapsedMs: 42,
    });
    await expect(restartRuntime(false)).resolves.toEqual({ accepted: true, bootId: "boot-current" });

    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/settings/network-proxy");
    const [patchUrl, patchInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(patchUrl).toBe("/api/settings/network-proxy");
    expect(patchInit.method).toBe("PATCH");
    expect(JSON.parse(patchInit.body as string)).toEqual({
      all: "http://next.example",
      llm: null,
      search: "https://search.example",
    });
    const [testUrl, testInit] = fetchMock.mock.calls[2] as [string, RequestInit];
    expect(testUrl).toBe("/api/settings/network-proxy/test");
    expect(testInit.method).toBe("POST");
    expect(JSON.parse(testInit.body as string)).toEqual({
      scope: "search",
      proxyUrl: "https://search.example",
    });
    const [restartUrl, restartInit] = fetchMock.mock.calls[3] as [string, RequestInit];
    expect(restartUrl).toBe("/api/runtime/restart");
    expect(restartInit.method).toBe("POST");
    expect(JSON.parse(restartInit.body as string)).toEqual({ force: false });
  });

  it("keeps typed runtime restart conflicts available through ApiError", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: "RUNTIME_BUSY", activeSessions: 2, authFlowActive: true }), { status: 409 }),
    );

    const error = await restartRuntime(false).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 409,
      details: { code: "RUNTIME_BUSY", activeSessions: 2, authFlowActive: true },
    });
  });

  it("accepts only a strict RUNTIME_BUSY ApiError detail object", () => {
    const parseBusy = (
      apiModule as typeof apiModule & {
        parseRuntimeBusyError?: (error: unknown) => {
          code: "RUNTIME_BUSY";
          activeSessions: number;
          authFlowActive: boolean;
        } | null;
      }
    ).parseRuntimeBusyError;
    expect(parseBusy).toBeTypeOf("function");
    if (!parseBusy) return;

    expect(parseBusy(new ApiError(409, { code: "RUNTIME_BUSY", activeSessions: 2, authFlowActive: true }))).toEqual({
      code: "RUNTIME_BUSY",
      activeSessions: 2,
      authFlowActive: true,
    });

    for (const error of [
      new ApiError(500, { code: "RUNTIME_BUSY", activeSessions: 2, authFlowActive: true }),
      new ApiError(409, { code: "RUNTIME_RESTARTING" }),
      new ApiError(409, { code: "RUNTIME_BUSY", activeSessions: -1, authFlowActive: true }),
      new ApiError(409, { code: "RUNTIME_BUSY", activeSessions: 1.5, authFlowActive: true }),
      new ApiError(409, { code: "RUNTIME_BUSY", activeSessions: "2", authFlowActive: true }),
      new ApiError(409, { code: "RUNTIME_BUSY", activeSessions: 2, authFlowActive: "yes" }),
      new ApiError(409, { code: "RUNTIME_BUSY", activeSessions: 2, authFlowActive: true, detail: "raw" }),
      new ApiError(409, null),
      new Error("RUNTIME_BUSY"),
    ]) {
      expect(parseBusy(error)).toBeNull();
    }
  });

  it("listDirectories GETs /api/directories with path", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ path: "/home/user", entries: [] }), { status: 200 }));
    await expect(listDirectories("/home/user")).resolves.toEqual({ path: "/home/user", entries: [] });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe("GET");
    expect(url).toBe("/api/directories?path=%2Fhome%2Fuser");
  });

  it("lists server-reported filesystem roots", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ roots: [{ name: "D:\\", path: "D:\\" }] }), { status: 200 }),
    );
    const method = (apiModule as unknown as { listDirectoryRoots?: ListDirectoryRoots }).listDirectoryRoots;
    const roots = method ? await method() : [];

    expect(roots).toEqual([{ name: "D:\\", path: "D:\\" }]);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/directories/roots");
  });

  it("reads bounded raw file bytes through the same-origin API and forwards abort", async () => {
    const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
    fetchMock.mockResolvedValueOnce(
      new Response(bytes, { status: 200, headers: { "Content-Length": String(bytes.byteLength) } }),
    );
    const controller = new AbortController();

    const result = await rawByteReader()("/p/paper.docx", { maxBytes: 8, signal: controller.signal });

    expect(new Uint8Array(result)).toEqual(bytes);
    expect(fetchMock).toHaveBeenCalledWith("/api/file/raw?path=%2Fp%2Fpaper.docx", {
      method: "GET",
      signal: controller.signal,
    });
  });

  it("rejects an oversized declared response before buffering it", async () => {
    const response = new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { "Content-Length": "3" },
    });
    const readBody = vi.spyOn(response, "arrayBuffer");
    const cancelBody = vi.spyOn(response.body!, "cancel");
    fetchMock.mockResolvedValueOnce(response);

    await expect(rawByteReader()("/p/large.docx", { maxBytes: 2 })).rejects.toMatchObject({
      name: "RawFileSizeError",
      maxBytes: 2,
      actualBytes: 3,
    });
    expect(readBody).not.toHaveBeenCalled();
    expect(cancelBody).toHaveBeenCalledOnce();
  });

  it("keeps slow-request admission until raw response bodies finish", async () => {
    const bodies: ReadableStreamDefaultController<Uint8Array>[] = [];
    fetchMock.mockImplementation(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              bodies.push(controller);
            },
          }),
        ),
    );
    const pending = ["a", "b", "c"].map((name) => rawByteReader()(`/p/${name}.docx`, { maxBytes: 10 }));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    for (const controller of bodies.slice(0, 2)) {
      controller.enqueue(new Uint8Array([1]));
      controller.close();
    }
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    bodies[2]!.enqueue(new Uint8Array([1]));
    bodies[2]!.close();
    expect((await Promise.all(pending)).map((body) => body.byteLength)).toEqual([1, 1, 1]);
  });

  it("rejects oversized bytes when Content-Length is absent or understated", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "Content-Length": "1" } }),
    );

    await expect(rawByteReader()("/p/understated.docx", { maxBytes: 2 })).rejects.toMatchObject({
      name: "RawFileSizeError",
      maxBytes: 2,
      actualBytes: 3,
    });
  });

  it("rejects a declared length beyond the safe-integer range before buffering", async () => {
    const response = new Response(new Uint8Array([1]), {
      status: 200,
      headers: { "Content-Length": "9007199254740992" },
    });
    const readBody = vi.spyOn(response, "arrayBuffer");
    fetchMock.mockResolvedValueOnce(response);

    await expect(rawByteReader()("/p/impossible.docx", { maxBytes: 2 })).rejects.toMatchObject({
      name: "RawFileSizeError",
      maxBytes: 2,
    });
    expect(readBody).not.toHaveBeenCalled();
  });

  it("listAgents GETs /api/agents for the exact cwd and preserves missing skills", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify([
          {
            name: "search",
            description: "Finds papers",
            enabled: true,
            builtin: true,
            source: "global",
            filePath: "/agent/agents/search.md",
            tools: ["web-search"],
            effectiveTools: ["web-search"],
            subagents: [],
            skills: ["paper-search", "missing-skill"],
            effectiveSkills: ["paper-search"],
            missingSkills: ["missing-skill"],
          },
        ]),
        { status: 200 },
      ),
    );
    const agents = await listAgents("/exact/project");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/agents?cwd=%2Fexact%2Fproject",
      expect.objectContaining({ method: "GET" }),
    );
    expect(agents[0]?.skills).toEqual(["paper-search", "missing-skill"]);
    expect(agents[0]?.effectiveSkills).toEqual(["paper-search"]);
    expect(agents[0]?.missingSkills).toEqual(["missing-skill"]);
  });

  it("owns scoped Tool inventory reads through an AbortSignal and preserves structured diagnostic kinds", async () => {
    const diagnostic = {
      kind: "registration",
      scope: "project",
      path: "/exact/project/.easyresearch/extensions/mixed.ts",
    };
    fetchMock.mockResolvedValueOnce(
      Response.json([
        {
          name: "search",
          description: "Search",
          source: "global",
          missingSkills: [],
          tools: ["not_registered"],
          effectiveTools: ["registered_survivor"],
          toolDiagnostics: [diagnostic],
          toolDiagnosticsTruncated: true,
        },
      ]),
    );
    const controller = new AbortController();
    const agents = await listAgents("/exact/project", controller.signal);
    expect(fetchMock).toHaveBeenCalledWith("/api/agents?cwd=%2Fexact%2Fproject", { signal: controller.signal });
    expect(agents[0]).toMatchObject({
      effectiveTools: ["registered_survivor"],
      toolDiagnostics: [diagnostic],
      toolDiagnosticsTruncated: true,
    });
    const requests = fetchMock.mock.calls.length;
    controller.abort();
    await expect(listAgents("/exact/project", controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledTimes(requests);
  });

  it.each([
    ["absent", undefined],
    ["not an array", "missing-skill"],
    ["contains non-strings", ["missing-skill", 42]],
  ])("rejects an agent payload when missingSkills is %s", async (_case, missingSkills) => {
    const agent: Record<string, unknown> = {
      name: "search",
      description: "Finds papers",
      enabled: true,
      builtin: true,
      source: "bundled",
      filePath: "search.md",
      effectiveTools: [],
      effectiveSkills: [],
    };
    if (missingSkills !== undefined) agent.missingSkills = missingSkills;
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify([agent]), { status: 200 }));

    await expect(listAgents()).rejects.toThrow();
  });

  it("createSession POSTs cwd only", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ id: "s1", cwd: "/p", isStreaming: false, status: "ready" }), { status: 200 }),
    );
    await createSession("/p");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/sessions");
    expect(JSON.parse(init.body as string)).toEqual({ cwd: "/p" });
  });

  it("openSession POSTs path only", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ id: "s1", cwd: "/p", isStreaming: false, status: "ready" }), { status: 200 }),
    );
    await openSession("/agent/s/a.jsonl");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/sessions/open");
    expect(JSON.parse(init.body as string)).toEqual({ path: "/agent/s/a.jsonl" });
  });

  it("touchSession POSTs the encoded session endpoint", async () => {
    await touchSession("abc/123");
    expect(fetchMock).toHaveBeenCalledWith("/api/sessions/abc%2F123/touch", { method: "POST" });
  });

  it("replaces one encoded file-watch lease with its complete directory set", async () => {
    await replaceFileWatchDirectories("session/1", "lease/1", 3, ["/p", "/p/src"]);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/sessions/session%2F1/file-watches/lease%2F1");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual({ revision: 3, directories: ["/p", "/p/src"] });
  });

  it("replaces one encoded configuration project-watch lease with a parsed revision result", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ applied: false, revision: 8 }), { status: 200 }));

    const result = await configurationResourceMethods().replaceConfigurationProjectWatches("lease/one", {
      revision: 7,
      cwds: ["/exact/Project", "/exact/project"],
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/config/project-watches/lease%2Fone");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual({
      revision: 7,
      cwds: ["/exact/Project", "/exact/project"],
    });
    expect(result).toEqual({ applied: false, revision: 8 });
  });

  it("refreshes configuration resources with an empty or exact-project request", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ generation: 4, error: null }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ generation: 5, error: "Configuration validation failed" }), { status: 200 }),
      );
    const refresh = configurationResourceMethods().refreshConfigurationResources;

    await expect(refresh()).resolves.toEqual({ generation: 4, error: null });
    await expect(refresh({ projectCwds: ["/exact/Project"] })).resolves.toEqual({
      generation: 5,
      error: "Configuration validation failed",
    });

    const [firstUrl, firstInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(firstUrl).toBe("/api/config/refresh");
    expect(firstInit.method).toBe("POST");
    expect(JSON.parse(firstInit.body as string)).toEqual({});
    const [secondUrl, secondInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(secondUrl).toBe("/api/config/refresh");
    expect(JSON.parse(secondInit.body as string)).toEqual({ projectCwds: ["/exact/Project"] });
  });

  it("getSnapshot GETs session snapshot", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          session: { id: "s1", cwd: "/p", isStreaming: false, status: "ready" },
          runtimeConfigurationGeneration: 1,
          timeline: [],
          subagents: [],
          compactionPolicy: { triggerPercent: 70, enabled: true },
        }),
        { status: 200 },
      ),
    );
    await getSnapshot("s1");
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toBe("/api/sessions/s1/snapshot");
  });

  it("sendPrompt POSTs message", async () => {
    await sendPrompt("s1", "hello");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/sessions/s1/messages");
    expect(JSON.parse(init.body as string)).toEqual({ message: "hello" });
  });

  it("distinguishes an explicitly handled command from ordinary admission", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ ok: true, handled: true }));
    await expect(sendPrompt("s1", "/local")).resolves.toEqual({ handled: true });
    await expect(sendPrompt("s1", "/template")).resolves.toBeUndefined();
    fetchMock.mockResolvedValueOnce(Response.json({ ok: true, handled: "true" }));
    await expect(sendPrompt("s1", "/local")).rejects.toMatchObject({ status: 502 });
  });

  it("getSessionCommands GETs the session commands endpoint", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          commands: [
            { name: "arxiv", description: "arXiv", source: "skill", requiresPrefix: true },
            { name: "name", source: "extension" },
          ],
        }),
        { status: 200 },
      ),
    );
    const commands = await getSessionCommands("s1");
    expect(fetchMock).toHaveBeenCalledWith("/api/sessions/s1/commands", expect.objectContaining({ method: "GET" }));
    expect(commands).toEqual([
      { name: "arxiv", description: "arXiv", source: "skill", requiresPrefix: true },
      { name: "name", source: "extension" },
    ]);
  });

  it("getSessionTree GETs the session tree endpoint", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          leafId: "m2",
          filterMode: "default",
          skipBranchSummaryPrompt: false,
          tree: [{ id: "m1", parentId: null, role: "user", kind: "user", text: "hi" }],
        }),
        { status: 200 },
      ),
    );
    const tree = await getSessionTree("s1");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/sessions/s1/tree?preview=1",
      expect.objectContaining({ method: "GET" }),
    );
    expect(tree.leafId).toBe("m2");
    expect(tree.tree).toHaveLength(1);
  });

  it("navigateSessionTree POSTs summary options and parses Pi's editor text", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ cancelled: false, editorText: "original prompt", leafId: "entry-8" }), {
        status: 200,
      }),
    );
    const result = await (
      navigateSessionTree as unknown as (
        id: string,
        entryId: string,
        options: { summarize: boolean; customInstructions: string },
      ) => Promise<unknown>
    )("s1", "entry-9", { summarize: true, customInstructions: "focus on evidence" });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/sessions/s1/tree/navigate");
    expect(JSON.parse(init.body as string)).toEqual({
      entryId: "entry-9",
      summarize: true,
      customInstructions: "focus on evidence",
    });
    expect(result).toEqual({ cancelled: false, editorText: "original prompt", leafId: "entry-8" });
  });

  it("compactSession POSTs optional instructions and parses the accepted state", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ state: "queued" }), { status: 200 }));

    const result = await compactSession()("s1", "Keep experiment decisions");

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/sessions/s1/compact");
    expect(JSON.parse(init.body as string)).toEqual({ customInstructions: "Keep experiment decisions" });
    expect(result).toEqual({ state: "queued" });
  });

  it("abortSession, stopSession, restartSession hit their endpoints", async () => {
    await abortSession("s1");
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/sessions/s1/abort");
    await stopSession("s1");
    expect(fetchMock.mock.calls[1]![0]).toBe("/api/sessions/s1/stop");
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ id: "s1", cwd: "/p", isStreaming: false, status: "ready" }), { status: 200 }),
    );
    await restartSession("s1");
    expect(fetchMock.mock.calls[2]![0]).toBe("/api/sessions/s1/restart");
  });

  it("accepts an empty 204 response for void commands", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await abortSession("s1");
    expect(fetchMock).toHaveBeenCalledWith("/api/sessions/s1/abort", { method: "POST" });
  });

  it("listConfig sends scope, cwd, and path", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify([]), { status: 200 }));
    await listConfig("project", "/p", "agents");
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toBe("/api/config?scope=project&cwd=%2Fp&path=agents");
  });

  it("listConfigProjects GETs /api/config/projects", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ home: "/h", projects: [{ cwd: "/p" }] }), { status: 200 }),
    );
    const dto = await listConfigProjects();
    expect(fetchMock).toHaveBeenCalledWith("/api/config/projects", expect.objectContaining({ method: "GET" }));
    expect(dto.home).toBe("/h");
  });

  it("readConfigFile GETs /api/config/file", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ path: "settings.json", content: "{}" }), { status: 200 }),
    );
    await readConfigFile("global", "/p", "settings.json");
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toBe("/api/config/file?scope=global&cwd=%2Fp&path=settings.json");
  });

  it("writeConfigFile PUTs content", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    await writeConfigFile("project", "/p", "settings.json", '{"a":1}');
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/config/file");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual({
      scope: "project",
      cwd: "/p",
      path: "settings.json",
      content: '{"a":1}',
    });
  });

  it("createConfigDirectory POSTs /api/config/directory", async () => {
    await createConfigDirectory("project", "/p", "agents");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/config/directory");
    expect(JSON.parse(init.body as string)).toEqual({ scope: "project", cwd: "/p", path: "agents" });
  });

  it("throws ApiError with status and body details on non-2xx", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: "nope", options: [1] }), { status: 409 }));
    const error = await listStatus().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(409);
    expect((error as ApiError).details).toEqual({ error: "nope", options: [1] });
  });

  it("ApiError message never includes request content", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: "boom" }), { status: 400 }));
    const error = (await writeConfigFile("global", "/p", "secrets.json", "SECRET-PAYLOAD").catch(
      (e: unknown) => e,
    )) as ApiError;
    expect(error.message).not.toContain("SECRET-PAYLOAD");
    expect(error.message).toContain("boom");
  });
});

describe("connectSessionEvents", () => {
  let FakeEventSource: {
    instances: {
      url: string;
      onmessage: ((e: MessageEvent) => void) | null;
      onerror: (() => void) | null;
      close: () => void;
    }[];
  };

  beforeEach(() => {
    FakeEventSource = {
      instances: [],
    } as typeof FakeEventSource;
    class ES {
      static instances: typeof FakeEventSource.instances = FakeEventSource.instances;
      onmessage: ((e: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(public url: string) {
        ES.instances.push(this as unknown as (typeof FakeEventSource.instances)[number]);
      }
      close() {}
    }
    vi.stubGlobal("EventSource", ES);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("routes the session through the shared channel and returns logical unsubscribe", async () => {
    const fetch = vi.fn(async () => Response.json({ applied: true }));
    vi.stubGlobal("fetch", fetch);
    const handlers = { onEvent: vi.fn(), onError: vi.fn() };
    const unsubscribe = connectSessionEvents("abc/123", handlers);
    const instance = FakeEventSource.instances[0]!;
    expect(instance.url).toBe("/api/events");
    instance.onmessage?.({ data: '{"type":"connected","id":"channel","bootId":"boot"}' } as MessageEvent);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    expect(
      JSON.parse((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body as string).subscriptions,
    ).toEqual([{ id: "1", path: "/api/sessions/abc%2F123/events" }]);
    instance.onmessage?.({
      data: '{"type":"event","id":"1","bootId":"boot","event":{"type":"agent_settled"}}',
    } as MessageEvent);
    expect(handlers.onEvent).toHaveBeenCalledWith({ type: "agent_settled" });
    const closed = vi.spyOn(instance, "close");
    instance.onerror?.();
    expect(handlers.onError).toHaveBeenCalled();
    unsubscribe();
    expect(closed).toHaveBeenCalled();
  });

  it("calls onError on malformed payload", () => {
    const handlers = { onEvent: vi.fn(), onError: vi.fn() };
    const disconnect = connectSessionEvents("s1", handlers);
    const instance = FakeEventSource.instances[0]!;
    instance.onmessage?.({ data: "{not json" } as MessageEvent);
    expect(handlers.onEvent).not.toHaveBeenCalled();
    expect(handlers.onError).toHaveBeenCalled();
    disconnect();
  });
});

describe("connectConfigurationEvents", () => {
  let instances: {
    url: string;
    onmessage: ((e: MessageEvent) => void) | null;
    onerror: (() => void) | null;
    close: () => void;
  }[];

  beforeEach(() => {
    instances = [];
    class ES {
      onmessage: ((e: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(public url: string) {
        instances.push(this);
      }
      close() {}
    }
    vi.stubGlobal("EventSource", ES);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("validates configuration events and leaves native reconnect ownership open", () => {
    const handlers = { onEvent: vi.fn(), onError: vi.fn() };
    const disconnect = connectConfigurationEvents(handlers);
    const source = instances[0]!;
    expect(source.url).toBe("/api/events");
    source.onmessage?.({ data: '{"type":"connected","id":"channel","bootId":"boot-a"}' } as MessageEvent);
    const send = (event: unknown) =>
      source.onmessage?.({ data: JSON.stringify({ type: "event", id: "1", bootId: "boot-a", event }) } as MessageEvent);

    send({
      type: "config.updated",
      bootId: "boot-a",
      generation: 2,
      agentsChanged: true,
      modelsChanged: false,
      skillsChanged: true,
      runtimeChanged: true,
      projectWatchLeaseId: "project-watch-1",
    });
    expect(handlers.onEvent).toHaveBeenCalledWith({
      type: "config.updated",
      bootId: "boot-a",
      generation: 2,
      agentsChanged: true,
      modelsChanged: false,
      skillsChanged: true,
      runtimeChanged: true,
      projectWatchLeaseId: "project-watch-1",
    });

    send({
      type: "config.updated",
      bootId: "boot-a",
      generation: "2",
      agentsChanged: true,
      modelsChanged: false,
      skillsChanged: false,
      runtimeChanged: true,
    });
    expect(handlers.onEvent).toHaveBeenCalledTimes(1);
    expect(handlers.onError).toHaveBeenCalledTimes(1);

    send({
      type: "config.updated",
      generation: 3,
      agentsChanged: true,
      modelsChanged: false,
      skillsChanged: false,
      runtimeChanged: true,
    });
    expect(handlers.onEvent).toHaveBeenCalledTimes(1);
    expect(handlers.onError).toHaveBeenCalledTimes(2);

    const close = vi.spyOn(source, "close");
    source.onerror?.();
    expect(handlers.onError).toHaveBeenCalledTimes(3);
    disconnect();
    expect(close).toHaveBeenCalledOnce();
  });
});
