/** The Inkvault Worker: Hono app + scheduled / queue handlers (index.ts adds the Durable Object exports). */
import { Hono } from "hono";
import type { AppEnv } from "./auth";
import { authRoutes } from "./auth";
import { notesRoutes } from "./notes";
import { foldersRoutes } from "./folders";
import { settingsRoutes } from "./settings";
import { driveRoutes } from "./drive/api";
import { handleDav } from "./drive/dav";
import { searchRoutes } from "./search";
import { apiKeysRoutes } from "./api-keys";
import { oauthRoutes, oauthAuthorizeRoutes, oauthTokenRoutes } from "./oauth";
import { mcpRoutes } from "./mcp";
import { sharesRoutes, publicShareRoutes } from "./shares";
import { publicFileShareRoutes } from "./drive/share";
import { exportRoutes } from "./export";
import { tagRoutes } from "./tag-routes";
import { backupRoutes, runScheduledBackups } from "./backups";
import { jobsAt } from "./backup-config";
import { isMcpOauthPath, mcpOauthEnabled } from "./features";
import { runCleanupIfEnabled } from "./cron";
import { generateEmbedding, storeEmbedding, embeddingModelId } from "./ai";
import { todoRoutes } from "./todos";
import { botHookRoutes, botRoutes } from "./bots";
import { runReminders } from "./reminders";

// strict: false so "/mcp/" (trailing slash, as some MCP clients send it) reaches the same handler as "/mcp".
const app = new Hono<AppEnv>({ strict: false });

// Baseline hardening for everything the Worker itself serves (/api, /s, /oauth, /mcp).
app.use("*", async (c, next) => {
  await next();
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "no-referrer");
  c.header("X-Frame-Options", "DENY");
  const path = c.req.path;
  if (path.startsWith("/api/drive/file/") || path.startsWith("/dav")) {
    // Drive files: private, revalidated with ETag (set by serveNode); never stored by shared caches.
    if (!c.res.headers.get("Cache-Control")) c.header("Cache-Control", "private, no-cache");
  } else if (path.startsWith("/api/") || path.startsWith("/oauth") || path.startsWith("/mcp")) {
    c.header("Cache-Control", "no-store"); // authenticated data must never sit in shared/browser caches
  }
  if (path.startsWith("/s/") || path.startsWith("/d/")) c.header("X-Robots-Tag", "noindex, nofollow");
});

// MCP / OAuth / API-key routes are off unless ENABLE_MCP_OAUTH=true (they only serve external tools).
app.use("*", async (c, next) => {
  const flag = (c.env as Env & { ENABLE_MCP_OAUTH?: string }).ENABLE_MCP_OAUTH;
  if (!mcpOauthEnabled(flag) && isMcpOauthPath(c.req.path)) {
    return c.json({ error: "not_found", path: c.req.path }, 404);
  }
  await next();
});

// WebDAV server for the drive (HTTP Basic with ADMIN_USERNAME / ADMIN_PASSWORD).
app.all("/dav", (c) => handleDav(c.req.raw, c.env));
app.all("/dav/*", (c) => handleDav(c.req.raw, c.env));

app.get("/api/health", (c) =>
  c.json({ ok: true, app: "inkvault", version: c.env.APP_VERSION ?? "dev", time: Date.now() }),
);

// Public, signature-verified chat webhooks (Telegram / Slack); off unless their secrets are set.
// Mounted before "/api" sub-apps whose `use("*", requireAuth)` would otherwise cover /api/hooks too.
app.route("/api/hooks", botHookRoutes);
app.route("/api/auth", authRoutes);
app.route("/api/notes", notesRoutes);
app.route("/api/folders", foldersRoutes);
app.route("/api/tags", tagRoutes);
app.route("/api/settings", settingsRoutes);
app.route("/api/drive", driveRoutes);
app.route("/api", searchRoutes);
app.route("/api/api-keys", apiKeysRoutes);
app.route("/api/oauth", oauthRoutes);
app.route("/oauth", oauthAuthorizeRoutes);
app.route("/oauth", oauthTokenRoutes);
app.route("/mcp", mcpRoutes);
app.route("/api/shares", sharesRoutes);
app.route("/api/export", exportRoutes);
app.route("/api/backups", backupRoutes);
app.route("/api/todos", todoRoutes);
app.route("/api/bots", botRoutes);

// Public share routes (no auth).
app.route("/s", publicShareRoutes);
app.route("/d", publicFileShareRoutes); // public links to single drive files

// Graph endpoint (requires auth).
app.get("/api/graph", async (c) => {
  const { resolveAccount, readSessionToken } = await import("./session");
  const account = await resolveAccount(c.env.DB, readSessionToken(c));
  if (!account) return c.json({ error: "unauthorized" }, 401);

  const { results: notes } = await c.env.DB.prepare(
    `SELECT id, title FROM notes WHERE account_id = ?1 AND deleted_at IS NULL LIMIT 500`,
  )
    .bind(account.id)
    .all();

  const { results: links } = await c.env.DB.prepare(
    `SELECT source_note_id, target_note_id, link_type
       FROM wiki_links
      WHERE source_note_id IN (SELECT id FROM notes WHERE account_id = ?1 AND deleted_at IS NULL)
        AND target_note_id IS NOT NULL
      LIMIT 2000`,
  )
    .bind(account.id)
    .all();

  return c.json({
    nodes: (notes ?? []).map((n: any) => ({ id: n.id, title: n.title })),
    edges: (links ?? []).map((l: any) => ({
      source: l.source_note_id,
      target: l.target_note_id,
      type: l.link_type,
    })),
  });
});

// SyncHub WebSocket endpoint. Requires an authenticated session; the account
// id is taken from the session (NOT the URL) so users can only subscribe to
// their own hub.
app.get("/sync/me", async (c) => {
  const { resolveAccount, readSessionToken } = await import("./session");
  const account = await resolveAccount(c.env.DB, readSessionToken(c));
  if (!account) return c.json({ error: "unauthorized" }, 401);

  const syncHub = c.env.SYNC_HUB;
  const id = syncHub.idFromName(account.id);
  const stub = syncHub.get(id);
  return stub.fetch(c.req.raw);
});

app.notFound((c) => c.json({ error: "not_found", path: new URL(c.req.url).pathname }, 404));
app.onError((err, c) => {
  console.error("inkvault_worker_error", JSON.stringify({ message: err.message, path: c.req.path }));
  return c.json({ error: "internal_error" }, 500);
});

export const handler = {
  fetch: (request, env, ctx) => app.fetch(request, env, ctx),
  scheduled: async (event, env, ctx) => {
    // One trigger (Free plan: 5 cron triggers per account), daily by default: reminders,
    // housekeeping and backups (each opt-in) all run on the same tick (see backup-config.ts jobsAt).
    const jobs = jobsAt(event.cron, event.scheduledTime);
    if (jobs.reminders) {
      const now = jobs.dailyTick ? event.scheduledTime : Date.now();
      ctx.waitUntil(
        runReminders(env, now, fetch, { dailyTick: jobs.dailyTick }).then(() => undefined, (err) => console.error("[reminders] run failed", err)),
      );
    }
    // Housekeeping and backups only run when the user turned them on (both off by default).
    if (jobs.cleanup) ctx.waitUntil(runCleanupIfEnabled(env).then(() => undefined, (err) => console.error("[cron] cleanup failed", err)));
    if (jobs.schedules.length) ctx.waitUntil(runScheduledBackups(env, jobs.schedules));
  },
  // Queue consumer for background embedding generation.
  queue: async (batch, env, _ctx) => {
    for (const msg of batch.messages) {
      const { noteId, content } = msg.body as { noteId: string; accountId: string; content: string };
      try {
        const embedding = await generateEmbedding(env, content);
        if (embedding) {
          await storeEmbedding(env.DB, noteId, embedding, embeddingModelId(env));
        }
        msg.ack();
      } catch (err) {
        console.error("[queue] Embedding job failed:", err);
        msg.retry();
      }
    }
  },
} satisfies ExportedHandler<Env>;

export { app };
