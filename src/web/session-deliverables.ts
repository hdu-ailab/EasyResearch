import { setImmediate } from "node:timers/promises";
import remarkParse from "remark-parse";
import { unified } from "unified";
import type { PhrasingContent } from "mdast";
import type { ResearchFileDto, SessionDeliverablesDto } from "./contracts";
import { exactWorkspaceFiles } from "./file-references";
import type { DeliveryText } from "./session-delivery-text";

const markdown = unified().use(remarkParse);
const section = (text: string) => {
  const name = text
    .trim()
    .replace(/[:：]$/u, "")
    .toLowerCase();
  if (["deliverables", "本次成果", "交付物", "成果文件"].includes(name)) return "files";
  if (["accepted stages", "已验收阶段"].includes(name)) return "stage";
  return undefined;
};
function label(nodes: readonly PhrasingContent[]): string {
  return nodes
    .map((node) =>
      node.type === "text" || node.type === "inlineCode" ? node.value : "children" in node ? label(node.children) : "",
    )
    .join("")
    .trim()
    .slice(0, 256);
}
function file(node: PhrasingContent): ResearchFileDto | undefined {
  if (node.type !== "link") return;
  const title = label(node.children);
  if (!title) return;
  let path: string;
  try {
    path = decodeURIComponent(node.url.split(/[?#]/u, 1)[0]!);
  } catch {
    return;
  }
  if (
    !path ||
    path.length > 4096 ||
    /^[\\/]{2}|^[~$]/u.test(path) ||
    (/^[a-z][a-z\d+.-]*:/iu.test(path) && !/^[a-z]:[\\/]/iu.test(path)) ||
    /[\p{Cc}<>|*]/u.test(path) ||
    path.endsWith("/")
  )
    return;
  return { title, path };
}

/** Parse actual top-level Markdown declarations, not quoted examples, fenced code or arbitrary file mentions. */
function* declarations(text: string) {
  let mode: ReturnType<typeof section>;
  for (const node of markdown.parse(text).children) {
    if (node.type === "heading") {
      mode = section(label(node.children));
      continue;
    }
    if (node.type === "paragraph" && node.children.length === 1 && node.children[0]?.type === "strong") {
      mode = section(label(node.children));
      continue;
    }
    if (node.type !== "list" || !mode) {
      mode = undefined;
      continue;
    }
    for (const item of node.children) {
      const row = item.children[0];
      if (row?.type !== "paragraph" || item.children.length !== 1) continue;
      const [first] = row.children;
      if (mode === "files" && first && row.children.length === 1) {
        const entry = file(first);
        if (entry) yield { kind: "file" as const, entry };
      } else if (mode === "stage" && first?.type === "text" && /[:：]\s*$/u.test(first.value)) {
        const title = first.value
          .replace(/[:：]\s*$/u, "")
          .trim()
          .slice(0, 256);
        const [, planLink, sep, evidenceLink] = row.children;
        if (
          !title ||
          row.children.length !== 4 ||
          sep?.type !== "text" ||
          !/^\s*[·•|,，;；–—-]\s*$/u.test(sep.value) ||
          !planLink ||
          !evidenceLink
        )
          continue;
        const plan = file(planLink),
          evidence = file(evidenceLink);
        if (
          plan &&
          evidence &&
          /^(?:plan|计划|研究计划)$/iu.test(plan.title) &&
          /^(?:evidence|证据|验收证据)$/iu.test(evidence.title)
        )
          yield { kind: "stage" as const, stage: { title, plan, evidence } };
      }
    }
    mode = undefined;
  }
}

/** Root branch only. Costs and bounds are independent of transcript windowing or output file size. */
export async function sessionDeliverables(
  source: { cwd: string } & DeliveryText,
  signal?: AbortSignal,
): Promise<SessionDeliverablesDto> {
  const files = new Map<string, ResearchFileDto>();
  const stages: NonNullable<SessionDeliverablesDto["stage"]>[] = [];
  const paths = new Set<string>();
  let partial = source.partial;
  for (const reply of source.replies) {
    await setImmediate();
    signal?.throwIfAborted();
    const replyStages: typeof stages = [];
    for (const item of declarations(reply)) {
      const needed = item.kind === "file" ? [item.entry.path] : [item.stage.plan.path, item.stage.evidence.path];
      if (needed.some((path) => !paths.has(path)) && paths.size + needed.length > 128) {
        partial = true;
        continue;
      }
      for (const path of needed) paths.add(path);
      if (item.kind === "file") {
        if (!files.has(item.entry.path)) files.set(item.entry.path, item.entry);
      } else {
        replyStages.push(item.stage);
        if (replyStages.length > 32) {
          replyStages.shift();
          partial = true;
        }
      }
    }
    // Replies are visited newest first, while stages in a single reply are chronological.
    if (stages.length + replyStages.length > 32) partial = true;
    stages.push(...replyStages.reverse().slice(0, 32 - stages.length));
  }
  const resolved = paths.size ? await exactWorkspaceFiles(source.cwd, paths, signal) : new Map<string, string>();
  const verified = (entry: ResearchFileDto) => {
    const path = resolved.get(entry.path);
    return path ? { title: entry.title, path } : undefined;
  };
  const result: SessionDeliverablesDto = { files: [], partial };
  const seen = new Set<string>();
  for (const entry of files.values()) {
    const found = verified(entry);
    if (found && !seen.has(found.path)) {
      seen.add(found.path);
      result.files.push(found);
    }
  }
  for (const stage of stages) {
    const plan = verified(stage.plan),
      evidence = verified(stage.evidence);
    if (plan && evidence) {
      result.stage = { title: stage.title, plan, evidence };
      break;
    }
  }
  return result;
}
