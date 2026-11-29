#!/usr/bin/env node
/**
 * Read-only HubSpot CRM helper.
 *
 *   node hubspot.js contacts|companies|deals list [--limit N] [--properties a,b]
 *   node hubspot.js contacts|companies|deals search --query TEXT [--limit N]
 *   node hubspot.js contacts|companies|deals get --id ID [--properties a,b]
 *
 * Auth: HUBSPOT_ACCESS_TOKEN
 */

const BASE = "https://api.hubapi.com";
const FETCH_TIMEOUT_MS = 30_000;

const OBJECTS = {
  contacts: "contacts",
  companies: "companies",
  deals: "deals",
};

const DEFAULT_PROPERTIES = {
  contacts: "email,firstname,lastname,company,lifecyclestage",
  companies: "name,domain,industry",
  deals: "dealname,amount,dealstage,closedate",
};

function token() {
  const value = process.env.HUBSPOT_ACCESS_TOKEN;
  if (!value) {
    console.error("HUBSPOT_ACCESS_TOKEN is not set");
    process.exit(1);
  }
  return value;
}

function usage() {
  console.log(`Usage:
  hubspot.js contacts|companies|deals list [--limit N] [--properties a,b]
  hubspot.js contacts|companies|deals search --query TEXT [--limit N]
  hubspot.js contacts|companies|deals get --id ID [--properties a,b]`);
}

function parseArgs(argv) {
  const [resource, action, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = rest[i + 1];
    if (!next || next.startsWith("--")) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return { resource, action, flags };
}

async function hubspot(path, { method = "GET", body } = {}) {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token()}`,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { message: text };
    }
  }
  if (!response.ok) {
    const message = data?.message || response.statusText;
    throw new Error(`HubSpot ${response.status}: ${message}`);
  }
  return data;
}

async function list(type, flags) {
  const params = new URLSearchParams({
    limit: String(flags.limit || 10),
    properties: flags.properties || DEFAULT_PROPERTIES[type],
  });
  return hubspot(`/crm/v3/objects/${type}?${params}`);
}

async function search(type, flags) {
  const query = flags.query || flags.q;
  if (!query) throw new Error("--query is required");
  return hubspot(`/crm/v3/objects/${type}/search`, {
    method: "POST",
    body: {
      query,
      limit: Number(flags.limit || 10),
      properties: String(flags.properties || DEFAULT_PROPERTIES[type]).split(","),
    },
  });
}

async function getOne(type, flags) {
  if (!flags.id) throw new Error("--id is required");
  const params = new URLSearchParams({
    properties: flags.properties || DEFAULT_PROPERTIES[type],
  });
  return hubspot(`/crm/v3/objects/${type}/${encodeURIComponent(flags.id)}?${params}`);
}

async function main() {
  const { resource, action, flags } = parseArgs(process.argv.slice(2));
  if (!resource || resource === "help" || resource === "--help" || flags.help) {
    usage();
    return;
  }
  const type = OBJECTS[resource];
  if (!type) throw new Error(`Unknown resource: ${resource}`);

  let data;
  if (action === "list") data = await list(type, flags);
  else if (action === "search") data = await search(type, flags);
  else if (action === "get") data = await getOne(type, flags);
  else throw new Error(`Unknown action: ${action || "(missing)"}`);

  console.log(JSON.stringify(data, null, 2));
}

main().catch((err) => {
  console.error(err.message || String(err));
  process.exit(1);
});
