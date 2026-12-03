import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiUsageStatisticsDto, ApiUsageTotalsDto } from "../../../web/contracts";
import { I18nProvider } from "../i18n/I18nProvider";
import { STORAGE_KEY, type WebUiPreferences, writePreferences } from "../preferences";
import { PreferencesProvider } from "../preferences/PreferencesProvider";
import { fromSnapshot, type SessionMessageView, type SessionSummaryView, type ToolView } from "../session-reducer";
import { completionEntry } from "../testing/subagentCompletion";
import {
  fireTranscriptGrowth,
  hydrateTranscript,
  metricStub,
  observerFor,
  smallTranscript,
  transcriptContentObserver,
  wheelUp,
} from "../testing/transcriptTest";
import { getTimelineDetail, TIMELINE_CATEGORIES, TIMELINE_PRESETS, type TimelineDetail } from "../timeline-detail";
import { ChatTranscript, type ChatTranscriptHandle } from "./ChatTranscript";

vi.mock("mermaid", () => ({
  default: {
    initialize: vi.fn(),
    render: vi.fn().mockResolvedValue({ svg: "<svg data-testid='mermaid-svg' />" }),
  },
}));

const msg = (overrides: Partial<SessionMessageView>): SessionMessageView => ({
  key: "k",
  role: "assistant",
  text: "hello",
  streaming: false,
  error: false,
  order: 0,
  ...overrides,
});

const tool = (overrides: Partial<ToolView>): ToolView => ({
  key: "t1",
  name: "grep",
  args: "pattern",
  running: false,
  done: true,
  error: false,
  output: "matched lines",
  order: 1,
  ...overrides,
});

const defaultPreferences: WebUiPreferences = {
  chatFontSize: 13,
  filesFontSize: 12,
  language: "en",
  studioTheme: "light",
  autoExpandThinking: false,
  autoExpandTools: false,
  expandSubagentOutput: false,
};

let frames: FrameRequestCallback[] = [];
let scrollIntoViewSpy: ReturnType<typeof vi.spyOn>;
const originalScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");

function flushFollowFrame() {
  const pending = frames;
  frames = [];
  for (const callback of pending) act(() => callback(0));
}

function renderTranscript(ui: ReactElement, preferences: Partial<WebUiPreferences> = {}) {
  // These existing cases exercise individual disclosures. Grouped/default policy
  // is covered explicitly below instead of hiding the controls under test.
  const migrated = getTimelineDetail({ ...defaultPreferences, ...preferences });
  const separate = Object.fromEntries(
    TIMELINE_CATEGORIES.map((category) => [category, { ...migrated[category], placement: "separate" }]),
  ) as TimelineDetail;
  writePreferences(window.localStorage, {
    ...defaultPreferences,
    ...preferences,
    timelineDetail: preferences.timelineDetail ?? separate,
  });
  const result = render(ui, { wrapper: PreferencesProvider });
  hydrateTranscript(result.container);
  return result;
}

function scrollContainer(): HTMLDivElement {
  return screen.getByLabelText("Conversation") as HTMLDivElement;
}

function setTimelinePreferences(timelineDetail: TimelineDetail) {
  writePreferences(window.localStorage, { ...defaultPreferences, timelineDetail });
  fireEvent(window, new StorageEvent("storage", { key: STORAGE_KEY }));
}

describe("ChatTranscript", () => {
  beforeEach(() => {
    frames = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});
    if (!originalScrollIntoView) {
      Object.defineProperty(Element.prototype, "scrollIntoView", {
        configurable: true,
        value: () => {},
      });
    }
    scrollIntoViewSpy = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    scrollIntoViewSpy.mockRestore();
    if (!originalScrollIntoView) delete (Element.prototype as Partial<Element>).scrollIntoView;
    vi.unstubAllGlobals();
    window.localStorage.removeItem(STORAGE_KEY);
  });

  it("renders the empty hint only when nothing is pending", () => {
    const { rerender } = renderTranscript(<ChatTranscript messages={[]} tools={[]} />);
    expect(screen.getByText("Send a message to start.")).toBeTruthy();
    rerender(<ChatTranscript messages={[]} tools={[]} pending />);
    expect(screen.queryByText("Send a message to start.")).toBeNull();
  });

  it("projects the shared compact default before virtualization while keeping mixed answers outside groups", async () => {
    const user = userEvent.setup();
    const mixed = msg({ key: "mixed", text: "The visible answer", reasoning: "Stored **reasoning**", order: 2 });
    renderTranscript(
      <ChatTranscript
        messages={[mixed]}
        tools={[
          tool({ key: "read", name: "read", args: "paper.md", output: "paper contents", order: 0 }),
          tool({ key: "shell", name: "bash", args: "python train.py", output: "training finished", order: 1 }),
        ]}
      />,
      { timelineDetail: getTimelineDetail(defaultPreferences) },
    );
    const group = screen.getByRole("button", { name: /3 activities/ });
    expect(group).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("The visible answer")).toBeVisible();
    expect(screen.queryByText("paper contents")).toBeNull();
    expect(screen.queryByText("Stored")).toBeNull();
    expect(document.querySelectorAll("[data-row-key]")).toHaveLength(2);
    group.focus();
    await user.keyboard("{Enter}");
    await user.click(screen.getByRole("button", { name: /read paper.md/ }));
    expect(screen.getByText("paper contents")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Thinking process" }));
    expect(screen.getByText("reasoning").tagName).toBe("STRONG");
    expect(screen.getByText("The visible answer").closest(".er-chat-activity-group")).toBeNull();
  });

  it("keeps explicit disclosures session-scoped while untouched rows follow live category defaults", () => {
    const rows = [tool({ key: "r", name: "read" }), tool({ key: "s", name: "web-search", order: 2 })];
    const detail = Object.fromEntries(
      TIMELINE_CATEGORIES.map((category) => [category, { placement: "separate", details: "collapsed" }]),
    ) as TimelineDetail;
    const view = renderTranscript(<ChatTranscript messages={[]} tools={rows} hydrationScope="root" />, {
      timelineDetail: detail,
    });
    const read = screen.getByRole("button", { name: /^read/ });
    fireEvent.click(read);
    fireEvent.click(read);
    const update = (timelineDetail: TimelineDetail) => {
      writePreferences(window.localStorage, { ...defaultPreferences, timelineDetail });
      fireEvent(window, new StorageEvent("storage", { key: STORAGE_KEY }));
    };
    update(TIMELINE_PRESETS.find((preset) => preset.id === "everything")!.value);
    expect(read).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("button", { name: /^web-search/ })).toHaveAttribute("aria-expanded", "true");
    view.rerender(<ChatTranscript messages={[]} tools={rows} hydrationScope="child" />);
    expect(screen.getByRole("button", { name: /^read/ })).toHaveAttribute("aria-expanded", "true");
    view.rerender(<ChatTranscript messages={[]} tools={rows} hydrationScope="root" />);
    expect(screen.getByRole("button", { name: /^read/ })).toHaveAttribute("aria-expanded", "false");
    update(detail);
    expect(screen.getByRole("button", { name: /^web-search/ })).toHaveAttribute("aria-expanded", "false");
  });

  it("retains an opened activity group when older members are prepended", () => {
    const compact = TIMELINE_PRESETS.find((preset) => preset.id === "compact")!.value;
    const original = [tool({ key: "second", name: "read", order: 2 })];
    const view = renderTranscript(<ChatTranscript messages={[]} tools={original} />, { timelineDetail: compact });
    const trigger = screen.getByRole("button", { name: /1 activities/ });
    fireEvent.click(trigger);
    view.rerender(
      <ChatTranscript messages={[]} tools={[tool({ key: "first", name: "write", order: 1 }), ...original]} />,
    );
    expect(screen.getByRole("button", { name: /2 activities/ })).toBe(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: /^write/ })).toBeVisible();
  });

  it("retains prepend-stabilized group disclosures independently across root and child visits", () => {
    const compact = TIMELINE_PRESETS.find((preset) => preset.id === "compact")!.value;
    const original = [tool({ key: "b", name: "read", order: 2 })];
    const prepended = [tool({ key: "a", name: "write", order: 1 }), ...original];
    const view = renderTranscript(<ChatTranscript messages={[]} tools={original} hydrationScope="root" />, {
      timelineDetail: compact,
    });
    fireEvent.click(screen.getByRole("button", { name: /1 activities/ }));
    view.rerender(<ChatTranscript messages={[]} tools={prepended} hydrationScope="root" />);
    expect(screen.getByRole("button", { name: /2 activities/ })).toHaveAttribute("aria-expanded", "true");
    expect(document.querySelector('[data-row-key="activity:b"]')).toBeTruthy();

    // Deliberately reuse local keys: the child's disclosure must remain independent.
    view.rerender(<ChatTranscript messages={[]} tools={original} hydrationScope="child" />);
    const child = screen.getByRole("button", { name: /1 activities/ });
    expect(child).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(child);
    fireEvent.click(child);
    view.rerender(<ChatTranscript messages={[]} tools={prepended} hydrationScope="child" />);
    expect(screen.getByRole("button", { name: /2 activities/ })).toHaveAttribute("aria-expanded", "false");
    view.rerender(<ChatTranscript messages={[]} tools={prepended} hydrationScope="root" />);
    expect(screen.getByRole("button", { name: /2 activities/ })).toHaveAttribute("aria-expanded", "true");
    expect(document.querySelector('[data-row-key="activity:b"]')).toBeTruthy();
    view.rerender(<ChatTranscript messages={[]} tools={prepended} hydrationScope="child" />);
    expect(screen.getByRole("button", { name: /2 activities/ })).toHaveAttribute("aria-expanded", "false");
    expect(document.querySelector('[data-row-key="activity:b"]')).toBeTruthy();
    view.unmount();
    renderTranscript(<ChatTranscript messages={[]} tools={prepended} hydrationScope="root" />, {
      timelineDetail: compact,
    });
    expect(screen.getByRole("button", { name: /2 activities/ })).toHaveAttribute("aria-expanded", "false");
  });

  it.each(["bash", "powershell", "ssh-bash", "write", "edit", "patch", "apply_patch", "read", "web-search"])(
    "conceals previously opened live %s content immediately, restoring its choice only when visible",
    (name) => {
      const compact = TIMELINE_PRESETS.find((preset) => preset.id === "compact")!.value;
      const hidden = TIMELINE_PRESETS.find((preset) => preset.id === "text-only")!.value;
      const live = tool({ key: "live", name, args: "LIVE_INPUT", output: "LIVE_OUTPUT", running: true, done: false });
      const view = renderTranscript(<ChatTranscript messages={[]} tools={[live]} />, { timelineDetail: compact });
      const button = () => screen.getByRole("button", { name: new RegExp(`^${name}`) });
      fireEvent.click(button());
      expect(screen.getByText("LIVE_OUTPUT")).toBeVisible();
      setTimelinePreferences(hidden);
      expect(button()).toBeVisible();
      expect(button()).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByText("LIVE_OUTPUT")).toBeNull();
      expect(screen.queryByText("LIVE_INPUT")).toBeNull();
      fireEvent.click(button());
      expect(screen.queryByText("LIVE_OUTPUT")).toBeNull();
      view.rerender(<ChatTranscript messages={[]} tools={[{ ...live, output: "LATER_OUTPUT" }]} />);
      expect(screen.queryByText("LATER_OUTPUT")).toBeNull();
      setTimelinePreferences(compact);
      expect(button()).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByText("LATER_OUTPUT")).toBeVisible();
      setTimelinePreferences(hidden);
      view.rerender(
        <ChatTranscript
          messages={[]}
          tools={[{ ...live, running: false, done: true, error: true, output: "Actual failure diagnostic" }]}
        />,
      );
      expect(screen.getByText("Actual failure diagnostic")).toBeVisible();
    },
  );

  it("conceals previously opened live subagent content while preserving disclosure and real terminal errors", () => {
    const compact = TIMELINE_PRESETS.find((preset) => preset.id === "compact")!.value;
    const hidden = TIMELINE_PRESETS.find((preset) => preset.id === "text-only")!.value;
    const child = tool({
      key: "child",
      name: "subagent",
      agentName: "search",
      running: true,
      done: false,
      latestActivity: { kind: "text", text: "CHILD_CONTENT" },
    });
    const view = renderTranscript(<ChatTranscript messages={[]} tools={[child]} />, { timelineDetail: compact });
    const button = () => screen.getByRole("button", { name: /Search.*Running/ });
    fireEvent.click(button());
    expect(screen.getByText("CHILD_CONTENT")).toBeVisible();
    setTimelinePreferences(hidden);
    expect(button()).toBeVisible();
    expect(button()).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("CHILD_CONTENT")).toBeNull();
    fireEvent.click(button());
    expect(screen.queryByText("CHILD_CONTENT")).toBeNull();
    setTimelinePreferences(compact);
    expect(button()).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("CHILD_CONTENT")).toBeVisible();
    setTimelinePreferences(hidden);
    view.rerender(
      <ChatTranscript
        messages={[]}
        tools={[{ ...child, running: false, done: true, error: true, latestMessage: "Actual child failure" }]}
      />,
    );
    expect(screen.getByText("Actual child failure")).toBeVisible();
  });

  it("keeps authoritative child subtree usage exactly once across visible, grouped and hidden activity policies", () => {
    const everything = TIMELINE_PRESETS.find((preset) => preset.id === "everything")!.value;
    const compact = TIMELINE_PRESETS.find((preset) => preset.id === "compact")!.value;
    const hidden = TIMELINE_PRESETS.find((preset) => preset.id === "text-only")!.value;
    const totals: ApiUsageTotalsDto = {
      records: 3,
      input: 10,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      reasoning: 0,
      totalTokens: 12,
      cacheHitRate: 0.37,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.3456 },
    };
    const usage: ApiUsageStatisticsDto = {
      rootSessionId: "root",
      total: totals,
      sessions: [{ sessionId: "child", direct: { ...totals, input: 1 }, subtree: totals, models: [] }],
      partial: false,
      warnings: [],
    };
    const child = tool({ key: "child", name: "subagent", sessionId: "child", latestMessage: "Completed child work" });
    const view = renderTranscript(
      <ChatTranscript messages={[]} tools={[child]} apiUsage={usage} showApiUsageDetails />,
      { timelineDetail: everything },
    );
    const assertTotals = () => {
      const lines = screen.getAllByLabelText("Subagent subtree API usage");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toHaveTextContent("In 10");
      expect(lines[0]).toHaveTextContent("Cache hit 37.0%");
      expect(lines[0]).toHaveTextContent("$0.3456");
    };
    assertTotals();
    setTimelinePreferences(compact);
    assertTotals();
    fireEvent.click(screen.getByRole("button", { name: /1 activities/ }));
    assertTotals();
    setTimelinePreferences(hidden);
    expect(screen.queryByText("Completed child work")).toBeNull();
    assertTotals();
    const withInline = {
      ...child,
      apiUsage: {
        id: "launch-usage",
        sessionId: "root",
        source: "tool" as const,
        timestamp: "2026-11-06T00:00:00Z",
        anchor: { kind: "tool" as const, toolCallId: child.key },
        usage: totals,
      },
    };
    view.rerender(<ChatTranscript messages={[]} tools={[withInline]} apiUsage={usage} showApiUsageDetails />);
    assertTotals();
    expect(screen.queryByLabelText("API usage details")).toBeNull();
    const refreshed = {
      ...usage,
      sessions: usage.sessions.map((session) => ({
        ...session,
        subtree: { ...totals, input: 27, cost: { ...totals.cost, total: 0.9876 } },
      })),
    };
    view.rerender(<ChatTranscript messages={[]} tools={[withInline]} apiUsage={refreshed} showApiUsageDetails />);
    expect(screen.getAllByLabelText("Subagent subtree API usage")).toHaveLength(1);
    expect(screen.getByLabelText("Subagent subtree API usage")).toHaveTextContent("In 27");
    expect(screen.getByLabelText("Subagent subtree API usage")).toHaveTextContent("$0.9876");
    view.rerender(<ChatTranscript messages={[]} tools={[withInline]} apiUsage={usage} showApiUsageDetails={false} />);
    expect(screen.queryByRole("note")).toBeNull();
    view.rerender(<ChatTranscript messages={[]} tools={[withInline]} showApiUsageDetails />);
    expect(screen.queryByLabelText("Subagent subtree API usage")).toBeNull();
    expect(screen.getAllByLabelText("API usage details")).toHaveLength(1);
    view.rerender(<ChatTranscript messages={[]} tools={[child]} showApiUsageDetails />);
    expect(screen.queryByRole("note")).toBeNull();
    expect(document.querySelectorAll("[data-row-key]")).toHaveLength(0);
  });

  it("keeps live work visible without revealing hidden reasoning, and streams the answer in place", () => {
    const quiet = TIMELINE_PRESETS.find((preset) => preset.id === "text-only")!.value;
    const thinking = msg({
      key: "live",
      text: "",
      reasoning: "hidden root thought",
      isThinking: true,
      streaming: true,
    });
    const child = tool({
      key: "child",
      name: "subagent",
      running: true,
      done: false,
      agentName: "search",
      latestActivity: { kind: "thinking", text: "hidden child thought", active: true },
    });
    const view = renderTranscript(<ChatTranscript messages={[thinking]} tools={[child]} />, { timelineDetail: quiet });
    expect(screen.getByRole("status", { name: "Working" })).toHaveTextContent("Working");
    expect(screen.getByRole("button", { name: /Search.*Running/ })).toBeVisible();
    expect(screen.queryByText("hidden root thought")).toBeNull();
    expect(screen.queryByText("hidden child thought")).toBeNull();
    view.rerender(
      <ChatTranscript messages={[{ ...thinking, isThinking: false, text: "First token" }]} tools={[child]} />,
    );
    const answer = screen.getByTestId("transcript-row-live").querySelector("[data-message-body]");
    expect(answer).toHaveTextContent("First token");
    view.rerender(
      <ChatTranscript
        messages={[{ ...thinking, isThinking: false, text: "First token and the rest" }]}
        tools={[child]}
      />,
    );
    expect(screen.getByTestId("transcript-row-live").querySelector("[data-message-body]")).toBe(answer);
    expect(answer).toHaveTextContent("First token and the rest");
    expect(screen.queryByRole("status")).toBeNull();
    view.rerender(<ChatTranscript messages={[]} tools={[{ ...child, running: false, done: true }]} />);
    expect(screen.queryByText("Send a message to start.")).toBeNull();
  });

  it("keeps native compaction boundaries and live failures visible in text-only mode", async () => {
    const quiet = TIMELINE_PRESETS.find((preset) => preset.id === "text-only")!.value;
    const messages = [msg({ key: "m", text: "Answer remains", reasoning: "Hidden thought" })];
    const tools = [
      tool({ key: "hidden", output: "hidden ordinary output" }),
      tool({ key: "failed", name: "write", output: "Permission denied", error: true, order: 2 }),
    ];
    const view = renderTranscript(
      <ChatTranscript messages={messages} tools={tools} pending compactionState="queued" />,
      {
        timelineDetail: quiet,
      },
    );
    expect(screen.getByText("Answer remains")).toBeVisible();
    expect(screen.queryByText("Hidden thought")).toBeNull();
    expect(screen.queryByText("hidden ordinary output")).toBeNull();
    expect(screen.getByText("Permission denied")).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("Compaction queued");
    view.rerender(<ChatTranscript messages={messages} tools={tools} pending compactionState="running" />);
    expect(screen.getByRole("status")).toHaveTextContent("Compacting context");
    expect(screen.queryByRole("button", { name: "Session compacted" })).toBeNull();
    view.rerender(
      <ChatTranscript
        messages={messages}
        tools={tools}
        compactionState="idle"
        summaries={[
          { key: "summary:real", entryId: "real", kind: "compaction", summary: "Full **stored summary**", order: 3 },
          { key: "summary:branch", entryId: "branch", kind: "branch-summary", summary: "Branch memory", order: 4 },
        ]}
      />,
    );
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByRole("button", { name: "Branch summary" })).toHaveAttribute("aria-expanded", "false");
    const summary = screen.getByRole("button", { name: "Session compacted" });
    expect(summary).toHaveAttribute("aria-expanded", "false");
    await userEvent.setup().click(summary);
    expect(screen.getByText("stored summary").tagName).toBe("STRONG");
    expect(summary.querySelectorAll(".er-chat-divider-line")).toHaveLength(2);
  });

  it("distinguishes shell, file, Skill and search activity inputs without treating commands as file paths", () => {
    renderTranscript(
      <ChatTranscript
        messages={[]}
        tools={[
          tool({ key: "cmd", name: "powershell", args: "python train.py", order: 0 }),
          tool({ key: "file", name: "write", args: "results/report.md", order: 1 }),
          tool({ key: "skill", name: "read", skillName: "arxiv", args: "skills/arxiv/SKILL.md", order: 2 }),
          tool({ key: "search", name: "web-search", args: "research papers", order: 3 }),
        ]}
      />,
      { autoExpandTools: true },
    );
    expect(screen.getByRole("button", { name: /^powershell/ }).querySelector(".lucide-terminal")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^write/ }).querySelector(".lucide-file-pen-line")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Reading skill/ }).querySelector(".lucide-book-open")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^web-search/ }).querySelector(".lucide-search")).toBeTruthy();
    expect(document.querySelector('[data-input-kind="command"] pre')).toHaveTextContent("python train.py");
    expect(document.querySelector('[data-input-kind="command"] button')).toBeNull();
    expect(document.querySelector('[data-input-kind="file"] pre')).toHaveTextContent("results/report.md");
    expect(document.querySelector('[data-input-kind="skill"] pre')).toHaveTextContent("skills/arxiv/SKILL.md");
  });

  it("preserves exact child details and deferred-entry actions inside a folded activity group", () => {
    const onReadEntry = vi.fn();
    const onViewDetails = vi.fn();
    renderTranscript(
      <ChatTranscript
        messages={[]}
        tools={[
          tool({
            key: "child-call",
            name: "subagent",
            sessionId: "child",
            agentId: "search_0",
            resultEntryId: "tool-result",
            latestMessage: "child result",
          }),
        ]}
        onReadEntry={onReadEntry}
        deferredEntries={{ "tool-result": 200000 }}
        onViewDetails={onViewDetails}
      />,
      {
        timelineDetail: TIMELINE_PRESETS.find((preset) => preset.id === "compact")!.value,
      },
    );
    fireEvent.click(screen.getByRole("button", { name: /1 activities/ }));
    fireEvent.click(screen.getByRole("button", { name: "View details" }));
    expect(onViewDetails).toHaveBeenCalledWith("child-call");
    fireEvent.click(screen.getByRole("button", { name: "Full entry" }));
    expect(onReadEntry).toHaveBeenCalledWith("tool-result");
  });

  it.each([
    ["\r\n  First sentence. Second sentence.\r\nLast line.", "First sentence."],
    ["Score is 0.95 in results/run.v1.json. More evidence follows.", "Score is 0.95 in results/run.v1.json."],
    ["Saved https://example.org/paper.pdf! Next step?", "Saved https://example.org/paper.pdf!"],
    ["Ready? More work.", "Ready?"],
    ["\r\n\r\nNo punctuation\r\nwith a wrapped line", "No punctuation with a wrapped line"],
    ["\n首句完成。第二句解释。\n最后一行", "首句完成。"],
    ["真的完成了吗？还有说明！", "真的完成了吗？"],
  ])("previews only the first completion sentence for %j", (text, preview) => {
    const view = fromSnapshot({
      runtimeConfigurationGeneration: 0,
      session: { id: "root", cwd: "/p", status: "ready", isStreaming: false },
      subagents: [],
      timeline: [
        completionEntry({ outcomes: [{ launchId: "launch", agentId: "search_0", status: "complete", text }] }),
      ],
    });
    renderTranscript(<ChatTranscript {...view} />);
    const toggle = screen.getByRole("button", { name: /search_0 is complete/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    const sentence = within(toggle).getByText(preview, { exact: true });
    expect(sentence).toHaveClass("truncate", "min-w-0", "text-[12.5px]", "font-normal");
    expect(screen.queryByText("Thinking")).toBeNull();
  });

  it("expands full completion Markdown with the keyboard independently of progress and sibling cards", async () => {
    const user = userEvent.setup();
    const view = fromSnapshot({
      runtimeConfigurationGeneration: 0,
      session: { id: "root", cwd: "/p", status: "ready", isStreaming: false },
      subagents: [],
      timeline: [
        { kind: "message", entryId: "before", message: { role: "user", content: "before notification" } as never },
        completionEntry(),
        { kind: "message", entryId: "after", message: { role: "user", content: "after notification" } as never },
      ],
    });
    renderTranscript(
      <ChatTranscript
        {...view}
        tools={[tool({ name: "subagent", agentId: "search_0", order: -1, latestMessage: "live progress" })]}
      />,
    );
    const toggle = screen.getByRole("button", { name: /search_0 is complete/ });
    const error = screen.getByRole("button", { name: /search_1 has failed/ });
    const text = scrollContainer().textContent!;
    expect(text.indexOf("before notification")).toBeLessThan(text.indexOf("search_0 is complete"));
    expect(text.indexOf("search_1 has failed")).toBeLessThan(text.indexOf("after notification"));
    expect(screen.getByText("live progress")).toBeVisible();
    expect(screen.queryByText("details")).toBeNull();
    toggle.focus();
    await user.keyboard("{Enter}");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("details").tagName).toBe("STRONG");
    expect(error).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Thinking process")).toBeNull();
    expect(screen.getByText("details").closest(".animate-v2-expand-down")).toHaveClass("motion-reduce:animate-none");
    await user.keyboard(" ");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("details").closest(".animate-v2-collapse-up")).toBeTruthy();
    await waitFor(() => expect(screen.queryByText("details")).toBeNull());
    await user.click(error);
    expect(error).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Result unavailable")).toBeVisible();
    expect(toggle).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps manual completion expansion through virtual unmount and independent continuations", async () => {
    const user = userEvent.setup();
    const view = fromSnapshot({
      runtimeConfigurationGeneration: 0,
      session: { id: "root", cwd: "/p", status: "ready", isStreaming: false },
      subagents: [],
      timeline: [completionEntry()],
    });
    const messages = Array.from({ length: 400 }, (_, index) => msg({ key: `filler-${index}`, order: index + 2 }));
    const result = renderTranscript(<ChatTranscript {...view} messages={messages} />, { expandSubagentOutput: true });
    const first = screen.getByRole("button", { name: /search_0 is complete/ });
    expect(first).toHaveAttribute("aria-expanded", "true");
    await user.click(first);
    const section = scrollContainer();
    section.scrollTop = 23000;
    fireEvent.scroll(section);
    expect(screen.queryByRole("button", { name: /search_0 is complete/ })).toBeNull();
    section.scrollTop = 0;
    fireEvent.scroll(section);
    expect(screen.getByRole("button", { name: /search_0 is complete/ })).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("button", { name: /search_1 has failed/ })).toHaveAttribute("aria-expanded", "true");
    const continued = fromSnapshot({
      runtimeConfigurationGeneration: 0,
      session: { id: "root", cwd: "/p", status: "ready", isStreaming: false },
      subagents: [],
      timeline: [
        completionEntry(),
        completionEntry({
          entryId: "next",
          batchId: "next",
          outcomes: [{ launchId: "next", agentId: "search_0", status: "complete", text: "Later body." }],
        }),
      ],
    });
    result.rerender(<ChatTranscript {...continued} />);
    expect(
      screen
        .getAllByRole("button", { name: /search_0 is complete/ })
        .map((button) => button.getAttribute("aria-expanded")),
    ).toEqual(["false", "true"]);
  });

  it("localizes completion status without translating agent ids or inferring status from body prose", () => {
    const view = fromSnapshot({
      runtimeConfigurationGeneration: 0,
      session: { id: "root", cwd: "/p", status: "ready", isStreaming: false },
      subagents: [],
      timeline: [
        completionEntry({
          outcomes: [
            {
              launchId: "one",
              agentId: "search_0",
              status: "complete",
              text: "blocked. Still a completed invocation.",
            },
            { launchId: "two", agentId: "search_1", status: "error", text: " \r\n " },
          ],
        }),
      ],
    });
    renderTranscript(
      <I18nProvider>
        <ChatTranscript {...view} />
      </I18nProvider>,
      { language: "zh-CN", expandSubagentOutput: true },
    );
    const section = screen.getByRole("region", { name: "对话" });
    act(() => {
      metricStub(section);
      observerFor(section)?.__fireEntries([
        { target: section, borderBoxSize: [{ inlineSize: 800, blockSize: 10000 }] } as unknown as ResizeObserverEntry,
      ]);
      section.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    expect(screen.getByRole("button", { name: /search_0 已完成/ })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: /search_1 失败/ })).toBeVisible();
    expect(screen.getByText("暂无结果")).toBeVisible();
    expect(screen.getByText(/blocked/)).toBeVisible();
  });

  it.each([undefined, "arxiv"])(
    "shows interrupted tools including Skill reads without a running or success indicator (%s)",
    async (skillName) => {
      const user = userEvent.setup();
      renderTranscript(
        <ChatTranscript
          messages={[]}
          tools={[
            tool({
              name: skillName ? "read" : "bash",
              skillName,
              interrupted: true,
              error: true,
              output: "partial output before interruption",
            }),
          ]}
        />,
      );
      const row = screen.getByRole("button", { name: /Interrupted:/ });
      expect(row.querySelector(".v2-spinner")).toBeNull();
      expect(row.querySelector(".lucide-check")).toBeNull();
      await user.click(row);
      expect(screen.getByText(/No final result was recorded/)).toBeVisible();
      expect(screen.getByText("partial output before interruption")).toBeVisible();
    },
  );

  it("shows every inline API usage placement only when the global display flag is enabled", () => {
    const usage = {
      input: 10,
      output: 3,
      cacheRead: 2,
      cacheWrite: 1,
      cacheWrite1h: 1,
      reasoning: 2,
      totalTokens: 16,
      cacheHitRate: 2 / 13,
      cost: { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0.02, total: 0.33 },
    };
    const assistantRecord = {
      id: "assistant-entry",
      sessionId: "s1",
      source: "assistant" as const,
      timestamp: "2026-08-25T00:00:00.000Z",
      anchor: { kind: "message" as const, messageEntryId: "assistant-entry" },
      provider: "openai",
      model: "test-model",
      usage,
    };
    const toolRecord = {
      ...assistantRecord,
      id: "tool-entry",
      source: "tool" as const,
      anchor: { kind: "tool" as const, toolCallId: "tool-1" },
      provider: undefined,
      model: undefined,
    };
    const internalRecord = {
      ...assistantRecord,
      id: "compact-entry",
      source: "compaction" as const,
      anchor: { kind: "standalone" as const, afterEntryId: "tool-entry" },
      provider: undefined,
      model: undefined,
    };
    const messages = [
      msg({ key: "assistant", text: "answer", apiUsage: assistantRecord }),
      msg({ key: "internal", role: "system", text: "", usageOnly: true, apiUsage: internalRecord, order: 2 }),
    ];
    const tools = [tool({ key: "tool-1", toolCallId: "tool-1", apiUsage: toolRecord, order: 1 })];
    const { rerender } = renderTranscript(
      <ChatTranscript messages={messages} tools={tools} showApiUsageDetails={false} />,
    );
    expect(screen.queryByLabelText("API usage details")).toBeNull();

    rerender(<ChatTranscript messages={messages} tools={tools} showApiUsageDetails />);

    expect(screen.getAllByLabelText("API usage details")).toHaveLength(3);
    expect(screen.getByText(/Internal summary/)).toBeInTheDocument();
    expect(screen.getAllByText(/In 10/)).toHaveLength(3);
    expect(screen.getAllByText(/Out 3/)).toHaveLength(3);
    expect(screen.getAllByText(/Cache read 2/)).toHaveLength(3);
    expect(screen.getAllByText(/\$0\.3300/)).toHaveLength(3);
    expect(screen.getAllByText(/Cache hit 15\.4%/)).toHaveLength(3);
    for (const details of screen.getAllByLabelText("API usage details")) {
      expect(details).not.toHaveTextContent(/Cache write/i);
      expect(details).not.toHaveTextContent(/Reasoning/i);
      expect(details).not.toHaveTextContent(/tokens|tracked records/i);
    }
  });

  it("keeps a compaction disclosure in timeline order and reveals its Markdown independently from usage", async () => {
    const user = userEvent.setup();
    const record = {
      id: "compact-1",
      sessionId: "s1",
      source: "compaction" as const,
      timestamp: "2026-09-01T00:00:00.000Z",
      anchor: { kind: "standalone" as const, afterEntryId: "before" },
      usage: {
        input: 10,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 12,
        cacheHitRate: 0,
        cost: { input: 0.2, output: 0.1, cacheRead: 0, cacheWrite: 0, total: 0.3 },
      },
    };
    const messages = [
      msg({ key: "before", entryId: "before", text: "before answer", order: 0 }),
      msg({ key: "after", entryId: "after", text: "after answer", order: 2 }),
    ];
    const summaries: SessionSummaryView[] = [
      {
        key: "summary:compact-1",
        entryId: "compact-1",
        kind: "compaction",
        summary: "Compressed **Markdown**",
        apiUsage: record,
        order: 1,
      },
    ];
    const view = renderTranscript(
      <ChatTranscript messages={messages} tools={[]} summaries={summaries} showApiUsageDetails={false} />,
    );

    const disclosure = screen.getByRole("button", { name: "Session compacted" });
    expect(disclosure).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Markdown")).toBeNull();
    expect(screen.queryByLabelText("API usage details")).toBeNull();
    const transcriptText = screen.getByLabelText("Conversation").textContent ?? "";
    expect(transcriptText.indexOf("before answer")).toBeLessThan(transcriptText.indexOf("Session compacted"));
    expect(transcriptText.indexOf("Session compacted")).toBeLessThan(transcriptText.indexOf("after answer"));

    await user.click(disclosure);
    expect(screen.getByText("Markdown")).toBeVisible();
    expect(disclosure).toHaveAttribute("aria-expanded", "true");

    view.rerender(<ChatTranscript messages={messages} tools={[]} summaries={summaries} showApiUsageDetails />);
    expect(screen.getByLabelText("API usage details")).toHaveTextContent("$0.3000");
  });

  it("keeps a malformed compaction marker expandable with an unavailable summary state", async () => {
    const user = userEvent.setup();
    renderTranscript(
      <ChatTranscript
        messages={[]}
        tools={[]}
        summaries={[
          {
            key: "summary:malformed",
            entryId: "malformed",
            kind: "compaction",
            order: 0,
          },
        ]}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Session compacted" }));

    expect(screen.getByText("Compaction summary unavailable")).toBeVisible();
  });

  it("does not pin the measured row height so content shrink re-measures", () => {
    // Regression: a `minHeight: virtualRow.size` on the measured element makes
    // ResizeObserver silent when content shrinks (window resize, collapsed
    // bodies), leaving stale oversized rows and giant gaps between messages.
    const { container } = renderTranscript(<ChatTranscript messages={[msg({ key: "a", text: "one" })]} tools={[]} />);
    const row = container.querySelector("[data-index]") as HTMLElement;
    expect(row.style.minHeight).toBe("");
    expect(row.style.paddingBottom).toBe("12px");
  });

  it("keeps one run status alongside intermediate output, never treating status as a reply", () => {
    const waiting = msg({ key: "child", label: "search", text: "", streaming: true });
    const view = renderTranscript(<ChatTranscript messages={[]} tools={[]} pending />);
    const status = screen.getByRole("status", { name: "Working" });
    expect(status).toHaveTextContent(/^Working$/);
    view.rerender(<ChatTranscript messages={[waiting]} tools={[]} pending />);
    expect(screen.getByRole("status", { name: "Working" })).toBe(status);
    expect(scrollContainer().querySelector("[data-message-body]")).toBeNull();

    view.rerender(<ChatTranscript messages={[{ ...waiting, text: "..." }]} tools={[]} pending />);
    expect(screen.getByRole("status", { name: "Working" })).toBe(status);
    expect(scrollContainer().querySelector("[data-message-body]")).toHaveTextContent("...");

    view.rerender(<ChatTranscript messages={[{ ...waiting, streaming: false }]} tools={[]} />);
    expect(screen.queryByRole("status", { name: "Working" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy" })).toBeNull();
  });

  it("keeps run feedback during foreground work and between steps until settlement", () => {
    const running = tool({ running: true, done: false });
    const view = renderTranscript(<ChatTranscript messages={[]} tools={[running]} pending />);
    const status = screen.getByRole("status", { name: "Working" });
    expect(screen.getByRole("button", { name: /grep/ })).toBeVisible();
    view.rerender(<ChatTranscript messages={[]} tools={[{ ...running, running: false, done: true }]} pending />);
    expect(screen.getByRole("status", { name: "Working" })).toBe(status);
    view.rerender(<ChatTranscript messages={[]} tools={[{ ...running, running: false, done: true }]} />);
    expect(screen.queryByRole("status", { name: "Working" })).toBeNull();
  });

  it("pins to the bottom on content change, unpins on a wheel gesture, and re-pins at the bottom", () => {
    const first = [msg({ key: "a", text: "one" })];
    const { rerender, container } = renderTranscript(<ChatTranscript messages={first} tools={[]} />);
    const el = scrollContainer();
    smallTranscript(container, 400);
    fireTranscriptGrowth(container);
    expect(el.scrollTop).toBe(400);

    rerender(<ChatTranscript messages={[...first, msg({ key: "b", text: "two" })]} tools={[]} />);
    fireTranscriptGrowth(container);
    expect(el.scrollTop).toBe(400);

    el.scrollTop = 100;
    fireEvent.scroll(el);
    wheelUp(el);
    rerender(<ChatTranscript messages={[...first, msg({ key: "b" }), msg({ key: "c", text: "three" })]} tools={[]} />);
    fireTranscriptGrowth(container);
    expect(el.scrollTop).toBe(100);

    el.scrollTop = 400;
    wheelUp(el);
    fireEvent.scroll(el);
    rerender(
      <ChatTranscript
        messages={[...first, msg({ key: "b" }), msg({ key: "c" }), msg({ key: "d", text: "four" })]}
        tools={[]}
      />,
    );
    fireTranscriptGrowth(container);
    expect(el.scrollTop).toBe(400);
  });

  it("stays at the bottom when a tool event arrives while pinned", () => {
    const first = [msg({ key: "a" })];
    const { rerender, container } = renderTranscript(<ChatTranscript messages={first} tools={[]} />);
    const el = scrollContainer();
    smallTranscript(container, 400);
    fireTranscriptGrowth(container);
    rerender(<ChatTranscript messages={first} tools={[tool({ key: "t2" })]} />);
    fireTranscriptGrowth(container);
    expect(el.scrollTop).toBe(400);
  });

  it("follows observed content growth while pinned", () => {
    const { container } = renderTranscript(<ChatTranscript messages={[msg({ key: "a" })]} tools={[]} />);
    const el = scrollContainer();
    smallTranscript(container, 400);
    fireTranscriptGrowth(container);
    expect(el.scrollTop).toBe(400);

    el.scrollTop = 200;
    metricStub(el, { scrollHeight: 600, clientHeight: 200 });
    fireTranscriptGrowth(container);
    expect(el.scrollTop).toBe(600);
  });

  it("preserves the reading position when content grows while unpinned", () => {
    const { container } = renderTranscript(<ChatTranscript messages={[msg({ key: "a" })]} tools={[]} />);
    const el = scrollContainer();
    smallTranscript(container, 400);
    fireTranscriptGrowth(container);

    el.scrollTop = 100;
    fireEvent.scroll(el);
    wheelUp(el);
    metricStub(el, { scrollHeight: 600, clientHeight: 200 });
    fireTranscriptGrowth(container);
    expect(el.scrollTop).toBe(100);
  });

  it("re-engages following after scrolling within 10px of the bottom", () => {
    const { container } = renderTranscript(<ChatTranscript messages={[msg({ key: "a" })]} tools={[]} />);
    const el = scrollContainer();
    smallTranscript(container, 400);
    fireTranscriptGrowth(container);

    el.scrollTop = 100;
    fireEvent.scroll(el);
    wheelUp(el);
    expect(el.scrollTop).toBe(100);

    wheelUp(el);
    el.scrollTop = 196;
    fireEvent.scroll(el);
    metricStub(el, { scrollHeight: 600, clientHeight: 200 });
    fireTranscriptGrowth(container);
    expect(el.scrollTop).toBe(600);
  });

  it("jumps to the bottom when scrollToLatest is called while unpinned and re-follows growth", () => {
    const ref = createRef<ChatTranscriptHandle>();
    const { container } = renderTranscript(
      <ChatTranscript ref={ref} messages={[msg({ key: "a", text: "one" })]} tools={[]} />,
    );
    const el = scrollContainer();
    smallTranscript(container, 400);
    fireTranscriptGrowth(container);
    expect(el.scrollTop).toBe(400);

    el.scrollTop = 100;
    fireEvent.scroll(el);
    wheelUp(el);

    ref.current?.scrollToLatest();
    expect(el.scrollTop).toBe(400);

    el.scrollTop = 200;
    metricStub(el, { scrollHeight: 600, clientHeight: 200 });
    fireTranscriptGrowth(container);
    expect(el.scrollTop).toBe(600);
  });

  it("clips horizontal overflow while retaining the vertical transcript scroller", () => {
    renderTranscript(<ChatTranscript messages={[msg({ key: "a" })]} tools={[]} />);

    expect(scrollContainer()).toHaveClass("overflow-x-hidden", "overflow-y-auto");
  });

  it("shows the jump-to-latest button only when scrolled far from the bottom", () => {
    renderTranscript(<ChatTranscript messages={[msg({ key: "a" }), msg({ key: "b" })]} tools={[]} />);
    const el = scrollContainer();
    metricStub(el, { scrollHeight: 1000, clientHeight: 200 });

    el.scrollTop = 1000;
    fireEvent.scroll(el);
    flushFollowFrame();
    expect(screen.queryByRole("button", { name: /jump to latest/i })).toBeNull();

    el.scrollTop = 100;
    fireEvent.scroll(el);
    flushFollowFrame();
    expect(screen.getByRole("button", { name: /jump to latest/i })).toBeVisible();

    el.scrollTop = 780;
    fireEvent.scroll(el);
    flushFollowFrame();
    expect(screen.queryByRole("button", { name: /jump to latest/i })).toBeNull();

    el.scrollTop = 100;
    fireEvent.scroll(el);
    flushFollowFrame();
    fireEvent.click(screen.getByRole("button", { name: /jump to latest/i }));
    expect(el.scrollTop).toBe(1000);
  });

  it("keeps transcript edges unobscured at every scroll boundary", () => {
    renderTranscript(<ChatTranscript messages={[msg({ key: "a" }), msg({ key: "b" })]} tools={[]} />);
    const el = scrollContainer();
    metricStub(el, { scrollHeight: 1000, clientHeight: 200 });

    el.scrollTop = 0;
    fireEvent.scroll(el);
    flushFollowFrame();
    expect(screen.queryByTestId("transcript-top-fade")).toBeNull();
    expect(screen.queryByTestId("transcript-bottom-fade")).toBeNull();

    el.scrollTop = 100;
    fireEvent.scroll(el);
    flushFollowFrame();
    expect(screen.queryByTestId("transcript-top-fade")).toBeNull();
    expect(screen.queryByTestId("transcript-bottom-fade")).toBeNull();

    el.scrollTop = 800;
    fireEvent.scroll(el);
    flushFollowFrame();
    expect(screen.queryByTestId("transcript-top-fade")).toBeNull();
    expect(screen.queryByTestId("transcript-bottom-fade")).toBeNull();
  });

  it("animates only rows appended after hydration and does not replay their entrance", async () => {
    const initial = msg({ key: "initial", text: "history" });
    const appended = msg({ key: "appended", text: "new answer", order: 1 });
    const { rerender, container } = renderTranscript(<ChatTranscript messages={[]} tools={[]} hydrationRevision={0} />);

    rerender(<ChatTranscript messages={[initial]} tools={[]} hydrationRevision={1} />);

    expect(container.querySelector('[data-row-key="initial"]')).not.toHaveClass("v2-transcript-row-enter");
    rerender(<ChatTranscript messages={[initial, appended]} tools={[]} hydrationRevision={1} />);

    const appendedRow = container.querySelector('[data-row-key="appended"]');
    expect(appendedRow).toHaveClass("v2-transcript-row-enter");
    await waitFor(() => expect(appendedRow).not.toHaveClass("v2-transcript-row-enter"));

    rerender(<ChatTranscript messages={[initial]} tools={[]} hydrationRevision={1} />);
    rerender(<ChatTranscript messages={[initial, appended]} tools={[]} hydrationRevision={1} />);
    expect(container.querySelector('[data-row-key="appended"]')).not.toHaveClass("v2-transcript-row-enter");
  });

  it("seeds history again when switching between session scopes with equal revisions", () => {
    const root = msg({ key: "root-history", text: "root" });
    const child = msg({ key: "child-history", text: "child" });
    const { rerender, container } = renderTranscript(
      <ChatTranscript messages={[root]} tools={[]} hydrationRevision={1} hydrationScope="root" />,
    );

    rerender(<ChatTranscript messages={[child]} tools={[]} hydrationRevision={1} hydrationScope="child" />);

    expect(container.querySelector('[data-row-key="child-history"]')).not.toHaveClass("v2-transcript-row-enter");
  });

  it("arms a scroll gesture on scroll keys over the transcript", () => {
    const { container } = renderTranscript(<ChatTranscript messages={[msg({ key: "a" })]} tools={[]} />);
    const el = scrollContainer();
    smallTranscript(container, 400);
    fireTranscriptGrowth(container);
    expect(el.scrollTop).toBe(400);

    fireEvent.keyDown(el, { key: "End" });
    el.scrollTop = 100;
    fireEvent.scroll(el);
    metricStub(el, { scrollHeight: 600, clientHeight: 200 });
    fireTranscriptGrowth(container);
    expect(el.scrollTop).toBe(100);
  });

  it("does not arm a page scroll gesture when the target is an interactive control", () => {
    const { container } = renderTranscript(
      <ChatTranscript messages={[msg({ key: "a", reasoning: "deep thought" })]} tools={[]} />,
    );
    const el = scrollContainer();
    smallTranscript(container, 400);
    fireTranscriptGrowth(container);

    const toggle = screen.getByRole("button", { name: /thinking process/i });
    fireEvent.keyDown(toggle, { key: "PageDown" });
    el.scrollTop = 100;
    fireEvent.scroll(el);
    metricStub(el, { scrollHeight: 600, clientHeight: 200 });
    fireTranscriptGrowth(container);
    expect(el.scrollTop).toBe(600);
  });

  it("does not unpin when wheel-scrolling inside a nested data-scrollable region", () => {
    const { container } = renderTranscript(
      <ChatTranscript messages={[]} tools={[tool({ key: "t1", output: "tool output here" })]} />,
      { autoExpandTools: true },
    );
    const el = scrollContainer();
    smallTranscript(container, 400);
    fireTranscriptGrowth(container);
    expect(el.scrollTop).toBe(400);

    const output = screen.getByText("tool output here").closest("[data-scrollable]") as HTMLElement;
    metricStub(output, { scrollHeight: 400, clientHeight: 200, scrollTop: 200 });
    wheelUp(output);
    el.scrollTop = 200;
    metricStub(el, { scrollHeight: 600, clientHeight: 200 });
    fireTranscriptGrowth(container);
    expect(el.scrollTop).toBe(600);
  });

  it("never forces reasoning or generic tool expansion into view", () => {
    renderTranscript(
      <ChatTranscript
        messages={[msg({ key: "a", reasoning: "deep thought" })]}
        tools={[tool({ key: "t1", output: "tool output here" })]}
      />,
      { autoExpandThinking: true, autoExpandTools: true },
    );
    scrollIntoViewSpy.mockClear();

    fireEvent.click(screen.getByRole("button", { name: /thinking process/i }));
    fireEvent.click(screen.getByRole("button", { name: /grep/i }));
    fireEvent.click(screen.getByRole("button", { name: /thinking process/i }));
    fireEvent.click(screen.getByRole("button", { name: /grep/i }));

    expect(scrollIntoViewSpy).not.toHaveBeenCalled();
  });

  it("disconnects the content observer on unmount", () => {
    const { unmount, container } = renderTranscript(<ChatTranscript messages={[msg({ key: "a" })]} tools={[]} />);
    const contentObserver = transcriptContentObserver(container);
    expect(contentObserver).toBeTruthy();
    const disconnect = vi.spyOn(contentObserver!, "disconnect");
    unmount();
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it("expands the reasoning body with a pop-down animation and retracts it with a collapse-up animation", () => {
    vi.useFakeTimers();
    renderTranscript(<ChatTranscript messages={[msg({ key: "a", reasoning: "deep thought" })]} tools={[]} />);
    const toggle = screen.getByRole("button", { name: /thinking process/i });
    fireEvent.click(toggle);
    expect(screen.getByText("deep thought").closest(".animate-v2-expand-down")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /thinking process/i }));
    expect(screen.getByText("deep thought").closest(".animate-v2-collapse-up")).toBeTruthy();
    act(() => vi.advanceTimersByTime(200));
    expect(screen.queryByText("deep thought")).toBeNull();
  });

  it("uses the settled thinking-process typography for active thinking labels", () => {
    const active = msg({ key: "a", reasoning: "deep thought", isThinking: true });
    const { rerender } = renderTranscript(<ChatTranscript messages={[active]} tools={[]} />);

    const collapsed = screen.getByRole("button", { name: "Thinking: deep thought" });
    const collapsedLabel = within(collapsed).getByText("Thinking:");
    expect(collapsedLabel).toHaveClass("text-v2-text-text-faint");
    expect(collapsedLabel).not.toHaveClass("v2-thinking-active");
    fireEvent.click(collapsed);
    const expandedLabel = within(screen.getByRole("button", { name: "Thinking" })).getByText("Thinking");
    expect(expandedLabel).toHaveClass("text-v2-text-text-faint");
    expect(expandedLabel).not.toHaveClass("v2-thinking-active");

    rerender(
      <ChatTranscript
        messages={[msg({ key: "a", reasoning: "deep thought", isThinking: false, text: "answer" })]}
        tools={[]}
      />,
    );

    expect(screen.queryByText("Thinking")).toBeNull();
    const settledLabel = within(screen.getByRole("button", { name: "Thinking process" })).getByText("Thinking process");
    expect(settledLabel).toHaveClass("text-v2-text-text-faint");
    expect(settledLabel).not.toHaveClass("v2-thinking-active");
  });

  it("updates a collapsed thinking preview from the latest non-empty reasoning paragraph", () => {
    const { rerender } = renderTranscript(
      <ChatTranscript
        messages={[
          msg({
            key: "a",
            reasoning: "earlier paragraph\r\n\r\n   latest paragraph   ",
            isThinking: true,
          }),
        ]}
        tools={[]}
      />,
    );

    let toggle = screen.getByRole("button", { name: "Thinking: latest paragraph" });
    expect(within(toggle).getByText("Thinking:")).not.toHaveClass("v2-thinking-active");
    expect(within(toggle).getByText("latest paragraph")).toHaveClass("min-w-0", "truncate", "text-v2-text-text-muted");
    expect(within(toggle).getByText("latest paragraph")).not.toHaveClass("v2-thinking-active");

    rerender(
      <ChatTranscript
        messages={[
          msg({
            key: "a",
            reasoning: "earlier paragraph\r\n\r\nlatest paragraph\nnext paragraph",
            isThinking: true,
          }),
        ]}
        tools={[]}
      />,
    );

    toggle = screen.getByRole("button", { name: "Thinking: next paragraph" });
    expect(toggle).not.toHaveTextContent("latest paragraph");
  });

  it("uses the same width-truncated latest thinking line in root and subagent cards", () => {
    const latest = `Latest reasoning ${"evidence ".repeat(40)}ends here`;
    const reasoning = `Earlier paragraph\r\n\r\n  ${latest}  \r\n \t\r\n`;
    const { rerender } = renderTranscript(
      <ChatTranscript
        messages={[msg({ key: "thinking-root", text: "", reasoning, isThinking: true })]}
        tools={[
          tool({
            name: "subagent",
            agentName: "search",
            running: true,
            done: false,
            latestActivity: { kind: "thinking", text: reasoning, active: true },
          }),
        ]}
      />,
    );
    const rootPreview = within(screen.getByRole("button", { name: `Thinking: ${latest}` })).getByText(latest);
    const childPreview = within(screen.getByRole("article")).getByText(latest);
    expect(childPreview.textContent).toBe(rootPreview.textContent);
    expect(childPreview).toHaveClass("min-w-0", "truncate", "text-[12.5px]", "font-normal", "text-v2-text-text-muted");
    expect(screen.queryByText(/Earlier paragraph/)).toBeNull();

    rerender(
      <ChatTranscript
        messages={[]}
        tools={[
          tool({
            name: "subagent",
            agentName: "search",
            running: true,
            done: false,
            latestActivity: { kind: "thinking", text: reasoning, active: false },
          }),
        ]}
      />,
    );
    expect(screen.getByText("Thinking process")).toBeVisible();
    expect(screen.queryByText(latest)).toBeNull();
  });

  it("uses the expanded reasoning typography for the collapsed paragraph preview", () => {
    renderTranscript(
      <ChatTranscript messages={[msg({ key: "a", reasoning: "matching typography", isThinking: true })]} tools={[]} />,
    );

    const toggle = screen.getByRole("button", { name: "Thinking: matching typography" });
    expect(within(toggle).getByText("matching typography")).toHaveClass(
      "text-[12.5px]",
      "font-normal",
      "text-v2-text-text-muted",
    );
    fireEvent.click(toggle);
    expect(screen.getByText("matching typography").closest(".v2-md")).toHaveClass(
      "text-[12.5px]",
      "font-normal",
      "text-v2-text-text-muted",
    );
  });

  it("hides the empty assistant body while reasoning and shows it when body text arrives", () => {
    const { rerender } = renderTranscript(
      <ChatTranscript
        messages={[msg({ key: "a", text: "", reasoning: "active reasoning", isThinking: true, streaming: true })]}
        tools={[]}
      />,
    );

    let row = screen.getByRole("button", { name: "Thinking: active reasoning" }).closest("li");
    expect(row?.querySelector("div.v2-md")).toBeNull();
    expect(row?.querySelector(".v2-caret")).toBeNull();

    rerender(
      <ChatTranscript
        messages={[msg({ key: "a", text: " \n ", reasoning: "active reasoning", isThinking: true, streaming: true })]}
        tools={[]}
      />,
    );

    row = screen.getByRole("button", { name: "Thinking: active reasoning" }).closest("li");
    expect(row?.querySelector("div.v2-md")).toBeNull();
    expect(row?.querySelector(".v2-caret")).toBeNull();

    rerender(
      <ChatTranscript
        messages={[msg({ key: "a", text: "answer", reasoning: "active reasoning", isThinking: true, streaming: true })]}
        tools={[]}
      />,
    );

    row = screen.getByRole("button", { name: "Thinking: active reasoning" }).closest("li");
    expect(screen.getByText("answer").closest("div.v2-md")).toBeTruthy();
    expect(row).not.toContainElement(screen.getByText("answer"));
    expect(scrollContainer().querySelector(".v2-caret")).toBeNull();
  });

  it("updates a text-only streaming body without a caret", () => {
    renderTranscript(
      <ChatTranscript messages={[msg({ key: "a", text: "streaming answer", streaming: true })]} tools={[]} />,
    );

    const body = screen.getByTestId("transcript-row-a").querySelector("[data-message-body]");
    expect(body).toHaveTextContent("streaming answer");
    expect(body?.querySelector(".v2-caret")).toBeNull();
  });

  it("shows active thinking before the first reasoning token arrives", () => {
    renderTranscript(
      <ChatTranscript
        messages={[msg({ key: "starting", reasoning: undefined, isThinking: true, streaming: true, text: "" })]}
        tools={[]}
        pending
      />,
    );

    expect(screen.getByText("Thinking")).toHaveClass("text-v2-text-text-faint");
    expect(screen.getByText("Thinking")).not.toHaveClass("v2-thinking-active");
    expect(screen.queryByRole("status", { name: "Working" })).toBeNull();
    expect(screen.queryByRole("button", { name: /details/i })).toBeNull();
  });

  it("does not label historical reasoning as active thinking", () => {
    renderTranscript(
      <ChatTranscript messages={[msg({ key: "history", reasoning: "stored thought", streaming: false })]} tools={[]} />,
    );

    expect(screen.queryByText("Thinking")).toBeNull();
    expect(screen.getByRole("button", { name: "Thinking process" })).toBeVisible();
  });

  it("expands the tool output body with a pop-down animation", () => {
    vi.useFakeTimers();
    renderTranscript(<ChatTranscript messages={[]} tools={[tool({ key: "t1", output: "tool output here" })]} />);
    const toggle = screen.getByRole("button", { name: /grep/i });
    fireEvent.click(toggle);
    expect(screen.getByText("tool output here").closest(".animate-v2-expand-down")).toBeTruthy();
  });

  it("does not render subagent-only latestMessage data in a generic tool row", () => {
    renderTranscript(
      <ChatTranscript
        messages={[]}
        tools={[
          tool({
            name: "grep",
            running: true,
            done: false,
            output: undefined,
            latestMessage: "private subagent progress",
          }),
        ]}
      />,
      { autoExpandTools: true },
    );

    expect(screen.getByText("Running…")).toBeVisible();
    expect(screen.queryByText("private subagent progress")).toBeNull();
  });

  it("renders a distinct Skill disclosure with its original input available", () => {
    renderTranscript(
      <ChatTranscript
        messages={[]}
        tools={[tool({ name: "read", args: "skills/arxiv/SKILL.md", skillName: "arxiv", output: undefined })]}
      />,
    );
    expect(screen.getByText("Reading skill")).toBeVisible();
    expect(screen.getByText("arxiv")).toBeVisible();
    const skill = screen.getByRole("button", { name: /reading skill.*arxiv/i });
    expect(skill.querySelector(".lucide-book-open")).toBeTruthy();
    fireEvent.click(skill);
    expect(screen.getByText("skills/arxiv/SKILL.md")).toBeVisible();
  });

  it("interleaves tool rows at their stream position between messages", () => {
    renderTranscript(
      <ChatTranscript
        messages={[
          msg({ key: "a", role: "assistant", text: "first", order: 1 }),
          msg({ key: "c", role: "assistant", text: "second", order: 4 }),
        ]}
        tools={[tool({ key: "t1", name: "bash", args: "ls", order: 2 })]}
      />,
    );
    const container = scrollContainer();
    const texts = [...container.querySelectorAll("li")]
      .map((li) => li.textContent ?? "")
      .filter((t) => t.trim().length > 0);
    const first = texts.findIndex((t) => t.includes("first"));
    const toolIndex = texts.findIndex((t) => t.includes("bash") && t.includes("ls"));
    const second = texts.findIndex((t) => t.includes("second"));
    expect(first).toBeGreaterThanOrEqual(0);
    expect(toolIndex).toBeGreaterThan(first);
    expect(second).toBeGreaterThan(toolIndex);
  });

  it("renders math in assistant messages", () => {
    renderTranscript(<ChatTranscript messages={[msg({ key: "m", text: "Euler: $e^{i\\pi} + 1 = 0$" })]} tools={[]} />);
    expect(document.querySelector(".katex")).toBeTruthy();
  });

  it("renders subagent dispatch under the assistant label, never as You", () => {
    renderTranscript(
      <ChatTranscript
        messages={[
          msg({ key: "d", role: "user", text: "Task: search papers", label: "research-assistant", order: 0 }),
          msg({ key: "r", role: "assistant", text: "found 3 papers", label: "search", order: 1 }),
        ]}
        tools={[]}
      />,
    );
    const container = scrollContainer();
    expect(container.textContent).not.toContain("You");
    expect(container.textContent).toContain("Research Assistant");
    expect(container.textContent).toContain("Search");
  });

  it("keeps a collapsed subagent row closed while later rows use the expansion default", async () => {
    const user = userEvent.setup();
    const first = tool({
      key: "sub-1",
      name: "subagent",
      agentName: "search",
      latestMessage: "first progress",
      running: true,
      done: false,
    });
    const second = tool({
      key: "sub-2",
      name: "subagent",
      agentName: "experiment",
      latestMessage: "second progress",
      running: true,
      done: false,
      order: 2,
    });
    const { rerender } = renderTranscript(<ChatTranscript messages={[]} tools={[first, second]} />, {
      expandSubagentOutput: true,
    });

    const firstToggle = screen.getByRole("button", { name: /hide.*search.*running/i });
    expect(firstToggle).toHaveAttribute("aria-expanded", "true");
    await user.click(firstToggle);
    expect(firstToggle).toHaveAttribute("aria-expanded", "false");

    const third = tool({
      key: "sub-3",
      name: "subagent",
      agentName: "writing",
      latestMessage: "third progress",
      running: true,
      done: false,
      order: 3,
    });
    rerender(<ChatTranscript messages={[]} tools={[first, second, third]} />);

    expect(screen.getByRole("button", { name: /show.*search.*running/i })).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("button", { name: /hide.*writing.*running/i })).toHaveAttribute("aria-expanded", "true");
  });

  it("initializes each new reasoning and generic-tool row from preferences only once", async () => {
    const user = userEvent.setup();
    const firstMessage = msg({ key: "reason-1", reasoning: "first thought", order: 1 });
    const firstTool = tool({ key: "tool-1", name: "grep", output: "first tool output", order: 2 });
    const { rerender } = renderTranscript(<ChatTranscript messages={[firstMessage]} tools={[firstTool]} />, {
      autoExpandThinking: true,
      autoExpandTools: true,
    });

    const firstReasoningToggle = screen.getByRole("button", { name: /thinking process/i });
    const firstToolToggle = screen.getByRole("button", { name: /grep/i });
    expect(screen.getByText("first thought")).toBeVisible();
    expect(screen.getByText("first tool output")).toBeVisible();
    await user.click(firstReasoningToggle);
    await user.click(firstToolToggle);

    rerender(
      <ChatTranscript
        messages={[firstMessage, msg({ key: "reason-2", reasoning: "second thought", text: "second", order: 3 })]}
        tools={[firstTool, tool({ key: "tool-2", name: "bash", output: "second tool output", order: 4 })]}
      />,
    );

    const reasoningToggles = screen.getAllByRole("button", { name: /thinking process/i });
    expect(reasoningToggles[0]).toHaveAttribute("aria-expanded", "false");
    expect(reasoningToggles[1]).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: /grep/i })).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("button", { name: /bash/i })).toHaveAttribute("aria-expanded", "true");
  });

  it("forwards View details with the exact subagent tool key", async () => {
    const onViewDetails = vi.fn();
    renderTranscript(
      <ChatTranscript
        messages={[]}
        tools={[tool({ key: "child-call", name: "subagent", agentName: "search", running: true, done: false })]}
        onViewDetails={onViewDetails}
      />,
    );

    await userEvent.setup().click(screen.getByRole("button", { name: "View details" }));
    expect(onViewDetails).toHaveBeenCalledWith("child-call");
  });

  it("does not render an enabled no-op details action without a callback", () => {
    renderTranscript(
      <ChatTranscript
        messages={[]}
        tools={[tool({ key: "nested-subagent", name: "subagent", agentName: "search", running: true, done: false })]}
      />,
    );

    expect(screen.queryByRole("button", { name: "View details" })).toBeNull();
  });

  it("keeps a row's collapsed state across rerenders that remove and re-add it", () => {
    const reasoning = msg({ key: "reason-1", reasoning: "deep thought", text: "answer", order: 1 });
    const { rerender } = renderTranscript(<ChatTranscript messages={[reasoning]} tools={[]} />, {
      autoExpandThinking: true,
    });
    const toggle = screen.getByRole("button", { name: /thinking process/i });
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    rerender(<ChatTranscript messages={[]} tools={[]} />);
    rerender(<ChatTranscript messages={[reasoning]} tools={[]} />);

    expect(screen.getByRole("button", { name: /thinking process/i })).toHaveAttribute("aria-expanded", "false");
  });

  describe("skill invocation cards (ADR-066)", () => {
    it("renders a compact skill card instead of the expanded content", () => {
      renderTranscript(
        <ChatTranscript
          messages={[
            msg({
              key: "m1",
              role: "user",
              text: `<skill name="arxiv" location="/x">\n\nbody\n</skill>\n\n1706.03762`,
              skillInvocation: { name: "arxiv", args: "1706.03762" },
            }),
          ]}
          tools={[]}
        />,
      );
      expect(screen.getByText("arxiv")).toBeTruthy();
      expect(screen.getByText("1706.03762")).toBeTruthy();
      expect(screen.queryByText(/<skill name=/)).toBeNull();
    });

    it("renders only the name for a skill without args", () => {
      renderTranscript(
        <ChatTranscript
          messages={[
            msg({ key: "m1", role: "user", skillInvocation: { name: "drawio" }, text: '<skill name="drawio">' }),
          ]}
          tools={[]}
        />,
      );
      expect(screen.getByText("drawio")).toBeTruthy();
    });
  });

  describe("message hover actions and editing (ADR-066)", () => {
    const userMsg = (key: string, overrides: Partial<SessionMessageView> = {}) =>
      msg({ key, role: "user", text: "hello", ...overrides });

    let writeTextMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(2026, 8, 16, 12));
      writeTextMock = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: writeTextMock },
      });
    });

    it("shows Edit/Copy actions and copies the message text", async () => {
      renderTranscript(
        <ChatTranscript messages={[userMsg("k1")]} tools={[]} messageMeta={{ k1: { entryId: "e1" } }} />,
      );
      fireEvent.click(screen.getByRole("button", { name: /copy/i }));
      expect(writeTextMock).toHaveBeenCalledWith("hello");
    });

    it.each([
      { role: "user", label: undefined },
      { role: "assistant", label: undefined },
      { role: "user", label: "Research Assistant" },
      { role: "assistant", label: "search" },
    ] as const)("shows system-local time before $role $label actions and copies only raw text", ({ role, label }) => {
      const timestamp = new Date(2026, 8, 16, 1, 2, 3).getTime();
      renderTranscript(
        <ChatTranscript
          messages={[msg({ key: "k1", role, label, timestamp, text: "**original**" })]}
          tools={[]}
          messageMeta={{ k1: { entryId: "e1" } }}
        />,
      );
      const time = screen.getByText("01:02");
      expect(time.tagName).toBe("TIME");
      expect(time).toHaveAttribute("datetime", new Date(timestamp).toISOString());
      const copy = screen.getByRole("button", { name: /copy/i });
      expect(time.compareDocumentPosition(copy) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      const edit = screen.queryByRole("button", { name: /edit/i });
      if (role === "user" && !label) {
        expect(edit).not.toBeNull();
        expect(time.compareDocumentPosition(edit!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      } else {
        expect(edit).toBeNull();
      }
      fireEvent.click(copy);
      expect(writeTextMock).toHaveBeenCalledWith("**original**");
    });

    it("makes a streaming timestamp keyboard reachable without offering Copy", async () => {
      const user = userEvent.setup();
      const timestamp = new Date(2026, 8, 16, 1, 2, 3).getTime();
      const { container, rerender } = renderTranscript(
        <ChatTranscript messages={[msg({ timestamp, streaming: true, text: "partial" })]} tools={[]} />,
      );
      const time = screen.getByText("01:02");
      await user.tab();
      await user.tab();
      expect(time).toHaveFocus();
      expect(screen.queryByRole("button", { name: /copy/i })).toBeNull();
      rerender(<ChatTranscript messages={[msg({ text: "legacy answer" })]} tools={[]} />);
      expect(container.querySelector("time")).toBeNull();
      expect(screen.getByRole("button", { name: /copy/i })).toBeTruthy();
    });

    it.each([
      { sent: new Date(2026, 8, 16, 0, 0, 59), expected: "00:00" },
      { sent: new Date(2026, 8, 15, 23, 59, 59), expected: "09-15 23:59" },
      { sent: new Date(2026, 7, 16, 1, 2, 59), expected: "08-16 01:02" },
      { sent: new Date(2025, 8, 16, 1, 2, 59), expected: "2025-09-16 01:02" },
    ])("shows $expected relative to the local calendar without seconds", ({ sent, expected }) => {
      vi.setSystemTime(new Date(2026, 8, 16, 0, 1));
      renderTranscript(
        <ChatTranscript
          messages={[
            userMsg("u1", { timestamp: sent.getTime() }),
            msg({ key: "a1", order: 1, timestamp: sent.getTime() }),
          ]}
          tools={[]}
        />,
      );
      const times = screen.getAllByText(expected);
      expect(times).toHaveLength(2);
      for (const time of times) expect(time).toHaveAttribute("datetime", sent.toISOString());
    });

    it.each([
      { now: new Date(2026, 8, 16, 23, 59, 59), next: new Date(2026, 8, 17), before: "23:59", expected: "09-16 23:59" },
      {
        now: new Date(2026, 11, 31, 23, 59, 59),
        next: new Date(2027, 0, 1),
        before: "23:59",
        expected: "2026-12-31 23:59",
      },
      { now: new Date(2026, 2, 8), next: new Date(2026, 2, 9), before: "00:00", expected: "03-08 00:00" },
      { now: new Date(2026, 10, 1), next: new Date(2026, 10, 2), before: "00:00", expected: "11-01 00:00" },
    ])("updates visible timestamps at local midnight to $expected", ({ now, next, before, expected }) => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      vi.setSystemTime(now);
      const { unmount } = renderTranscript(
        <ChatTranscript
          messages={[
            userMsg("u1", { timestamp: now.getTime() }),
            msg({ key: "a1", order: 1, timestamp: now.getTime() }),
          ]}
          tools={[]}
        />,
      );
      expect(screen.getAllByText(before)).toHaveLength(2);
      act(() => vi.advanceTimersByTime(next.getTime() - now.getTime()));
      expect(screen.getAllByText(expected)).toHaveLength(2);
      unmount();
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each(["focus", "visibilitychange"])("refreshes dates after suspension on %s", (event) => {
      const timestamp = new Date(2026, 8, 16, 1, 2, 3).getTime();
      renderTranscript(<ChatTranscript messages={[msg({ timestamp })]} tools={[]} />);
      expect(screen.getByText("01:02")).toBeTruthy();
      vi.setSystemTime(new Date(2027, 0, 1, 12));
      fireEvent(event === "focus" ? window : document, new Event(event));
      expect(screen.getByText("2026-09-16 01:02")).toBeTruthy();
    });

    it("enters edit mode, cancels, and sends edits with the entry id", async () => {
      const user = userEvent.setup();
      const onEditMessage = vi.fn();
      renderTranscript(
        <ChatTranscript
          messages={[userMsg("k1")]}
          tools={[]}
          messageMeta={{ k1: { entryId: "e1" } }}
          onEditMessage={onEditMessage}
        />,
      );
      await user.click(screen.getByRole("button", { name: /edit/i }));
      const textarea = screen.getByRole("textbox");
      expect(textarea).toHaveValue("hello");
      await user.clear(textarea);
      await user.type(textarea, "edited text");
      await user.click(screen.getByRole("button", { name: /send/i }));
      expect(onEditMessage).toHaveBeenCalledWith("e1", "edited text");
      expect(screen.queryByRole("textbox")).toBeNull();
    });

    it("cancels editing and restores the bubble", async () => {
      const user = userEvent.setup();
      renderTranscript(
        <ChatTranscript messages={[userMsg("k1")]} tools={[]} messageMeta={{ k1: { entryId: "e1" } }} />,
      );
      await user.click(screen.getByRole("button", { name: /edit/i }));
      await user.click(screen.getByRole("button", { name: /cancel/i }));
      expect(screen.queryByRole("textbox")).toBeNull();
      expect(screen.getByText("hello")).toBeTruthy();
    });

    it("keeps historical edits through IME and Safari confirmation Enter, then submits ordinary Enter", async () => {
      const user = userEvent.setup();
      const onEditMessage = vi.fn();
      renderTranscript(
        <ChatTranscript
          messages={[userMsg("k1")]}
          tools={[]}
          messageMeta={{ k1: { entryId: "e1" } }}
          onEditMessage={onEditMessage}
        />,
      );
      await user.click(screen.getByRole("button", { name: /edit/i }));
      const input = screen.getByRole("textbox");
      fireEvent.change(input, { target: { value: "revised draft" } });
      for (const event of [
        { isComposing: true, keyCode: 13 },
        { isComposing: false, keyCode: 229 },
      ]) {
        fireEvent.keyDown(input, { key: "Enter", ...event });
        expect(onEditMessage).not.toHaveBeenCalled();
        expect(input).toHaveValue("revised draft");
      }
      fireEvent.compositionStart(input);
      fireEvent.keyDown(input, { key: "Enter", keyCode: 13 });
      expect(onEditMessage).not.toHaveBeenCalled();
      fireEvent.compositionEnd(input);
      fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
      expect(onEditMessage).not.toHaveBeenCalled();
      await user.keyboard("{Shift>}{Enter}{/Shift}");
      expect(onEditMessage).not.toHaveBeenCalled();
      await user.keyboard("{Enter}");
      expect(onEditMessage).toHaveBeenCalledWith("e1", "revised draft");
    });

    it("renders the version switcher and reports direction", async () => {
      const user = userEvent.setup();
      const onSwitchBranch = vi.fn();
      renderTranscript(
        <ChatTranscript
          messages={[userMsg("k1")]}
          tools={[]}
          messageMeta={{ k1: { entryId: "m1", version: { index: 2, count: 3 } } }}
          onSwitchBranch={onSwitchBranch}
        />,
      );
      expect(screen.getByText("2/3")).toBeTruthy();
      await user.click(screen.getByRole("button", { name: /previous version/i }));
      expect(onSwitchBranch).toHaveBeenCalledWith("m1", -1);
      await user.click(screen.getByRole("button", { name: /next version/i }));
      expect(onSwitchBranch).toHaveBeenCalledWith("m1", 1);
    });

    it("allows copying without tree metadata but keeps editing unavailable", () => {
      renderTranscript(<ChatTranscript messages={[userMsg("k1")]} tools={[]} />);
      expect(screen.queryByRole("button", { name: /edit/i })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: /copy/i }));
      expect(writeTextMock).toHaveBeenCalledWith("hello");
    });
  });

  describe("queued steer footer (ADR-083)", () => {
    it("renders queued steers in order with the Queued tag", () => {
      renderTranscript(
        <ChatTranscript
          messages={[msg({ key: "k1", role: "user", text: "hello", order: 0 })]}
          tools={[]}
          steers={[
            { key: "s1", text: "note one" },
            { key: "s2", text: "note two" },
          ]}
        />,
      );
      expect(screen.getByRole("status", { name: /queued messages/i })).toBeTruthy();
      expect(screen.getByTestId("transcript-viewport")).not.toContainElement(
        screen.getByRole("status", { name: /queued messages/i }),
      );
      const bubbles = screen.getAllByText(/note (one|two)/);
      expect(bubbles).toHaveLength(2);
      expect(screen.getAllByText(/queued/i).length).toBeGreaterThanOrEqual(2);
    });

    it.each([
      {
        kind: "expanded",
        text: '<skill name="paper-search" location="/private/SKILL.md">private expanded instructions</skill> query',
      },
      { kind: "literal", text: "/skill:paper-search query" },
    ])("renders a queued $kind Skill as a compact invocation without mounting raw input", ({ text }) => {
      renderTranscript(
        <ChatTranscript
          messages={[]}
          tools={[]}
          steers={[
            {
              key: `steer-${text}`,
              text,
              skillInvocation: { name: "paper-search", args: "query" },
            },
          ]}
        />,
      );

      const footer = screen.getByRole("status", { name: /queued messages/i });
      expect(within(footer).getByText("Skill")).toBeVisible();
      expect(within(footer).getByText("paper-search")).toBeVisible();
      expect(within(footer).getByText("query")).toBeVisible();
      expect(within(footer).getByText("Queued")).toBeVisible();
      expect(footer).not.toHaveTextContent("private expanded instructions");
      expect(footer).not.toHaveTextContent("/skill:paper-search");
      expect(footer).not.toHaveTextContent("<skill");
    });

    it("renders no footer without steers", () => {
      renderTranscript(
        <ChatTranscript messages={[msg({ key: "k1", role: "user", text: "hello", order: 0 })]} tools={[]} />,
      );
      expect(screen.queryByRole("status", { name: /queued messages/i })).toBeNull();
    });
  });
});
