import { createHash } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync, unlinkSync, type Stats } from "node:fs";
import { join, resolve } from "node:path";
import type { ShellOutputDto } from "../contracts";

export const MAX_SHELL_OUTPUT_BYTES = 65_536;
export class ShellOutputError extends Error {
  constructor(readonly status = 404, readonly code = "SHELL_OUTPUT_UNAVAILABLE") {
    super(status === 400 ? "Invalid shell output request." : status === 503 ? "Shell output monitoring is unavailable." : "Shell output is unavailable.");
  }
}
export const isShellTaskId = (id: unknown): id is string => typeof id === "string" && /^shell_[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id);
type OutputMetadata = Omit<ShellOutputDto, "output" | "cursor" | "size" | "truncated" | "reset">;
export interface OwnedShellOutput { metadata: OutputMetadata; directory: string; file: string; directoryIdentity: string }

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const identity = (stat: Stats) => `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
const unchanged = (current: Stats, before: Stats) => current.isFile() && current.nlink === 1
  && identity(current) === identity(before) && current.ctimeMs === before.ctimeMs && current.size === before.size;

/** Access to the manager's durable records; never creates an Agent or
 * accepts a caller/record-selected file path. Every descendant is link-checked. */
export class ShellOutputStore {
  private readonly base: string;
  private readonly logicalBase: string;
  constructor(agentDir: string) {
    this.logicalBase = resolve(agentDir);
    this.base = realpathSync(agentDir);
  }
  private directory(root: string) {
    const hash = createHash("sha256").update(root).digest("hex");
    let path = this.base;
    const identities: string[] = [];
    for (const part of ["", "background", "shell", hash]) {
      if (part) path = join(path, part);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new ShellOutputError();
      identities.push(identity(stat));
    }
    return { path, identity: identities.join("/"), logical: join(this.logicalBase, "background", "shell", hash) };
  }
  private open(root: string, name: string) {
    const directory = this.directory(root);
    const path = join(directory.path, name);
    const before = lstatSync(path);
    if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1) throw new ShellOutputError();
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || identity(stat) !== identity(before)
        || this.directory(root).identity !== directory.identity) throw new ShellOutputError();
      return { fd, stat, directory };
    } catch (error) { closeSync(fd); throw error; }
  }
  private readJson(root: string, name: string) {
    const { fd, stat, directory } = this.open(root, name);
    try {
      if (stat.size > 1_048_576) throw new ShellOutputError();
      const bytes = Buffer.alloc(stat.size);
      let count = 0;
      while (count < bytes.length) {
        const read = readSync(fd, bytes, count, bytes.length - count, count);
        if (!read) throw new ShellOutputError();
        count += read;
      }
      const value: unknown = JSON.parse(bytes.toString("utf8"));
      return { stat, directory, value };
    } finally { closeSync(fd); }
  }
  private inspect(root: string, id: string) {
    if (!isShellTaskId(id)) throw new ShellOutputError();
    try {
      const { stat, directory, value } = this.readJson(root, `${id}.json`);
      if (!object(value) || value.version !== 1 || value.id !== id || value.rootSessionID !== root
        || !object(value.owner) || value.owner.rootSessionID !== root
        || value.file !== join(directory.logical, `${id}.out`)
        || typeof value.sessionID !== "string" || !value.sessionID || typeof value.command !== "string"
        || typeof value.started !== "number" || !Number.isFinite(value.started)
        || (value.pid !== undefined && (!Number.isSafeInteger(value.pid) || (value.pid as number) <= 0))) throw new ShellOutputError();
      const result = value.result;
      if (result !== undefined && (!object(result) || typeof result.status !== "string" || !["completed", "cancelled", "error"].includes(result.status)
        || (result.exitCode !== null && !Number.isSafeInteger(result.exitCode))
        || (result.signal !== undefined && (typeof result.signal !== "string" || result.signal.length > 128))
        || (result.timeout !== undefined && typeof result.timeout !== "boolean"))) throw new ShellOutputError();
      const final = result as undefined | { status: OutputMetadata["status"]; exitCode: number | null; signal?: string; timeout?: boolean };
      const output: OwnedShellOutput = { directory: directory.path, directoryIdentity: directory.identity, file: join(directory.path, `${id}.out`), metadata: {
        id, sessionID: value.sessionID, command: value.command, startedAt: value.started,
        status: final?.status ?? "running", exitCode: final?.exitCode ?? null,
        ...(value.pid === undefined ? {} : { pid: value.pid as number }),
        ...(final?.signal === undefined ? {} : { signal: final.signal }),
        ...(final?.timeout === undefined ? {} : { timeout: final.timeout }),
      } };
      return { output, value, stat, directory };
    } catch { throw new ShellOutputError(); }
  }
  record(root: string, id: string): OwnedShellOutput {
    return this.inspect(root, id).output;
  }

  private removeCapture(root: string, id: string, deleted: ReadonlySet<string>): void {
    const { output, value, stat, directory } = this.inspect(root, id);
    if (!deleted.has(output.metadata.sessionID) || output.metadata.status === "running"
      || value.pending !== false || value.handoff !== undefined) return;
    const files = new Map<string, Stats>();
    const capture = lstatSync(output.file, { throwIfNoEntry: false });
    if (capture) {
      if (!capture.isFile() || capture.nlink !== 1) return;
      files.set(output.file, capture);
    }
    if (value.worker !== undefined) {
      if (!object(value.worker) || value.worker.resultPath !== join(directory.logical, `${id}.result`)
        || typeof value.worker.token !== "string" || !/^[a-f0-9]{64}$/.test(value.worker.token)) return;
      const receipt = join(directory.path, `${id}.result`);
      if (lstatSync(receipt, { throwIfNoEntry: false })) {
        const check = this.readJson(root, `${id}.result`);
        if (!object(check.value) || check.value.version !== 1 || check.value.token !== value.worker.token) return;
        files.set(receipt, check.stat);
      }
    }
    const metadata = join(directory.path, `${id}.json`);
    files.set(metadata, stat);
    for (const [file, snapshot] of files) {
      if (this.directory(root).identity !== directory.identity || !unchanged(lstatSync(metadata), stat)
        || !unchanged(lstatSync(file), snapshot)) return;
      unlinkSync(file);
    }
  }

  /** Best-effort cleanup only after the verified history deletion commits.
   * Never remove a whole bucket: it may also contain pending or shared work. */
  removeDeleted(sessionIds: readonly string[]): void {
    const deleted = new Set(sessionIds);
    for (const root of deleted) {
      try {
        const dir = opendirSync(this.directory(root).path);
        try {
          let entry;
          while ((entry = dir.readSync())) {
            if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
            const id = entry.name.slice(0, -5);
            if (!isShellTaskId(id)) continue;
            try { this.removeCapture(root, id, deleted); }
            catch { /* Retain unverified or concurrently replaced records. */ }
          }
        } finally { dir.closeSync(); }
      } catch { /* Most histories have no shell directory. */ }
    }
  }
  read(root: string, id: string, options: { cursor?: number; limit?: number } = {}): ShellOutputDto {
    if ((options.cursor !== undefined && (!Number.isSafeInteger(options.cursor) || options.cursor < 0))
      || (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit <= 0))) throw new ShellOutputError(400, "SHELL_OUTPUT_INVALID");
    const owned = this.record(root, id);
    const limit = Math.min(options.limit ?? MAX_SHELL_OUTPUT_BYTES, MAX_SHELL_OUTPUT_BYTES);
    try {
      const { fd, directory } = this.open(root, `${id}.out`);
      try {
        if (directory.identity !== owned.directoryIdentity) throw new ShellOutputError();
        // Re-read once if a concurrent truncate shortened the initial snapshot.
        for (let attempt = 0; attempt < 2; attempt++) {
          const size = fstatSync(fd).size;
          const reset = options.cursor !== undefined && options.cursor > size;
          const start = options.cursor === undefined || reset ? Math.max(0, size - limit) : options.cursor;
          const offset = Math.max(0, start - 3);
          const buffer = Buffer.alloc(Math.max(0, Math.min(size, start + limit + 3) - offset));
          let count = 0;
          while (count < buffer.length) {
            const read = readSync(fd, buffer, count, buffer.length - count, offset + count);
            if (!read) break;
            count += read;
          }
          if (fstatSync(fd).size < size) { if (!attempt) continue; throw new ShellOutputError(); }
          const bytes = buffer.subarray(0, count);
          const running = owned.metadata.status === "running";
          const from = start - offset;
          const first = crossingCharacter(bytes, from, running)?.end ?? from;
          const cut = Math.min(bytes.length, from + limit);
          const last = crossingCharacter(bytes, cut, running);
          let end = last?.start === first && last.end !== undefined ? last.end : last?.start ?? cut;
          let output = bytes.toString("utf8", first, Math.max(first, end));
          // Invalid bytes expand to replacement characters. Bound the encoded
          // response too, retaining the exact consumed source-byte cursor.
          while (Buffer.byteLength(output) > MAX_SHELL_OUTPUT_BYTES) {
            end -= Math.ceil((Buffer.byteLength(output) - MAX_SHELL_OUTPUT_BYTES) / 3);
            end = crossingCharacter(bytes, end, running)?.start ?? end;
            output = bytes.toString("utf8", first, Math.max(first, end));
          }
          return { ...owned.metadata, output, cursor: offset + Math.max(first, end), size,
            truncated: (options.cursor === undefined || reset) && start > 0, reset };
        }
        throw new ShellOutputError();
      } finally { closeSync(fd); }
    } catch { throw new ShellOutputError(); }
  }
}

// UTF-8 boundary behavior follows the reviewed reference shell.ts:819-843,1220-1231
// (ee5fe34e, MIT). A valid incomplete live EOF is held until append or settlement.
function crossingCharacter(bytes: Buffer, cut: number, running: boolean): { start: number; end?: number } | undefined {
  for (let start = cut - 1; start >= Math.max(0, cut - 3); start--) {
    const lead = bytes[start]!;
    if ((lead & 0xc0) === 0x80) continue;
    if (lead < 0xc2 || lead > 0xf4) return;
    const end = start + (lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4);
    if (end <= cut) return;
    const character = bytes.subarray(start, end);
    if (end <= bytes.length) return isUtf8(character) ? { start, end } : undefined;
    if (running && new TextDecoder().decode(character, { stream: true }) === "") return { start };
    return;
  }
}
