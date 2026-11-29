import { getCallerInfo, canUseSalesTools, canApprove } from "../access.js";
import { withFileLock } from "../files.js";
import { loadState, markProcessed, recordAudit } from "../state.js";
import { findSentReplyInThread } from "../google.js";
import { UNCERTAIN_SEND_GRACE_MS, approvalRequestKey, findActiveApproval, normalizeRequestId, expireApproval, APPROVER_ONLY_ERROR } from "../approvals.js";
import { toolResult } from "./tool-io.js";

function listPending(cfg, state, _params, toolContext) {
  if (!canUseSalesTools(toolContext, cfg)) {
    return toolResult({ ok: false, error: "ACCESS_DENIED" });
  }
  const approvals = Object.values(state.approvals);
  const pending = approvals
    .filter((a) => a.status === "pending")
    .map((a) => ({
      request_id: a.requestId,
      sender_name: a.senderName,
      sender_email: a.senderEmail,
      category: a.category,
      inquiry_summary: a.inquirySummary,
      proposed_slots: a.proposedSlots,
      created_at: a.createdAt,
      expires_at: a.expiresAt,
    }));
  const needsAttention = approvals
    .filter((a) => a.status === "sending" || a.status === "email_sent_calendar_pending")
    .map((a) => ({
      request_id: a.requestId,
      status: a.status,
      sender_email: a.senderEmail,
      send_started_at: a.sendStartedAt || null,
      booked_slot: a.bookedSlot || null,
    }));
  return toolResult({ ok: true, pending_count: pending.length, pending, needs_attention: needsAttention });
}

async function rejectApproval(cfg, state, params, toolContext) {
  if (!canApprove(toolContext, cfg)) {
    await recordAudit(cfg, state, "reject_draft", toolContext, false, `denied req=${params.request_id}`);
    return toolResult({ ok: false, error: `${APPROVER_ONLY_ERROR} reject or approve drafts.` });
  }
  const caller = getCallerInfo(toolContext);
  const reqId = normalizeRequestId(params.request_id);
  const rec = state.approvals[reqId];
  if (!rec) return toolResult({ ok: false, error: `Unknown request: ${reqId}` });
  if (rec.status === "email_sent_calendar_pending") {
    return toolResult({
      ok: false,
      error: `Request ${reqId} already sent its email; only the calendar event is outstanding. Retry the approval to book it, or use action=abandon_calendar to close it without a calendar event.`,
    });
  }
  if (rec.status === "sending") {
    const sentId = await findSentReplyInThread(cfg, rec.threadId, approvalRequestKey(rec));
    if (sentId) {
      return toolResult({
        ok: false,
        error: `Request ${reqId} cannot be rejected: its email was already delivered (message ${sentId}). Retry the approval to finish recording it.`,
      });
    }
    const graceEndsMs = Date.parse(rec.sendStartedAt) + UNCERTAIN_SEND_GRACE_MS;
    if (Date.now() < graceEndsMs) {
      return toolResult({
        ok: false,
        error: `Request ${reqId} has an uncertain Gmail send in progress and the reply is not visible yet. Try again after ${new Date(graceEndsMs).toISOString()}.`,
      });
    }
  } else if (rec.status !== "pending") {
    return toolResult({ ok: false, error: `Request ${reqId} is already ${rec.status}.` });
  }
  rec.status = "rejected";
  rec.decidedAt = new Date().toISOString();
  rec.decidedBy = caller.senderId;
  rec.reason = String(params.reason || "Rejected by approver").slice(0, 200);
  markProcessed(state, rec.gmailMessageId, { status: "rejected", requestId: reqId });
  await recordAudit(cfg, state, "reject_draft", toolContext, true, `${reqId} by=${caller.senderId}`);
  return toolResult({
    ok: true,
    request_id: reqId,
    status: "rejected",
    rejected_by: caller.senderId,
    message: `Draft ${reqId} rejected. No email was sent and no calendar event was created.`,
  });
}

async function abandonCalendar(cfg, state, params, toolContext) {
  if (!canApprove(toolContext, cfg)) {
    await recordAudit(cfg, state, "abandon_calendar", toolContext, false, `denied req=${params.request_id}`);
    return toolResult({ ok: false, error: `${APPROVER_ONLY_ERROR} close an approval without its calendar event.` });
  }
  const caller = getCallerInfo(toolContext);
  const reqId = normalizeRequestId(params.request_id);
  const rec = state.approvals[reqId];
  if (!rec) return toolResult({ ok: false, error: `Unknown request: ${reqId}` });
  if (rec.status !== "email_sent_calendar_pending") {
    return toolResult({
      ok: false,
      error: `Request ${reqId} is ${rec.status}; abandon_calendar only applies after the email was sent and the calendar event is still outstanding.`,
    });
  }
  rec.status = "email_sent_no_calendar";
  rec.calendarAbandonedAt = new Date().toISOString();
  rec.calendarAbandonedBy = caller.senderId;
  rec.reason = String(params.reason || "Calendar event abandoned by approver").slice(0, 200);
  markProcessed(state, rec.gmailMessageId, { status: rec.status, requestId: reqId });
  await recordAudit(cfg, state, "abandon_calendar", toolContext, true, `${reqId} by=${caller.senderId}`);
  return toolResult({
    ok: true,
    request_id: reqId,
    status: rec.status,
    message: `${reqId} closed. The email was already sent (message ${rec.sentMessageId}); no calendar event was created.`,
  });
}

async function expireStale(cfg, state, _params, toolContext) {
  if (!canUseSalesTools(toolContext, cfg)) {
    return toolResult({ ok: false, error: "ACCESS_DENIED" });
  }
  const now = Date.now();
  const expired = [];
  for (const rec of Object.values(state.approvals)) {
    if (rec.status !== "pending" || now < Date.parse(rec.expiresAt)) continue;
    expireApproval(state, rec, now);
    expired.push({
      request_id: rec.requestId,
      sender_name: rec.senderName,
      sender_email: rec.senderEmail,
      expired_at: rec.decidedAt,
    });
  }
  if (expired.length > 0) {
    await recordAudit(cfg, state, "expire_stale", toolContext, true, `expired=${expired.map((e) => e.request_id).join(",")}`);
  }
  return toolResult({
    ok: true,
    expired_count: expired.length,
    expired,
    note: expired.length
      ? "No email was sent and no calendar event was created for expired requests. Post a brief notice in #sales-agent."
      : "No pending requests have expired.",
  });
}

async function markIgnored(cfg, state, params, toolContext) {
  if (!canUseSalesTools(toolContext, cfg)) {
    return toolResult({ ok: false, error: "ACCESS_DENIED" });
  }
  const msgId = String(params.gmail_message_id || "").trim();
  if (!msgId) throw new Error("gmail_message_id is required");
  const active = findActiveApproval(state, msgId);
  if (active) {
    return toolResult({
      ok: false,
      error: `Message ${msgId} already has approval ${active.requestId} (${active.status}); reject it before marking the message ignored.`,
    });
  }
  const reason = params.reason || "non-inquiry";
  markProcessed(state, msgId, {
    status: "ignored",
    reason: String(reason).slice(0, 120),
    processedAt: new Date().toISOString(),
  });
  await recordAudit(cfg, state, "mark_ignored", toolContext, true, `msg=${msgId} reason=${reason}`);
  return toolResult({ ok: true, gmail_message_id: msgId, status: "ignored" });
}

const APPROVAL_MANAGE_ACTIONS = {
  list_pending: listPending,
  reject: rejectApproval,
  abandon_calendar: abandonCalendar,
  expire_stale: expireStale,
  mark_ignored: markIgnored,
};

export function approvalManageTool(cfg) {
  return {
    name: "brightway_approval_manage",
    label: "Brightway Approval Manage",
    description:
      "Manage approval queue and ignored emails: list pending approvals (plus sends needing attention), reject a pending draft (approvers only), close a sent request whose calendar event cannot be booked (abandon_calendar, approvers only), expire timed-out pending drafts, or mark spam/phishing emails as ignored.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: Object.keys(APPROVAL_MANAGE_ACTIONS),
        },
        request_id: {
          type: "string",
          description: "Required for action='reject' and action='abandon_calendar'.",
        },
        gmail_message_id: {
          type: "string",
          description: "Required for action='mark_ignored'.",
        },
        reason: {
          type: "string",
          description: "Short reason (e.g. 'spam', 'phishing', or rejection note).",
        },
      },
    },
    isVisible: (toolContext) => canUseSalesTools(toolContext, cfg),
    execute: (params, toolContext) =>
      withFileLock(cfg.statePath, async () => {
        const state = await loadState(cfg);
        if (!Object.hasOwn(APPROVAL_MANAGE_ACTIONS, params.action)) {
          throw new Error(`Unsupported action: ${params.action}`);
        }
        return APPROVAL_MANAGE_ACTIONS[params.action](cfg, state, params, toolContext);
      }),
  };
}
