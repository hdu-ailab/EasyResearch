import { closeSync, openSync, readSync } from "node:fs";

/** Inspect the original header before a native open can normalize or repair it.
 * Keep the byte offset for workspace relocation, which preserves the exact tail. */
export function readSessionHeader(path: string): { value: Record<string, unknown>; length: number } {
  const fd = openSync(path, "r");
  try {
    const chunks: Buffer[] = [];
    let length = 0;
    while (length < 1024 * 1024) {
      const buffer = Buffer.alloc(16 * 1024);
      const count = readSync(fd, buffer, 0, buffer.length, length);
      const newline = buffer.subarray(0, count).indexOf(10);
      chunks.push(buffer.subarray(0, newline < 0 ? count : newline));
      length += newline < 0 ? count : newline + 1;
      if (newline >= 0 || count === 0) {
        const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!value || typeof value !== "object" || Array.isArray(value)) break;
        return { value: value as Record<string, unknown>, length };
      }
    }
    throw new Error("Invalid session header");
  } finally { closeSync(fd); }
}
