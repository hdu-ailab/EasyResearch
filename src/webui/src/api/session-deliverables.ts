import type { ResearchFileDto, SessionDeliverablesDto } from "../../../web/contracts";
import { isAbsoluteFilesystemPath } from "../filesystem-path";
import { routes } from "./routes";
import { requestJson } from "./transport";

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object";
function file(value: unknown): ResearchFileDto {
  if (
    !record(value) ||
    typeof value.title !== "string" ||
    !value.title ||
    value.title.length > 256 ||
    typeof value.path !== "string" ||
    !isAbsoluteFilesystemPath(value.path) ||
    /[\p{Cc}]/u.test(value.path)
  ) {
    throw new Error("Invalid session output");
  }
  return { title: value.title, path: value.path };
}
export function getSessionDeliverables(id: string, signal?: AbortSignal) {
  return requestJson(
    routes.deliverables(id),
    (value): SessionDeliverablesDto => {
      if (
        !record(value) ||
        !Array.isArray(value.files) ||
        value.files.length > 128 ||
        typeof value.partial !== "boolean"
      )
        throw new Error("Invalid session outputs");
      const result: SessionDeliverablesDto = { files: value.files.map(file), partial: value.partial };
      if (value.stage !== undefined) {
        if (
          !record(value.stage) ||
          typeof value.stage.title !== "string" ||
          !value.stage.title ||
          value.stage.title.length > 256
        )
          throw new Error("Invalid accepted stage");
        result.stage = { title: value.stage.title, plan: file(value.stage.plan), evidence: file(value.stage.evidence) };
      }
      return result;
    },
    { signal },
  );
}
