import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  advanceClock,
  makeTestConfig,
  gmailMessagePayload,
  setupHarness,
  standardMock,
  fakeHubSpot,
  inquiryMock,
} from "./helpers/harness.js";

const clarificationDraft = (gmailMessageId) => ({
  gmail_message_id: gmailMessageId,
  category: "clarification_needed",
  inquiry_summary: "Short question.",
  draft_subject: "Re: Question",
  draft_body: "Could you share more details?",
  create_calendar_event: false,
});

describe("reject, expire, and ignore", { concurrency: false }, () => {
  test("denies reject to CRM-only member and allows approver reject with zero outbound calls", async (t) => {
    const h = await setupHarness(
      t,
      makeTestConfig(),
      standardMock({ "msg-1": gmailMessagePayload("msg-1", { email: "buyer@school.invalid" }) })
    );

    await h.markCrmLogged("msg-1");
    await h.callTool(h.ctx.cron, "brightway_create_approval", {
      gmail_message_id: "msg-1",
      category: "clarification_needed",
      inquiry_summary: "Short question.",
      draft_subject: "Re: Question",
      draft_body: "Could you share more details?",
      create_calendar_event: false,
    });

    const denied = await h.callTool(h.ctx.crmOnlyMember, "brightway_approval_manage", {
      action: "reject",
      request_id: "REQ-001",
    });
    assert.equal(denied.ok, false);
    assert.match(denied.error, /APPROVAL_DENIED/);

    const rejected = await h.callTool(h.ctx.approverB, "brightway_approval_manage", {
      action: "reject",
      request_id: "REQ-001",
      reason: "Will reply personally",
    });
    assert.equal(rejected.ok, true);
    assert.equal(rejected.status, "rejected");
    assert.equal(h.calls.filter((c) => c.url.endsWith("/messages/send")).length, 0);

    const pending = await h.callTool(h.ctx.cron, "brightway_approval_manage", { action: "list_pending" });
    assert.equal(pending.pending_count, 0);
  });

  test("expires stale pending approvals after silence timeout and blocks late approval", async (t) => {
    const h = await setupHarness(
      t,
      makeTestConfig(),
      standardMock({ "msg-1": gmailMessagePayload("msg-1", { email: "buyer@school.invalid" }) })
    );

    await h.markCrmLogged("msg-1");
    await h.callTool(h.ctx.cron, "brightway_create_approval", {
      gmail_message_id: "msg-1",
      category: "billing_finance_handoff",
      inquiry_summary: "Billing question.",
      draft_subject: "Re: Invoice",
      draft_body: "Routing to finance.",
      create_calendar_event: false,
    });

    advanceClock(t, 24 * 3600_000 - 1);
    const early = await h.callTool(h.ctx.cron, "brightway_approval_manage", { action: "expire_stale" });
    assert.equal(early.expired_count, 0);

    advanceClock(t, 1);
    const swept = await h.callTool(h.ctx.cron, "brightway_approval_manage", { action: "expire_stale" });
    assert.equal(swept.expired_count, 1);
    assert.equal(swept.expired[0].request_id, "REQ-001");

    const lateApprove = await h.callTool(h.ctx.approverA, "brightway_approve_and_send", { request_id: "REQ-001" });
    assert.equal(lateApprove.ok, false);
    assert.equal(h.calls.filter((c) => c.url.endsWith("/messages/send")).length, 0);
  });

  test("handles unknown, expired, and already-decided approval requests without side effects", async (t) => {
    const h = await setupHarness(
      t,
      makeTestConfig(),
      standardMock({ "msg-state": gmailMessagePayload("msg-state", { email: "buyer@school.invalid" }) })
    );
    const unknown = await h.callTool(h.ctx.approverA, "brightway_approve_and_send", {
      request_id: "REQ-404",
    });
    assert.equal(unknown.ok, false);
    assert.match(unknown.error, /Unknown approval request/);

    await h.markCrmLogged("msg-state");
    await h.callTool(h.ctx.cron, "brightway_create_approval", {
      gmail_message_id: "msg-state",
      category: "clarification_needed",
      inquiry_summary: "Question.",
      draft_subject: "Re: Question",
      draft_body: "Could you clarify?",
      create_calendar_event: false,
    });
    advanceClock(t, 24 * 3600_000);
    const expired = await h.callTool(h.ctx.approverA, "brightway_approve_and_send", {
      request_id: "REQ-001",
    });
    assert.equal(expired.ok, false);
    assert.match(expired.error, /expired/);
    const rejectExpired = await h.callTool(h.ctx.approverB, "brightway_approval_manage", {
      action: "reject",
      request_id: "REQ-001",
    });
    assert.equal(rejectExpired.ok, false);
    assert.match(rejectExpired.error, /already expired/);
    assert.equal(h.calls.filter((c) => c.url.endsWith("/messages/send")).length, 0);
  });

  test("mark_ignored refuses a message with an active approval and never erases its CRM or approval links", async (t) => {
    const hubspot = fakeHubSpot();
    const h = await setupHarness(t, makeTestConfig(), inquiryMock(hubspot, "msg-ign"));
    await h.callTool(h.ctx.cron, "brightway_crm_log_inquiry", { gmail_message_id: "msg-ign", note_summary: "Question." });
    await h.callTool(h.ctx.cron, "brightway_create_approval", clarificationDraft("msg-ign"));

    const refused = await h.callTool(h.ctx.cron, "brightway_approval_manage", { action: "mark_ignored", gmail_message_id: "msg-ign", reason: "spam" });
    assert.equal(refused.ok, false);
    assert.match(refused.error, /REQ-001/);

    await h.callTool(h.ctx.approverA, "brightway_approval_manage", { action: "reject", request_id: "REQ-001" });
    const ignored = await h.callTool(h.ctx.cron, "brightway_approval_manage", { action: "mark_ignored", gmail_message_id: "msg-ign", reason: "spam" });
    assert.equal(ignored.ok, true);

    const record = JSON.parse(await readFile(h.statePath, "utf8")).processedMessages["msg-ign"];
    assert.equal(record.status, "ignored");
    assert.equal(record.hubspotNoteId, "n-1");
    assert.equal(record.requestId, "REQ-001");
    const relog = await h.callTool(h.ctx.cron, "brightway_crm_log_inquiry", { gmail_message_id: "msg-ign", note_summary: "Question." });
    assert.equal(relog.already_logged, true);
    assert.equal(hubspot.notes.size, 1);
  });
});
