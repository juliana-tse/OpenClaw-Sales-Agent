import { getCallerInfo, canUseSalesTools } from "../access.js";
import { appendAuditLocked } from "../state.js";
import { hubspotFetch, COMPANY_PROPERTIES, DEAL_PROPERTIES, hubspotContactWithAssociations } from "../hubspot.js";
import { deliverPrivateCrmReply, formatCrmLookupSummary } from "../slack.js";
import { toolResult } from "./tool-io.js";

async function searchHubSpot(cfg, query, objectType) {
  if (objectType === "contacts") {
    const searchRes = await hubspotFetch(cfg, "/crm/v3/objects/contacts/search", {
      method: "POST",
      body: {
        query,
        limit: 5,
        properties: ["email", "firstname", "lastname", "company", "jobtitle", "lifecyclestage"],
      },
    });
    return Promise.all((searchRes.results || []).slice(0, 5).map((c) => hubspotContactWithAssociations(cfg, c.id)));
  }
  const properties = objectType === "companies" ? COMPANY_PROPERTIES : DEAL_PROPERTIES;
  const searchRes = await hubspotFetch(cfg, `/crm/v3/objects/${objectType}/search`, {
    method: "POST",
    body: { query, limit: 5, properties },
  });
  return (searchRes.results || []).map((r) => ({ id: r.id, ...r.properties }));
}

export function crmLookupTool(cfg) {
  return {
    name: "brightway_crm_lookup",
    label: "Brightway CRM Lookup",
    description:
      "Look up HubSpot contacts, companies, deals, and notes for authorized users ONLY. In shared Slack channels the redacted result goes privately to the requester (Slack DM, ephemeral fallback) and nothing about it is returned here. Bounded search (max 5 results). Never bulk-exports.",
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
      const query = String(params.query || "").trim();
      if (!query) throw new Error("query is required");
      const objectType = params.object_type || "contacts";
      const results = await searchHubSpot(cfg, query, objectType);
      const caller = getCallerInfo(toolContext);

      // Shared channels hold unauthorized members and one shared session context, so CRM data never enters them.
      if (caller.isSlack && caller.isSharedChannel) {
        let deliveredVia;
        try {
          deliveredVia = await deliverPrivateCrmReply(cfg, {
            userId: caller.senderId,
            channelId: caller.nativeChannelId || cfg.salesChannelId,
            text: formatCrmLookupSummary(query, objectType, results),
          });
        } catch (err) {
          await appendAuditLocked(cfg, "crm_lookup", toolContext, false, `${objectType} q=${query} private_delivery_failed`);
          throw err;
        }
        await appendAuditLocked(cfg, "crm_lookup", toolContext, true, `${objectType} q=${query} hits=${results.length} delivered=${deliveredVia}`);
        return toolResult({
          ok: true,
          delivered_privately: deliveredVia,
          instruction:
            "The result was sent privately to the requester. Reply in this channel only to say so; do not mention any customer details or whether a record matched.",
        });
      }

      await appendAuditLocked(cfg, "crm_lookup", toolContext, true, `${objectType} q=${query} hits=${results.length}`);
      return toolResult({ ok: true, object_type: objectType, count: results.length, results });
    },
  };
}
