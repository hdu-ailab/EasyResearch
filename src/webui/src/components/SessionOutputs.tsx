import { FileText, FolderCheck, RefreshCw } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { ResearchFileDto, SessionDeliverablesDto } from "../../../web/contracts";
import { getSessionDeliverables } from "../api";
import { relativeFilesystemPath } from "../filesystem-path";
import { useI18n } from "../i18n/useI18n";
import { useViewActivityRef } from "../view-activity";

export function SessionOutputs({
  sessionId,
  cwd,
  revision,
  onOpen,
}: {
  sessionId: string;
  cwd: string;
  revision: string;
  onOpen(path: string): void;
}) {
  const { t } = useI18n();
  const activity = useViewActivityRef();
  const [open, setOpen] = useState(false);
  const [attempt, retry] = useState(0);
  const panelId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [documentVisible, setDocumentVisible] = useState(document.visibilityState !== "hidden");
  useEffect(() => {
    const changed = () => setDocumentVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", changed);
    return () => document.removeEventListener("visibilitychange", changed);
  }, []);
  const enabled = open && activity.current.interactive && documentVisible;
  const key = JSON.stringify([sessionId, cwd, revision, attempt]);
  const owner = useRef("");
  owner.current = enabled ? key : "";
  const activation = useRef<AbortController | null>(null);
  const [missing, setMissing] = useState<string>();
  const [response, publish] = useState<{ key: string; data?: SessionDeliverablesDto }>();
  useEffect(() => {
    if (!enabled) {
      publish(undefined);
      return;
    }
    const controller = new AbortController();
    setMissing(undefined);
    void getSessionDeliverables(sessionId, controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) publish({ key, data });
      },
      () => {
        if (!controller.signal.aborted) publish({ key });
      },
    );
    return () => {
      controller.abort();
      activation.current?.abort();
    };
  }, [enabled, key, sessionId]);
  const current = response?.key === key ? response : undefined;
  const output = (file: ResearchFileDto) => {
    const relative = relativeFilesystemPath(cwd, file.path);
    if (!relative) return null;
    return (
      <button
        type="button"
        className="er-research-file"
        title={relative}
        onClick={async () => {
          if (!enabled || document.visibilityState === "hidden" || !activity.current.interactive) return;
          activation.current?.abort();
          const request = new AbortController();
          activation.current = request;
          const owns = () =>
            owner.current === key &&
            !request.signal.aborted &&
            activity.current.interactive &&
            document.visibilityState !== "hidden";
          try {
            const data = await getSessionDeliverables(sessionId, request.signal);
            if (!owns()) return;
            publish({ key, data });
            const candidates = data.stage ? [...data.files, data.stage.plan, data.stage.evidence] : data.files;
            trigger.current?.focus({ preventScroll: true });
            if (!candidates.some((item) => item.path === file.path && item.title === file.title)) {
              setMissing(key);
              return;
            }
            setOpen(false);
            onOpen(file.path);
          } catch {
            if (owns()) publish({ key });
          }
        }}
      >
        <FileText size={14} aria-hidden />
        <span>{file.title}</span>
        <small>{relative}</small>
      </button>
    );
  };
  return (
    <div className="er-session-outputs">
      <button
        ref={trigger}
        type="button"
        className="er-research-chip"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen(!open)}
      >
        <FolderCheck size={14} aria-hidden />
        {t("research.outputs")}
      </button>
      {open ? (
        <section id={panelId} className="er-output-list" aria-label={t("research.outputs")}>
          <button
            type="button"
            className="er-output-refresh"
            aria-label={t("context.refresh")}
            title={t("context.refresh")}
            onClick={() => retry((n) => n + 1)}
          >
            <RefreshCw size={14} aria-hidden />
          </button>
          {!current ? (
            <p>{t("dialog.loading")}</p>
          ) : !current.data ? (
            <p role="alert">{t("research.outputError")}</p>
          ) : (
            <>
              {missing === key ? <p role="status">{t("research.fileChanged")}</p> : null}
              {current.data.stage ? (
                <div>
                  <strong>
                    {t("research.stage")}: {current.data.stage.title}
                  </strong>
                  {output(current.data.stage.plan)}
                  {output(current.data.stage.evidence)}
                </div>
              ) : null}
              {current.data.files.length ? (
                <ul>
                  {current.data.files.map((file) => (
                    <li key={file.path}>{output(file)}</li>
                  ))}
                </ul>
              ) : (
                <p>{t("research.noOutputs")}</p>
              )}
              {current.data.partial ? <p>{t("research.partial")}</p> : null}
            </>
          )}
        </section>
      ) : null}
    </div>
  );
}
