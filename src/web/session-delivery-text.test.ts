import { expect, it, vi } from "vitest";
import { captureDeliveryText } from "./session-delivery-text";

it("follows the selected native ancestry without inspecting an unrelated leaf or a tool payload", () => {
  const first = "## Deliverables\n- [Draft](draft.md)";
  const entries: Record<string, unknown> = {
    A: { type: "message", parentId: null, message: { role: "assistant", content: first, stopReason: "stop" } },
    tool: {
      type: "message",
      parentId: "A",
      message: {
        role: "toolResult",
        get content() {
          throw new Error("Tool payload inspected");
        },
      },
    },
    B: {
      type: "message",
      parentId: "tool",
      message: { role: "assistant", content: "## Deliverables\n- [Other](other.md)" },
    },
  };
  const getEntry = vi.fn((id: string) => entries[id]);
  expect(captureDeliveryText({ getLeafId: () => "tool", getEntry })).toEqual({ replies: [first], partial: false });
  expect(getEntry).not.toHaveBeenCalledWith("B");
});

it("stops bounded work on an arbitrarily long ancestry and an already cancelled request", () => {
  const getEntry = vi.fn((id: string) => ({
    type: "message",
    parentId: String(Number(id) + 1),
    message: { role: "assistant", content: "x".repeat(32_000) },
  }));
  const manager = { getLeafId: () => "0", getEntry };
  expect(captureDeliveryText(manager)).toEqual({ replies: [], partial: true });
  expect(getEntry.mock.calls.length).toBeLessThan(100);
  getEntry.mockClear();
  expect(() => captureDeliveryText(manager, AbortSignal.abort())).toThrow();
  expect(getEntry).not.toHaveBeenCalled();
});
