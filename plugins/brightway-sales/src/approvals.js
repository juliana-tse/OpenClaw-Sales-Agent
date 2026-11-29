import { createHash } from "node:crypto";
import { escapeSlack } from "./guards.js";
import { markProcessed } from "./state.js";

// Lowercase hex is valid Google Calendar base32hex, so the key doubles as the event ID.
export function approvalRequestKey(rec) {
  return createHash("sha256").update(`${rec.gmailMessageId}:${rec.requestId}`).digest("hex").slice(0, 32);
}

const ACTIVE_APPROVAL_STATUSES = new Set([
  "pending",
  "sending",
  "email_sent_calendar_pending",
  "approved_sent",
  "email_sent_no_calendar",
]);

export const APPROVAL_CATEGORIES = [
  "new_sales_inquiry",
  "product_question",
  "existing_customer_renewal",
  "existing_opportunity",
  "unhappy_customer_escalation",
  "billing_finance_handoff",
  "clarification_needed",
];

// Gmail reconciliation can lag; only after this long is a missing reply treated as never sent.
export const UNCERTAIN_SEND_GRACE_MS = 15 * 60_000;

export function findActiveApproval(state, gmailMessageId) {
  return Object.values(state.approvals).find(
    (a) => a.gmailMessageId === gmailMessageId && ACTIVE_APPROVAL_STATUSES.has(a.status)
  );
}

export function buildApprovalCard(cfg, record) {
  const slotLines = record.proposedSlots.length
    ? record.proposedSlots.map((s, i) => `  ${i + 1}. ${s.label}`).join("\n")
    : "  (None — no calendar event will be booked)";
  return [
    `*Approval Request \`${record.requestId}\`* (${escapeSlack(record.category)})`,
    `*From:* ${escapeSlack(record.senderName)} <${record.senderEmail}>`,
    `*Summary:* ${escapeSlack(record.inquirySummary).replace(/\s*\n\s*/g, " ")}`,
    `*Proposed 30-min Slots (HKT):*\n${slotLines}`,
    `*Draft Subject:* ${escapeSlack(record.draftSubject)}`,
    `*Draft Reply:*\n\`\`\`\n${escapeSlack(record.draftBody).replace(/`{3,}/g, "'''")}\n\`\`\``,
    `*Action Required:* <@${[...cfg.approverUserIds].join("> or <@")}> — reply \`approve ${record.requestId}\` (optionally with \`slot 1|2|3\`) to send${record.createCalendarEvent ? " & create calendar invite" : ""}, or \`reject ${record.requestId}\`.`,
    `_Expires automatically after ${cfg.approvalTimeoutHours}h of silence (no email sent, no event created)._`,
  ].join("\n");
}

export function normalizeRequestId(raw) {
  return String(raw || "").trim().toUpperCase();
}

export function numberedSlots(record) {
  return record.proposedSlots.map((s, i) => ({ slot_index: i + 1, ...s }));
}

export function expireApproval(state, record, nowMs) {
  record.status = "expired";
  record.decidedAt = new Date(nowMs).toISOString();
  markProcessed(state, record.gmailMessageId, { status: "expired", requestId: record.requestId });
}

export const APPROVER_ONLY_ERROR = "APPROVAL_DENIED: Only designated approvers (Kendall Lo or Michael Tsang) may";
