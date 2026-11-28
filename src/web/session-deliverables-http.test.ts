import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { UnknownSessionError } from "./active-sessions";
import { createRouteHandler, type RouteHandler, type RouteServices } from "./routes";
import { captureDeliveryText } from "./session-delivery-text";

describe("research deliveries from the selected session branch", () => {
  let root: string, temp: string, handler: RouteHandler;
  const branches = new Map<string, unknown[]>();
  const reply = (text: string, role = "assistant", stopReason = "stop") => ({
    type: "message",
    message: { role, stopReason, content: [{ type: "text", text }] },
  });
  const get = (id: string) => handler(new Request(`http://localhost/api/sessions/${id}/deliverables`));
  beforeEach(async () => {
    temp = await realpath(await mkdtemp(join(tmpdir(), "er-deliverables-")));
    root = join(temp, "workspace");
    await mkdir(join(root, "tables"), { recursive: true });
    for (const path of ["plan.md", "tables/a b.csv", "input.pdf", "tables/missing.md"])
      await writeFile(join(root, path), "test");
    await writeFile(join(temp, "outside.md"), "outside");
    branches.clear();
    handler = createRouteHandler({
      registry: {
        deliverySource(id: string, signal: AbortSignal) {
          const branch = branches.get(id);
          if (!branch) throw new UnknownSessionError();
          return {
            cwd: root,
            ...captureDeliveryText(
              {
                getLeafId: () => (branch.length ? String(branch.length - 1) : null),
                getEntry: (i) => ({
                  ...(branch[Number(i)] as object),
                  parentId: Number(i) ? String(Number(i) - 1) : null,
                }),
              },
              signal,
            ),
          };
        },
      },
    } as unknown as RouteServices);
  });

  afterEach(async () => {
    await handler.close?.();
    await rm(temp, { recursive: true, force: true });
  });

  it("restores older explicit outputs, not inputs, examples, failed replies or another session sharing the cwd", async () => {
    const fake = "## Deliverables\n- [Input](input.pdf)";
    branches.set("other", [reply(fake)]);
    branches.set("one", [
      reply(
        "## 本次成果\n- [指标表](tables/a%20b.csv)\n\nInputs used:\n\n- [Input](input.pdf)\n\n## 参考资料\n- [Input](input.pdf)",
      ),
      ...Array.from({ length: 150 }, () => reply("Looking at [the source](input.pdf).")),
      reply(fake, "user"),
      reply(fake, "toolResult"),
      reply(fake, "assistant", "aborted"),
      reply(
        "```md\n" +
          fake +
          "\n```\n\n## Deliverables\n- [New caption](tables/a%20b.csv)\n- [Missing](missing.md)\n- [Outside](../outside.md)\n- [Remote](https://example.org/input.pdf)",
      ),
      reply(
        "## 已验收阶段\n- 数据检查： [计划](plan.md) · [证据](input.pdf)\n- 基线： [计划](plan.md) · [证据](tables/a%20b.csv)\n- 虚构阶段： [计划](plan.md) · [证据](not-here.csv)",
      ),
    ]);
    const result = await get("one");
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({
      files: [{ title: "New caption", path: join(root, "tables", "a b.csv") }],
      stage: {
        title: "基线",
        plan: { path: join(root, "plan.md") },
        evidence: { path: join(root, "tables", "a b.csv") },
      },
      partial: false,
    });
    expect((await (await get("other")).json()).files).toEqual([{ title: "Input", path: join(root, "input.pdf") }]);
    branches.set("one", [reply("Different active branch: [input](input.pdf)")]);
    expect((await (await get("one")).json()).files).toEqual([]);
    expect((await get("unknown")).status).toBe(404);
  });
  it("requires an explicit delivery link and named plan/evidence roles", async () => {
    branches.set("one", [
      reply(
        "## Deliverables\n- `input.pdf` is an input only.\n- [Input](input.pdf) is not delivered.\n\n## Accepted stages\n- Example: [Data A](plan.md) · [Data B](input.pdf)",
      ),
    ]);
    expect(await (await get("one")).json()).toEqual({ files: [], partial: false });
  });
  it.skipIf(process.platform === "win32")(
    "does not follow a delivered link outside the workspace or substitute a suffix",
    async () => {
      await symlink(join(temp, "outside.md"), join(root, "alias.md"));
      await symlink(temp, join(root, "elsewhere"));
      branches.set("one", [
        reply(
          "## Deliverables\n- [Alias](alias.md)\n- [Linked](elsewhere/outside.md)\n- [Only present deeper](missing.md)",
        ),
      ]);
      const response = await get("one");
      expect(response.status).toBe(200);
      expect((await response.json()).files).toEqual([]);
    },
  );
});
