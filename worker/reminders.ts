/**
 * Reminder delivery, run by the Worker's single cron trigger: once a day by default (each tick
 * sends what fell due in the last 24 h), or every minute if the trigger is set to "* * * * *".
 *
 * Reads the per-note reminder index rows (settings "sys:rem:*"), re-checks each due task against
 * the note itself (still there, still open, note not trashed), sends it to the bound Telegram chat
 * and / or Slack, and records it as sent. Also sends the optional daily digest.
 */
import { dueReminders, fnv1a, localParts, parseTodos, reminderRowSpent, validTimeZone, zonedToUtc, type ReminderEntry } from "./todo-parse.ts";
import { botText, formatTodoLine, type BotLocale, type BotTodo } from "./bot-commands.ts";
import { botEnv, doneCallbackData, sendSlack, sendTelegram, type BotEnv, type FetchLike } from "./bot-transport.ts";
import { casSetting, putSetting, REM_PREFIX } from "./sys-settings";
import { parseReminderRow } from "./reminder-index";
import { listTodos } from "./todos";


/** Give up retrying a reminder whose every channel failed after this long. */
const GIVE_UP_MS = 30 * 60 * 1000;

export interface Channels {
  tg: { chat_id: string | number } | null;
  slack: { user_id?: string; channel_id?: string } | null;
}

export interface AccountCtx {
  accountId: string;
  tz: string;
  locale: BotLocale;
  digestTime: string | null;
  digestLast: string | null;
  channels: Channels;
}

function json<T>(raw: string | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** Is any outgoing channel usable for this account? */
export function hasChannel(env: BotEnv, ch: Channels): boolean {
  return (!!env.TELEGRAM_BOT_TOKEN && !!ch.tg) || (!!env.SLACK_BOT_TOKEN && !!ch.slack?.user_id) || !!env.SLACK_WEBHOOK_URL;
}

/** Send one message everywhere it can go; true when at least one channel accepted it. */
export async function deliver(
  env: BotEnv,
  ch: Channels,
  text: string,
  opts: { doneButton?: { data: string; label: string } } = {},
  f: FetchLike = fetch,
): Promise<boolean> {
  const tasks: Promise<boolean>[] = [];
  if (env.TELEGRAM_BOT_TOKEN && ch.tg) tasks.push(sendTelegram(env.TELEGRAM_BOT_TOKEN, ch.tg.chat_id, text, opts, f));
  if (env.SLACK_BOT_TOKEN && ch.slack?.user_id) tasks.push(sendSlack(env, ch.slack.user_id, text, f));
  else if (env.SLACK_WEBHOOK_URL) tasks.push(sendSlack({ SLACK_WEBHOOK_URL: env.SLACK_WEBHOOK_URL }, null, text, f));
  const results = await Promise.all(tasks);
  return results.some(Boolean);
}

/** Load every account's reminder-related settings in one query. */
export async function loadAccountContexts(db: D1Database): Promise<{ ctx: Map<string, AccountCtx>; remRows: Array<{ accountId: string; key: string; value: string }> }> {
  const { results } = await db
    .prepare(
      `SELECT account_id, key, value FROM settings
        WHERE key LIKE 'sys:%' OR key IN ('timezone', 'locale', 'todo_digest_time')`,
    )
    .all<{ account_id: string; key: string; value: string }>();
  const byAccount = new Map<string, Record<string, string>>();
  const remRows: Array<{ accountId: string; key: string; value: string }> = [];
  for (const r of results ?? []) {
    if (r.key.startsWith(REM_PREFIX)) remRows.push({ accountId: r.account_id, key: r.key, value: r.value });
    else {
      const m = byAccount.get(r.account_id) ?? {};
      m[r.key] = r.value;
      byAccount.set(r.account_id, m);
    }
  }
  for (const r of remRows) if (!byAccount.has(r.accountId)) byAccount.set(r.accountId, {});
  const ctx = new Map<string, AccountCtx>();
  for (const [accountId, m] of byAccount) {
    ctx.set(accountId, {
      accountId,
      tz: validTimeZone(m.timezone),
      locale: m.locale === "en" ? "en" : "zh-TW",
      digestTime: /^\d{2}:\d{2}$/.test(m.todo_digest_time ?? "") ? m.todo_digest_time : null,
      digestLast: m["sys:digest_last"] ?? null,
      channels: { tg: json(m["sys:tg_chat"]), slack: json(m["sys:slack_chat"]) },
    });
  }
  return { ctx, remRows };
}

export function reminderMessage(locale: BotLocale, entry: { text: string }, noteTitle: string, when: string): string {
  return locale === "en"
    ? `⏰ Reminder: ${entry.text}\n🕘 ${when} · 📄 ${noteTitle || "Untitled"}`
    : `⏰ 提醒:${entry.text}\n🕘 ${when} · 📄 ${noteTitle || "無標題"}`;
}

export async function runReminders(
  rawEnv: Env,
  nowMs = Date.now(),
  f: FetchLike = fetch,
  opts: { dailyTick?: boolean } = {},
): Promise<{ sent: number; digests: number }> {
  const env = botEnv(rawEnv);
  const db = rawEnv.DB;
  const { ctx, remRows } = await loadAccountContexts(db);
  let sent = 0;
  let digests = 0;

  for (const row of remRows) {
    const acct = ctx.get(row.accountId)!;
    const parsed = parseReminderRow(row.value);
    if (!parsed) {
      await casSetting(db, row.accountId, row.key, row.value, null);
      continue;
    }
    const due = dueReminders(parsed, nowMs);
    if (due.length === 0) {
      if (reminderRowSpent(parsed, nowMs)) await casSetting(db, row.accountId, row.key, row.value, null);
      continue;
    }
    const noteId = row.key.slice(REM_PREFIX.length);
    const note = await db
      .prepare(`SELECT title, content, deleted_at FROM notes WHERE id = ?1 AND account_id = ?2`)
      .bind(noteId, row.accountId)
      .first<{ title: string; content: string; deleted_at: number | null }>();
    if (!note || note.deleted_at !== null) {
      await casSetting(db, row.accountId, row.key, row.value, null);
      continue;
    }
    const open = parseTodos(note.content).filter((t) => !t.done && t.remind);
    const done: string[] = [];
    for (const entry of due) {
      const task = open.find((t) => fnv1a(`${noteId}|${t.text}|${zonedToUtc(t.remind!.slice(0, 10), t.remind!.slice(11), acct.tz)}`) === entry.h);
      if (!task) {
        done.push(entry.h); // edited / completed since indexing: nothing to send
        continue;
      }
      const when = localParts(entry.at, acct.tz);
      const text = reminderMessage(acct.locale, entry, note.title, `${when.date.slice(5).replace("-", "/")} ${when.time}`);
      const ok = hasChannel(env, acct.channels)
        ? await deliver(env, acct.channels, text, {
            doneButton: { data: doneCallbackData(noteId, task.line, fnv1a(task.raw)), label: acct.locale === "en" ? "✅ Done" : "✅ 完成" },
          }, f)
        : false;
      if (ok) sent++;
      if (ok || !hasChannel(env, acct.channels) || nowMs - entry.at > GIVE_UP_MS) done.push(entry.h);
    }
    if (done.length) await markSent(db, row.accountId, row.key, row.value, done);
  }

  // Daily digest, once per day: on the once-a-day tick it goes out with that tick; on the
  // every-minute trigger, at the user's chosen local time (within the first hour after it).
  for (const acct of ctx.values()) {
    if (!acct.digestTime || !hasChannel(env, acct.channels)) continue;
    const local = localParts(nowMs, acct.tz);
    if (acct.digestLast === local.date) continue;
    if (!opts.dailyTick) {
      if (local.time < acct.digestTime) continue;
      const [dh, dm] = acct.digestTime.split(":").map(Number);
      if (local.h * 60 + local.mi - (dh * 60 + dm) > 60) continue;
    }
    await putSetting(db, acct.accountId, "sys:digest_last", local.date); // first: never send twice
    const { todos } = await listTodos(db, acct.accountId, { tz: acct.tz, nowMs });
    const items: BotTodo[] = todos
      .filter((t) => t.group === "overdue" || t.group === "today")
      .map((t) => ({ noteId: t.note_id, noteTitle: t.note_title, line: t.line, raw: t.raw, text: t.text, due: t.due, remind: t.remind, group: t.group }));
    const head = acct.locale === "en" ? `☀️ To-dos for ${local.date}` : `☀️ ${local.date} 的待辦`;
    const body = items.length ? items.map((t, i) => formatTodoLine(t, i, acct.locale)).join("\n") : botText(acct.locale, "noneToday");
    if (await deliver(env, acct.channels, `${head}\n${body}`, {}, f)) digests++;
  }
  return { sent, digests };
}

/** Record sent reminders; on a race with a note save, merge into the fresh row. */
async function markSent(db: D1Database, accountId: string, key: string, prevRaw: string, hashes: string[]): Promise<void> {
  let raw: string | null = prevRaw;
  for (let attempt = 0; attempt < 3 && raw; attempt++) {
    const row = parseReminderRow(raw);
    if (!row) return;
    const sent = [...new Set([...row.sent, ...hashes.filter((h) => row.items.some((i: ReminderEntry) => i.h === h))])];
    const next = JSON.stringify({ items: row.items, sent });
    if (next === raw || (await casSetting(db, accountId, key, raw, next))) return;
    const fresh = await db.prepare(`SELECT value FROM settings WHERE account_id = ?1 AND key = ?2`).bind(accountId, key).first<{ value: string }>();
    raw = fresh?.value ?? null;
  }
}
