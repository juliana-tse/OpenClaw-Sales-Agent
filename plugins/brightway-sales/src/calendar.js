import { googleFetch } from "./google.js";

// Hong Kong has no DST, so HKT is always UTC+08:00 and the arithmetic below hardcodes the offset.
const TZ = "Asia/Hong_Kong";

function hktDateMs(year, month, day, hour, minute) {
  return Date.UTC(year, month - 1, day, hour - 8, minute, 0, 0);
}

function hktParts(ms) {
  const d = new Date(ms + 8 * 3600_000);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    dow: d.getUTCDay(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
  };
}

function pad(n) {
  return String(n).padStart(2, "0");
}

function formatHktIso(ms) {
  const p = hktParts(ms);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:00+08:00`;
}

function formatHktHuman(startMs, endMs) {
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const s = hktParts(startMs);
  const e = hktParts(endMs);
  return `${days[s.dow]} ${s.day} ${months[s.month - 1]} ${s.year}, ${pad(s.hour)}:${pad(s.minute)}–${pad(e.hour)}:${pad(e.minute)} HKT`;
}

export function validateBusinessHourSlot(slot) {
  const startMs = Date.parse(slot?.start);
  const endMs = Date.parse(slot?.end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    throw new Error(`Invalid slot timestamps: ${JSON.stringify(slot)}`);
  }
  const durMin = Math.round((endMs - startMs) / 60_000);
  if (durMin !== 30) {
    throw new Error(`Proposed slot must be 30 minutes (got ${durMin} min).`);
  }
  const sp = hktParts(startMs);
  const ep = hktParts(endMs);
  if (sp.dow === 0 || sp.dow === 6) {
    throw new Error(`Proposed slot falls on weekend: ${slot.start}`);
  }
  const startMin = sp.hour * 60 + sp.minute;
  const endMin = ep.hour * 60 + ep.minute;
  if (startMin < 9 * 60 || endMin > 18 * 60 || sp.day !== ep.day) {
    throw new Error(`Proposed slot must be within 09:00-18:00 Asia/Hong_Kong: ${slot.start} - ${slot.end}`);
  }
  return { start: formatHktIso(startMs), end: formatHktIso(endMs), label: formatHktHuman(startMs, endMs) };
}

export function validateFutureBusinessHourSlot(slot) {
  const validated = validateBusinessHourSlot(slot);
  if (Date.parse(validated.start) <= Date.now()) {
    throw new Error(`Proposed slot is in the past: ${validated.start}`);
  }
  return validated;
}

function parseHktClockMinutes(value, fallbackMin) {
  if (value === undefined || value === null || String(value).trim() === "") {
    return fallbackMin;
  }
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value).trim());
  if (!m) {
    throw new Error(`Invalid HKT time format (expected HH:MM): ${value}`);
  }
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    throw new Error(`Out-of-range HKT time (expected 00:00-23:59): ${value}`);
  }
  return hh * 60 + mm;
}

export async function fetchCalendarBusyIntervals(cfg, timeMinIso, timeMaxIso, { excludeEventId = null } = {}) {
  const params = new URLSearchParams({
    timeMin: timeMinIso,
    timeMax: timeMaxIso,
    singleEvents: "true",
    orderBy: "startTime",
    timeZone: TZ,
  });
  const data = await googleFetch(cfg, `https://www.googleapis.com/calendar/v3/calendars/primary/events?${params}`);
  return (data.items || [])
    .filter(
      (ev) =>
        ev.status !== "cancelled" &&
        ev.transparency !== "transparent" &&
        ev.eventType !== "workingLocation" &&
        (!excludeEventId || ev.id !== excludeEventId)
    )
    .map((ev) => {
      const s = ev.start?.dateTime || ev.start?.date;
      const e = ev.end?.dateTime || ev.end?.date;
      const parseTs = (val) => {
        if (/^\d{4}-\d{2}-\d{2}$/.test(val)) {
          const [y, m, d] = val.split("-").map(Number);
          return hktDateMs(y, m, d, 0, 0);
        }
        return Date.parse(val);
      };
      return { start: parseTs(s), end: parseTs(e) };
    })
    .filter((b) => Number.isFinite(b.start) && Number.isFinite(b.end));
}

export function slotOverlapsBusy(slot, busyIntervals) {
  const slotStart = Date.parse(slot.start);
  const slotEnd = Date.parse(slot.end);
  return busyIntervals.some((b) => slotStart < b.end && slotEnd > b.start);
}

export async function computeFreeSlots(
  cfg,
  { days = 10, count = 3, preferDays = [], preferWindow = "any", earliestTime = "", latestTime = "" } = {}
) {
  const lookahead = Math.min(Math.max(Number(days || 10), 1), 21);
  const desired = Math.min(Math.max(Number(count || 3), 2), 3);
  const windowStartMin = Math.max(9 * 60, parseHktClockMinutes(earliestTime, 9 * 60));
  const windowEndMin = Math.min(18 * 60, parseHktClockMinutes(latestTime, 18 * 60));
  const nowMs = Date.now();
  const minLeadMs = nowMs + 2 * 3600_000;
  const timeMin = new Date(nowMs).toISOString();
  const timeMax = new Date(nowMs + lookahead * 86400_000).toISOString();

  const busy = await fetchCalendarBusyIntervals(cfg, timeMin, timeMax);

  const dayMap = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
  const prefDows = (Array.isArray(preferDays) ? preferDays : String(preferDays || "").split(","))
    .map((x) => dayMap[String(x).trim().toLowerCase()])
    .filter((x) => x !== undefined);
  const prefWin = String(preferWindow || "any").toLowerCase();

  const candidates = [];
  const startDay = hktParts(nowMs);
  for (let offset = 0; offset <= lookahead; offset += 1) {
    const baseMs = hktDateMs(startDay.year, startDay.month, startDay.day + offset, 9, 0);
    const p = hktParts(baseMs);
    if (p.dow === 0 || p.dow === 6) continue;

    for (let m = 0; m <= 9 * 60 - 30; m += 15) {
      const slotStartMin = 9 * 60 + m;
      const slotEndMin = slotStartMin + 30;
      if (slotStartMin < windowStartMin || slotEndMin > windowEndMin) continue;
      const slotStart = baseMs + m * 60_000;
      const slotEnd = slotStart + 30 * 60_000;
      if (slotStart < minLeadMs) continue;
      if (busy.some((b) => slotStart < b.end && slotEnd > b.start)) continue;

      const sp = hktParts(slotStart);
      let score = 0;
      if (prefDows.length && prefDows.includes(sp.dow)) score += 10;
      if (prefWin === "morning" && sp.hour < 12) score += 5;
      if (prefWin === "afternoon" && sp.hour >= 13) score += 5;
      if (sp.minute === 0 && [10, 11, 14, 15, 16].includes(sp.hour)) score += 3;
      else if (sp.minute === 0) score += 2;
      else if (sp.minute === 30) score += 1;

      candidates.push({
        start: formatHktIso(slotStart),
        end: formatHktIso(slotEnd),
        label: formatHktHuman(slotStart, slotEnd),
        dayKey: `${sp.year}-${sp.month}-${sp.day}`,
        score,
        startMs: slotStart,
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.startMs - b.startMs);
  const picked = [];
  const usedDays = new Set();
  for (const c of candidates) {
    if (picked.length >= desired) break;
    if (!usedDays.has(c.dayKey)) {
      picked.push(c);
      usedDays.add(c.dayKey);
    }
  }
  for (const c of candidates) {
    if (picked.length >= desired) break;
    if (!picked.some((p) => Math.abs(p.startMs - c.startMs) < 90 * 60_000)) {
      picked.push(c);
    }
  }
  picked.sort((a, b) => a.startMs - b.startMs);

  return {
    timeZone: TZ,
    businessHours: "Mon-Fri 09:00-18:00 Asia/Hong_Kong",
    busyEventCount: busy.length,
    slots: picked.map(({ start, end, label }) => ({ start, end, label })),
  };
}

export async function createCalendarEvent(cfg, { eventId, summary, description, start, end, attendeeEmail }) {
  try {
    return await googleFetch(
      cfg,
      "https://www.googleapis.com/calendar/v3/calendars/primary/events?sendUpdates=all",
      {
        method: "POST",
        body: {
          id: eventId,
          summary,
          description,
          start: { dateTime: start, timeZone: TZ },
          end: { dateTime: end, timeZone: TZ },
          attendees: attendeeEmail ? [{ email: attendeeEmail }] : [],
        },
      }
    );
  } catch (err) {
    if (err.status !== 409) throw err;
    const existing = await googleFetch(
      cfg,
      `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(eventId)}`
    );
    if (existing?.status === "cancelled") {
      throw new Error(`Calendar event ${eventId} was already created and then cancelled; not re-booking.`);
    }
    return existing;
  }
}

export function calendarFailureIsPermanent(err) {
  if (/cancelled; not re-booking/.test(err?.message || "")) return true;
  return err?.status >= 400 && err.status < 500 && ![408, 429].includes(err.status);
}
