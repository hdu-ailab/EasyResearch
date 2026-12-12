import { describe, expect, it } from "vitest";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ThinkingAwareModel } from "../thinking-levels";
import { resolveConfiguredThinking } from "./thinking-resolution";

const resolve = resolveConfiguredThinking as unknown as (
  agent: { thinking?: string },
  inherited: ThinkingLevel | undefined,
  model: ThinkingAwareModel | undefined,
) => ThinkingLevel;

describe("resolveConfiguredThinking", () => {
  it("raises unsupported inherited or explicit off to the model's lowest supported effort", () => {
    const model = { reasoning: true, thinkingLevelMap: { off: null, minimal: null } };
    expect(resolve({}, "off", model)).toBe("low");
    expect(resolve({ thinking: "off" }, "high", model)).toBe("low");
    expect(resolve({}, resolve({}, "off", model), { reasoning: true })).toBe("low");
  });
  it("uses an explicit setting when the model supports it", () => {
    expect(resolve({ thinking: "high" }, undefined, { reasoning: true })).toBe("high");
  });

  it("uses the effective model's highest supported level for an unset Research Assistant", () => {
    expect(resolve({}, undefined, { reasoning: true, thinkingLevelMap: { max: "max" } })).toBe("max");
    expect(resolve({}, undefined, { reasoning: true })).toBe("high");
    expect(resolve({}, undefined, { reasoning: false })).toBe("off");
  });

  it("inherits and constrains a Research Assistant level for a different stage model", () => {
    expect(resolve({}, "xhigh", { reasoning: true, thinkingLevelMap: { xhigh: null } })).toBe("high");
    expect(resolve({ thinking: "max" }, "low", { reasoning: true })).toBe("high");
  });
});
