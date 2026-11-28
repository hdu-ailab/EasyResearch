/** Compact declarations, newest reply first. Never retain the native tree or tool output. */
export interface DeliveryText {
  replies: string[];
  partial: boolean;
}

const heading = /deliverables|本次成果|交付物|成果文件|accepted stages|已验收阶段/iu;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object";

export function captureDeliveryText(
  manager: { getLeafId(): string | null; getEntry(id: string): unknown },
  signal?: AbortSignal,
): DeliveryText {
  const result: DeliveryText = { replies: [], partial: false };
  let scanned = 0,
    kept = 0,
    entries = 0;
  for (let id = manager.getLeafId(); id !== null; ) {
    signal?.throwIfAborted();
    if (++entries > 8192 || scanned >= 2_000_000) {
      result.partial = true;
      break;
    }
    const entry = manager.getEntry(id);
    if (!record(entry)) {
      result.partial = true;
      break;
    }
    id = typeof entry.parentId === "string" ? entry.parentId : null;
    if (entry.type !== "message" || !record(entry.message) || entry.message.role !== "assistant") continue;
    const { stopReason, content } = entry.message;
    if (stopReason !== undefined && stopReason !== "stop") continue;
    const blocks = Array.isArray(content) ? content : [{ type: "text", text: content }];
    if (blocks.length > 256) {
      result.partial = true;
      continue;
    }
    if (blocks.some((b) => b?.type === "toolCall")) continue;
    for (let index = blocks.length - 1; index >= 0; index--) {
      const block = blocks[index];
      if (block?.type !== "text" || typeof block.text !== "string") continue;
      const size = block.text.length;
      if (size > 96_000) {
        result.partial = true;
        continue;
      }
      if ((scanned += size) > 2_000_000) {
        result.partial = true;
        return result;
      }
      if (!heading.test(block.text)) continue;
      if (kept + size > 256_000 || result.replies.length >= 128) {
        result.partial = true;
        continue;
      }
      kept += size;
      result.replies.push(block.text);
    }
  }
  return result;
}
