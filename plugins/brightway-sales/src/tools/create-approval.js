import { canUseSalesTools } from "../access.js";
import { assertNoSensitiveLeak, sanitizeHeaderValue, sanitizeDisplayName } from "../guards.js";
import { withFileLock } from "../files.js";
import { loadState, markProcessed, recordAudit } from "../state.js";
import { fetchGmailMessage } from "../google.js";
import { validateFutureBusinessHourSlot } from "../calendar.js";
import { APPROVAL_CATEGORIES, findActiveApproval, buildApprovalCard } from "../approvals.js";
import { toolResult, requireText } from "./tool-io.js";

export function createApprovalTool(cfg) {
  return {
    name: "brightway_create_approval",
    label: "Brightway Create Approval Request",
    description:
      "Stage a drafted reply and proposed 30-minute HKT calendar slots in local pending state and return a sanitized approval card to post in #sales-agent. Requires brightway_crm_log_inquiry to have logged the same gmail_message_id first. Does NOT send email or create a calendar event.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["gmail_message_id", "category", "inquiry_summary", "draft_subject", "draft_body"],
      properties: {
        gmail_message_id: {
          type: "string",
          description: "The Gmail message ID being replied to. Recipient email is bound directly from this message's From header.",
        },
        category: {
          type: "string",
          enum: APPROVAL_CATEGORIES,
        },
        inquiry_summary: {
          type: "string",
          description: "Brief 1-2 sentence summary of what the sender asked (NO extra CRM dumps or internal notes).",
        },
        draft_subject: { type: "string", description: "Proposed email reply Subject." },
        draft_body: { type: "string", description: "Proposed plain-text email reply body." },
        proposed_slots: {
          type: "array",
          description: "2-3 proposed 30-minute HKT meeting slots from brightway_calendar_slots (omit or empty if no meeting is being booked).",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["start", "end"],
            properties: {
              start: { type: "string" },
              end: { type: "string" },
              label: { type: "string" },
            },
          },
        },
        create_calendar_event: {
          type: "boolean",
          description: "Whether approving should also create a Google Calendar event (true when meeting slots are proposed).",
        },
        calendar_summary: {
          type: "string",
          description: "Title for the calendar event if created on approval (e.g. 'Brightway Academy Intro Call - Carlos Reyes').",
        },
      },
    },
    isVisible: (toolContext) => canUseSalesTools(toolContext, cfg),
    async execute(params, toolContext) {
      if (!canUseSalesTools(toolContext, cfg)) {
        return toolResult({ ok: false, error: "ACCESS_DENIED" });
      }
      return withFileLock(cfg.statePath, async () => {
        const state = await loadState(cfg);
        const msgId = String(params.gmail_message_id || "").trim();
        if (!msgId) throw new Error("gmail_message_id is required");

        const existing = findActiveApproval(state, msgId);
        if (existing) {
          return toolResult({
            ok: true,
            already_exists: true,
            request_id: existing.requestId,
            status: existing.status,
            expires_at: existing.expiresAt,
            approval_card: existing.status === "pending" ? buildApprovalCard(cfg, existing) : null,
          });
        }

        if (!APPROVAL_CATEGORIES.includes(params.category)) {
          throw new Error(`Unsupported category: ${String(params.category).slice(0, 60)}`);
        }
        const inquirySummary = requireText(params, "inquiry_summary");
        const draftSubject = requireText(params, "draft_subject");
        const draftBody = requireText(params, "draft_body");

        // The recipient is bound to the Gmail From header, never to model input.
        const msg = await fetchGmailMessage(cfg, msgId);
        if (!msg.senderEmail || msg.senderEmail === cfg.mailbox) {
          throw new Error("Cannot create approval: invalid sender email on Gmail message.");
        }

        const safeSenderName = sanitizeDisplayName(msg.senderName) || msg.senderEmail;
        assertNoSensitiveLeak({
          sender_name: safeSenderName,
          inquiry_summary: inquirySummary,
          draft_subject: draftSubject,
          draft_body: draftBody,
          calendar_summary: params.calendar_summary || "",
        });

        const proposedSlots = (params.proposed_slots || []).map(validateFutureBusinessHourSlot);
        const createCalendarEvent = Boolean(params.create_calendar_event ?? proposedSlots.length > 0);
        if (createCalendarEvent && proposedSlots.length === 0) {
          throw new Error("create_calendar_event is true but proposed_slots is empty.");
        }
        const crmLog = state.processedMessages[msgId];
        if (!crmLog?.hubspotNoteId) {
          throw new Error(
            "CRM_NOT_LOGGED: Call brightway_crm_log_inquiry for this gmail_message_id first; every staged reply must have its inquiry logged in HubSpot."
          );
        }

        const requestId = `REQ-${String(state.nextSeq).padStart(3, "0")}`;
        state.nextSeq += 1;
        const now = Date.now();
        const record = {
          requestId,
          status: "pending",
          gmailMessageId: msg.id,
          threadId: msg.threadId,
          inReplyTo: msg.messageIdHeader,
          references: msg.referencesHeader,
          senderName: safeSenderName,
          senderEmail: msg.senderEmail,
          category: params.category,
          inquirySummary,
          draftSubject: sanitizeHeaderValue(draftSubject),
          draftBody,
          proposedSlots,
          createCalendarEvent,
          calendarSummary: sanitizeHeaderValue(params.calendar_summary || `Brightway Academy Call — ${safeSenderName}`),
          hubspotContactId: crmLog.hubspotContactId || null,
          createdAt: new Date(now).toISOString(),
          expiresAt: new Date(now + cfg.approvalTimeoutHours * 3600_000).toISOString(),
        };

        state.approvals[requestId] = record;
        markProcessed(state, msgId, { status: "pending_approval", requestId, processedAt: record.createdAt });
        await recordAudit(cfg, state, "create_approval", toolContext, true, `${requestId} to=${record.senderEmail}`);

        return toolResult({
          ok: true,
          request_id: requestId,
          status: "pending",
          expires_at: record.expiresAt,
          approval_card: buildApprovalCard(cfg, record),
        });
      });
    },
  };
}
