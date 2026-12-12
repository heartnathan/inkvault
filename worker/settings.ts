import { Hono } from "hono";
import type { AppEnv } from "./auth";
import { loadSettings, requireAuth } from "./auth";
import { now } from "./util";
import { validTimeZone } from "./todo-parse.ts";
import { rebuildAllReminders } from "./reminder-index";

const ALLOWED_KEYS = new Set([
  "locale",
  "theme",
  "accent",
  "seen_version",
  // To-dos & reminders
  "timezone", // IANA zone, e.g. "Asia/Taipei"
  "todo_digest_time", // "HH:mm" daily digest to the bound chat; "" = off
  "todo_browser_notify", // "1" = browser notifications while the app is open
  "todo_inbox_note_id", // note that receives quick-added to-dos
  // Housekeeping
  "auto_cleanup", // "1" = daily cleanup on the cron tick (trash purge, old versions, …); off by default
]);

/** Per-key validation; returns the value to store or null to skip it. */
function cleanValue(key: string, value: string): string | null {
  if (key === "timezone") return value && validTimeZone(value) === value ? value : null;
  if (key === "todo_digest_time") return value === "" || /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : null;
  if (key === "todo_browser_notify" || key === "auto_cleanup") return value === "1" || value === "0" ? value : null;
  return value;
}
const VALUE_MAX = 4096;

export const settingsRoutes = new Hono<AppEnv>();
settingsRoutes.use("*", requireAuth);

// GET /api/settings
settingsRoutes.get("/", async (c) => {
  return c.json({ settings: await loadSettings(c.env.DB, c.get("account").id) });
});

// PUT /api/settings — whitelist keys, upsert rows.
settingsRoutes.put("/", async (c) => {
  const accountId = c.get("account").id;
  const db = c.env.DB;

  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") return c.json({ error: "invalid_body" }, 400);

  const ts = now();
  const stmts: D1PreparedStatement[] = [];
  const before = await loadSettings(db, accountId);
  for (const [key, raw] of Object.entries(body)) {
    if (!ALLOWED_KEYS.has(key) || typeof raw !== "string" || raw.length > VALUE_MAX) continue;
    const value = cleanValue(key, raw);
    if (value === null) continue;
    stmts.push(
      db
        .prepare(
          `INSERT INTO settings (account_id, key, value, updated_at) VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT(account_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .bind(accountId, key, value, ts),
    );
  }
  if (stmts.length > 0) await db.batch(stmts);
  const after = await loadSettings(db, accountId);
  // Reminder times are stored as UTC instants: a new time zone means re-indexing them.
  if (after.timezone && after.timezone !== before.timezone) {
    c.executionCtx.waitUntil(rebuildAllReminders(db, accountId, after.timezone).catch((err) => console.error("[settings] reminder rebuild", err)));
  }
  return c.json({ settings: after });
});
