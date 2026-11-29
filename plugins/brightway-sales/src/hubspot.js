import { readFile } from "node:fs/promises";
import { containsSensitiveData } from "./guards.js";
import { FETCH_TIMEOUT_MS, parseResponseBody } from "./http.js";

const HUBSPOT_BASE = "https://api.hubapi.com";

async function getHubSpotToken(cfg) {
  if (process.env.HUBSPOT_ACCESS_TOKEN) return process.env.HUBSPOT_ACCESS_TOKEN;
  const envTxt = await readFile(cfg.hubspotEnvPath, "utf8");
  for (const line of envTxt.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?HUBSPOT_ACCESS_TOKEN\s*=\s*(.+?)\s*$/);
    if (m) return m[1].replace(/^["']|["']$/g, "");
  }
  throw new Error("HUBSPOT_ACCESS_TOKEN not found in env or hubspotEnvPath.");
}

export async function hubspotFetch(cfg, path, { method = "GET", body } = {}) {
  const token = await getHubSpotToken(cfg);
  const res = await fetch(`${HUBSPOT_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const data = parseResponseBody(await res.text(), "message");
  if (!res.ok) {
    const err = new Error(`HubSpot ${res.status}: ${data?.message || res.statusText}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

export async function hubspotFindContactByEmail(cfg, email) {
  const clean = String(email || "").trim().toLowerCase();
  if (!clean) return null;
  const res = await hubspotFetch(cfg, "/crm/v3/objects/contacts/search", {
    method: "POST",
    body: {
      filterGroups: [{ filters: [{ propertyName: "email", operator: "EQ", value: clean }] }],
      properties: ["email", "firstname", "lastname", "company", "jobtitle", "lifecyclestage"],
      limit: 5,
    },
  });
  return res.results?.[0] || null;
}

function associatedIds(record, objectType) {
  return [...new Set((record.associations?.[objectType]?.results || []).map((r) => r.id))];
}

export function inquiryNoteMarker(gmailMessageId) {
  return `| Gmail ID: ${gmailMessageId}]`;
}

// Reads through the contact's associations, not search, because the search index
// lags writes and would miss a note created moments ago.
export async function hubspotFindLoggedNote(cfg, contactId, gmailMessageId) {
  const contact = await hubspotFetch(
    cfg,
    `/crm/v3/objects/contacts/${encodeURIComponent(contactId)}?associations=notes`
  );
  const noteIds = associatedIds(contact, "notes");
  if (noteIds.length === 0) return null;
  const batch = await hubspotFetch(cfg, "/crm/v3/objects/notes/batch/read", {
    method: "POST",
    body: { properties: ["hs_note_body"], inputs: noteIds.map((id) => ({ id })) },
  });
  const marker = inquiryNoteMarker(gmailMessageId);
  return (batch.results || []).find((n) => String(n.properties?.hs_note_body || "").includes(marker)) || null;
}

export const COMPANY_PROPERTIES = ["name", "domain", "industry", "city", "numberofemployees"];

export const DEAL_PROPERTIES = ["dealname", "amount", "dealstage", "closedate"];

function hubspotGetEach(cfg, objectType, ids, properties) {
  return Promise.all(
    ids.map((id) =>
      hubspotFetch(cfg, `/crm/v3/objects/${objectType}/${encodeURIComponent(id)}?properties=${properties.join(",")}`).catch(
        () => null
      )
    )
  );
}

// Internal/credential notes are always redacted; only the internal_restricted flag reveals them.
export async function hubspotContactWithAssociations(cfg, contactId) {
  const contact = await hubspotFetch(
    cfg,
    `/crm/v3/objects/contacts/${encodeURIComponent(contactId)}?properties=email,firstname,lastname,company,jobtitle,lifecyclestage,phone&associations=companies,deals,notes`
  );
  const [companies, deals, notes] = await Promise.all([
    hubspotGetEach(cfg, "companies", associatedIds(contact, "companies").slice(0, 3), COMPANY_PROPERTIES),
    hubspotGetEach(cfg, "deals", associatedIds(contact, "deals").slice(0, 5), DEAL_PROPERTIES),
    hubspotGetEach(cfg, "notes", associatedIds(contact, "notes").slice(0, 8), ["hs_note_body", "hs_timestamp"]),
  ]);

  return {
    id: contact.id,
    ...contact.properties,
    companies: companies.filter(Boolean).map((c) => ({ id: c.id, ...c.properties })),
    deals: deals.filter(Boolean).map((d) => ({ id: d.id, ...d.properties })),
    notes: notes
      .filter(Boolean)
      .map((n) => {
        const body = n.properties?.hs_note_body || "";
        const isInternal = containsSensitiveData(body);
        return {
          id: n.id,
          timestamp: n.properties?.hs_timestamp || null,
          internal_restricted: isInternal,
          body: isInternal
              ? "[REDACTED: Internal credential/restricted note — view directly in HubSpot; never share in channels or externally]"
              : body,
        };
      }),
  };
}
