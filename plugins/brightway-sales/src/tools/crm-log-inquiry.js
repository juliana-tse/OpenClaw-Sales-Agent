import { resolve } from "node:path";
import { canUseSalesTools } from "../access.js";
import { assertNoSensitiveLeak, sanitizeHeaderValue, sanitizeDisplayName } from "../guards.js";
import { withFileLock } from "../files.js";
import { loadState, saveState, markProcessed, recordAudit } from "../state.js";
import { fetchGmailMessage } from "../google.js";
import { hubspotFetch, hubspotFindContactByEmail, inquiryNoteMarker, hubspotFindLoggedNote } from "../hubspot.js";
import { toolResult, requireText } from "./tool-io.js";

export function crmLogInquiryTool(cfg) {
  return {
    name: "brightway_crm_log_inquiry",
    label: "Brightway CRM Log Inquiry",
    description:
      "Look up an inquiry sender in HubSpot by email, create the contact if missing, and log the inquiry as a note (idempotent per gmail_message_id). Only for genuine customer inquiries — never for spam/phishing.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["gmail_message_id", "note_summary"],
      properties: {
        gmail_message_id: {
          type: "string",
          description: "The Gmail message ID of the customer inquiry.",
        },
        firstname: { type: "string", description: "Contact first name (if creating a new contact)." },
        lastname: { type: "string", description: "Contact last name (if creating a new contact)." },
        company: { type: "string", description: "Company/school name (if creating a new contact)." },
        note_summary: {
          type: "string",
          description: "Concise factual summary of the inbound inquiry to log as a HubSpot note.",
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

        // Resolve the sender from Gmail so the model cannot fabricate arbitrary contacts.
        const msg = await fetchGmailMessage(cfg, msgId);
        if (!msg.senderEmail || msg.senderEmail === cfg.mailbox) {
          throw new Error("Could not resolve a valid external sender email from Gmail message.");
        }

        const noteSummary = requireText(params, "note_summary");
        assertNoSensitiveLeak({ note_summary: noteSummary });

        const processed = state.processedMessages[msgId];
        if (processed?.hubspotNoteId) {
          return toolResult({
            ok: true,
            already_logged: true,
            contact_id: processed.hubspotContactId,
            note_id: processed.hubspotNoteId,
            sender_email: msg.senderEmail,
          });
        }

        let contact = processed?.hubspotContactId
          ? { id: processed.hubspotContactId }
          : await hubspotFindContactByEmail(cfg, msg.senderEmail);
        let createdContact = false;
        if (!contact) {
          const nameParts = sanitizeDisplayName(msg.senderName).split(/\s+/).filter(Boolean);
          const firstname = sanitizeDisplayName(params.firstname || nameParts[0] || "");
          const lastname = sanitizeDisplayName(params.lastname || nameParts.slice(1).join(" ") || "");
          const properties = { email: msg.senderEmail, lifecyclestage: "lead" };
          if (firstname) properties.firstname = firstname;
          if (lastname) properties.lastname = lastname;
          if (params.company) properties.company = String(params.company).trim();
          try {
            contact = await hubspotFetch(cfg, "/crm/v3/objects/contacts", { method: "POST", body: { properties } });
            createdContact = true;
          } catch (err) {
            // Search indexing lags creation, so a contact made moments ago can be invisible to search
            const existingId = err.status === 409 && err.message.match(/Existing ID:\s*(\d+)/)?.[1];
            if (!existingId) throw err;
            contact = { id: existingId };
          }
        }

        // Checkpoint the resolved contact before creating the note, so a retry after a failed note
        // request never creates a duplicate contact while HubSpot search indexing catches up.
        // A prior attempt may have created the note without recording it; HubSpot has no idempotency key.
        const priorNote = processed?.noteAttemptedAt ? await hubspotFindLoggedNote(cfg, contact.id, msgId) : null;
        markProcessed(state, msgId, {
          hubspotContactId: contact.id,
          senderEmail: msg.senderEmail,
          contactResolvedAt: new Date().toISOString(),
          noteAttemptedAt: new Date().toISOString(),
        });
        await saveState(cfg, state);

        const noteBody = `[Inbound Email Logged by Brightway Sales Agent ${inquiryNoteMarker(msgId)}\nSubject: ${sanitizeHeaderValue(msg.subject)}\nSummary: ${noteSummary}`;
        const note =
          priorNote ||
          (await hubspotFetch(cfg, "/crm/v3/objects/notes", {
            method: "POST",
            body: {
              properties: { hs_timestamp: new Date().toISOString(), hs_note_body: noteBody },
              associations: [
                {
                  to: { id: contact.id },
                  types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 202 }],
                },
              ],
            },
          }));

        markProcessed(state, msgId, {
          hubspotContactId: contact.id,
          hubspotNoteId: note.id,
          senderEmail: msg.senderEmail,
          loggedAt: new Date().toISOString(),
        });
        await recordAudit(
          cfg,
          state,
          "crm_log_inquiry",
          toolContext,
          true,
          `msg=${msgId} contact=${contact.id} created=${createdContact} note=${note.id}`
        );
        return toolResult({
          ok: true,
          created_contact: createdContact,
          contact_id: contact.id,
          note_id: note.id,
          sender_email: msg.senderEmail,
        });
      });
    },
  };
}
