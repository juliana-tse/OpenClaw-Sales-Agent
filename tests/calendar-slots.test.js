import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { jsonResponse, nextWeekdayIsoDate, makeTestConfig, setupHarness } from "./helpers/harness.js";

const emptyCalendar = (url) => {
  if (url.includes("/calendar/v3/calendars/primary/events")) return jsonResponse({ items: [] });
  throw new Error(`Unexpected fetch: ${url}`);
};

describe("brightway_calendar_slots", { concurrency: false }, () => {
  test("offers nothing sooner than two hours from now (Monday 09:00 HKT, so 11:00 at the earliest)", async (t) => {
    const h = await setupHarness(t, makeTestConfig(), emptyCalendar);
    const res = await h.callTool(h.ctx.cron, "brightway_calendar_slots", { days: 1, count: 3 });
    assert.deepEqual(
      res.slots.map((s) => s.start),
      ["2026-11-30T11:00:00+08:00", "2026-11-30T14:00:00+08:00", "2026-12-01T10:00:00+08:00"]
    );
  });

  test("prefer_window=afternoon proposes only slots from 13:00 onwards", async (t) => {
    const h = await setupHarness(t, makeTestConfig(), emptyCalendar);
    const res = await h.callTool(h.ctx.cron, "brightway_calendar_slots", { days: 1, count: 3, prefer_window: "afternoon" });
    assert.deepEqual(
      res.slots.map((s) => s.start),
      ["2026-11-30T14:00:00+08:00", "2026-11-30T16:00:00+08:00", "2026-12-01T14:00:00+08:00"]
    );
  });

  test("prefer_days puts a slot on the preferred weekday even when earlier days are free", async (t) => {
    const h = await setupHarness(t, makeTestConfig(), emptyCalendar);
    const res = await h.callTool(h.ctx.cron, "brightway_calendar_slots", { days: 7, count: 2, prefer_days: "thu" });
    assert.deepEqual(
      res.slots.map((s) => s.start),
      ["2026-11-30T11:00:00+08:00", "2026-12-03T10:00:00+08:00"]
    );
  });

  test("avoids all-day & busy events, ignores transparent events, and stays within HKT business hours", async (t) => {
    const monDate = nextWeekdayIsoDate(1);
    const tueDate = new Date(Date.parse(`${monDate}T00:00:00Z`) + 86400_000).toISOString().slice(0, 10);
    const wedDate = new Date(Date.parse(`${monDate}T00:00:00Z`) + 2 * 86400_000).toISOString().slice(0, 10);

    const h = await setupHarness(t, makeTestConfig(), (url) => {
      if (url.includes("/calendar/v3/calendars/primary/events")) {
        return jsonResponse({
          items: [
            { id: "ev1", status: "confirmed", start: { date: monDate }, end: { date: tueDate } },
            {
              id: "ev2",
              status: "confirmed",
              start: { dateTime: `${tueDate}T09:00:00+08:00` },
              end: { dateTime: `${tueDate}T12:00:00+08:00` },
            },
            {
              id: "ev3",
              status: "confirmed",
              transparency: "transparent",
              start: { dateTime: `${wedDate}T10:00:00+08:00` },
              end: { dateTime: `${wedDate}T11:00:00+08:00` },
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const res = await h.callTool(h.ctx.cron, "brightway_calendar_slots", {
      days: 14,
      count: 3,
      prefer_window: "morning",
    });

    assert.equal(res.ok, true);
    assert.equal(res.slots.length, 3);
    for (const slot of res.slots) {
      assert.match(slot.start, /\+08:00$/);
      assert.equal(Date.parse(slot.end) - Date.parse(slot.start), 30 * 60_000);
      assert.notEqual(slot.start.slice(0, 10), monDate);
      if (slot.start.slice(0, 10) === tueDate) {
        assert.ok(Number(slot.start.slice(11, 13)) >= 12);
      }
    }
  });

  test("finds 15-minute gap like 09:45-10:15 under latest_time while preferring :00/:30 on open days", async (t) => {
    const monDate = nextWeekdayIsoDate(1);
    const h = await setupHarness(t, makeTestConfig(), (url) => {
      if (url.includes("/calendar/v3/calendars/primary/events")) {
        return jsonResponse({
          items: [
            {
              id: "ev-morning-45",
              status: "confirmed",
              start: { dateTime: `${monDate}T09:00:00+08:00` },
              end: { dateTime: `${monDate}T09:45:00+08:00` },
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    // Tight constraint: 09:00-09:45 blocked, must end by 10:20 -> only 09:45-10:15 fits on monDate
    const tight = await h.callTool(h.ctx.cron, "brightway_calendar_slots", {
      days: 10,
      count: 2,
      prefer_days: "mon",
      latest_time: "10:20",
    });
    assert.equal(tight.ok, true);
    const monSlot = tight.slots.find((s) => s.start.startsWith(monDate));
    assert.ok(monSlot, `Expected a slot on ${monDate}, got ${JSON.stringify(tight.slots)}`);
    assert.equal(monSlot.start, `${monDate}T09:45:00+08:00`);
    assert.equal(monSlot.end, `${monDate}T10:15:00+08:00`);

    // Open constraint: should prefer clean :00 slot (10:00-10:30) over 09:45-10:15
    const open = await h.callTool(h.ctx.cron, "brightway_calendar_slots", {
      days: 10,
      count: 2,
      prefer_days: "mon",
      prefer_window: "morning",
    });
    const openMonSlot = open.slots.find((s) => s.start.startsWith(monDate));
    assert.ok(openMonSlot);
    assert.equal(openMonSlot.start, `${monDate}T10:00:00+08:00`);
    assert.equal(openMonSlot.end, `${monDate}T10:30:00+08:00`);

    // Out-of-hours bounds stay clamped to 09:00-18:00 HKT
    const clamped = await h.callTool(h.ctx.cron, "brightway_calendar_slots", {
      days: 10,
      count: 2,
      earliest_time: "07:00",
      latest_time: "20:00",
    });
    assert.equal(clamped.ok, true);
    for (const slot of clamped.slots) {
      const hh = Number(slot.start.slice(11, 13));
      assert.ok(hh >= 9 && hh < 18);
    }
  });

  test("rejects malformed or out-of-range earliest_time/latest_time before calling Calendar", async (t) => {
    const h = await setupHarness(t, makeTestConfig());
    const cases = [
      [{ earliest_time: "9.30" }, /Invalid HKT time format \(expected HH:MM\): 9\.30/],
      [{ latest_time: "noon" }, /Invalid HKT time format/],
      [{ earliest_time: "24:00" }, /Out-of-range HKT time \(expected 00:00-23:59\): 24:00/],
      [{ latest_time: "10:60" }, /Out-of-range HKT time/],
    ];
    for (const [params, expected] of cases) {
      await assert.rejects(() => h.callTool(h.ctx.cron, "brightway_calendar_slots", params), expected);
    }
    assert.equal(h.calls.length, 0);
  });
});
