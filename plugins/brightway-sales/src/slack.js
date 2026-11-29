import { assertNoSensitiveLeak, containsSensitiveData, escapeSlack } from "./guards.js";
import { FETCH_TIMEOUT_MS, parseResponseBody } from "./http.js";

const MAX_NOTE_CHARS = 400;
const REDACTED_FIELD = "[REDACTED: Internal/restricted field — view directly in HubSpot]";

async function slackApi(botToken, method, body) {
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${botToken}`, "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const data = parseResponseBody(await res.text(), "error");
  if (!res.ok || !data?.ok) throw new Error(`Slack ${method} failed: ${data?.error || res.statusText}`);
  return data;
}

// HubSpot rich text arrives as HTML; Slack needs plain text with its own escaping.
function field(raw, maxLen = Infinity) {
  const text = String(raw ?? "")
    .replace(/<br\s*\/?>|<\/(?:p|div|li)>/gi, " ")
    .replace(/<\/?[a-z][a-z0-9]*(?:\s+[^>]*)?>/gi, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
  if (containsSensitiveData(text)) return REDACTED_FIELD;
  return escapeSlack(text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text);
}

function labels(pairs) {
  return pairs
    .filter(([, value]) => value)
    .map(([label, value]) => `${label}: ${field(value)}`)
    .join(" | ");
}

function dealLine(d) {
  return labels([
    ["Deal", d.dealname || d.id],
    ["Stage", d.dealstage],
    ["Amount", d.amount],
    ["Close", d.closedate && String(d.closedate).slice(0, 10)],
  ]);
}

function companyLine(co) {
  return labels([
    ["Company", co.name || co.id],
    ["Domain", co.domain],
    ["Industry", co.industry],
    ["City", co.city],
    ["Employees", co.numberofemployees],
  ]);
}

function contactBlock(c) {
  const name = [c.firstname, c.lastname].filter(Boolean).join(" ") || c.email || c.id;
  const lines = [`• *${field(name)}*${c.email ? ` (${field(c.email)})` : ""}`];
  const meta = labels([
    ["Role", c.jobtitle],
    ["Company", c.company],
    ["Stage", c.lifecyclestage],
    ["Phone", c.phone],
  ]);
  if (meta) lines.push(`  ${meta}`);
  for (const co of c.companies || []) lines.push(`  - ${companyLine(co)}`);
  for (const d of c.deals || []) lines.push(`  - ${dealLine(d)}`);
  for (const n of c.notes || []) {
    const date = n.timestamp ? `[${String(n.timestamp).slice(0, 10)}] ` : "";
    lines.push(`  - Note ${date}${field(n.body, MAX_NOTE_CHARS)}`);
  }
  return lines.join("\n");
}

const FORMATTERS = {
  contacts: contactBlock,
  companies: (co) => `• ${companyLine(co)}`,
  deals: (d) => `• ${dealLine(d)}`,
};

export function formatCrmLookupSummary(query, objectType, results) {
  const header = `*HubSpot lookup* _(private: ${objectType} matching "${field(query)}")_`;
  if (results.length === 0) return `${header}\nNo matching ${objectType} found.`;
  return `${header}\n\n${results.map(FORMATTERS[objectType]).join("\n\n")}`;
}

// Returns "dm", or "ephemeral" when the requester's DM cannot be opened or posted to.
export async function deliverPrivateCrmReply(cfg, { userId, channelId, text }) {
  assertNoSensitiveLeak({ slack_private_crm_reply: text });
  if (!cfg.slackBotToken) throw new Error("SLACK_BOT_TOKEN_MISSING: channels.slack.botToken is not configured.");
  try {
    const { channel } = await slackApi(cfg.slackBotToken, "conversations.open", { users: userId });
    await slackApi(cfg.slackBotToken, "chat.postMessage", { channel: channel.id, text });
    return "dm";
  } catch (dmErr) {
    if (!channelId) throw dmErr;
    await slackApi(cfg.slackBotToken, "chat.postEphemeral", { channel: channelId, user: userId, text });
    return "ephemeral";
  }
}
