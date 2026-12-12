import { act, renderHook, waitFor } from "@testing-library/react";
import { type ReactNode, StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionSnapshotDto, SubagentSupervisorEventDto } from "../../../web/contracts";
import * as api from "../api";
import { useSessionConnection } from "./useSessionConnection";

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getSnapshot: vi.fn(),
    connectSessionEvents: vi.fn(),
    sendPrompt: vi.fn(),
    openSession: vi.fn(),
    abortSession: vi.fn(),
    navigateSessionTree: vi.fn(),
  };
});

const initialSnapshot: SessionSnapshotDto = {
  runtimeConfigurationGeneration: 1,
  session: {
    id: "s1",
    cwd: "/paper",
    sessionFile: "/agent/sessions/--paper--/session.jsonl",
    isStreaming: false,
    status: "ready",
  },
  timeline: [
    {
      kind: "message",
      entryId: "snapshot-assistant",
      message: { role: "assistant", content: [{ type: "text", text: "snapshot text" }] },
    },
  ],
  subagents: [],
  compactionPolicy: { triggerPercent: 70, enabled: true },
} as never;

let handlers: api.SessionEventHandlers[];

function emit(event: unknown, index = handlers.length - 1) {
  let complete = event;
  if (event && typeof event === "object") {
    const source = event as Record<string, unknown>;
    const messages = Array.isArray(source.messages) ? source.messages : undefined;
    if (source.type === "snapshot" && source.timeline === undefined && messages !== undefined) {
      complete = {
        ...source,
        timeline: messages.map((message, messageIndex) => ({
          kind: "message",
          entryId:
            message && typeof message === "object" && typeof (message as { id?: unknown }).id === "string"
              ? (message as { id: string }).id
              : `event-${messageIndex}`,
          message,
        })),
      };
    }
    if (
      (source.type === "snapshot" || source.type === "session_stats_changed") &&
      source.compactionPolicy === undefined
    ) {
      complete = { ...(complete as Record<string, unknown>), compactionPolicy: { triggerPercent: 70, enabled: true } };
    }
  }
  act(() => handlers[index]?.onEvent(complete));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function reopenedSession(id = "s2") {
  return {
    id,
    cwd: "/paper",
    sessionFile: "/agent/sessions/--paper--/session.jsonl",
    isStreaming: false,
    status: "ready" as const,
  };
}

function unknownSession() {
  return new api.ApiError(404, { error: "Unknown session: s1" });
}

function supervisorEvent(overrides: Partial<SubagentSupervisorEventDto> = {}): SubagentSupervisorEventDto {
  return {
    type: "subagent_supervisor",
    launchId: "launch-0",
    ownerSessionId: "s1",
    toolCallId: "subagent-0",
    agent: "search",
    agentId: "search_0",
    childSessionId: "child-0",
    status: "working",
    ...overrides,
  };
}

function subagentLaunchEnd(): unknown {
  return {
    type: "tool_execution_end",
    toolCallId: "subagent-0",
    toolName: "subagent",
    isError: false,
    result: {
      content: [{ type: "text", text: "search_0 is working." }],
      details: {
        mode: "single",
        background: true,
        job: {
          launchId: "launch-0",
          ownerSessionId: "s1",
          toolCallId: "subagent-0",
          agent: "search",
          agentId: "search_0",
          childSessionId: "child-0",
          status: "working",
        },
      },
    },
  };
}

describe("useSessionConnection", () => {
  afterEach(() => vi.unstubAllGlobals());
  beforeEach(() => {
    handlers = [];
    vi.mocked(api.getSnapshot).mockReset().mockResolvedValue(initialSnapshot);
    vi.mocked(api.connectSessionEvents)
      .mockReset()
      .mockImplementation((_id, nextHandlers) => {
        handlers.push(nextHandlers);
        return vi.fn();
      });
    vi.mocked(api.sendPrompt).mockReset().mockResolvedValue(undefined);
    vi.mocked(api.openSession).mockReset();
    vi.mocked(api.abortSession).mockReset().mockResolvedValue(undefined);
    vi.mocked(api.navigateSessionTree).mockReset().mockResolvedValue({ cancelled: false, leafId: null });
  });

  it("uses the snapshot barrier for full background replacements and ignores malformed or superseded events", async () => {
    const stale = deferred<SessionSnapshotDto>();
    vi.mocked(api.getSnapshot).mockReturnValueOnce(stale.promise);
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    const task = {
      id: "shell",
      kind: "shell",
      sessionID: "s1",
      description: "Train",
      status: "running",
      blocking: false,
    };
    emit({ ...initialSnapshot, type: "snapshot", backgroundTasks: [task] });
    expect(result.current.view.backgroundTasks).toEqual([task]);
    emit({ type: "background_tasks_changed", tasks: [] });
    await act(async () => stale.resolve({ ...initialSnapshot, backgroundTasks: [task] } as never));
    expect(result.current.view.backgroundTasks).toEqual([]);
    emit({ type: "background_tasks_changed", tasks: [{ ...task, blocking: "yes" }] });
    expect(result.current.view.backgroundTasks).toEqual([]);
    emit({ ...initialSnapshot, type: "snapshot", backgroundTasks: [task] });
    act(() => result.current.refresh());
    await waitFor(() => expect(handlers.length).toBe(2));
    emit({ ...initialSnapshot, type: "snapshot", backgroundTasks: [] });
    emit({ type: "background_tasks_changed", tasks: [task] }, 0);
    expect(result.current.view.backgroundTasks).toEqual([]);
  });

  it("delivers output invalidations through the current root stream after settlement without changing history", async () => {
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.status).toBe("ready"));
    const invalidate = vi.fn();
    const unsubscribe = result.current.subscribeBackgroundOutput(invalidate);
    const messages = result.current.view.messages;
    emit({ type: "agent_settled" });
    emit({ type: "background_output_changed", taskId: "shell-a" });
    expect(invalidate).toHaveBeenCalledWith("shell-a");
    emit({ type: "background_output_changed", taskId: "" });
    expect(invalidate).toHaveBeenCalledTimes(1);
    act(() => result.current.refresh());
    await waitFor(() => expect(handlers).toHaveLength(2));
    emit({ type: "background_output_changed", taskId: "old-root-shell" }, 0);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(result.current.view.messages.map((message) => message.text)).toEqual(
      messages.map((message) => message.text),
    );
    unsubscribe();
    emit({ type: "background_output_changed", taskId: "shell-a" });
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it("does not roll back background events while a navigation snapshot is in flight", async () => {
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.status).toBe("ready"));
    const pending = deferred<SessionSnapshotDto>();
    vi.mocked(api.getSnapshot).mockReturnValueOnce(pending.promise);
    let navigation!: ReturnType<typeof result.current.navigateTree>;
    act(() => {
      navigation = result.current.navigateTree("entry");
    });
    await waitFor(() => expect(api.getSnapshot).toHaveBeenCalledTimes(2));
    const task = {
      id: "shell",
      kind: "shell",
      sessionID: "s1",
      description: "Train",
      status: "running",
      blocking: false,
    };
    emit({ type: "background_tasks_changed", tasks: [task] });
    await act(async () => {
      pending.resolve({ ...initialSnapshot, backgroundTasks: [] });
      await navigation;
    });
    expect(result.current.view.backgroundTasks).toEqual([task]);
  });
  it("a peer navigation during a local snapshot wins over stale history and stale editor text", async () => {
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.status).toBe("ready"));
    const stale = deferred<SessionSnapshotDto>();
    vi.mocked(api.navigateSessionTree).mockResolvedValue({
      cancelled: false,
      leafId: "A",
      editorText: "from A",
      branchRevision: 1,
    });
    vi.mocked(api.getSnapshot).mockReturnValueOnce(stale.promise).mockResolvedValue(initialSnapshot);
    let navigation!: ReturnType<typeof result.current.navigateTree>;
    act(() => {
      navigation = result.current.navigateTree("A");
    });
    await waitFor(() => expect(api.getSnapshot).toHaveBeenCalledTimes(2));
    emit({ type: "session_branch_changed", sessionId: "s1", leafId: "B", branchRevision: 2 });
    await act(async () => {
      stale.resolve({ ...initialSnapshot, timeline: [] });
      expect(await navigation).toMatchObject({ cancelled: true });
    });
    expect(result.current.view.messages[0]?.text).toBe("snapshot text");
  });

  it("hydrates the parent session and lets reconnect snapshots replace ordinary transcript state", async () => {
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));

    await waitFor(() => expect(result.current.view.messages[0]?.text).toBe("snapshot text"));
    expect(result.current.status).toBe("ready");
    expect(result.current.sessionPath).toBe("/agent/sessions/--paper--/session.jsonl");

    emit({
      type: "message_start",
      message: { id: "stale", role: "assistant", content: [{ type: "text", text: "stale live text" }] },
    });
    emit({
      type: "snapshot",
      runtimeConfigurationGeneration: 1,
      session: { id: "s1", cwd: "/paper", isStreaming: false, status: "ready" },
      messages: [{ role: "assistant", content: [{ type: "text", text: "authoritative reconnect" }] }],
      subagents: [],
    });

    expect(result.current.view.messages.map((message) => message.text)).toEqual(["authoritative reconnect"]);
  });

  it("reports a missing workspace without treating it as a deleted session or retrying the prompt", async () => {
    const missing = vi.fn();
    const { result } = renderHook(() =>
      useSessionConnection({ initialSessionId: "s1", cwd: "/paper", onWorkspaceMissing: missing }),
    );
    await waitFor(() => expect(result.current.status).toBe("ready"));
    vi.mocked(api.sendPrompt).mockRejectedValueOnce(
      new api.ApiError(404, { code: "WORKSPACE_MISSING", cwd: "/paper", error: "missing" }),
    );
    await act(async () => result.current.send("continue"));
    expect(missing).toHaveBeenCalledWith("/paper");
    expect(api.openSession).not.toHaveBeenCalled();
    expect(result.current.deleted).toBe(false);
    expect(result.current.view.messages[0]?.text).toBe("snapshot text");
  });

  it("ends the old connection on relocation without discarding its history or admitting late sends", async () => {
    const relocated = vi.fn();
    const { result } = renderHook(() =>
      useSessionConnection({ initialSessionId: "s1", cwd: "/paper", onRelocated: relocated }),
    );
    await waitFor(() => expect(result.current.status).toBe("ready"));
    emit({ type: "session_relocated", sessionId: "s1", cwd: "/moved" });
    await act(async () => result.current.send("late"));
    expect(relocated).toHaveBeenCalledExactlyOnceWith({ id: "s1", cwd: "/moved" });
    expect(api.sendPrompt).not.toHaveBeenCalled();
    expect(result.current.view.messages[0]?.text).toBe("snapshot text");
    expect(result.current.deleted).toBe(false);
  });

  it("makes deletion terminal before late HTTP/SSE hydration and rejects further work", async () => {
    const pending = deferred<SessionSnapshotDto>();
    vi.mocked(api.getSnapshot).mockReturnValueOnce(pending.promise);
    const { result } = renderHook(() =>
      useSessionConnection({ initialSessionId: "s1", cwd: "/paper", onEvent: () => true }),
    );
    const close = vi.mocked(api.connectSessionEvents).mock.results[0]!.value;
    emit({ type: "session_deleted", sessionId: "s1" });
    await act(async () => pending.resolve(initialSnapshot));
    emit({ type: "snapshot", ...initialSnapshot });
    emit({ type: "agent_start" });
    act(() => handlers[0]!.onError());
    expect(result.current.deleted).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
    expect(result.current.view.messages).toEqual([]);
    expect(result.current.status).toBe("stopped");
    expect(result.current.sessionPath).toBeNull();
    expect(result.current.fileWatchLeaseId).toBeNull();
    await act(async () => {
      await result.current.send("must not send");
      await result.current.abort();
    });
    expect(api.sendPrompt).not.toHaveBeenCalled();
    expect(api.openSession).not.toHaveBeenCalled();
    expect(api.abortSession).not.toHaveBeenCalled();
  });

  it("ignores malformed and foreign deletion frames without suppressing hydration", async () => {
    const pending = deferred<SessionSnapshotDto>();
    vi.mocked(api.getSnapshot).mockReturnValueOnce(pending.promise);
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    for (const sessionId of [undefined, "", 42, "other"]) emit({ type: "session_deleted", sessionId });
    await act(async () => pending.resolve(initialSnapshot));
    expect(result.current.deleted).toBe(false);
    expect(result.current.view.messages[0]?.text).toBe("snapshot text");
  });

  it("discards queued deltas and settles pending output, retry, compaction, and steers on deletion", async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal(
      "requestAnimationFrame",
      vi.fn((callback: FrameRequestCallback) => frames.push(callback)),
    );
    const cancelFrame = vi.fn();
    vi.stubGlobal("cancelAnimationFrame", cancelFrame);
    const pending = deferred<undefined>();
    vi.mocked(api.sendPrompt).mockReturnValueOnce(pending.promise);
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.status).toBe("ready"));
    let sending!: ReturnType<typeof result.current.send>;
    act(() => {
      sending = result.current.send("work");
    });
    emit({ type: "agent_start" });
    emit({
      type: "message_start",
      message: { id: "live", role: "assistant", content: [{ type: "text", text: "visible" }] },
    });
    emit({ type: "queue_update", steering: ["queued"] });
    emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "retry" });
    emit({ type: "compaction_state_changed", state: "queued" });
    emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: " stale frame" },
    });
    expect(frames).toHaveLength(1);
    emit({ type: "session_deleted", sessionId: "s1" });
    act(() => frames[0]!(0));
    pending.reject(unknownSession());
    await act(async () => sending);
    expect(cancelFrame).toHaveBeenCalledWith(1);
    expect(result.current.view.messages.at(-1)).toMatchObject({ text: "visible", streaming: false, isThinking: false });
    expect(result.current.view).toMatchObject({ isStreaming: false, steers: [], retry: null, compactionState: "idle" });
    expect(result.current.accepting).toBe(false);
    expect(result.current.pendingOutput).toBe(false);
    expect(api.openSession).not.toHaveBeenCalled();
  });

  it.each(["open", "stream"])("cancels automatic resend when deletion arrives during reopen %s", async (phase) => {
    const pendingOpen = deferred<ReturnType<typeof reopenedSession>>();
    vi.mocked(api.sendPrompt).mockRejectedValueOnce(unknownSession());
    vi.mocked(api.openSession).mockReturnValueOnce(pendingOpen.promise);
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.sessionPath).not.toBeNull());
    emit({ type: "session_deactivated", sessionId: "s1" });
    expect(vi.mocked(api.connectSessionEvents).mock.results[0]!.value).not.toHaveBeenCalled();
    let sending!: ReturnType<typeof result.current.send>;
    act(() => {
      sending = result.current.send("continue");
    });
    await waitFor(() => expect(api.openSession).toHaveBeenCalledTimes(1));
    if (phase === "stream") {
      await act(async () => pendingOpen.resolve(reopenedSession("s1")));
      await waitFor(() => expect(handlers).toHaveLength(2));
    }
    emit({ type: "session_deleted", sessionId: "s1" });
    expect(result.current.accepting).toBe(false);
    expect(result.current.pendingOutput).toBe(false);
    pendingOpen.resolve(reopenedSession("s1"));
    await act(async () => sending);
    emit({ type: "snapshot", ...initialSnapshot });
    expect(api.sendPrompt).toHaveBeenCalledTimes(1);
    expect(result.current.deleted).toBe(true);
    expect(result.current.accepting).toBe(false);
    expect(result.current.pendingOutput).toBe(false);
  });

  it("ignores late steer and abort failures after deletion", async () => {
    const steer = deferred<undefined>();
    const abort = deferred<void>();
    vi.mocked(api.sendPrompt).mockReturnValueOnce(steer.promise);
    vi.mocked(api.abortSession).mockReturnValueOnce(abort.promise);
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.status).toBe("ready"));
    emit({ type: "agent_start" });
    let sending!: ReturnType<typeof result.current.send>;
    let aborting!: Promise<void>;
    act(() => {
      sending = result.current.send("steer");
      aborting = result.current.abort();
    });
    emit({ type: "session_deleted", sessionId: "s1" });
    steer.reject(new Error("stale steer failure"));
    abort.reject(new Error("stale abort failure"));
    await act(async () => {
      await sending;
      await aborting;
    });
    expect(result.current.deleted).toBe(true);
    expect(result.current.notice).toBeNull();
  });

  it("accepts deletion while a same-id reopen is handing over to its new stream", async () => {
    const pendingOpen = deferred<ReturnType<typeof reopenedSession>>();
    vi.mocked(api.sendPrompt).mockRejectedValueOnce(unknownSession());
    vi.mocked(api.openSession).mockReturnValueOnce(pendingOpen.promise);
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.sessionPath).not.toBeNull());
    let sending!: ReturnType<typeof result.current.send>;
    act(() => {
      sending = result.current.send("continue");
    });
    await waitFor(() => expect(api.openSession).toHaveBeenCalledTimes(1));
    await act(async () => {
      pendingOpen.resolve(reopenedSession("s1"));
      await Promise.resolve();
      handlers[0]!.onEvent({ type: "session_deleted", sessionId: "s1" });
    });
    expect(result.current.deleted).toBe(true);
    await act(async () => sending);
    expect(api.sendPrompt).toHaveBeenCalledTimes(1);
    expect(api.connectSessionEvents).toHaveBeenCalledTimes(1);
  });

  it.each(["none", "session_deactivated", "agent_settled"])(
    "preserves the successor send when the superseded same-id stream delivers %s during handover",
    async (lateEvent) => {
      const pendingOpen = deferred<ReturnType<typeof reopenedSession>>();
      vi.mocked(api.sendPrompt).mockRejectedValueOnce(unknownSession());
      vi.mocked(api.openSession).mockReturnValueOnce(pendingOpen.promise);
      const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
      await waitFor(() => expect(result.current.sessionPath).not.toBeNull());
      emit({ type: "session_deactivated", sessionId: "s1" });
      const oldStream = handlers[0]!;
      let sending!: ReturnType<typeof result.current.send>;
      act(() => {
        sending = result.current.send("continue");
      });
      await waitFor(() => expect(api.openSession).toHaveBeenCalledTimes(1));
      await act(async () => {
        pendingOpen.resolve(reopenedSession("s1"));
        await Promise.resolve();
        // The reopen continuation has reserved its successor, but React has not attached it yet.
        if (lateEvent !== "none") oldStream.onEvent({ type: lateEvent, sessionId: "s1" });
      });
      expect(handlers).toHaveLength(2);
      emit({ type: "snapshot", ...initialSnapshot });
      await act(async () => sending);

      expect({
        sends: vi.mocked(api.sendPrompt).mock.calls,
        accepting: result.current.accepting,
        pendingOutput: result.current.pendingOutput,
        notice: result.current.notice,
      }).toEqual({
        sends: [
          ["s1", "continue"],
          ["s1", "continue"],
        ],
        accepting: false,
        pendingOutput: true,
        notice: null,
      });
      expect(result.current.deleted).toBe(false);
    },
  );

  it.each(["navigate", "snapshot"])("rejects late tree %s completion after deletion", async (phase) => {
    const navigation = deferred<Awaited<ReturnType<typeof api.navigateSessionTree>>>();
    const snapshot = deferred<SessionSnapshotDto>();
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.status).toBe("ready"));
    vi.mocked(api.navigateSessionTree).mockReturnValueOnce(navigation.promise);
    vi.mocked(api.getSnapshot).mockReturnValueOnce(snapshot.promise);
    let navigating!: ReturnType<typeof result.current.navigateTree>;
    act(() => {
      navigating = result.current.navigateTree("entry");
    });
    if (phase === "snapshot")
      await act(async () => navigation.resolve({ cancelled: false, leafId: "entry", editorText: "stale draft" }));
    emit({ type: "session_deleted", sessionId: "s1" });
    navigation.resolve({ cancelled: false, leafId: "entry", editorText: "stale draft" });
    snapshot.resolve({
      ...initialSnapshot,
      session: { ...initialSnapshot.session, isStreaming: true, status: "running" },
    });
    let outcome: Awaited<typeof navigating> | undefined;
    await act(async () => {
      outcome = await navigating;
    });
    expect(outcome).toMatchObject({ cancelled: true });
    expect(outcome?.editorText).toBeUndefined();
    expect(result.current.status).toBe("stopped");
    expect(result.current.view.isStreaming).toBe(false);
    if (phase === "navigate") expect(api.getSnapshot).toHaveBeenCalledTimes(1);
  });

  it("orders increasing live runtime generations and lets reconnect snapshots replace them authoritatively", async () => {
    vi.mocked(api.getSnapshot).mockResolvedValueOnce({
      ...initialSnapshot,
      runtimeConfigurationGeneration: 2,
    });
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.view.runtimeConfigurationGeneration).toBe(2));

    emit({ type: "runtime_configuration_applied", generation: 3 });
    emit({ type: "runtime_configuration_applied", generation: 3 });
    emit({ type: "runtime_configuration_applied", generation: 1 });
    emit({ type: "runtime_configuration_applied", generation: 3.5 });

    expect(result.current.view.runtimeConfigurationGeneration).toBe(3);

    emit({
      type: "snapshot",
      runtimeConfigurationGeneration: 1,
      session: { id: "s1", cwd: "/paper", isStreaming: false, status: "ready" },
      messages: [],
      subagents: [],
    });
    expect(result.current.view.runtimeConfigurationGeneration).toBe(1);

    const hydrationRevision = result.current.view.hydrationRevision;
    emit({
      type: "snapshot",
      runtimeConfigurationGeneration: -1,
      session: { id: "s1", cwd: "/paper", isStreaming: false, status: "ready" },
      messages: [{ role: "assistant", content: [{ type: "text", text: "malformed snapshot" }] }],
      subagents: [],
    });
    expect(result.current.view.runtimeConfigurationGeneration).toBe(1);
    expect(result.current.view.hydrationRevision).toBe(hydrationRevision);
  });

  it("does not let a malformed generation snapshot suppress a pending valid HTTP snapshot", async () => {
    const pendingHttp = deferred<SessionSnapshotDto>();
    vi.mocked(api.getSnapshot).mockReturnValueOnce(pendingHttp.promise);
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(handlers).toHaveLength(1));

    emit({
      type: "snapshot",
      runtimeConfigurationGeneration: -1,
      session: { id: "s1", cwd: "/paper", isStreaming: false, status: "ready" },
      messages: [],
      subagents: [],
    });
    act(() =>
      pendingHttp.resolve({
        ...initialSnapshot,
        runtimeConfigurationGeneration: 5,
      }),
    );

    await waitFor(() => expect(result.current.view.runtimeConfigurationGeneration).toBe(5));
  });

  it("exposes the exact file-watch lease from each SSE snapshot", async () => {
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.status).toBe("ready"));

    emit({
      type: "snapshot",
      runtimeConfigurationGeneration: 1,
      session: { id: "s1", cwd: "/paper", isStreaming: false, status: "ready" },
      messages: [],
      subagents: [],
      fileWatchLeaseId: "lease-first",
    });
    expect(result.current.fileWatchLeaseId).toBe("lease-first");

    emit({
      type: "snapshot",
      runtimeConfigurationGeneration: 2,
      session: { id: "s1", cwd: "/paper", isStreaming: false, status: "ready" },
      messages: [],
      subagents: [],
      fileWatchLeaseId: "lease-reconnected",
    });
    expect(result.current.fileWatchLeaseId).toBe("lease-reconnected");
  });

  it("replaces native context usage and compaction state from live session events", async () => {
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.status).toBe("ready"));

    emit({
      type: "session_stats_changed",
      contextUsage: { tokens: 91_000, contextWindow: 100_000, percent: 91 },
      compactionPolicy: { triggerPercent: 80, enabled: false },
    });
    emit({ type: "compaction_state_changed", state: "queued" });

    expect(result.current.view.contextUsage).toEqual({ tokens: 91_000, contextWindow: 100_000, percent: 91 });
    expect(result.current.view.compactionPolicy).toEqual({ triggerPercent: 80, enabled: false });
    expect(result.current.view.compactionState).toBe("queued");

    emit({ type: "session_stats_changed", compactionPolicy: { triggerPercent: 75, enabled: true } });
    emit({ type: "compaction_state_changed", state: "idle" });
    expect(result.current.view.contextUsage).toBeUndefined();
    expect(result.current.view.compactionPolicy).toEqual({ triggerPercent: 75, enabled: true });
    expect(result.current.view.compactionState).toBe("idle");
  });

  it("replaces recursive API usage from the dedicated SSE event", async () => {
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.status).toBe("ready"));
    const totals = {
      records: 2,
      input: 8,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      reasoning: 0,
      totalTokens: 10,
      cacheHitRate: 0,
      cost: { input: 0.1, output: 0.1, cacheRead: 0, cacheWrite: 0, total: 0.2 },
    };
    const statistics = {
      rootSessionId: "s1",
      total: totals,
      sessions: [{ sessionId: "s1", direct: totals, subtree: totals, models: [] }],
      partial: false,
      warnings: [],
    };

    emit({ type: "api_usage_changed", statistics });

    expect(result.current.view.apiUsage).toEqual(statistics);
  });

  it("surfaces native compaction failures and clears the notice on the next send", async () => {
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.status).toBe("ready"));

    emit({
      type: "compaction_end",
      reason: "manual",
      result: undefined,
      aborted: false,
      willRetry: false,
      errorMessage: "Compaction failed: Nothing to compact",
    });

    expect(result.current.notice).toBe("Compaction failed: Nothing to compact");

    await act(async () => result.current.send("continue"));
    expect(result.current.notice).toBeNull();
  });

  it("delivers auto_retry events to the reducer", async () => {
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.view.messages[0]?.text).toBe("snapshot text"));
    emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "429 rate limited" });
    await waitFor(() => expect(result.current.view.retry?.attempt).toBe(1));
    expect(result.current.view.retry?.errorMessage).toBe("429 rate limited");
    emit({ type: "auto_retry_end", success: true, attempt: 1 });
    await waitFor(() => expect(result.current.view.retry).toBeNull());
  });

  it("survives StrictMode effect replay and continues hydrating, receiving events, and sending", async () => {
    const delayedSnapshot = deferred<SessionSnapshotDto>();
    const delayedSend = deferred<undefined>();
    vi.mocked(api.getSnapshot)
      .mockReset()
      .mockImplementation(() => delayedSnapshot.promise);
    vi.mocked(api.sendPrompt).mockReturnValueOnce(delayedSend.promise);
    const wrapper = ({ children }: { children: ReactNode }) => <StrictMode>{children}</StrictMode>;
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }), {
      wrapper,
    });

    delayedSnapshot.resolve(initialSnapshot);
    await waitFor(() => expect(result.current.view.messages[0]?.text).toBe("snapshot text"));
    emit({ type: "agent_start" });
    emit({ type: "message_start", message: { id: "strict", role: "assistant", content: [] } });
    emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "after replay" },
    });
    let sending!: ReturnType<typeof result.current.send>;
    act(() => {
      sending = result.current.send("continue");
    });
    delayedSend.resolve(undefined);
    await act(async () => sending);

    await waitFor(() => expect(result.current.view.messages.at(-1)?.text).toBe("after replay"));
    expect(api.sendPrompt).toHaveBeenCalledWith("s1", "continue");
  });

  it("reduces the parent run lifecycle independently from message completion", async () => {
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.status).toBe("ready"));

    emit({ type: "agent_start" });
    emit({ type: "message_start", message: { id: "m1", role: "assistant", content: [] } });
    emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "streamed" },
    });
    emit({
      type: "message_end",
      message: { id: "m1", role: "assistant", content: [{ type: "text", text: "streamed answer" }] },
    });

    expect(result.current.view.messages.at(-1)?.text).toBe("streamed answer");
    expect(result.current.view.messages.at(-1)?.streaming).toBe(false);
    expect(result.current.view.isStreaming).toBe(true);

    emit({ type: "agent_settled" });
    expect(result.current.view.isStreaming).toBe(false);
  });

  it("keeps aggregate running when the root settles before active descendants", async () => {
    vi.mocked(api.getSnapshot).mockResolvedValueOnce({
      ...initialSnapshot,
      session: { ...initialSnapshot.session, status: "running", isStreaming: true },
    });
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.view.isStreaming).toBe(true));

    emit({ type: "agent_settled" });
    expect(result.current.view.isStreaming).toBe(false);
    expect(result.current.status).toBe("running");

    emit({ type: "session_activity_changed", status: "running", isStreaming: false });
    expect(result.current.status).toBe("running");
    emit({ type: "session_activity_changed", status: "ready", isStreaming: false });
    expect(result.current.status).toBe("ready");
  });

  it("applies root streaming from authoritative activity replacements without raw lifecycle frames", async () => {
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.status).toBe("ready"));

    emit({ type: "session_activity_changed", status: "running", isStreaming: true });
    expect(result.current.status).toBe("running");
    expect(result.current.view.isStreaming).toBe(true);
    emit({ type: "message_start", message: { id: "replacement-row", role: "assistant", content: [] } });

    emit({ type: "session_activity_changed", status: "running", isStreaming: false });
    expect(result.current.status).toBe("running");
    expect(result.current.view.isStreaming).toBe(false);
    expect(result.current.view.activeMessageKey).toBeUndefined();
  });

  it("starts a normal root prompt while only descendants keep aggregate status running", async () => {
    const pendingPrompt = deferred<undefined>();
    vi.mocked(api.sendPrompt).mockReturnValueOnce(pendingPrompt.promise);
    vi.mocked(api.getSnapshot).mockResolvedValueOnce({
      ...initialSnapshot,
      session: { ...initialSnapshot.session, status: "running", isStreaming: false },
    });
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.status).toBe("running"));
    expect(result.current.view.isStreaming).toBe(false);

    let sending!: ReturnType<typeof result.current.send>;
    act(() => {
      sending = result.current.send("new root turn");
    });

    await waitFor(() => expect(result.current.accepting).toBe(true));
    expect(result.current.pendingOutput).toBe(true);
    emit({ type: "session_activity_changed", status: "ready", isStreaming: false });
    expect(result.current.accepting).toBe(true);
    expect(result.current.pendingOutput).toBe(true);
    pendingPrompt.resolve(undefined);
    await act(async () => sending);
  });

  it("reduces valid supervisor frames only for the current root and keeps root run state ready", async () => {
    const onSupervisorEvent = vi.fn();
    const { result } = renderHook(() =>
      useSessionConnection({ initialSessionId: "s1", cwd: "/paper", onSupervisorEvent }),
    );
    await waitFor(() => expect(result.current.status).toBe("ready"));
    emit({
      type: "tool_execution_start",
      toolCallId: "subagent-0",
      toolName: "subagent",
      args: { agent: "search", task: "collect papers" },
    });
    emit(subagentLaunchEnd());

    const rootComplete = supervisorEvent({ status: "complete", latestMessage: "root handoff" });
    emit(rootComplete);

    expect(onSupervisorEvent).toHaveBeenCalledWith(rootComplete);
    expect(result.current.status).toBe("ready");
    expect(result.current.view.isStreaming).toBe(false);
    expect(result.current.view.tools[0]).toMatchObject({
      ownerSessionId: "s1",
      toolCallId: "subagent-0",
      running: false,
      done: true,
      latestMessage: "root handoff",
    });

    const nested = supervisorEvent({
      ownerSessionId: "child-owner",
      toolCallId: "nested-tool",
      childSessionId: "grandchild",
      event: {
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "nested delta" },
      } as never,
    });
    emit(nested);

    expect(onSupervisorEvent).toHaveBeenLastCalledWith(nested);
    expect(result.current.view.tools).toHaveLength(1);
    expect(result.current.view.tools[0]?.latestMessage).toBe("root handoff");
    expect(result.current.status).toBe("ready");
  });

  it("always forwards a valid supervisor frame before the generic event callback can consume it", async () => {
    const onEvent = vi.fn(() => true);
    const onSupervisorEvent = vi.fn();
    const { result } = renderHook(() =>
      useSessionConnection({ initialSessionId: "s1", cwd: "/paper", onEvent, onSupervisorEvent }),
    );
    await waitFor(() => expect(result.current.status).toBe("ready"));
    const nested = supervisorEvent({ ownerSessionId: "child-owner", toolCallId: "nested-tool" });

    emit(nested);

    expect(onSupervisorEvent).toHaveBeenCalledWith(nested);
    expect(result.current.status).toBe("ready");
  });

  it("rejects malformed or path-bearing dedicated frames", async () => {
    const onSupervisorEvent = vi.fn();
    const { result } = renderHook(() =>
      useSessionConnection({ initialSessionId: "s1", cwd: "/paper", onSupervisorEvent }),
    );
    await waitFor(() => expect(result.current.status).toBe("ready"));

    emit({ ...supervisorEvent(), sessionPath: "/private/child.jsonl" });
    emit({ ...supervisorEvent(), agentId: 42 });

    expect(onSupervisorEvent).not.toHaveBeenCalled();
    expect(result.current.status).toBe("ready");
    expect(result.current.notice).toBeNull();
  });

  it("treats agent settlement as terminal while a prompt request is still pending", async () => {
    const pendingPrompt = deferred<undefined>();
    vi.mocked(api.sendPrompt).mockReturnValueOnce(pendingPrompt.promise);
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.status).toBe("ready"));

    let sending!: ReturnType<typeof result.current.send>;
    act(() => {
      sending = result.current.send("continue");
    });
    await waitFor(() => expect(result.current.accepting).toBe(true));
    emit({ type: "agent_start" });
    emit({ type: "message_start", message: { id: "settled-row", role: "assistant", content: [] } });
    emit({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "working" },
    });

    emit({ type: "agent_settled" });
    emit({ type: "session_activity_changed", status: "ready", isStreaming: false });

    expect(result.current.status).toBe("ready");
    expect(result.current.accepting).toBe(false);
    expect(result.current.pendingOutput).toBe(false);
    expect(result.current.view.isStreaming).toBe(false);
    expect(result.current.view.activeMessageKey).toBeUndefined();
    expect(result.current.view.messages.at(-1)).toMatchObject({ streaming: false, isThinking: false });

    pendingPrompt.resolve(undefined);
    await act(async () => sending);
    expect(result.current.status).toBe("ready");
    expect(result.current.accepting).toBe(false);
    expect(result.current.pendingOutput).toBe(false);
    expect(result.current.view.isStreaming).toBe(false);
  });

  it.each(["session_deactivated", "agent_settled"])(
    "returns a late refusal to the sending draft after %s without disturbing a newer prompt",
    async (type) => {
      const response = deferred<undefined>();
      vi.mocked(api.sendPrompt).mockReturnValueOnce(response.promise).mockResolvedValueOnce(undefined);
      const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
      await waitFor(() => expect(result.current.status).toBe("ready"));
      let sending!: ReturnType<typeof result.current.send>;
      act(() => {
        sending = result.current.send("first draft");
      });
      emit({ type, sessionId: "s1" });
      await act(async () => result.current.send("second draft"));
      response.reject(new api.ApiError(409, { error: "not admitted" }));
      await expect(sending).resolves.toBe("rejected");
      expect(result.current.pendingOutput).toBe(true);
      expect(result.current.notice).toBeNull();
      expect(api.openSession).not.toHaveBeenCalled();
      expect(api.sendPrompt).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["stop", "delete"])("does not restore a late refusal after explicit %s", async (terminal) => {
    const response = deferred<undefined>();
    vi.mocked(api.sendPrompt).mockReturnValueOnce(response.promise);
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.status).toBe("ready"));
    let sending!: ReturnType<typeof result.current.send>;
    act(() => {
      sending = result.current.send("first draft");
    });
    emit({ type: "session_deactivated", sessionId: "s1" });
    if (terminal === "stop") await act(async () => result.current.abort());
    else emit({ type: "session_deleted", sessionId: "s1" });
    response.reject(new api.ApiError(409, { error: "not admitted" }));
    await expect(sending).resolves.toBeUndefined();
  });

  it("clears pending feedback for handled commands only, without waiting for an agent run", async () => {
    vi.mocked(api.sendPrompt).mockResolvedValueOnce({ handled: true });
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.status).toBe("ready"));
    await act(async () => result.current.send("/local"));
    expect(result.current.accepting).toBe(false);
    expect(result.current.pendingOutput).toBe(false);
    await act(async () => result.current.send("/template"));
    expect(result.current.pendingOutput).toBe(true);
  });

  it("cannot settle a newer prompt with a delayed handled response", async () => {
    const local = deferred<{ handled: true }>();
    vi.mocked(api.sendPrompt).mockReturnValueOnce(local.promise);
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.status).toBe("ready"));
    let first!: ReturnType<typeof result.current.send>;
    act(() => {
      first = result.current.send("/local");
    });
    await act(async () => result.current.send("new prompt"));
    local.resolve({ handled: true });
    await act(async () => first);
    expect(result.current.pendingOutput).toBe(true);
  });

  it("clears pending feedback for a handled command after reopening its session", async () => {
    vi.mocked(api.sendPrompt).mockRejectedValueOnce(unknownSession()).mockResolvedValueOnce({ handled: true });
    vi.mocked(api.openSession).mockResolvedValueOnce(reopenedSession("s1"));
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.sessionPath).not.toBeNull());
    let sending!: ReturnType<typeof result.current.send>;
    act(() => {
      sending = result.current.send("/local");
    });
    await waitFor(() => expect(handlers).toHaveLength(2));
    emit({ ...initialSnapshot, type: "snapshot" });
    await act(async () => sending);
    expect(result.current.pendingOutput).toBe(false);
    expect(result.current.notice).toBeNull();
  });

  it("clears pending ownership and reports a send failure", async () => {
    vi.mocked(api.sendPrompt).mockRejectedValueOnce(new Error("prompt failed"));
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.sessionPath).not.toBeNull());

    await act(async () => result.current.send("continue"));

    expect(result.current.accepting).toBe(false);
    expect(result.current.pendingOutput).toBe(false);
    expect(result.current.notice).toBe("prompt failed");
  });

  it("reopens an unknown session and waits for its event snapshot before resending", async () => {
    vi.mocked(api.sendPrompt).mockRejectedValueOnce(unknownSession()).mockResolvedValueOnce(undefined);
    vi.mocked(api.openSession).mockResolvedValueOnce(reopenedSession());
    vi.mocked(api.getSnapshot)
      .mockResolvedValueOnce(initialSnapshot)
      .mockResolvedValue({
        runtimeConfigurationGeneration: 1,
        session: { id: "s2", cwd: "/paper", isStreaming: false, status: "ready" },
        timeline: [],
        subagents: [],
      } as never);
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.sessionPath).not.toBeNull());

    let sending!: ReturnType<typeof result.current.send>;
    act(() => {
      sending = result.current.send("continue");
    });
    await waitFor(() => expect(vi.mocked(api.connectSessionEvents).mock.calls.map(([id]) => id)).toEqual(["s1", "s2"]));
    expect(api.sendPrompt).toHaveBeenCalledTimes(1);

    emit({
      type: "snapshot",
      runtimeConfigurationGeneration: 1,
      session: { id: "s2", cwd: "/paper", isStreaming: false, status: "ready" },
      messages: [],
      subagents: [],
    });
    await act(async () => sending);

    expect(api.openSession).toHaveBeenCalledWith("/agent/sessions/--paper--/session.jsonl");
    expect(api.sendPrompt).toHaveBeenLastCalledWith("s2", "continue");
    expect(result.current.sessionId).toBe("s2");
    expect(result.current.accepting).toBe(false);
    expect(result.current.notice).toBeNull();
  });

  it("does not let delayed reopen HTTP overwrite its authoritative SSE snapshot and live events", async () => {
    const delayedHttp = deferred<SessionSnapshotDto>();
    vi.mocked(api.sendPrompt).mockRejectedValueOnce(unknownSession()).mockResolvedValueOnce(undefined);
    vi.mocked(api.openSession).mockResolvedValueOnce(reopenedSession());
    vi.mocked(api.getSnapshot)
      .mockResolvedValueOnce(initialSnapshot)
      .mockImplementation(() => delayedHttp.promise);
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.sessionPath).not.toBeNull());

    let sending!: ReturnType<typeof result.current.send>;
    act(() => {
      sending = result.current.send("continue");
    });
    await waitFor(() => expect(handlers).toHaveLength(2));
    emit({
      type: "snapshot",
      runtimeConfigurationGeneration: 2,
      session: reopenedSession(),
      messages: [{ role: "assistant", content: [{ type: "text", text: "authoritative SSE" }] }],
      subagents: [],
    });
    emit({
      type: "message_start",
      message: { id: "live", role: "assistant", content: [{ type: "text", text: "new live output" }] },
    });
    act(() =>
      delayedHttp.resolve({
        ...initialSnapshot,
        session: reopenedSession(),
        messages: [{ role: "assistant", content: [{ type: "text", text: "stale HTTP" }] }],
      } as never),
    );
    await act(async () => sending);

    expect(result.current.view.messages.map((message) => message.text)).toEqual([
      "authoritative SSE",
      "new live output",
    ]);
  });

  it("ignores old-generation HTTP, events, and errors after the session changes", async () => {
    const oldHttp = deferred<SessionSnapshotDto>();
    const currentHttp = deferred<SessionSnapshotDto>();
    vi.mocked(api.getSnapshot)
      .mockImplementationOnce(() => oldHttp.promise)
      .mockImplementationOnce(() => currentHttp.promise);
    vi.mocked(api.sendPrompt).mockRejectedValueOnce(unknownSession()).mockResolvedValueOnce(undefined);
    vi.mocked(api.openSession).mockResolvedValueOnce(reopenedSession());
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    emit({
      type: "snapshot",
      runtimeConfigurationGeneration: 1,
      session: reopenedSession("s1"),
      messages: [{ role: "assistant", content: [{ type: "text", text: "initial SSE" }] }],
      subagents: [],
    });
    await waitFor(() => expect(result.current.sessionPath).not.toBeNull());

    let sending!: ReturnType<typeof result.current.send>;
    act(() => {
      sending = result.current.send("continue");
    });
    await waitFor(() => expect(handlers).toHaveLength(2));
    emit(
      {
        type: "snapshot",
        runtimeConfigurationGeneration: 2,
        session: reopenedSession(),
        messages: [{ role: "assistant", content: [{ type: "text", text: "current SSE" }] }],
        subagents: [],
      },
      1,
    );
    act(() =>
      currentHttp.resolve({
        ...initialSnapshot,
        session: reopenedSession(),
        messages: [{ role: "assistant", content: [{ type: "text", text: "current HTTP" }] }],
      } as never),
    );
    await act(async () => sending);

    act(() =>
      oldHttp.resolve({
        ...initialSnapshot,
        session: { ...reopenedSession("old-session"), status: "error" },
        messages: [{ role: "assistant", content: [{ type: "text", text: "old HTTP" }] }],
      } as never),
    );
    emit(
      {
        type: "message_start",
        message: { id: "old-event", role: "assistant", content: [{ type: "text", text: "old event" }] },
      },
      0,
    );
    act(() => handlers[0]?.onError());

    expect(result.current.sessionId).toBe("s2");
    expect(result.current.status).toBe("ready");
    expect(result.current.notice).toBeNull();
    expect(result.current.view.messages.map((message) => message.text)).toEqual(["current SSE"]);
  });

  it("cancels a pending reopen on abort and never resends afterward", async () => {
    vi.mocked(api.sendPrompt).mockRejectedValueOnce(unknownSession()).mockResolvedValueOnce(undefined);
    vi.mocked(api.openSession).mockResolvedValueOnce(reopenedSession());
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.sessionPath).not.toBeNull());

    let settled = false;
    let sending!: Promise<void>;
    act(() => {
      sending = result.current.send("continue").then(() => {
        settled = true;
      });
    });
    await waitFor(() => expect(handlers).toHaveLength(2));
    await act(async () => result.current.abort());
    await waitFor(() => expect(settled).toBe(true));
    emit({
      type: "snapshot",
      runtimeConfigurationGeneration: 2,
      session: reopenedSession(),
      messages: [],
      subagents: [],
    });
    await sending;

    expect(api.sendPrompt).toHaveBeenCalledTimes(1);
    expect(result.current.accepting).toBe(false);
    expect(result.current.pendingOutput).toBe(false);
  });

  it("settles and prevents resend when a newer send supersedes a pending reopen", async () => {
    vi.mocked(api.sendPrompt)
      .mockRejectedValueOnce(unknownSession())
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined);
    vi.mocked(api.openSession).mockResolvedValueOnce(reopenedSession());
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.sessionPath).not.toBeNull());

    let firstSettled = false;
    let firstSend!: Promise<void>;
    act(() => {
      firstSend = result.current.send("first").then(() => {
        firstSettled = true;
      });
    });
    await waitFor(() => expect(handlers).toHaveLength(2));
    await act(async () => result.current.send("second"));
    await waitFor(() => expect(firstSettled).toBe(true));
    emit({
      type: "snapshot",
      runtimeConfigurationGeneration: 2,
      session: reopenedSession(),
      messages: [],
      subagents: [],
    });
    await firstSend;

    expect(api.sendPrompt).toHaveBeenCalledTimes(2);
    expect(api.sendPrompt).toHaveBeenNthCalledWith(1, "s1", "first");
    expect(api.sendPrompt).toHaveBeenNthCalledWith(2, "s2", "second");
  });

  it("rejects a pending reopen when the stream errors before its snapshot", async () => {
    vi.mocked(api.sendPrompt).mockRejectedValueOnce(unknownSession()).mockResolvedValueOnce(undefined);
    vi.mocked(api.openSession).mockResolvedValueOnce(reopenedSession());
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.sessionPath).not.toBeNull());

    let settled = false;
    let sending!: Promise<void>;
    act(() => {
      sending = result.current.send("continue").then(() => {
        settled = true;
      });
    });
    await waitFor(() => expect(handlers).toHaveLength(2));
    act(() => handlers[1]?.onError());
    await waitFor(() => expect(settled).toBe(true));
    await sending;

    expect(api.sendPrompt).toHaveBeenCalledTimes(1);
    expect(result.current.accepting).toBe(false);
    expect(result.current.pendingOutput).toBe(false);
    expect(result.current.notice).toBe("Connection lost — events will resume when the browser reconnects.");
  });

  it("settles a pending reopen when the hook unmounts", async () => {
    vi.mocked(api.sendPrompt).mockRejectedValueOnce(unknownSession()).mockResolvedValueOnce(undefined);
    vi.mocked(api.openSession).mockResolvedValueOnce(reopenedSession());
    const { result, unmount } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.sessionPath).not.toBeNull());

    let settled = false;
    let sending!: Promise<void>;
    act(() => {
      sending = result.current.send("continue").then(() => {
        settled = true;
      });
    });
    await waitFor(() => expect(handlers).toHaveLength(2));
    unmount();
    await waitFor(() => expect(settled).toBe(true));
    await sending;

    expect(api.sendPrompt).toHaveBeenCalledTimes(1);
  });

  it("preserves the actionable reopen error instead of restoring the unknown-session error", async () => {
    vi.mocked(api.sendPrompt).mockRejectedValueOnce(unknownSession());
    vi.mocked(api.openSession).mockRejectedValueOnce(new Error("Session file can no longer be reopened"));
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.sessionPath).not.toBeNull());

    await act(async () => result.current.send("continue"));

    expect(result.current.notice).toBe("Session file can no longer be reopened");
    expect(result.current.accepting).toBe(false);
    expect(result.current.pendingOutput).toBe(false);
  });

  it("ends local run and pending state after a successful abort", async () => {
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.status).toBe("ready"));
    emit({ type: "agent_start" });
    emit({ type: "message_start", message: { id: "abort-row", role: "assistant", content: [] } });
    emit({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "working" },
    });
    expect(result.current.status).toBe("running");

    await act(async () => result.current.abort());

    expect(api.abortSession).toHaveBeenCalledWith("s1");
    expect(result.current.view.isStreaming).toBe(false);
    expect(result.current.view.activeMessageKey).toBeUndefined();
    expect(result.current.view.messages.at(-1)).toMatchObject({ streaming: false, isThinking: false });
    expect(result.current.status).toBe("running");
    expect(result.current.accepting).toBe(false);
    expect(result.current.pendingOutput).toBe(false);

    emit({ type: "session_activity_changed", status: "ready", isStreaming: false });
    expect(result.current.status).toBe("ready");

    emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: " stale" },
    });
    expect(result.current.view.messages.at(-1)?.text).not.toContain("stale");
  });

  it("does not synthesize terminal child state after abort HTTP success", async () => {
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.status).toBe("ready"));
    emit({
      type: "tool_execution_start",
      toolCallId: "subagent-0",
      toolName: "subagent",
      args: { agent: "search", task: "collect papers" },
    });
    emit(subagentLaunchEnd());
    expect(result.current.view.tools[0]).toMatchObject({ supervised: true, running: true, done: false });

    await act(async () => result.current.abort());

    expect(result.current.status).toBe("ready");
    expect(result.current.view.tools[0]).toMatchObject({ supervised: true, running: true, done: false, error: false });

    emit(supervisorEvent({ status: "error", latestMessage: "Stopped" }));
    expect(result.current.view.tools[0]).toMatchObject({ running: false, done: true, error: true });
  });

  it("does not let a stale abort response terminate a newer run", async () => {
    const pendingAbort = deferred<void>();
    vi.mocked(api.abortSession).mockReturnValueOnce(pendingAbort.promise);
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.status).toBe("ready"));

    let aborting!: Promise<void>;
    act(() => {
      aborting = result.current.abort();
    });
    emit({ type: "agent_settled" });
    await act(async () => result.current.send("new run"));
    emit({ type: "agent_start" });
    emit({ type: "message_start", message: { id: "new-row", role: "assistant", content: [] } });

    await act(async () => pendingAbort.resolve());
    await aborting;

    expect(result.current.status).toBe("running");
    expect(result.current.view.isStreaming).toBe(true);
    expect(result.current.view.activeMessageKey).toBe("new-row");

    await act(async () => result.current.abort());
    expect(api.abortSession).toHaveBeenCalledTimes(2);
    expect(result.current.status).toBe("running");
    emit({ type: "session_activity_changed", status: "ready", isStreaming: false });
    expect(result.current.status).toBe("ready");
  });

  it.each([
    ["typed stream error", { type: "error", error: "stream failed" }, "error"],
    ["session deactivation", { type: "session_deactivated" }, "stopped"],
  ] as const)("clears all local run ownership on %s", async (_name, terminalEvent, expectedStatus) => {
    const pendingPrompt = deferred<undefined>();
    vi.mocked(api.sendPrompt).mockReturnValueOnce(pendingPrompt.promise);
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.status).toBe("ready"));
    act(() => void result.current.send("continue"));
    emit({ type: "agent_start" });
    emit({ type: "message_start", message: { id: "terminal-row", role: "assistant", content: [] } });
    emit({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "working" },
    });

    emit(terminalEvent);

    expect(result.current.status).toBe(expectedStatus);
    expect(result.current.accepting).toBe(false);
    expect(result.current.pendingOutput).toBe(false);
    expect(result.current.view.isStreaming).toBe(false);
    expect(result.current.view.activeMessageKey).toBeUndefined();
    expect(result.current.view.messages.at(-1)).toMatchObject({ streaming: false, isThinking: false });
    emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: " stale" },
    });
    expect(result.current.view.messages.at(-1)?.text).not.toContain("stale");
    pendingPrompt.resolve(undefined);
  });

  it("navigateTree calls the API and refreshes the snapshot view", async () => {
    vi.mocked(api.getSnapshot).mockResolvedValueOnce(initialSnapshot);
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.status).toBe("ready"));

    const branched: SessionSnapshotDto = {
      runtimeConfigurationGeneration: 1,
      session: {
        id: "s1",
        cwd: "/paper",
        sessionFile: "/agent/sessions/--paper--/session.jsonl",
        isStreaming: false,
        status: "ready",
      },
      timeline: [
        {
          kind: "message",
          entryId: "edited-user",
          message: { role: "user", content: [{ type: "text", text: "edited" }] },
        },
      ],
      subagents: [],
    } as never;
    vi.mocked(api.getSnapshot).mockResolvedValueOnce(branched);

    vi.mocked(api.navigateSessionTree).mockResolvedValueOnce({
      cancelled: false,
      editorText: "original prompt",
      leafId: "entry-0",
    });
    let navigation: unknown;
    await act(async () => {
      navigation = await (
        result.current.navigateTree as unknown as (
          entryId: string,
          options: { summarize: boolean; customInstructions: string },
        ) => Promise<unknown>
      )("entry-1", { summarize: true, customInstructions: "focus on evidence" });
    });

    expect(api.navigateSessionTree).toHaveBeenCalledWith("s1", "entry-1", {
      summarize: true,
      customInstructions: "focus on evidence",
    });
    expect(navigation).toEqual({ cancelled: false, editorText: "original prompt", leafId: "entry-0" });
    expect(result.current.view.messages[0]?.text).toBe("edited");
  });

  it("queues a send as a steer while the run is active, without prompt lifecycle state (ADR-083)", async () => {
    vi.mocked(api.getSnapshot).mockResolvedValueOnce({
      runtimeConfigurationGeneration: 1,
      session: { id: "s1", cwd: "/paper", isStreaming: true, status: "running" },
      timeline: [],
      subagents: [],
    } as never);
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.status).toBe("running"));

    await act(async () => result.current.send("steer note"));

    expect(api.sendPrompt).toHaveBeenCalledTimes(1);
    expect(api.sendPrompt).toHaveBeenCalledWith("s1", "steer note");
    expect(result.current.accepting).toBe(false);
    expect(result.current.pendingOutput).toBe(false);
  });

  it("hydrates pending steers from a running snapshot and clears them at agent_settled (ADR-083)", async () => {
    vi.mocked(api.getSnapshot).mockResolvedValueOnce({
      runtimeConfigurationGeneration: 1,
      session: { id: "s1", cwd: "/paper", isStreaming: true, status: "running" },
      timeline: [],
      subagents: [],
      steering: ["note one"],
    } as never);
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.view.steers.map((steer) => steer.text)).toEqual(["note one"]));

    emit({ type: "agent_settled" });

    expect(result.current.view.steers).toEqual([]);
  });

  it("keeps nested child events isolated from root context usage while root stats continue updating", async () => {
    vi.mocked(api.getSnapshot).mockResolvedValueOnce({
      ...initialSnapshot,
      session: { ...initialSnapshot.session, isStreaming: true, status: "running" },
      contextUsage: { tokens: 10_000, contextWindow: 1_000_000, percent: 1 },
    });
    const { result } = renderHook(() => useSessionConnection({ initialSessionId: "s1", cwd: "/paper" }));
    await waitFor(() => expect(result.current.view.contextUsage?.tokens).toBe(10_000));

    emit(
      supervisorEvent({
        event: {
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "child output" }],
            usage: {
              input: 900_000,
              output: 1,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 900_001,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
          },
        } as never,
      }),
    );
    expect(result.current.view.contextUsage?.tokens).toBe(10_000);

    emit({
      type: "session_stats_changed",
      contextUsage: { tokens: 20_000, contextWindow: 1_000_000, percent: 2 },
      compactionPolicy: { triggerPercent: 70, enabled: true },
    });
    expect(result.current.view.contextUsage?.tokens).toBe(20_000);
  });
});
