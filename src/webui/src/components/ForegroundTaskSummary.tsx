import { memo, useMemo, useState } from "react";
import { useI18n } from "../i18n/useI18n";
import { usePreferences } from "../preferences/PreferencesProvider";
import type { ToolView } from "../session-reducer";
import { getTimelineDetail } from "../timeline-detail";
import { presentationConcealsContent } from "../transcript-presentation";

function taskLabel(name: string) {
  if (name === "read") return "research.read";
  if (["web-search", "webfetch", "paper-search"].includes(name)) return "research.search";
  if (["write", "edit", "patch"].includes(name)) return "research.write";
  if (["shell", "ssh-bash", "bash", "powershell"].includes(name)) return "research.run";
  return undefined;
}

/** The displayed operation belongs to this exchange, never to a previous user task. */
export const ForegroundTaskSummary = memo(function ForegroundTaskSummary({
  tools,
  since,
  streaming,
  hasRunningBackground,
}: {
  tools: readonly ToolView[];
  since: number;
  streaming: boolean;
  hasRunningBackground: boolean;
}) {
  const { t } = useI18n();
  const { preferences } = usePreferences();
  const detail = useMemo(() => getTimelineDetail(preferences), [preferences]);
  const failure = tools.findLast((tool) => tool.order > since && (tool.error || tool.interrupted));
  const step = tools.findLast((tool) => tool.order > since && tool.running && !tool.done);
  if (!step && !failure) {
    return streaming && !hasRunningBackground ? (
      <p className="er-foreground-task">
        {t("research.current")}: {t("transcript.researchAssistant")} · {t("transcript.running")}
      </p>
    ) : null;
  }
  return (
    <fieldset className="er-foreground-task" aria-label={t("research.current")}>
      {step ? <TaskDetail key={step.key} tool={step} hidden={presentationConcealsContent(step, detail)} /> : null}
      {failure && failure !== step ? <TaskDetail key={failure.key} tool={failure} hidden={false} /> : null}
    </fieldset>
  );
});

function TaskDetail({ tool, hidden }: { tool: ToolView; hidden: boolean }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const status = t(
    tool.interrupted ? "research.interruptedStep" : tool.error ? "research.failedStep" : "research.current",
  );
  const label = taskLabel(tool.name);
  const action = tool.taskDescription || tool.skillName || (label ? t(label) : tool.name);
  if (hidden)
    return (
      <p className="er-foreground-task">
        {status}: {label ? t(label) : tool.name}
      </p>
    );
  return (
    <details onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary title={tool.taskDescription || tool.args || tool.name}>
        {status}: {action}
        {!tool.taskDescription && tool.args ? ` · ${tool.args.slice(0, 100)}` : ""}
      </summary>
      {expanded ? (
        <pre data-scrollable>
          {[tool.args, tool.latestMessage || tool.output].filter(Boolean).join("\n\n") || t("transcript.noOutput")}
        </pre>
      ) : null}
    </details>
  );
}
