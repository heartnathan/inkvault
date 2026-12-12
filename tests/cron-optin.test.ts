import { test } from "node:test";
import assert from "node:assert/strict";
import { makeEnv, login, json } from "./helpers/app.ts";
import { runCleanupIfEnabled } from "../worker/cron.ts";

test("daily cleanup is off by default and runs only after the user turns it on", async () => {
  const env = makeEnv();
  const cookie = await login(env);
  const sql = (env.DB as any).sql;
  const n = await json(env, cookie, "POST", "/api/notes", { title: "舊的", content: "x" });
  const id = n.data.note?.id ?? n.data.id;
  sql.prepare("UPDATE notes SET deleted_at = 1, purge_at = 2 WHERE id = ?").run(id);

  assert.equal(await runCleanupIfEnabled(env as any), false, "off by default");
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM notes WHERE id = ?").get(id).n, 1, "nothing purged");

  const r = await json(env, cookie, "PUT", "/api/settings", { auto_cleanup: "1" });
  assert.equal(r.data.settings.auto_cleanup, "1");
  assert.equal(await runCleanupIfEnabled(env as any), true);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM notes WHERE id = ?").get(id).n, 0, "purged once on");

  await json(env, cookie, "PUT", "/api/settings", { auto_cleanup: "0" });
  assert.equal(await runCleanupIfEnabled(env as any), false);
  assert.equal((await json(env, cookie, "PUT", "/api/settings", { auto_cleanup: "yes" })).data.settings.auto_cleanup, "0", "only 1/0 accepted");
});
