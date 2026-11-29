import { mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../../plugins/brightway-sales/index.js";

// Monday 30 Nov 2026, 09:00 HKT. The clock stays frozen unless a test ticks it, so every
// "next weekday", slot, lead-time, and expiry assertion is the same on every run.
export const PINNED_NOW = Date.parse("2026-11-30T09:00:00+08:00");
mock.timers.enable({ apis: ["Date"], now: PINNED_NOW });

export function advanceClock(t, ms) {
  mock.timers.tick(ms);
  t.after(() => mock.timers.setTime(PINNED_NOW));
}

export function b64url(str) {
  return Buffer.from(str, "utf8").toString("base64url");
}

export function decodeMime(raw) {
  return Buffer.from(raw, "base64url").toString("utf8");
}

export function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export function nextWeekdayIsoDate(targetDow /* 1=Mon..5=Fri */) {
  const d = new Date(Date.now() + 8 * 3600_000);
  const delta = ((targetDow - d.getUTCDay() + 7) % 7) || 7;
  const ms = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + delta, 0, 0);
  return new Date(ms).toISOString().slice(0, 10);
}

export function nextWeekendIsoDate() {
  const d = new Date(Date.now() + 8 * 3600_000);
  const delta = ((6 - d.getUTCDay() + 7) % 7) || 7;
  const ms = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + delta, 0, 0);
  return new Date(ms).toISOString().slice(0, 10);
}

export function hktSlot(isoDate, startHHMM, endHHMM) {
  return {
    start: `${isoDate}T${startHHMM}:00+08:00`,
    end: `${isoDate}T${endHHMM}:00+08:00`,
  };
}

export function makeTestConfig(overrides = {}) {
  const cfg = {
    mailbox: "sales-bot@brightway-test.invalid",
    salesChannelId: "C0TESTCHAN01",
    approverUserIds: ["U0APPROVER01", "U0APPROVER02"],
    crmOnlyUserId: "U0CRMREAD001",
    unauthorizedUserId: "U0UNAUTH0001",
    approvalTimeoutHours: 24,
    ...overrides,
  };
  cfg.crmAllowedUserIds = overrides.crmAllowedUserIds || [
    ...new Set([...cfg.approverUserIds, cfg.crmOnlyUserId]),
  ];
  return cfg;
}

export function buildContexts(cfg) {
  const channelLower = cfg.salesChannelId.toLowerCase();
  const [approverA, approverB = approverA] = cfg.approverUserIds;
  return {
    unauthorizedChannel: {
      messageChannel: "slack",
      nativeChannelId: cfg.salesChannelId,
      requesterSenderId: cfg.unauthorizedUserId,
      sessionKey: `agent:sales-agent:slack:channel:${channelLower}`,
    },
    unauthorizedSpoofedOwner: {
      messageChannel: "slack",
      nativeChannelId: "D0TESTDM0001",
      requesterSenderId: cfg.unauthorizedUserId,
      senderIsOwner: true,
      sessionKey: `agent:sales-agent:slack:dm:${cfg.unauthorizedUserId.toLowerCase()}`,
    },
    crmOnlyMember: {
      messageChannel: "slack",
      nativeChannelId: cfg.salesChannelId,
      requesterSenderId: cfg.crmOnlyUserId,
      sessionKey: `agent:sales-agent:slack:channel:${channelLower}`,
    },
    approverA: {
      messageChannel: "slack",
      nativeChannelId: cfg.salesChannelId,
      requesterSenderId: approverA,
      sessionKey: `agent:sales-agent:slack:channel:${channelLower}`,
    },
    approverB: {
      messageChannel: "slack",
      nativeChannelId: cfg.salesChannelId,
      requesterSenderId: approverB,
      sessionKey: `agent:sales-agent:slack:channel:${channelLower}`,
    },
    crmOnlyDm: {
      messageChannel: "slack",
      nativeChannelId: "D0CRMDM00001",
      requesterSenderId: cfg.crmOnlyUserId,
      sessionKey: `agent:sales-agent:slack:direct:${cfg.crmOnlyUserId.toLowerCase()}`,
    },
    approverDm: {
      messageChannel: "slack",
      nativeChannelId: "D0APPRDM0001",
      requesterSenderId: approverA,
      sessionKey: `agent:sales-agent:slack:direct:${approverA.toLowerCase()}`,
    },
    cron: {
      sessionKey: "agent:sales-agent:cron:test-poll:run:run-1",
      messageChannel: "slack",
      nativeChannelId: cfg.salesChannelId,
      requesterSenderId: "gateway-owner",
      senderIsOwner: true,
    },
    localCli: {
      sessionKey: "agent:sales-agent:main",
      requesterSenderId: "gateway-owner",
      senderIsOwner: true,
    },
  };
}

export function gmailMessagePayload(id, { email, name = "Prospect", subject = "Pilot inquiry", body = "Interested in a pilot." }) {
  return {
    id,
    threadId: `thread-${id}`,
    payload: {
      mimeType: "text/plain",
      headers: [
        { name: "From", value: `${name} <${email}>` },
        { name: "Subject", value: subject },
        { name: "Message-ID", value: `<${id}@school.invalid>` },
      ],
      body: { data: b64url(body) },
    },
  };
}

/**
 * Hermetic test harness:
 * - Requires explicit synthetic config (no real workspace IDs or env inheritance).
 * - Blocks all real network requests unless handled by mockFetch.
 * - Isolates credentials, tokens, HubSpot env, and state inside an mkdtemp directory.
 * - Automatically registers cleanup via t.after().
 */
export async function setupHarness(t, cfg, mockFetch = null) {
  if (!cfg?.mailbox || !cfg?.salesChannelId || !cfg?.approverUserIds?.length || !cfg?.crmAllowedUserIds?.length) {
    throw new Error("setupHarness requires explicit injected config.");
  }

  const origFetch = globalThis.fetch;
  const origHubspotToken = process.env.HUBSPOT_ACCESS_TOKEN;
  delete process.env.HUBSPOT_ACCESS_TOKEN;

  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const urlStr = String(url);
    const body = init.body ? (typeof init.body === "string" ? init.body : String(init.body)) : null;
    calls.push({ url: urlStr, method: init.method || "GET", body, headers: init.headers || {} });
    if (!mockFetch) {
      throw new Error(`REAL_NETWORK_BLOCKED_IN_TESTS: unexpected ${init.method || "GET"} ${urlStr}`);
    }
    return mockFetch(urlStr, init, calls);
  };

  const dir = await mkdtemp(join(tmpdir(), "brightway-test-"));
  const credentialsPath = join(dir, "gmail-credentials.json");
  const tokenPath = join(dir, "gmail-token.json");
  const hubspotEnvPath = join(dir, ".env");
  const statePath = join(dir, "state.json");

  await writeFile(
    credentialsPath,
    JSON.stringify({
      installed: {
        client_id: "fake-client-id",
        client_secret: "fake-client-secret",
        redirect_uris: ["http://localhost"],
      },
    })
  );
  await writeFile(
    tokenPath,
    JSON.stringify({
      access_token: "fake-access-token",
      refresh_token: "fake-refresh-token",
      expiry_date: Date.now() + 30 * 86400_000,
    })
  );
  await writeFile(hubspotEnvPath, "HUBSPOT_ACCESS_TOKEN=fake-hs-token\n");

  const factories = new Map();
  plugin.register({
    config: { channels: { slack: { botToken: cfg.slackBotToken ?? "fake-slack-bot-token" } } },
    pluginConfig: {
      mailbox: cfg.mailbox,
      salesChannelId: cfg.salesChannelId,
      crmAllowedUserIds: cfg.crmAllowedUserIds,
      approverUserIds: cfg.approverUserIds,
      approvalTimeoutHours: cfg.approvalTimeoutHours,
      credentialsPath,
      tokenPath,
      hubspotEnvPath,
      statePath,
    },
    registerTool(factory, meta) {
      factories.set(meta.name, factory);
    },
  });

  t.after(async () => {
    globalThis.fetch = origFetch;
    if (origHubspotToken === undefined) delete process.env.HUBSPOT_ACCESS_TOKEN;
    else process.env.HUBSPOT_ACCESS_TOKEN = origHubspotToken;
    await rm(dir, { recursive: true, force: true });
  });

  const ctx = buildContexts(cfg);

  function toolsFor(callerCtx) {
    const out = {};
    for (const [name, factory] of factories.entries()) {
      const tool = factory(callerCtx);
      if (tool) out[name] = tool;
    }
    return out;
  }

  async function callTool(callerCtx, name, params = {}) {
    const tools = toolsFor(callerCtx);
    assert.ok(tools[name], `Expected tool ${name} to be visible for caller`);
    const res = await tools[name].execute("call-1", params);
    return res.details;
  }

  // Staging requires a logged HubSpot inquiry; seed that record for tests not exercising the CRM step.
  async function markCrmLogged(...gmailMessageIds) {
    let state = { nextSeq: 1, processedMessages: {}, approvals: {}, auditLog: [] };
    try {
      state = JSON.parse(await readFile(statePath, "utf8"));
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    for (const id of gmailMessageIds) {
      state.processedMessages[id] = { ...state.processedMessages[id], hubspotContactId: `c-${id}`, hubspotNoteId: `n-${id}` };
    }
    await writeFile(statePath, JSON.stringify(state), { mode: 0o600 });
  }

  return { cfg, ctx, calls, dir, statePath, tokenPath, toolsFor, callTool, markCrmLogged };
}

export function standardMock(messagesById, { calendarEvents = [] } = {}) {
  return (url, init) => {
    for (const [id, payload] of Object.entries(messagesById)) {
      if (url.includes(`/messages/${id}`)) return jsonResponse(payload);
    }
    if (url.endsWith("/messages/send")) return jsonResponse({ id: "sent-123" });
    if (url.includes("/calendars/primary/events?") && (init.method || "GET") === "GET") {
      return jsonResponse({ items: calendarEvents });
    }
    if (url.includes("/calendars/primary/events?sendUpdates=all") && init.method === "POST") {
      return jsonResponse({ id: "cal-456" });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
}

export function fakeHubSpot({ loseFirstNoteResponse = false } = {}) {
  const notes = new Map();
  let noteSeq = 0;
  return {
    notes,
    handle(url, init) {
      if (url.endsWith("/crm/v3/objects/contacts/search")) return jsonResponse({ results: [] });
      if (url.endsWith("/crm/v3/objects/contacts") && init.method === "POST") return jsonResponse({ id: "c-1" });
      if (url.endsWith("/crm/v3/objects/notes") && init.method === "POST") {
        noteSeq += 1;
        const body = JSON.parse(init.body);
        notes.set(`n-${noteSeq}`, { contactId: body.associations[0].to.id, body: body.properties.hs_note_body });
        if (loseFirstNoteResponse && noteSeq === 1) throw new DOMException("The operation timed out.", "TimeoutError");
        return jsonResponse({ id: `n-${noteSeq}` });
      }
      const assoc = url.match(/\/crm\/v3\/objects\/contacts\/([^/?]+)\?.*associations=notes/);
      if (assoc) {
        const results = [...notes].filter(([, n]) => n.contactId === assoc[1]).map(([id]) => ({ id, type: "contact_to_note" }));
        return jsonResponse({ id: assoc[1], associations: { notes: { results } } });
      }
      if (url.endsWith("/crm/v3/objects/notes/batch/read") && init.method === "POST") {
        const { inputs } = JSON.parse(init.body);
        return jsonResponse({
          results: inputs.filter(({ id }) => notes.has(id)).map(({ id }) => ({ id, properties: { hs_note_body: notes.get(id).body } })),
        });
      }
      return null;
    },
  };
}

export function inquiryMock(hubspot, messageId) {
  return (url, init) => {
    if (url.includes(`/messages/${messageId}`)) {
      return jsonResponse(gmailMessagePayload(messageId, { email: "lead@academy.invalid", name: "Lead" }));
    }
    const res = hubspot.handle(url, init);
    if (res) return res;
    throw new Error(`Unexpected fetch: ${url}`);
  };
}

// Gmail + Calendar fake whose calendar remembers inserted events, so live conflict checks see them.

export function flowMock(messagesById, { onSend, threadMessages = [] } = {}) {
  const calendar = [];
  let sendAttempts = 0;
  return async (url, init = {}) => {
    for (const [id, payload] of Object.entries(messagesById)) {
      if (url.includes(`/messages/${id}?`)) return jsonResponse(payload);
    }
    if (url.endsWith("/messages/send")) {
      sendAttempts += 1;
      if (onSend) {
        const res = await onSend(sendAttempts, init);
        if (res) return res;
      }
      return jsonResponse({ id: `sent-${sendAttempts}` });
    }
    if (url.includes("/threads/")) return jsonResponse({ messages: threadMessages });
    if (url.includes("/calendars/primary/events?sendUpdates=all") && init.method === "POST") {
      const ev = { ...JSON.parse(init.body), status: "confirmed" };
      calendar.push(ev);
      return jsonResponse(ev);
    }
    if (url.includes("/calendars/primary/events?")) return jsonResponse({ items: calendar });
    throw new Error(`Unexpected fetch: ${url}`);
  };
}
