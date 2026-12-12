import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  parseTodos,
  mayContainTodos,
  zonedToUtc,
  localParts,
  groupOf,
  sortKey,
  locateTask,
  setTaskDone,
  replaceLine,
  buildTodoLine,
  appendLine,
  rebuildReminderRow,
  dueReminders,
  reminderRowSpent,
  parseQuickTodo,
  validTimeZone,
  fnv1a,
  LATE_GRACE_MS,
} from "../worker/todo-parse.ts";

const NOTE = [
  "# Plan",
  "- [ ] Pay bill 📅 2026-12-05",
  "* [x] Shipped ✅ 2026-12-01",
  "  - [ ] Sub task ⏰ 2026-12-04 09:30",
  "1. [ ] Ordered @due(2026-12-4 18:00) @remind(17:30)",
  "```",
  "- [ ] not a task (code)",
  "```",
  "- [ ]   ",
  "- [X] Upper X",
  "+ [ ] Meeting 📅 2026-12-06 ⏰ 09:00",
  "- [] not a task either",
].join("\n");

test("parseTodos: list markers, nesting, done, code blocks and empty items", () => {
  const todos = parseTodos(NOTE);
  assert.deepEqual(
    todos.map((t) => [t.line, t.text, t.done]),
    [
      [1, "Pay bill", false],
      [2, "Shipped", true],
      [3, "Sub task", false],
      [4, "Ordered", false],
      [9, "Upper X", true],
      [10, "Meeting", false],
    ],
  );
  assert.equal(todos[2].indent, 2);
  assert.equal(todos[1].doneDate, "2026-12-01");
  assert.ok(mayContainTodos(NOTE));
  assert.ok(!mayContainTodos("# nothing here"));
});

test("parseTodos: due / remind syntax (emoji + ASCII, reminder time on the due date)", () => {
  const byText = Object.fromEntries(parseTodos(NOTE).map((t) => [t.text, t]));
  assert.equal(byText["Pay bill"].due, "2026-12-05");
  assert.equal(byText["Pay bill"].remind, null);
  assert.equal(byText["Sub task"].due, null);
  assert.equal(byText["Sub task"].remind, "2026-12-04 09:30");
  assert.equal(byText["Ordered"].due, "2026-12-04 18:00"); // 2026-12-4 normalised
  assert.equal(byText["Ordered"].remind, "2026-12-04 17:30"); // bare time = on the due date
  assert.equal(byText["Meeting"].remind, "2026-12-06 09:00");
  // invalid calendar dates are ignored, not crashed on
  assert.equal(parseTodos("- [ ] x 📅 2026-02-30")[0].due, null);
  // a bare reminder time without any date has nothing to attach to
  assert.equal(parseTodos("- [ ] x ⏰ 08:00")[0].remind, null);
});

test("time zones: wall clock → UTC, incl. DST gaps and overlaps", () => {
  assert.equal(zonedToUtc("2026-12-05", "09:00", "Asia/Taipei"), Date.parse("2026-12-05T01:00:00.000Z"));
  assert.equal(zonedToUtc("2026-07-01", "09:00", "America/New_York"), Date.parse("2026-07-01T13:00:00.000Z"));
  assert.equal(zonedToUtc("2026-12-01", "09:00", "America/New_York"), Date.parse("2026-12-01T14:00:00.000Z"));
  // 02:30 does not exist on 2026-03-08 in New York: resolves to 03:30 EDT (07:30Z)
  assert.equal(zonedToUtc("2026-03-08", "02:30", "America/New_York"), Date.parse("2026-03-08T07:30:00.000Z"));
  // Etc/GMT+4 is UTC-4 (POSIX sign)
  assert.equal(zonedToUtc("2026-12-03", "21:42", "Etc/GMT+4"), Date.parse("2026-12-04T01:42:00.000Z"));
  const p = localParts(Date.parse("2026-12-04T01:42:00Z"), "Asia/Taipei");
  assert.deepEqual([p.date, p.time, p.weekday], ["2026-12-04", "09:42", 5]);
  assert.equal(validTimeZone("Not/AZone"), "UTC");
  assert.equal(validTimeZone("Asia/Taipei"), "Asia/Taipei");
});

test("grouping and sorting by due date", () => {
  const today = "2026-12-04";
  assert.equal(groupOf({ done: false, due: "2026-12-03", remind: null }, today), "overdue");
  assert.equal(groupOf({ done: false, due: "2026-12-04 18:00", remind: null }, today), "today");
  assert.equal(groupOf({ done: false, due: null, remind: "2026-12-04 09:00" }, today), "today");
  assert.equal(groupOf({ done: false, due: "2026-12-09", remind: null }, today), "upcoming");
  assert.equal(groupOf({ done: false, due: null, remind: null }, today), "nodate");
  assert.equal(groupOf({ done: true, due: "2026-12-01", remind: null }, today), "done");
  const keys = [
    { due: "2026-12-04", remind: null },
    { due: "2026-12-04", remind: "2026-12-04 08:00" },
    { due: "2026-12-04 07:00", remind: null },
  ].map(sortKey);
  assert.deepEqual([...keys].sort(), [keys[2], keys[1], keys[0]]);
});

test("ticking: locate by line + text, stamp ✅ date, conflict when edited or ambiguous", () => {
  const content = "a\n- [ ] Pay bill 📅 2026-12-05\nb";
  assert.equal(locateTask(content, 1, "- [ ] Pay bill 📅 2026-12-05"), 1);
  // a line was inserted above: same text found elsewhere
  assert.equal(locateTask("new\n" + content, 1, "- [ ] Pay bill 📅 2026-12-05"), 2);
  // edited text → conflict
  assert.equal(locateTask(content.replace("Pay", "Paid"), 1, "- [ ] Pay bill 📅 2026-12-05"), -1);
  // duplicated identical line → ambiguous
  assert.equal(locateTask("- [ ] x\n- [ ] x", 5, "- [ ] x"), -1);
  // not a task line at all
  assert.equal(locateTask("hello", 0, "hello"), -1);

  const done = setTaskDone("  - [ ] Pay bill 📅 2026-12-05", true, "2026-12-04");
  assert.equal(done, "  - [x] Pay bill 📅 2026-12-05 ✅ 2026-12-04");
  assert.equal(setTaskDone(done, false, "2026-12-04"), "  - [ ] Pay bill 📅 2026-12-05");
  assert.equal(setTaskDone("1. [ ] Win\r", true, "2026-12-04"), "1. [x] Win ✅ 2026-12-04\r");
  assert.equal(replaceLine("a\nb\nc", 1, "B"), "a\nB\nc");
});

test("building and appending task lines", () => {
  assert.equal(buildTodoLine("買牛奶", { due: "2026-12-05", remind: "2026-12-05 09:00" }), "- [ ] 買牛奶 📅 2026-12-05 ⏰ 09:00");
  assert.equal(buildTodoLine("x", { due: "2026-12-05", remind: "2026-12-04 20:00" }), "- [ ] x 📅 2026-12-05 ⏰ 2026-12-04 20:00");
  assert.equal(buildTodoLine("multi\nline"), "- [ ] multi line");
  assert.equal(appendLine("", "- [ ] a"), "- [ ] a\n");
  assert.equal(appendLine("# T", "- [ ] a"), "# T\n- [ ] a\n");
  assert.equal(appendLine("# T\n", "- [ ] a"), "# T\n- [ ] a\n");
  // round trip: what we write is what we parse
  const t = parseTodos(buildTodoLine("買牛奶", { due: "2026-12-05", remind: "2026-12-05 09:00" }))[0];
  assert.deepEqual([t.text, t.due, t.remind], ["買牛奶", "2026-12-05", "2026-12-05 09:00"]);
});

test("reminder index: selection, sent flags, late writes and spent rows", () => {
  const tz = "Asia/Taipei";
  const at = zonedToUtc("2026-12-05", "09:00", tz);
  const content = "- [ ] Meeting 📅 2026-12-05 ⏰ 09:00\n- [x] Done one ⏰ 2026-12-05 09:00\n- [ ] Old ⏰ 2026-11-01 09:00";
  const written = at - 3 * 3600_000; // written 3 hours before
  const row = rebuildReminderRow(null, "n1", content, tz, written)!;
  assert.equal(row.items.length, 1, "done and long-past reminders are not indexed");
  assert.equal(row.items[0].at, at);
  assert.equal(row.items[0].h, fnv1a(`n1|Meeting|${at}`));

  assert.deepEqual(dueReminders(row, at - 60_000), [], "not yet");
  assert.equal(dueReminders(row, at + 30_000).length, 1, "due");
  const sent = { ...row, sent: [row.items[0].h] };
  assert.deepEqual(dueReminders(sent, at + 30_000), [], "already sent");
  assert.ok(reminderRowSpent(sent, at + 30_000));
  assert.deepEqual(dueReminders(row, at + 25 * 3600_000), [], "more than a day late: dropped");

  // Re-indexing keeps `seen` and the sent flags of unchanged reminders.
  const again = rebuildReminderRow(sent, "n1", content + "\n", tz, at + 60_000)!;
  assert.equal(again.items[0].seen, written);
  assert.deepEqual(again.sent, sent.sent);
  // Changing the time makes a new reminder (sent flag dropped).
  const moved = rebuildReminderRow(sent, "n1", content.replace("⏰ 09:00", "⏰ 10:00"), tz, at + 60_000)!;
  assert.equal(moved.sent.length, 0);
  // Ticking it removes it from the index.
  assert.equal(rebuildReminderRow(row, "n1", content.replace("- [ ] Meeting", "- [x] Meeting"), tz, written), null);

  // A reminder whose time had already passed when it was written is not sent.
  const late = rebuildReminderRow(null, "n2", "- [ ] Late ⏰ 2026-12-05 09:00", tz, at + LATE_GRACE_MS + 60_000)!;
  assert.deepEqual(dueReminders(late, at + LATE_GRACE_MS + 120_000), []);
  // …but one written just a moment late (within the grace) still goes out.
  const justLate = rebuildReminderRow(null, "n3", "- [ ] Now ⏰ 2026-12-05 09:00", tz, at + 30_000)!;
  assert.equal(dueReminders(justLate, at + 60_000).length, 1);
});

test("quick add: natural dates and times in Chinese and English", () => {
  const tz = "Asia/Taipei";
  const now = Date.parse("2026-12-04T01:42:00Z"); // Fri 2026-12-04 09:42 in Taipei
  const q = (s: string) => {
    const r = parseQuickTodo(s, now, tz);
    return [r.text, r.due, r.remind];
  };
  assert.deepEqual(q("買牛奶 明天 9:00"), ["買牛奶", "2026-12-05", "2026-12-05 09:00"]);
  assert.deepEqual(q("繳電費 12/10"), ["繳電費", "2026-12-10", null]);
  assert.deepEqual(q("繳稅 1/5"), ["繳稅", "2027-01-05", null], "past month/day rolls to next year");
  assert.deepEqual(q("開會 下午3點半"), ["開會", "2026-12-04", "2026-12-04 15:30"]);
  assert.deepEqual(q("讀書 下週一 早上8點"), ["讀書", "2026-12-07", "2026-12-07 08:00"]);
  assert.deepEqual(q("交報告 週五"), ["交報告", "2026-12-04", null]);
  assert.deepEqual(q("call mum tomorrow 6pm"), ["call mum", "2026-12-05", "2026-12-05 18:00"]);
  assert.deepEqual(q("stretch +30m"), ["stretch", "2026-12-04", "2026-12-04 10:12"]);
  assert.deepEqual(q("喝水 2小時後"), ["喝水", "2026-12-04", "2026-12-04 11:42"]);
  assert.deepEqual(q("晨會 9:00"), ["晨會", "2026-12-05", "2026-12-05 09:00"], "bare time already passed → tomorrow");
  assert.deepEqual(q("聖誕 2026-12-25 10:00"), ["聖誕", "2026-12-25", "2026-12-25 10:00"]);
  assert.deepEqual(q("monitor the server"), ["monitor the server", null, null], "no false weekday match");
  assert.deepEqual(q("plain task"), ["plain task", null, null]);
});

test("wrangler declares exactly one cron trigger: the daily one (Free plan allows 5 per account)", () => {
  const wrangler = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  const src = readFileSync(new URL("../worker/backup-config.ts", import.meta.url), "utf8");
  const m = /export const CRON_DAILY = "([^"]+)"/.exec(src);
  assert.ok(m, "CRON_DAILY constant");
  const crons = /"crons"\s*:\s*\[([^\]]*)\]/.exec(wrangler);
  assert.ok(crons, "triggers.crons");
  const list = [...crons![1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
  assert.deepEqual(list, [m![1]]);
});
