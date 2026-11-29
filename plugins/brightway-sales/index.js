/**
 * Brightway Academy Sales Agent — Local Scoped OpenClaw Plugin (zero external deps).
 *
 * Security invariants enforced in code:
 *   1. Least-privilege Google surface: read-only Gmail/Calendar + approval-gated send/event creation.
 *      Never exposes Drive/Docs/Sheets/Slides, Gmail delete/trash/modify, or Calendar delete/update.
 *   2. Least-privilege HubSpot surface: bounded search/get (limit <= 10), create contact if missing,
 *      log inquiry note (idempotent by Gmail message ID). Never deletes or bulk-exports.
 *   3. Slack Member-ID RBAC (never display names), in src/access.js:
 *      - CRM reads / workflow tools: crmAllowedUserIds (+ internal cron/owner turns).
 *      - Outbound send + calendar booking + reject: approverUserIds ONLY (verified requesterSenderId).
 *   4. Recipient binding: outbound replies can ONLY go to the real Gmail From address of the
 *      referenced inbound gmail_message_id (no arbitrary To/CC/BCC redirection via prompt injection).
 *      Bound in src/tools/create-approval.js, re-checked in src/tools/approve-and-send.js.
 *   5. Leak/Canary guard, in src/guards.js: blocks internal/canary notes and credential/token patterns
 *      from drafts, outbound emails, calendar events, and shared-channel CRM output.
 */

import { getConfig } from "./src/config.js";
import { inboxScanTool } from "./src/tools/inbox-scan.js";
import { calendarSlotsTool } from "./src/tools/calendar-slots.js";
import { crmLookupTool } from "./src/tools/crm-lookup.js";
import { crmLogInquiryTool } from "./src/tools/crm-log-inquiry.js";
import { createApprovalTool } from "./src/tools/create-approval.js";
import { approveAndSendTool } from "./src/tools/approve-and-send.js";
import { approvalManageTool } from "./src/tools/approval-manage.js";

function registerTool(api, { isVisible, execute, ...tool }) {
  api.registerTool(
    (toolContext) =>
      isVisible(toolContext) ? { ...tool, execute: (_toolCallId, params = {}) => execute(params, toolContext) } : null,
    { name: tool.name, workspaceAccess: false }
  );
}

export default {
  id: "brightway-sales",
  name: "Brightway Sales",
  description: "Scoped Gmail, Google Calendar, HubSpot CRM, and approval-gated tools for Brightway Academy.",

  register(api) {
    const cfg = getConfig(api);
    const tools = [
      inboxScanTool,
      calendarSlotsTool,
      crmLookupTool,
      crmLogInquiryTool,
      createApprovalTool,
      approveAndSendTool,
      approvalManageTool,
    ];
    for (const buildTool of tools) registerTool(api, buildTool(cfg));
  },
};
