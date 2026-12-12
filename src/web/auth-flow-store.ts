import type { AuthFlowEventDto } from "./contracts";
import type { PromptKind } from "./auth-gateway-logic";

export interface AuthFlowRecord {
  flowId: string;
  bufferedNotifies: AuthFlowEventDto[];
  pendingPrompt: AuthFlowEventDto | null;
  /** Terminal `done`/`error` event, set once by `terminate`. Replayed to late SSE clients. */
  terminalEvent: AuthFlowEventDto | null;
  resolveRespond: ((value: string) => void) | null;
  rejectRespond: ((err: Error) => void) | null;
  abortController: AbortController;
  terminated: boolean;
  subscribers: Set<(event: AuthFlowEventDto) => void>;
  detachSignal?: () => void;
}

export interface AuthFlowStore {
  create(flowId: string, signal: AbortSignal): AuthFlowRecord;
  get(flowId: string): AuthFlowRecord | undefined;
  emit(flowId: string, event: AuthFlowEventDto): void;
  emitPrompt(flowId: string, prompt: AuthFlowEventDto): void;
  awaitRespond(flowId: string): Promise<string>;
  resolveRespond(flowId: string, value: string): boolean;
  rejectRespond(flowId: string, err: Error): void;
  cancel(flowId: string): void;
  terminate(flowId: string, finalEvent: AuthFlowEventDto): AuthFlowEventDto[];
  subscribe(flowId: string, onEvent: (event: AuthFlowEventDto) => void): () => void;
  pendingKind(flowId: string): PromptKind | null;
  list(): string[];
}

/**
 * In-process registry of auth-login flows keyed by `flowId`. Pure: no Pi
 * imports, no fetch. Owns:
 *
 * - buffered notifies emitted before any SSE client connects (replayed on
 *   first subscribe),
 * - at most one outstanding prompt awaiting `respond`,
 * - a deferred that `awaitRespond` returns and that `respond`/`cancel`/
 *   `rejectRespond` settle,
 * - the flow's `AbortController` (cancelled by `cancel`/external abort) and
 * - a live subscriber set forwarded each emitted/prompted/terminated event.
 *
 * The store never touches secrets (they live only in the deferred value
 * string, never in buffered events).
 */
export function createAuthFlowStore(): AuthFlowStore {
  const flows = new Map<string, AuthFlowRecord>();
  const replayTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const forget = (id: string) => {
    clearTimeout(replayTimers.get(id));
    replayTimers.delete(id);
    flows.delete(id);
  };

  const ensure = (flowId: string): AuthFlowRecord | undefined => flows.get(flowId);

  const broadcast = (rec: AuthFlowRecord, event: AuthFlowEventDto): void => {
    for (const s of [...rec.subscribers]) s(event);
  };

  const kindOf = (prompt: AuthFlowEventDto | null): PromptKind | null => {
    if (!prompt || prompt.type !== "prompt") return null;
    return prompt.kind;
  };

  return {
    create(flowId, signal) {
      if (replayTimers.has(flowId)) forget(flowId);
      const abortController = new AbortController();
      const abort = () => abortController.abort();
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
      const rec: AuthFlowRecord = {
        flowId,
        bufferedNotifies: [],
        pendingPrompt: null,
        terminalEvent: null,
        resolveRespond: null,
        rejectRespond: null,
        abortController,
        terminated: false,
        subscribers: new Set(),
        detachSignal: () => signal.removeEventListener("abort", abort),
      };
      flows.set(flowId, rec);
      return rec;
    },
    get: ensure,
    emit(flowId, event) {
      const rec = ensure(flowId);
      if (!rec || rec.terminated) return;
      rec.bufferedNotifies.push(event);
      broadcast(rec, event);
    },
    emitPrompt(flowId, prompt) {
      const rec = ensure(flowId);
      if (!rec || rec.terminated) return;
      rec.pendingPrompt = prompt;
      broadcast(rec, prompt);
    },
    awaitRespond(flowId) {
      const rec = ensure(flowId);
      if (!rec || rec.terminated) return Promise.reject(new Error("flow terminated or unknown"));
      return new Promise<string>((resolve, reject) => {
        const signal = rec.abortController.signal;
        const abort = () => this.rejectRespond(flowId, new DOMException("aborted", "AbortError"));
        rec.resolveRespond = value => { signal.removeEventListener("abort", abort); resolve(value); };
        rec.rejectRespond = error => { signal.removeEventListener("abort", abort); reject(error); };
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      });
    },
    resolveRespond(flowId, value) {
      const rec = ensure(flowId);
      if (!rec || rec.terminated || !rec.resolveRespond) return false;
      const resolve = rec.resolveRespond;
      rec.resolveRespond = null;
      rec.rejectRespond = null;
      rec.pendingPrompt = null;
      resolve(value);
      return true;
    },
    rejectRespond(flowId, err) {
      const rec = ensure(flowId);
      if (!rec || !rec.rejectRespond) return;
      const rej = rec.rejectRespond;
      rec.resolveRespond = null;
      rec.rejectRespond = null;
      rec.pendingPrompt = null;
      rej(err);
    },
    cancel(flowId) {
      const rec = ensure(flowId);
      if (!rec || rec.terminated) return;
      rec.abortController.abort();
      this.rejectRespond(flowId, new DOMException("aborted", "AbortError"));
    },
    terminate(flowId, finalEvent) {
      const rec = ensure(flowId);
      if (!rec) return [finalEvent];
      if (rec.terminalEvent) return [rec.terminalEvent];
      const ordered: AuthFlowEventDto[] = [];
      const hadLiveSubscriber = rec.subscribers.size > 0;
      if (!hadLiveSubscriber) {
        for (const e of rec.bufferedNotifies) ordered.push(e);
        if (rec.pendingPrompt) ordered.push(rec.pendingPrompt);
      }
      ordered.push(finalEvent);
      rec.terminalEvent = finalEvent;
      rec.terminated = true;
      rec.detachSignal?.();
      delete rec.detachSignal;
      this.rejectRespond(flowId, new Error("flow terminated"));
      rec.pendingPrompt = null;
      // Keep a bounded replay window for reconnecting SSE clients, never evict live flows.
      const timer = setTimeout(() => forget(flowId), 10 * 60_000);
      timer.unref?.();
      replayTimers.set(flowId, timer);
      if (replayTimers.size > 32) forget(replayTimers.keys().next().value!);
      broadcast(rec, finalEvent);
      rec.subscribers.clear();
      return ordered;
    },
    subscribe(flowId, onEvent) {
      const rec = ensure(flowId);
      if (!rec) return () => {};
      // Replay buffered notifies, any pending prompt, then the terminal event
      // (when the flow already terminated) so a late client is loss-free.
      for (const e of rec.bufferedNotifies) onEvent(e);
      if (rec.pendingPrompt) onEvent(rec.pendingPrompt);
      if (rec.terminalEvent) onEvent(rec.terminalEvent);
      if (rec.terminated) return () => {};
      rec.subscribers.add(onEvent);
      return () => {
        rec.subscribers.delete(onEvent);
      };
    },
    pendingKind: (flowId) => kindOf(ensure(flowId)?.pendingPrompt ?? null),
    list: () => [...flows.keys()],
  };
}
