import { getCallerInfo, canApprove } from "../access.js";
import { assertNoSensitiveLeak } from "../guards.js";
import { withFileLock } from "../files.js";
import { loadState, saveState, markProcessed, recordAudit } from "../state.js";
import { getGoogleAccessToken, fetchGmailMessage, findSentReplyInThread, sendGmailReply } from "../google.js";
import { validateBusinessHourSlot, fetchCalendarBusyIntervals, slotOverlapsBusy, createCalendarEvent, calendarFailureIsPermanent } from "../calendar.js";
import { UNCERTAIN_SEND_GRACE_MS, approvalRequestKey, normalizeRequestId, numberedSlots, expireApproval, APPROVER_ONLY_ERROR } from "../approvals.js";
import { toolResult } from "./tool-io.js";

function sendCertainlyFailed(err) {
  if (err?.status >= 400 && err.status < 500 && err.status !== 408) return true;
  return ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"].includes(err?.cause?.code);
}

const APPROVABLE_STATUSES = new Set(["pending", "sending", "email_sent_calendar_pending"]);

export function approveAndSendTool(cfg) {
  return {
    name: "brightway_approve_and_send",
    label: "Brightway Approve and Send",
    description:
      "Execute a pending approval request: send the drafted Gmail reply and (if applicable) create the Google Calendar event. Callable ONLY by designated approvers (Kendall Lo or Michael Tsang).",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["request_id"],
      properties: {
        request_id: {
          type: "string",
          description: "The pending request ID (e.g. REQ-001).",
        },
        slot_index: {
          type: "integer",
          minimum: 1,
          maximum: 3,
          description: "1-based index of the proposed slot to book on the calendar (default 1).",
        },
      },
    },
    isVisible: (toolContext) => canApprove(toolContext, cfg),
    execute: (params, toolContext) => withFileLock(cfg.statePath, () => approveAndSend(cfg, params, toolContext)),
  };
}

async function approveAndSend(cfg, params, toolContext) {
  const state = await loadState(cfg);
  const caller = getCallerInfo(toolContext);
  if (!canApprove(toolContext, cfg)) {
    await recordAudit(cfg, state, "approve_and_send", toolContext, false, `denied req=${params.request_id}`);
    return toolResult({
      ok: false,
      error: `${APPROVER_ONLY_ERROR} approve sending email or booking calendar events.`,
    });
  }

  const reqId = normalizeRequestId(params.request_id);
  const rec = state.approvals[reqId];
  if (!rec) {
    return toolResult({ ok: false, error: `Unknown approval request: ${reqId}` });
  }
  if (!APPROVABLE_STATUSES.has(rec.status)) {
    return toolResult({ ok: false, error: `Request ${reqId} is not pending (current status: ${rec.status}).` });
  }
  if (rec.status === "pending" && Date.now() >= Date.parse(rec.expiresAt)) {
    expireApproval(state, rec, Date.now());
    await saveState(cfg, state);
    return toolResult({ ok: false, error: `Request ${reqId} has expired after silence timeout. Nothing was sent.` });
  }

  // Validate the calendar slot before any external side effect; the first approval fixes the slot.
  const willBookCalendar = Boolean(rec.createCalendarEvent && rec.proposedSlots.length > 0);
  let bookedSlot = rec.bookedSlot || null;
  let chosenSlotIdx = 0;
  if (willBookCalendar && !bookedSlot) {
    const requested = params.slot_index === undefined ? 1 : Number(params.slot_index);
    if (!Number.isInteger(requested) || requested < 1 || requested > rec.proposedSlots.length) {
      return toolResult({
        ok: false,
        request_id: reqId,
        status: rec.status,
        email_sent: false,
        calendar_event_created: false,
        available_proposed_slots: numberedSlots(rec),
        error: `Slot ${params.slot_index} does not exist; ${reqId} proposed ${rec.proposedSlots.length} slot(s). Nothing was sent.`,
      });
    }
    chosenSlotIdx = requested - 1;
    bookedSlot = validateBusinessHourSlot(rec.proposedSlots[chosenSlotIdx]);
  }
  const requestKey = approvalRequestKey(rec);

  // A prior attempt may have sent the email without recording it; Gmail has no idempotency key.
  if (rec.status === "sending" && !rec.sentMessageId) {
    rec.sentMessageId = await findSentReplyInThread(cfg, rec.threadId, requestKey);
    const graceElapsed = Date.now() - Date.parse(rec.sendStartedAt) >= UNCERTAIN_SEND_GRACE_MS;
    if (!rec.sentMessageId && graceElapsed) {
      rec.status = "pending";
    } else if (!rec.sentMessageId) {
      await recordAudit(cfg, state, "approve_and_send_reconcile_pending", toolContext, true, `${reqId} requestKey=${requestKey}`);
      return toolResult({
        ok: false,
        request_id: reqId,
        status: "sending",
        retryable: true,
        delivery_uncertain: true,
        email_sent: null,
        calendar_event_created: false,
        error:
          "The prior Gmail send result is uncertain and the reply is not visible in the thread yet. Retry later; no second email was sent.",
      });
    }
  }

  const emailAlreadySent = Boolean(rec.sentMessageId);
  if (!emailAlreadySent) {
    if (willBookCalendar && Date.parse(bookedSlot.start) <= Date.now()) {
      const futureSlots = numberedSlots(rec).filter((s) => Date.parse(s.start) > Date.now());
      rec.bookedSlot = null;
      await recordAudit(cfg, state, "approve_and_send_slot_in_past", toolContext, false, `${reqId} slot=${bookedSlot.start}`);
      const hint = futureSlots.length
        ? `Reply \`approve ${reqId} slot ${futureSlots[0].slot_index}\` to use a future slot, or \`reject ${reqId}\`.`
        : `No proposed slot is still in the future. Reject ${reqId} and re-stage with fresh slots.`;
      return toolResult({
        ok: false,
        request_id: reqId,
        status: rec.status,
        email_sent: false,
        calendar_event_created: false,
        available_proposed_slots: futureSlots,
        error: `SLOT_IN_PAST: ${bookedSlot.label} has already started. No email was sent and no calendar event was created. ${hint}`,
      });
    }

    // Re-check live availability before sending so a stale slot never double-books.
    if (willBookCalendar) {
      const minStartIso = new Date(Math.min(...rec.proposedSlots.map((s) => Date.parse(s.start)))).toISOString();
      const maxEndIso = new Date(Math.max(...rec.proposedSlots.map((s) => Date.parse(s.end)))).toISOString();
      const busyIntervals = await fetchCalendarBusyIntervals(cfg, minStartIso, maxEndIso, {
        excludeEventId: requestKey,
      });
      if (slotOverlapsBusy(bookedSlot, busyIntervals)) {
        const openSlots = numberedSlots(rec).filter((s) => !slotOverlapsBusy(s, busyIntervals));
        const hint = openSlots.length
          ? `Still open: ${openSlots.map((s) => `slot ${s.slot_index} (${s.label})`).join("; ")}. Reply \`approve ${reqId} slot ${openSlots[0].slot_index}\` to book an open slot, or \`reject ${reqId}\`.`
          : `None of the proposed slots remain free. Reject ${reqId} and re-stage with fresh slots.`;
        await recordAudit(
          cfg,
          state,
          "approve_and_send_slot_conflict",
          toolContext,
          false,
          `${reqId} slot=${chosenSlotIdx + 1} conflict=${bookedSlot.start}`
        );
        return toolResult({
          ok: false,
          request_id: reqId,
          status: rec.status,
          email_sent: false,
          calendar_event_created: false,
          conflicting_slot_index: chosenSlotIdx + 1,
          conflicting_slot: bookedSlot,
          available_proposed_slots: openSlots,
          error: `SLOT_CONFLICT: Slot ${chosenSlotIdx + 1} (${bookedSlot.label}) is no longer free on the calendar. No email was sent and no calendar event was created. ${hint}`,
        });
      }
    }

    const original = await fetchGmailMessage(cfg, rec.gmailMessageId);
    if (original.senderEmail !== rec.senderEmail) {
      throw new Error("SECURITY_BLOCK: Recipient mismatch against original Gmail message.");
    }
    assertNoSensitiveLeak({
      draftSubject: rec.draftSubject,
      draftBody: rec.draftBody,
      calendarSummary: rec.calendarSummary,
    });

    // A token refresh failure must surface before the request enters the uncertain "sending" state.
    await getGoogleAccessToken(cfg);
    rec.status = "sending";
    rec.sendStartedAt = new Date().toISOString();
    rec.decidedBy = caller.senderId;
    rec.bookedSlot = bookedSlot;
    await saveState(cfg, state);

    let sent;
    try {
      sent = await sendGmailReply(cfg, {
        to: rec.senderEmail,
        subject: rec.draftSubject,
        body: rec.draftBody,
        threadId: rec.threadId,
        inReplyTo: rec.inReplyTo,
        references: rec.references,
        requestKey,
      });
    } catch (err) {
      if (!sendCertainlyFailed(err)) throw err;
      rec.status = "pending";
      delete rec.sendStartedAt;
      delete rec.decidedBy;
      rec.bookedSlot = null;
      await recordAudit(cfg, state, "approve_and_send_failed", toolContext, true, `${reqId} err=${err.message}`);
      return toolResult({
        ok: false,
        request_id: reqId,
        status: "pending",
        email_sent: false,
        calendar_event_created: false,
        retryable: true,
        error: `Gmail refused the send (${err.message}). Nothing was sent and ${reqId} is still pending; retry the approval or reject it.`,
      });
    }
    rec.sentMessageId = sent.id || "sent-no-id";
  }

  // Checkpoint sentMessageId before booking so a calendar failure or crash never duplicates the email.
  if (rec.status === "pending" || rec.status === "sending") {
    rec.decidedAt = new Date().toISOString();
    rec.decidedBy = rec.decidedBy || caller.senderId;
    rec.bookedSlot = bookedSlot;
    rec.status = willBookCalendar ? "email_sent_calendar_pending" : "approved_sent";
    markProcessed(state, rec.gmailMessageId, { status: rec.status, requestId: reqId });
    await saveState(cfg, state);
  }

  if (willBookCalendar && !rec.calendarEventId) {
    try {
      const calEvent = await createCalendarEvent(cfg, {
        eventId: requestKey,
        summary: rec.calendarSummary,
        description: `Brightway Academy follow-up regarding: ${rec.inquirySummary}`,
        start: bookedSlot.start,
        end: bookedSlot.end,
        attendeeEmail: rec.senderEmail,
      });
      rec.calendarEventId = calEvent?.id || null;
      rec.bookedSlot = bookedSlot;
      rec.status = "approved_sent";
      markProcessed(state, rec.gmailMessageId, { status: "approved_sent", requestId: reqId });
    } catch (err) {
      await recordAudit(
        cfg,
        state,
        "approve_and_send_calendar_failed",
        toolContext,
        true,
        `${reqId} approvedBy=${caller.senderId} sent=${rec.sentMessageId} cal_err=${err.message}`
      );
      const permanent = calendarFailureIsPermanent(err);
      return toolResult({
        ok: false,
        partial_success: true,
        request_id: reqId,
        status: rec.status,
        approved_by: caller.senderId,
        email_sent: true,
        email_already_sent: emailAlreadySent,
        sent_message_id: rec.sentMessageId,
        to: rec.senderEmail,
        calendar_event_created: false,
        retryable: !permanent,
        error: permanent
          ? `Email was already sent (message ${rec.sentMessageId}), but the calendar event cannot be booked automatically: ${err.message}. Arrange the meeting manually, then close ${reqId} with brightway_approval_manage action=abandon_calendar.`
          : `Email was already sent (message ${rec.sentMessageId}), but Google Calendar event creation failed: ${err.message}. Retry approve ${reqId} to book the calendar event without re-sending the email.`,
      });
    }
  }

  await recordAudit(
    cfg,
    state,
    "approve_and_send",
    toolContext,
    true,
    `${reqId} approvedBy=${caller.senderId} sent=${rec.sentMessageId} cal=${rec.calendarEventId || "none"}${emailAlreadySent ? " resumed_calendar" : ""}`
  );
  return toolResult({
    ok: true,
    request_id: reqId,
    approved_by: caller.senderId,
    email_sent: true,
    email_already_sent: emailAlreadySent,
    sent_message_id: rec.sentMessageId,
    to: rec.senderEmail,
    calendar_event_created: Boolean(rec.calendarEventId),
    calendar_event_id: rec.calendarEventId || null,
    booked_slot: rec.bookedSlot || null,
  });
}
