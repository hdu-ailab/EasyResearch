import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
  supportedThinkingLevel,
  getSupportedThinkingLevels,
  isThinkingLevel,
  type ThinkingAwareModel,
} from "../thinking-levels";
import type { AgentConfig } from "./agents";

export const DEFAULT_THINKING_LEVEL: ThinkingLevel = "max";

export function resolveConfiguredThinking(
  agent: Pick<AgentConfig, "thinking">,
  inherited: ThinkingLevel | undefined = undefined,
  model: ThinkingAwareModel | undefined = undefined,
): ThinkingLevel {
  const requested = isThinkingLevel(agent.thinking)
    ? agent.thinking
    : isThinkingLevel(inherited)
      ? inherited
      : DEFAULT_THINKING_LEVEL;
  if (!model) return requested;
  return supportedThinkingLevel(requested, getSupportedThinkingLevels(model));
}
