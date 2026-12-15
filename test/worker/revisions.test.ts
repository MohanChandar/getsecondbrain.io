import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { MAX_REVISIONS } from "../../src/worker/workspace/limits";
import { MIGRATIONS } from "../../src/worker/workspace/schema";
import type { Actor } from "../../src/worker/workspace/types";
import type { Workspace } from "../../src/worker/workspace/workspace";

const me: Actor = { kind: "user", id: "user-1" };
const workspace = () => env.WORKSPACE.getByName(`revisions-${crypto.randomUUID()}`);

describe("revision history", () => {
  it("keeps at most two earlier versions of a note", () => {
    expect(MAX_REVISIONS).toBe(2);
  });

  it("drops older revisions on every save, newest kept", async () => {
    const ws = workspace();
    const first = await ws.saveNote({ path: "A", body: "v1", actor: me });
    if (first.status !== "created") throw new Error("not created");
    for (let rev = 1; rev <= 4; rev++) await ws.saveNote({ path: "A", body: `v${rev + 1}`, expectedRev: rev, actor: me });

    expect(await ws.getNote({ id: first.note.id })).toMatchObject({ rev: 5, body: "v5" });
    expect((await ws.listRevisions(first.note.id)).map((r) => [r.rev, r.body])).toEqual([
      [4, "v4"],
      [3, "v3"],
    ]);
  });

  it("prunes history saved before the cap, once, and frees the space", async () => {
    const stub = workspace();
    const saved = await stub.saveNote({ path: "Big", body: "now", actor: me });
    if (saved.status !== "created") throw new Error("not created");
    await runInDurableObject(stub, async (instance: Workspace, state) => {
      const sql = state.storage.sql;
      const rowid = sql.exec<{ rowid: number }>("SELECT rowid FROM notes WHERE id = ?", saved.note.id).one().rowid;
      // An old workspace: 300 full copies of a large note, as appends used to leave behind.
      for (let rev = 1; rev <= 300; rev++) {
        sql.exec("INSERT INTO note_revisions (note, rev, body, actor, at) VALUES (?, ?, ?, ?, ?)", rowid, rev, "x".repeat(20_000), JSON.stringify(me), rev);
      }
      sql.exec("UPDATE notes SET rev = 301 WHERE rowid = ?", rowid);
      const before = sql.databaseSize;
      sql.exec("UPDATE meta SET value = ? WHERE key = 'schema_version'", String(MIGRATIONS.length - 1));

      (instance as unknown as { migrate(): void }).migrate();

      const revs = sql.exec<{ rev: number }>("SELECT rev FROM note_revisions WHERE note = ? ORDER BY rev DESC", rowid).toArray();
      expect(revs.map((r) => r.rev)).toEqual([300, 299]);
      expect(sql.databaseSize).toBeLessThan(before / 10);
    });
  });
});
