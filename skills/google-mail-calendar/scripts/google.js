#!/usr/bin/env node
/**
 * Scoped, zero-dependency Google OAuth + read-only Gmail & Calendar helper.
 *
 * Scopes requested (least privilege — no Drive/Docs/Sheets/Slides, no Gmail delete/modify):
 *   - https://www.googleapis.com/auth/gmail.readonly
 *   - https://www.googleapis.com/auth/gmail.send
 *   - https://www.googleapis.com/auth/calendar.events
 *
 * NOTE: Outbound actions (sending email, creating calendar events) are intentionally
 * NOT exposed as raw CLI actions here; they are gated behind the approval workflow.
 *
 * Commands:
 *   node google.js auth start [--hint agent-test@kazootechnology.com]
 *   node google.js auth complete --code <CODE_OR_URL> [--expect agent-test@kazootechnology.com]
 *   node google.js auth status
 *   node google.js gmail list [--query Q] [--max N]
 *   node google.js gmail get --id MESSAGE_ID
 *   node google.js calendar list [--days 14] [--from ISO] [--to ISO]
 *   node google.js calendar slots [--days 7] [--count 3] [--prefer-days tue,thu] [--prefer-window morning|afternoon|any]
 */

import { readFile, writeFile, chmod } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";

export const SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/calendar.events",
];

const DEFAULT_CREDS_PATH = process.env.GOOGLE_OAUTH_CREDENTIALS || "~/.openclaw/secrets/gmail-credentials.json";
const DEFAULT_TOKEN_PATH = process.env.GOOGLE_OAUTH_TOKEN || "~/.openclaw/secrets/gmail-token.json";
const DEFAULT_MAILBOX = process.env.BRIGHTWAY_MAILBOX || "agent-test@kazootechnology.com";
const TZ = "Asia/Hong_Kong";

function expandHome(p) {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return resolve(homedir(), p.slice(2));
  return p;
}

function parseArgs(argv) {
  const [group, action, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = rest[i + 1];
    if (!next || next.startsWith("--")) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return { group, action, flags };
}

async function readCredentials() {
  const raw = JSON.parse(await readFile(expandHome(DEFAULT_CREDS_PATH), "utf8"));
  const creds = raw.installed || raw.web;
  if (!creds?.client_id || !creds?.client_secret || !creds?.redirect_uris?.length) {
    throw new Error("Invalid Google OAuth credentials JSON");
  }
  return creds;
}

async function readToken() {
  const path = expandHome(DEFAULT_TOKEN_PATH);
  return JSON.parse(await readFile(path, "utf8"));
}

async function saveToken(tok) {
  const path = expandHome(DEFAULT_TOKEN_PATH);
  await writeFile(path, JSON.stringify(tok, null, 2), { mode: 0o600 });
  await chmod(path, 0o600);
}

async function revokeToken(tokenValue) {
  if (!tokenValue) return;
  await fetch("https://oauth2.googleapis.com/revoke", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: tokenValue }),
  }).catch(() => {});
}

export async function getAccessToken() {
  const creds = await readCredentials();
  const tok = await readToken();
  const now = Date.now();
  if (tok.access_token && tok.expiry_date && tok.expiry_date > now + 60_000) {
    return { accessToken: tok.access_token, tok };
  }
  if (!tok.refresh_token) {
    throw new Error("No refresh_token in Google OAuth token file; re-run auth flow.");
  }
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: creds.client_id,
      client_secret: creds.client_secret,
      refresh_token: tok.refresh_token,
      grant_type: "refresh_token",
    }),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(`Google token refresh failed (${res.status}): ${data.error_description || data.error}`);
  }
  const updated = {
    ...tok,
    access_token: data.access_token,
    expiry_date: Date.now() + (Number(data.expires_in || 3600) * 1000),
    scope: data.scope || tok.scope,
    token_type: data.token_type || tok.token_type,
  };
  await saveToken(updated);
  return { accessToken: updated.access_token, tok: updated };
}

async function gfetch(url, { method = "GET", body, accessToken } = {}) {
  const token = accessToken || (await getAccessToken()).accessToken;
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
  }
  if (!res.ok) {
    const msg = data?.error?.message || data?.error || res.statusText;
    throw new Error(`Google API ${res.status}: ${msg}`);
  }
  return data;
}

function extractCode(input) {
  const trimmed = String(input || "").trim();
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    const u = new URL(trimmed);
    const code = u.searchParams.get("code");
    if (!code) throw new Error("Redirect URL does not contain a code= parameter");
    return code;
  }
  return trimmed;
}

async function authStart(flags) {
  const creds = await readCredentials();
  const hint = flags.hint || DEFAULT_MAILBOX;
  const params = new URLSearchParams({
    client_id: creds.client_id,
    redirect_uri: creds.redirect_uris[0],
    response_type: "code",
    access_type: "offline",
    prompt: "select_account consent",
    scope: SCOPES.join(" "),
    login_hint: hint,
  });
  return {
    authUrl: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
    expectedAccount: hint,
    scopes: SCOPES,
    instructions:
      "Open in an incognito window signed in ONLY as " +
      hint +
      ", approve, then copy the final http://localhost/?code=... URL (or the code value) and pass it to `auth complete --code ...` within ~10 minutes.",
  };
}

async function authComplete(flags) {
  if (!flags.code) throw new Error("--code is required (raw code or full http://localhost/?code=... URL)");
  const expected = String(flags.expect || DEFAULT_MAILBOX).toLowerCase();
  const code = extractCode(flags.code);
  const creds = await readCredentials();

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: creds.client_id,
      client_secret: creds.client_secret,
      redirect_uri: creds.redirect_uris[0],
      grant_type: "authorization_code",
    }),
  });
  const tokens = await res.json();
  if (!res.ok) {
    throw new Error(`OAuth code exchange failed (${res.status}): ${tokens.error_description || tokens.error}`);
  }
  if (!tokens.refresh_token) {
    await revokeToken(tokens.access_token);
    throw new Error("No refresh_token returned. Revoke prior consent and retry with prompt=consent.");
  }

  // Verify the authenticated mailbox BEFORE saving!
  const profile = await gfetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
    accessToken: tokens.access_token,
  });
  const actual = String(profile.emailAddress || "").toLowerCase();
  if (expected && actual !== expected) {
    await revokeToken(tokens.refresh_token);
    throw new Error(
      `WRONG ACCOUNT GUARD: Authenticated as "${actual}" instead of expected "${expected}". Token was automatically revoked and NOT saved.`
    );
  }

  const saved = {
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token,
    scope: tokens.scope,
    token_type: tokens.token_type,
    expiry_date: Date.now() + (Number(tokens.expires_in || 3600) * 1000),
  };
  await saveToken(saved);
  return {
    ok: true,
    emailAddress: profile.emailAddress,
    messagesTotal: profile.messagesTotal,
    scopes: String(tokens.scope || "").split(" ").filter(Boolean),
    tokenPath: DEFAULT_TOKEN_PATH,
  };
}

async function authStatus() {
  const { accessToken, tok } = await getAccessToken();
  const profile = await gfetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", { accessToken });
  return {
    ok: true,
    emailAddress: profile.emailAddress,
    messagesTotal: profile.messagesTotal,
    scopes: String(tok.scope || "").split(" ").filter(Boolean),
  };
}

function decodeBase64Url(str) {
  if (!str) return "";
  const norm = str.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(norm, "base64").toString("utf8");
}

function extractBody(payload) {
  if (!payload) return "";
  if (payload.mimeType === "text/plain" && payload.body?.data) {
    return decodeBase64Url(payload.body.data);
  }
  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      if (part.mimeType === "text/plain" && part.body?.data) {
        return decodeBase64Url(part.body.data);
      }
    }
    for (const part of payload.parts) {
      const nested = extractBody(part);
      if (nested) return nested;
    }
  }
  if (payload.body?.data) {
    return decodeBase64Url(payload.body.data).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  }
  return "";
}

function headersMap(headers = []) {
  const out = {};
  for (const h of headers) {
    out[String(h.name || "").toLowerCase()] = h.value;
  }
  return out;
}

async function gmailList(flags) {
  const params = new URLSearchParams({
    maxResults: String(Number(flags.max || 25)),
  });
  if (flags.query) params.set("q", String(flags.query));
  const list = await gfetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages?${params}`);
  const ids = (list.messages || []).map((m) => m.id);
  const items = await Promise.all(
    ids.map(async (id) => {
      const m = await gfetch(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date&metadataHeaders=Message-ID`
      );
      const h = headersMap(m.payload?.headers);
      return {
        id: m.id,
        threadId: m.threadId,
        labelIds: m.labelIds || [],
        date: h.date || null,
        from: h.from || null,
        to: h.to || null,
        subject: h.subject || null,
        snippet: m.snippet || "",
      };
    })
  );
  return { count: items.length, nextPageToken: list.nextPageToken || null, messages: items };
}

async function gmailGet(flags) {
  if (!flags.id) throw new Error("--id is required");
  const m = await gfetch(
    `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(flags.id)}?format=full`
  );
  const h = headersMap(m.payload?.headers);
  return {
    id: m.id,
    threadId: m.threadId,
    labelIds: m.labelIds || [],
    internalDate: m.internalDate,
    headers: {
      from: h.from || null,
      to: h.to || null,
      cc: h.cc || null,
      replyTo: h["reply-to"] || null,
      subject: h.subject || null,
      date: h.date || null,
      messageId: h["message-id"] || null,
    },
    snippet: m.snippet || "",
    untrusted_body: extractBody(m.payload),
  };
}

async function calendarList(flags) {
  const now = new Date();
  const timeMin = flags.from || now.toISOString();
  const days = Number(flags.days || 14);
  const timeMax = flags.to || new Date(now.getTime() + days * 86400_000).toISOString();
  const params = new URLSearchParams({
    timeMin,
    timeMax,
    singleEvents: "true",
    orderBy: "startTime",
    timeZone: TZ,
  });
  const data = await gfetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events?${params}`);
  const events = (data.items || []).map((ev) => ({
    id: ev.id,
    status: ev.status,
    eventType: ev.eventType || "default",
    transparency: ev.transparency || "opaque",
    blocksTime: ev.status !== "cancelled" && ev.transparency !== "transparent" && ev.eventType !== "workingLocation",
    summary: ev.summary || "(no title)",
    start: ev.start?.dateTime || ev.start?.date,
    end: ev.end?.dateTime || ev.end?.date,
  }));
  return { timeZone: TZ, timeMin, timeMax, count: events.length, events };
}

// Convert a wall-clock YYYY-MM-DD HH:MM in Asia/Hong_Kong (+08:00, no DST) to UTC ms
function hktDateMs(year, month, day, hour, minute) {
  return Date.UTC(year, month - 1, day, hour - 8, minute, 0, 0);
}

function hktParts(ms) {
  const d = new Date(ms + 8 * 3600_000);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    dow: d.getUTCDay(), // 0=Sun..6=Sat
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
  };
}

function formatHktIso(ms) {
  const p = hktParts(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:00+08:00`;
}

function formatHktHuman(startMs, endMs) {
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const s = hktParts(startMs);
  const e = hktParts(endMs);
  const pad = (n) => String(n).padStart(2, "0");
  return `${days[s.dow]} ${s.day} ${months[s.month - 1]} ${s.year}, ${pad(s.hour)}:${pad(s.minute)}–${pad(e.hour)}:${pad(e.minute)} HKT`;
}

async function calendarSlots(flags) {
  const lookaheadDays = Number(flags.days || 10);
  const count = Math.min(Math.max(Number(flags.count || 3), 2), 5);
  const preferWindow = String(flags["prefer-window"] || "any").toLowerCase();
  const dayNames = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
  const preferDays = flags["prefer-days"]
    ? String(flags["prefer-days"])
        .toLowerCase()
        .split(",")
        .map((x) => dayNames[x.trim()])
        .filter((x) => x !== undefined)
    : [];

  const nowMs = Date.now();
  const minLeadMs = nowMs + 2 * 3600_000; // at least 2 hours notice
  const cal = await calendarList({ days: lookaheadDays });

  const busy = cal.events
    .filter((ev) => ev.blocksTime && ev.start && ev.end)
    .map((ev) => {
      // Handle all-day busy events (YYYY-MM-DD) in HKT
      const parseTs = (s, isEnd) => {
        if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
          const [y, m, d] = s.split("-").map(Number);
          return hktDateMs(y, m, d, 0, 0);
        }
        return Date.parse(s);
      };
      return { start: parseTs(ev.start, false), end: parseTs(ev.end, true) };
    });

  const candidates = [];
  const startDay = hktParts(nowMs);
  for (let offset = 0; offset <= lookaheadDays; offset += 1) {
    const baseMs = hktDateMs(startDay.year, startDay.month, startDay.day + offset, 9, 0);
    const p = hktParts(baseMs);
    if (p.dow === 0 || p.dow === 6) continue; // skip weekends

    for (let minutes = 0; minutes <= 9 * 60 - 30; minutes += 30) {
      const slotStart = baseMs + minutes * 60_000;
      const slotEnd = slotStart + 30 * 60_000;
      if (slotStart < minLeadMs) continue;
      const overlaps = busy.some((b) => slotStart < b.end && slotEnd > b.start);
      if (overlaps) continue;

      const sp = hktParts(slotStart);
      let score = 0;
      if (preferDays.length && preferDays.includes(sp.dow)) score += 10;
      if (preferWindow === "morning" && sp.hour < 12) score += 5;
      if (preferWindow === "afternoon" && sp.hour >= 13) score += 5;
      // Prefer clean on-the-hour or half-hour business times (10:00, 11:00, 14:00, 15:00)
      if ([10, 11, 14, 15, 16].includes(sp.hour) && sp.minute === 0) score += 2;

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

  // Sort by preference score desc, then chronological; spread across different days when possible
  candidates.sort((a, b) => b.score - a.score || a.startMs - b.startMs);
  const picked = [];
  const usedDays = new Set();
  for (const c of candidates) {
    if (picked.length >= count) break;
    if (!usedDays.has(c.dayKey)) {
      picked.push(c);
      usedDays.add(c.dayKey);
    }
  }
  for (const c of candidates) {
    if (picked.length >= count) break;
    if (!picked.some((p) => Math.abs(p.startMs - c.startMs) < 90 * 60_000)) {
      picked.push(c);
    }
  }
  picked.sort((a, b) => a.startMs - b.startMs);

  return {
    timeZone: TZ,
    businessHours: "Mon-Fri 09:00-18:00 Asia/Hong_Kong",
    slots: picked.map(({ start, end, label }) => ({ start, end, label })),
  };
}

function usage() {
  console.log(`Usage:
  google.js auth start [--hint agent-test@kazootechnology.com]
  google.js auth complete --code <CODE_OR_URL> [--expect agent-test@kazootechnology.com]
  google.js auth status
  google.js gmail list [--query Q] [--max 25]
  google.js gmail get --id MESSAGE_ID
  google.js calendar list [--days 14] [--from ISO] [--to ISO]
  google.js calendar slots [--days 10] [--count 3] [--prefer-days tue,thu] [--prefer-window morning|afternoon|any]`);
}

async function main() {
  const { group, action, flags } = parseArgs(process.argv.slice(2));
  if (!group || group === "help" || group === "--help" || flags.help) {
    usage();
    return;
  }

  let data;
  if (group === "auth" && action === "start") data = await authStart(flags);
  else if (group === "auth" && action === "complete") data = await authComplete(flags);
  else if (group === "auth" && action === "status") data = await authStatus();
  else if (group === "gmail" && action === "list") data = await gmailList(flags);
  else if (group === "gmail" && action === "get") data = await gmailGet(flags);
  else if (group === "calendar" && action === "list") data = await calendarList(flags);
  else if (group === "calendar" && action === "slots") data = await calendarSlots(flags);
  else throw new Error(`Unknown command: ${group} ${action || ""}`);

  console.log(JSON.stringify(data, null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err.message || String(err));
    process.exit(1);
  });
}
