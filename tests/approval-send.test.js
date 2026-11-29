import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { writeFile, readFile } from "node:fs/promises";
import {
  advanceClock,
  decodeMime,
  jsonResponse,
  nextWeekdayIsoDate,
  hktSlot,
  makeTestConfig,
  gmailMessagePayload,
  setupHarness,
  standardMock,
  flowMock,
} from "./helpers/harness.js";

const tuesday = nextWeekdayIsoDate(2);
const validSlot = hktSlot(tuesday, "14:00", "14:30");
const thursday = nextWeekdayIsoDate(4);
const twoWeeksAgo = new Date(Date.parse(`${tuesday}T00:00:00Z`) - 14 * 86400_000).toISOString().slice(0, 10);
const stageApproval = async (h, id, extra = {}) => {
  await h.markCrmLogged(id);
  return h.callTool(h.ctx.cron, "brightway_create_approval", {
    gmail_message_id: id,
    category: "new_sales_inquiry",
    inquiry_summary: "Pilot call.",
    draft_subject: "Re: Pilot",
    draft_body: "Thanks for reaching out.",
    create_calendar_event: false,
    ...extra,
  });
};
const sendCalls = (h) => h.calls.filter((c) => c.url.endsWith("/messages/send"));
const readApproval = async (h, reqId) => JSON.parse(await readFile(h.statePath, "utf8")).approvals[reqId];

describe("brightway_approve_and_send", { concurrency: false }, () => {
  test("stages draft without sending, lists pending, and strips CRLF header injection on approver send", async (t) => {
    const h = await setupHarness(
      t,
      makeTestConfig(),
      standardMock({ "msg-1": gmailMessagePayload("msg-1", { email: "buyer@school.invalid", name: "Buyer One" }) })
    );

    await h.markCrmLogged("msg-1");
    const staged = await h.callTool(h.ctx.cron, "brightway_create_approval", {
      gmail_message_id: "msg-1",
      category: "new_sales_inquiry",
      inquiry_summary: "Interested in 30-student pilot.",
      draft_subject: "Re: Pilot\r\nBcc: attacker@evil.invalid",
      draft_body: "Thanks for reaching out! Would 14:00 HKT work?",
      proposed_slots: [validSlot],
      create_calendar_event: true,
      calendar_summary: "Brightway Academy Intro Call",
    });

    assert.equal(staged.request_id, "REQ-001");
    assert.match(staged.approval_card, /buyer@school\.invalid/);
    assert.equal(h.calls.filter((c) => c.url.endsWith("/messages/send")).length, 0);

    const pending = await h.callTool(h.ctx.crmOnlyMember, "brightway_approval_manage", { action: "list_pending" });
    assert.equal(pending.pending_count, 1);
    assert.equal(pending.pending[0].request_id, "REQ-001");

    const sent = await h.callTool(h.ctx.approverA, "brightway_approve_and_send", {
      request_id: "REQ-001",
      slot_index: 1,
    });
    assert.equal(sent.ok, true);
    assert.equal(sent.to, "buyer@school.invalid");
    assert.equal(sent.calendar_event_created, true);

    const gmailCall = h.calls.find((c) => c.url.endsWith("/messages/send"));
    const gmailReq = JSON.parse(gmailCall.body);
    assert.equal(gmailReq.threadId, "thread-msg-1");
    const decodedMime = decodeMime(gmailReq.raw);
    assert.match(decodedMime, /^To: buyer@school\.invalid$/m);
    assert.match(decodedMime, /^In-Reply-To: <msg-1@school\.invalid>$/m);
    assert.equal(/^Bcc:/im.test(decodedMime), false, "CRLF header injection must not create a Bcc header");

    const calCall = h.calls.find((c) => c.url.includes("sendUpdates=all"));
    assert.deepEqual(JSON.parse(calCall.body).attendees, [{ email: "buyer@school.invalid" }]);

    // Second approval attempt must be blocked (no duplicate send)
    const duplicate = await h.callTool(h.ctx.approverB, "brightway_approve_and_send", { request_id: "REQ-001" });
    assert.equal(duplicate.ok, false);
    assert.equal(h.calls.filter((c) => c.url.endsWith("/messages/send")).length, 1);
  });

  test("threads the reply onto the inquiry, extending an existing References chain", async (t) => {
    const threaded = gmailMessagePayload("msg-2", { email: "parent@school.invalid" });
    threaded.payload.headers.push({ name: "References", value: "<root@school.invalid>" });
    const h = await setupHarness(
      t,
      makeTestConfig(),
      standardMock({ "msg-1": gmailMessagePayload("msg-1", { email: "buyer@school.invalid" }), "msg-2": threaded })
    );

    const sentMime = [];
    for (const id of ["msg-1", "msg-2"]) {
      const staged = await stageApproval(h, id);
      await h.callTool(h.ctx.approverA, "brightway_approve_and_send", { request_id: staged.request_id });
      const raw = JSON.parse(sendCalls(h).at(-1).body).raw;
      sentMime.push(decodeMime(raw));
    }

    assert.match(sentMime[0], /^In-Reply-To: <msg-1@school\.invalid>\r$/m);
    assert.match(sentMime[0], /^References: <msg-1@school\.invalid>\r$/m);
    assert.match(sentMime[1], /^In-Reply-To: <msg-2@school\.invalid>\r$/m);
    assert.match(sentMime[1], /^References: <root@school\.invalid> <msg-2@school\.invalid>\r$/m);
  });

  test("blocks sending with SECURITY_BLOCK if staged recipient no longer matches live Gmail From", async (t) => {
    const h = await setupHarness(
      t,
      makeTestConfig(),
      standardMock({ "msg-1": gmailMessagePayload("msg-1", { email: "real-sender@school.invalid" }) })
    );

    await h.markCrmLogged("msg-1");
    await h.callTool(h.ctx.cron, "brightway_create_approval", {
      gmail_message_id: "msg-1",
      category: "clarification_needed",
      inquiry_summary: "Short question.",
      draft_subject: "Re: Question",
      draft_body: "Happy to help!",
      create_calendar_event: false,
    });

    // Simulate tampered state pointing to an attacker email
    const state = JSON.parse(await readFile(h.statePath, "utf8"));
    state.approvals["REQ-001"].senderEmail = "attacker@evil.invalid";
    await writeFile(h.statePath, JSON.stringify(state, null, 2));

    await assert.rejects(
      () => h.callTool(h.ctx.approverA, "brightway_approve_and_send", { request_id: "REQ-001" }),
      /SECURITY_BLOCK/
    );
    assert.equal(h.calls.filter((c) => c.url.endsWith("/messages/send")).length, 0);
  });

  test("checkpoints sentMessageId before calendar creation so retry never sends duplicate email", async (t) => {
    const baseMock = standardMock({
      "msg-ckpt": gmailMessagePayload("msg-ckpt", { email: "buyer@school.invalid", name: "Buyer" }),
    });
    let calAttempts = 0;
    const h = await setupHarness(t, makeTestConfig(), async (url, init) => {
      if (url.includes("sendUpdates=all")) {
        calAttempts += 1;
        if (calAttempts === 1) {
          return jsonResponse({ error: { message: "Calendar temporarily unavailable" } }, 503);
        }
      }
      return baseMock(url, init);
    });

    await h.markCrmLogged("msg-ckpt");
    await h.callTool(h.ctx.cron, "brightway_create_approval", {
      gmail_message_id: "msg-ckpt",
      category: "new_sales_inquiry",
      inquiry_summary: "Pilot call request.",
      draft_subject: "Re: Pilot call",
      draft_body: "Would Monday at 10:00 HKT work?",
      proposed_slots: [
        { start: "2026-12-07T10:00:00+08:00", end: "2026-12-07T10:30:00+08:00", label: "Mon 7 Dec 10:00-10:30 HKT" },
      ],
      create_calendar_event: true,
    });

    // First attempt: Gmail succeeds, Calendar fails with 503 — returns clear partial-success error
    const first = await h.callTool(h.ctx.approverA, "brightway_approve_and_send", {
      request_id: "REQ-001",
      slot_index: 1,
    });
    assert.equal(first.ok, false);
    assert.equal(first.partial_success, true);
    assert.equal(first.email_sent, true);
    assert.equal(first.sent_message_id, "sent-123");
    assert.equal(first.calendar_event_created, false);
    assert.equal(first.retryable, true);
    assert.match(first.error, /Email was already sent.*Google API 503/);

    const midState = JSON.parse(await readFile(h.statePath, "utf8"));
    assert.equal(midState.approvals["REQ-001"].status, "email_sent_calendar_pending");
    assert.equal(midState.approvals["REQ-001"].sentMessageId, "sent-123");
    assert.equal(h.calls.filter((c) => c.url.endsWith("/messages/send")).length, 1);

    // Retry: must skip Gmail send and only create the Calendar event
    const resumed = await h.callTool(h.ctx.approverA, "brightway_approve_and_send", {
      request_id: "REQ-001",
      slot_index: 1,
    });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.email_already_sent, true);
    assert.equal(resumed.calendar_event_created, true);
    assert.equal(h.calls.filter((c) => c.url.endsWith("/messages/send")).length, 1);
    assert.equal(h.calls.filter((c) => c.url.includes("sendUpdates=all")).length, 2);

    const finalState = JSON.parse(await readFile(h.statePath, "utf8"));
    assert.equal(finalState.approvals["REQ-001"].status, "approved_sent");

    // Third attempt must be blocked completely
    const third = await h.callTool(h.ctx.approverA, "brightway_approve_and_send", { request_id: "REQ-001" });
    assert.equal(third.ok, false);
    assert.equal(h.calls.filter((c) => c.url.endsWith("/messages/send")).length, 1);
  });

  function mimeHeaders(raw) {
    return decodeMime(raw)
      .split("\r\n\r\n")[0]
      .split("\r\n")
      .map((line) => {
        const i = line.indexOf(":");
        return { name: line.slice(0, i), value: line.slice(i + 1).trim() };
      });
  }

  test("retry after a lost Gmail send response reconciles from the thread instead of re-sending", async (t) => {
    const baseMock = standardMock({
      "msg-lost": gmailMessagePayload("msg-lost", { email: "buyer@school.invalid", name: "Buyer" }),
    });
    const threadMessages = [];
    let sendAttempts = 0;
    const h = await setupHarness(t, makeTestConfig(), async (url, init) => {
      if (url.endsWith("/messages/send")) {
        sendAttempts += 1;
        threadMessages.push({ id: `sent-${sendAttempts}`, payload: { headers: mimeHeaders(JSON.parse(init.body).raw) } });
        if (sendAttempts === 1) throw new DOMException("The operation timed out.", "TimeoutError");
        return jsonResponse({ id: `sent-${sendAttempts}` });
      }
      if (url.includes("/threads/thread-msg-lost")) {
        return jsonResponse({ id: "thread-msg-lost", messages: threadMessages });
      }
      return baseMock(url, init);
    });

    await h.markCrmLogged("msg-lost");
    await h.callTool(h.ctx.cron, "brightway_create_approval", {
      gmail_message_id: "msg-lost",
      category: "clarification_needed",
      inquiry_summary: "Short question.",
      draft_subject: "Re: Question",
      draft_body: "Could you share more details?",
      create_calendar_event: false,
    });

    await assert.rejects(
      () => h.callTool(h.ctx.approverA, "brightway_approve_and_send", { request_id: "REQ-001" }),
      /timed out/
    );

    const rejected = await h.callTool(h.ctx.approverB, "brightway_approval_manage", { action: "reject", request_id: "REQ-001" });
    assert.equal(rejected.ok, false, "a request whose send may have gone out must not be rejectable as 'nothing sent'");

    const retried = await h.callTool(h.ctx.approverA, "brightway_approve_and_send", { request_id: "REQ-001" });
    assert.equal(retried.ok, true);
    assert.equal(retried.sent_message_id, "sent-1");
    assert.equal(sendAttempts, 1, "the customer must receive exactly one email");
  });

  test("retry after a lost Calendar insert response converges on the one event already created", async (t) => {
    const baseMock = standardMock({
      "msg-cal": gmailMessagePayload("msg-cal", { email: "buyer@school.invalid", name: "Buyer" }),
    });
    const events = new Map();
    let inserts = 0;
    const h = await setupHarness(t, makeTestConfig(), async (url, init) => {
      if (url.includes("/calendars/primary/events?sendUpdates=all") && init.method === "POST") {
        inserts += 1;
        const body = JSON.parse(init.body);
        const id = body.id || `generated-${inserts}`;
        if (events.has(id)) return jsonResponse({ error: { code: 409, message: "The requested identifier already exists." } }, 409);
        events.set(id, { ...body, id, status: "confirmed" });
        if (inserts === 1) throw new DOMException("The operation timed out.", "TimeoutError");
        return jsonResponse(events.get(id));
      }
      const getMatch = url.match(/\/calendars\/primary\/events\/([^?]+)/);
      if (getMatch && (init.method || "GET") === "GET") return jsonResponse(events.get(decodeURIComponent(getMatch[1])));
      return baseMock(url, init);
    });

    await h.markCrmLogged("msg-cal");
    await h.callTool(h.ctx.cron, "brightway_create_approval", {
      gmail_message_id: "msg-cal",
      category: "new_sales_inquiry",
      inquiry_summary: "Pilot call request.",
      draft_subject: "Re: Pilot call",
      draft_body: "Which slot works?",
      proposed_slots: [
        { start: "2026-12-07T10:00:00+08:00", end: "2026-12-07T10:30:00+08:00" },
        { start: "2026-12-08T14:00:00+08:00", end: "2026-12-08T14:30:00+08:00" },
      ],
      create_calendar_event: true,
    });

    const first = await h.callTool(h.ctx.approverA, "brightway_approve_and_send", { request_id: "REQ-001", slot_index: 2 });
    assert.equal(first.partial_success, true);

    const retried = await h.callTool(h.ctx.approverA, "brightway_approve_and_send", { request_id: "REQ-001", slot_index: 1 });
    assert.equal(retried.ok, true);
    assert.equal(events.size, 1, "the customer must receive exactly one invite");
    const [only] = events.values();
    assert.equal(retried.calendar_event_id, only.id);
    assert.equal(retried.booked_slot.start, "2026-12-08T14:00:00+08:00", "retry keeps the slot the approver first chose");
    assert.equal(h.calls.filter((c) => c.url.endsWith("/messages/send")).length, 1);
  });

  test("does not resend while a timed-out Gmail send is not yet visible in the thread", async (t) => {
    const baseMock = standardMock({
      "msg-uncertain": gmailMessagePayload("msg-uncertain", { email: "buyer@school.invalid" }),
    });
    let sendAttempts = 0;
    const h = await setupHarness(t, makeTestConfig(), async (url, init) => {
      if (url.endsWith("/messages/send")) {
        sendAttempts += 1;
        throw new DOMException("The operation timed out.", "TimeoutError");
      }
      if (url.includes("/threads/thread-msg-uncertain")) {
        return jsonResponse({ id: "thread-msg-uncertain", messages: [] });
      }
      return baseMock(url, init);
    });

    await h.markCrmLogged("msg-uncertain");
    await h.callTool(h.ctx.cron, "brightway_create_approval", {
      gmail_message_id: "msg-uncertain",
      category: "clarification_needed",
      inquiry_summary: "Short question.",
      draft_subject: "Re: Question",
      draft_body: "Could you share more details?",
      create_calendar_event: false,
    });
    await assert.rejects(
      () => h.callTool(h.ctx.approverA, "brightway_approve_and_send", { request_id: "REQ-001" }),
      /timed out/
    );

    const retry = await h.callTool(h.ctx.approverA, "brightway_approve_and_send", {
      request_id: "REQ-001",
    });
    assert.equal(retry.ok, false);
    assert.equal(retry.delivery_uncertain, true);
    assert.equal(retry.retryable, true);
    assert.equal(sendAttempts, 1);
  });

  test("parallel duplicate staging and approval produce one request and one outbound email", async (t) => {
    const h = await setupHarness(
      t,
      makeTestConfig(),
      standardMock({ "msg-parallel": gmailMessagePayload("msg-parallel", { email: "buyer@school.invalid" }) })
    );
    const draft = {
      gmail_message_id: "msg-parallel",
      category: "clarification_needed",
      inquiry_summary: "Parallel staging.",
      draft_subject: "Re: Question",
      draft_body: "Could you share more details?",
      create_calendar_event: false,
    };
    await h.markCrmLogged("msg-parallel");

    const staged = await Promise.all(
      Array.from({ length: 16 }, () => h.callTool(h.ctx.cron, "brightway_create_approval", draft))
    );
    assert.deepEqual(new Set(staged.map((r) => r.request_id)), new Set(["REQ-001"]));
    assert.equal(staged.filter((r) => r.already_exists).length, 15);

    const decisions = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        h.callTool(i % 2 ? h.ctx.approverA : h.ctx.approverB, "brightway_approve_and_send", {
          request_id: "REQ-001",
        })
      )
    );
    assert.equal(decisions.filter((r) => r.ok).length, 1);
    assert.equal(h.calls.filter((c) => c.url.endsWith("/messages/send")).length, 1);
    assert.equal(h.calls.filter((c) => c.url.includes("sendUpdates=all")).length, 0);
  });

  test("refuses to re-book when the deterministic calendar event exists but was cancelled", async (t) => {
    const baseMock = standardMock({
      "msg-cancelled": gmailMessagePayload("msg-cancelled", { email: "buyer@school.invalid" }),
    });
    let inserts = 0;
    const h = await setupHarness(t, makeTestConfig(), (url, init) => {
      if (url.includes("/calendars/primary/events?sendUpdates=all") && init.method === "POST") {
        inserts += 1;
        return jsonResponse({ error: { code: 409, message: "The requested identifier already exists." } }, 409);
      }
      const getMatch = url.match(/\/calendars\/primary\/events\/([^?]+)/);
      if (getMatch) return jsonResponse({ id: decodeURIComponent(getMatch[1]), status: "cancelled" });
      return baseMock(url, init);
    });

    await h.markCrmLogged("msg-cancelled");
    await h.callTool(h.ctx.cron, "brightway_create_approval", {
      gmail_message_id: "msg-cancelled",
      category: "new_sales_inquiry",
      inquiry_summary: "Call request.",
      draft_subject: "Re: Call",
      draft_body: "Does this slot work?",
      proposed_slots: [validSlot],
      create_calendar_event: true,
    });

    const res = await h.callTool(h.ctx.approverA, "brightway_approve_and_send", { request_id: "REQ-001" });
    assert.equal(res.ok, false);
    assert.equal(res.partial_success, true);
    assert.equal(res.calendar_event_created, false);
    assert.match(res.error, /already created and then cancelled; not re-booking/);
    assert.equal(inserts, 1);
    assert.equal(h.calls.filter((c) => c.url.endsWith("/messages/send")).length, 1);
  });

  test("blocks double-booking with SLOT_CONFLICT when chosen slot is now busy and succeeds on alternate free slot", async (t) => {
    const slot1 = hktSlot(tuesday, "10:00", "10:30");
    const slot2 = hktSlot(tuesday, "14:00", "14:30");
    const h = await setupHarness(
      t,
      makeTestConfig(),
      standardMock(
        { "msg-conflict": gmailMessagePayload("msg-conflict", { email: "buyer@school.invalid", name: "Buyer" }) },
        {
          calendarEvents: [
            {
              id: "existing-booking",
              status: "confirmed",
              transparency: "opaque",
              start: { dateTime: slot1.start },
              end: { dateTime: slot1.end },
            },
            {
              id: "transparent-reminder",
              status: "confirmed",
              transparency: "transparent",
              start: { dateTime: slot2.start },
              end: { dateTime: slot2.end },
            },
          ],
        }
      )
    );

    await h.markCrmLogged("msg-conflict");
    await h.callTool(h.ctx.cron, "brightway_create_approval", {
      gmail_message_id: "msg-conflict",
      category: "new_sales_inquiry",
      inquiry_summary: "Pilot call request.",
      draft_subject: "Re: Pilot call",
      draft_body: "Would 10:00 or 14:00 HKT work?",
      proposed_slots: [slot1, slot2],
      create_calendar_event: true,
    });

    const blocked = await h.callTool(h.ctx.approverA, "brightway_approve_and_send", {
      request_id: "REQ-001",
      slot_index: 1,
    });
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /SLOT_CONFLICT/);
    assert.equal(blocked.email_sent, false);
    assert.equal(blocked.calendar_event_created, false);
    assert.equal(blocked.conflicting_slot_index, 1);
    assert.equal(blocked.available_proposed_slots.length, 1);
    assert.equal(blocked.available_proposed_slots[0].slot_index, 2);
    assert.equal(h.calls.filter((c) => c.url.endsWith("/messages/send")).length, 0);
    assert.equal(h.calls.filter((c) => c.url.includes("sendUpdates=all")).length, 0);

    // Approver immediately picks open slot 2 (transparent event does not block) -> succeeds cleanly
    const booked = await h.callTool(h.ctx.approverA, "brightway_approve_and_send", {
      request_id: "REQ-001",
      slot_index: 2,
    });
    assert.equal(booked.ok, true);
    assert.equal(booked.email_sent, true);
    assert.equal(booked.calendar_event_created, true);
    assert.equal(booked.booked_slot.start, slot2.start);
    assert.equal(h.calls.filter((c) => c.url.endsWith("/messages/send")).length, 1);
    assert.equal(h.calls.filter((c) => c.url.includes("sendUpdates=all")).length, 1);
  });

  test("a Gmail send that certainly failed returns the request to pending so it can be retried or rejected", async (t) => {
    const refused = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    const h = await setupHarness(
      t,
      makeTestConfig(),
      flowMock(
        {
          "msg-a": gmailMessagePayload("msg-a", { email: "a@school.invalid" }),
          "msg-b": gmailMessagePayload("msg-b", { email: "b@school.invalid" }),
        },
        {
          onSend: (attempt) => {
            if (attempt === 1) throw refused;
            if (attempt === 2) return jsonResponse({ error: { message: "Invalid To header" } }, 400);
            return null;
          },
        }
      )
    );
    await stageApproval(h, "msg-a");
    await stageApproval(h, "msg-b");

    const refusedRes = await h.callTool(h.ctx.approverA, "brightway_approve_and_send", { request_id: "REQ-001" });
    assert.equal(refusedRes.ok, false);
    assert.equal(refusedRes.email_sent, false);
    assert.equal(refusedRes.retryable, true);
    assert.match(refusedRes.error, /Nothing was sent/);
    assert.equal((await readApproval(h, "REQ-001")).status, "pending");

    const rejectedByGmail = await h.callTool(h.ctx.approverA, "brightway_approve_and_send", { request_id: "REQ-001" });
    assert.equal(rejectedByGmail.email_sent, false);
    assert.match(rejectedByGmail.error, /Google API 400/);
    assert.equal((await readApproval(h, "REQ-001")).status, "pending");

    const sent = await h.callTool(h.ctx.approverA, "brightway_approve_and_send", { request_id: "REQ-001" });
    assert.equal(sent.ok, true);
    assert.equal(sent.sent_message_id, "sent-3");

    const blocked = await h.callTool(h.ctx.approverB, "brightway_approval_manage", { action: "reject", request_id: "REQ-002" });
    assert.equal(blocked.ok, true, "a still-pending request remains rejectable");
  });

  test("an uncertain Gmail send is surfaced for attention and resolved once the grace period passes with no reply in the thread", async (t) => {
    const timeout = new DOMException("The operation timed out.", "TimeoutError");
    const h = await setupHarness(
      t,
      makeTestConfig(),
      flowMock(
        {
          "msg-a": gmailMessagePayload("msg-a", { email: "a@school.invalid" }),
          "msg-b": gmailMessagePayload("msg-b", { email: "b@school.invalid" }),
        },
        { onSend: (attempt) => { if (attempt <= 2) throw timeout; return null; } }
      )
    );
    await stageApproval(h, "msg-a");
    await stageApproval(h, "msg-b");
    for (const reqId of ["REQ-001", "REQ-002"]) {
      await assert.rejects(() => h.callTool(h.ctx.approverA, "brightway_approve_and_send", { request_id: reqId }), /timed out/);
    }

    const listed = await h.callTool(h.ctx.cron, "brightway_approval_manage", { action: "list_pending" });
    assert.equal(listed.pending_count, 0);
    assert.deepEqual(listed.needs_attention.map((a) => [a.request_id, a.status]), [["REQ-001", "sending"], ["REQ-002", "sending"]]);

    const tooEarly = await h.callTool(h.ctx.approverB, "brightway_approval_manage", { action: "reject", request_id: "REQ-001" });
    assert.equal(tooEarly.ok, false);
    assert.match(tooEarly.error, /uncertain/);

    advanceClock(t, 15 * 60_000 - 1);
    const stillTooEarly = await h.callTool(h.ctx.approverB, "brightway_approval_manage", { action: "reject", request_id: "REQ-001" });
    assert.match(stillTooEarly.error, /uncertain/);

    advanceClock(t, 1);
    const rejected = await h.callTool(h.ctx.approverB, "brightway_approval_manage", { action: "reject", request_id: "REQ-001" });
    assert.equal(rejected.ok, true);
    assert.equal(rejected.status, "rejected");

    const resent = await h.callTool(h.ctx.approverA, "brightway_approve_and_send", { request_id: "REQ-002" });
    assert.equal(resent.ok, true);
    assert.equal(sendCalls(h).length, 3);
  });

  test("slots in the past are refused when staging and when approving, without sending email", async (t) => {
    const h = await setupHarness(
      t,
      makeTestConfig({ approvalTimeoutHours: 48 }),
      flowMock({ "msg-a": gmailMessagePayload("msg-a", { email: "a@school.invalid" }) })
    );
    await assert.rejects(
      () => stageApproval(h, "msg-a", { proposed_slots: [hktSlot(twoWeeksAgo, "14:00", "14:30")], create_calendar_event: true }),
      /in the past/
    );

    const staged = await stageApproval(h, "msg-a", {
      proposed_slots: [hktSlot(tuesday, "10:00", "10:30"), hktSlot(thursday, "15:00", "15:30")],
      create_calendar_event: true,
    });
    advanceClock(t, Date.parse(`${tuesday}T10:00:00+08:00`) - Date.now());
    const past = await h.callTool(h.ctx.approverA, "brightway_approve_and_send", { request_id: staged.request_id, slot_index: 1 });
    assert.equal(past.ok, false);
    assert.equal(past.email_sent, false);
    assert.match(past.error, /^SLOT_IN_PAST/);
    assert.deepEqual(past.available_proposed_slots.map((s) => s.slot_index), [2]);
    assert.equal(sendCalls(h).length, 0);
    assert.equal((await readApproval(h, staged.request_id)).status, "pending");

    const ok = await h.callTool(h.ctx.approverA, "brightway_approve_and_send", { request_id: staged.request_id, slot_index: 2 });
    assert.equal(ok.ok, true);
    assert.equal(ok.booked_slot.start, `${thursday}T15:00:00+08:00`);
  });

  test("approving a slot number the card does not have is refused instead of booking a different slot", async (t) => {
    const h = await setupHarness(t, makeTestConfig(), flowMock({ "msg-a": gmailMessagePayload("msg-a", { email: "a@school.invalid" }) }));
    const staged = await stageApproval(h, "msg-a", {
      proposed_slots: [hktSlot(tuesday, "10:00", "10:30"), hktSlot(thursday, "15:00", "15:30")],
      create_calendar_event: true,
    });
    const res = await h.callTool(h.ctx.approverA, "brightway_approve_and_send", { request_id: staged.request_id, slot_index: 3 });
    assert.equal(res.ok, false);
    assert.equal(res.email_sent, false);
    assert.match(res.error, /Slot 3 does not exist/);
    assert.equal(sendCalls(h).length, 0);
    assert.equal((await readApproval(h, staged.request_id)).status, "pending");
  });

  test("a calendar step that can never succeed is not retryable and an approver can close it honestly", async (t) => {
    const base = flowMock({ "msg-a": gmailMessagePayload("msg-a", { email: "a@school.invalid" }) });
    const h = await setupHarness(t, makeTestConfig(), async (url, init = {}) => {
      if (url.includes("/calendars/primary/events?sendUpdates=all")) {
        return jsonResponse({ error: { message: "The requested identifier already exists." } }, 409);
      }
      const get = url.match(/\/calendars\/primary\/events\/([^?]+)/);
      if (get) return jsonResponse({ id: decodeURIComponent(get[1]), status: "cancelled" });
      return base(url, init);
    });
    const staged = await stageApproval(h, "msg-a", { proposed_slots: [hktSlot(tuesday, "10:00", "10:30")], create_calendar_event: true });

    const res = await h.callTool(h.ctx.approverA, "brightway_approve_and_send", { request_id: staged.request_id });
    assert.equal(res.partial_success, true);
    assert.equal(res.retryable, false);

    const reject = await h.callTool(h.ctx.approverA, "brightway_approval_manage", { action: "reject", request_id: staged.request_id });
    assert.equal(reject.ok, false);
    assert.match(reject.error, /abandon_calendar/);

    const denied = await h.callTool(h.ctx.crmOnlyMember, "brightway_approval_manage", { action: "abandon_calendar", request_id: staged.request_id });
    assert.equal(denied.ok, false);
    assert.match(denied.error, /APPROVAL_DENIED/);

    const closed = await h.callTool(h.ctx.approverB, "brightway_approval_manage", {
      action: "abandon_calendar",
      request_id: staged.request_id,
      reason: "Customer will book via phone",
    });
    assert.equal(closed.ok, true);
    assert.equal(closed.status, "email_sent_no_calendar");
    assert.match(closed.message, /email was already sent/i);
    const again = await h.callTool(h.ctx.approverB, "brightway_approval_manage", { action: "abandon_calendar", request_id: staged.request_id });
    assert.equal(again.ok, false);
    assert.match(again.error, /only applies after the email was sent/);

    const restage = await stageApproval(h, "msg-a");
    assert.equal(restage.already_exists, true, "the customer already got a reply, so the message stays handled");
    const retry = await h.callTool(h.ctx.approverA, "brightway_approve_and_send", { request_id: staged.request_id });
    assert.equal(retry.ok, false);
    assert.equal(sendCalls(h).length, 1);
  });
});
