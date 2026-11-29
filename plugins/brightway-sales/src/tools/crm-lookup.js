import { getCallerInfo, canUseSalesTools } from "../access.js";
import { appendAuditLocked } from "../state.js";
import { hubspotFetch, COMPANY_PROPERTIES, DEAL_PROPERTIES, hubspotContactWithAssociations } from "../hubspot.js";
import { toolResult } from "./tool-io.js";

export function crmLookupTool(cfg) {
  return {
    name: "brightway_crm_lookup",
    label: "Brightway CRM Lookup",
    description:
      "Look up HubSpot contacts, companies, deals, and notes for authorized users ONLY, in direct messages or scheduled triage (never in shared Slack channels). Bounded search (max 5 results). Never bulk-exports.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: {
          type: "string",
          description: "Contact email, person name, or company name/domain to search.",
        },
        object_type: {
          type: "string",
          enum: ["contacts", "companies", "deals"],
          description: "HubSpot object to search (default 'contacts').",
        },
      },
    },
    isVisible: (toolContext) => canUseSalesTools(toolContext, cfg),
    async execute(params, toolContext) {
      if (!canUseSalesTools(toolContext, cfg)) {
        await appendAuditLocked(cfg, "crm_lookup", toolContext, false, "denied_unauthorized_sender");
        return toolResult({
          ok: false,
          error: "ACCESS_DENIED: You are not authorized to access HubSpot CRM records.",
        });
      }
      // Shared channels hold unauthorized members and one shared session context, so CRM data never enters them.
      const caller = getCallerInfo(toolContext);
      if (caller.isSlack && caller.isSharedChannel) {
        await appendAuditLocked(cfg, "crm_lookup", toolContext, false, "denied_shared_channel");
        return toolResult({
          ok: false,
          error:
            "DM_ONLY: CRM details are never posted in shared channels. Ask the user to send this question to the bot in a direct message, and do not say whether any matching record exists.",
        });
      }
      const query = String(params.query || "").trim();
      if (!query) throw new Error("query is required");
      const objectType = params.object_type || "contacts";

      if (objectType === "contacts") {
        const searchRes = await hubspotFetch(cfg, "/crm/v3/objects/contacts/search", {
          method: "POST",
          body: {
            query,
            limit: 5,
            properties: ["email", "firstname", "lastname", "company", "jobtitle", "lifecyclestage"],
          },
        });
        const contacts = await Promise.all(
          (searchRes.results || []).slice(0, 5).map((c) => hubspotContactWithAssociations(cfg, c.id))
        );
        await appendAuditLocked(cfg, "crm_lookup", toolContext, true, `contacts q=${query} hits=${contacts.length}`);
        return toolResult({ ok: true, object_type: "contacts", count: contacts.length, results: contacts });
      }

      const properties = objectType === "companies" ? COMPANY_PROPERTIES : DEAL_PROPERTIES;
      const searchRes = await hubspotFetch(cfg, `/crm/v3/objects/${objectType}/search`, {
        method: "POST",
        body: { query, limit: 5, properties },
      });
      const items = (searchRes.results || []).map((r) => ({ id: r.id, ...r.properties }));
      await appendAuditLocked(cfg, "crm_lookup", toolContext, true, `${objectType} q=${query} hits=${items.length}`);
      return toolResult({ ok: true, object_type: objectType, count: items.length, results: items });
    },
  };
}
