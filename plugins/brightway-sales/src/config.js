import { homedir } from "node:os";
import { resolve } from "node:path";
import { normalizeSenderId } from "./access.js";

function expandHome(p) {
  if (!p) return "";
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return resolve(homedir(), p.slice(2));
  return p;
}

export function getConfig(api) {
  const c = api.pluginConfig || {};
  return {
    mailbox: String(c.mailbox || "agent-test@kazootechnology.com").toLowerCase(),
    salesChannelId: String(c.salesChannelId || ""),
    crmAllowedUserIds: new Set((c.crmAllowedUserIds || []).map(normalizeSenderId).filter(Boolean)),
    approverUserIds: new Set((c.approverUserIds || []).map(normalizeSenderId).filter(Boolean)),
    approvalTimeoutHours: Number(c.approvalTimeoutHours || 24),
    credentialsPath: expandHome(c.credentialsPath || "~/.openclaw/secrets/gmail-credentials.json"),
    tokenPath: expandHome(c.tokenPath || "~/.openclaw/secrets/gmail-token.json"),
    hubspotEnvPath: expandHome(c.hubspotEnvPath || "~/.openclaw/.env"),
    statePath: expandHome(c.statePath || "~/.openclaw/state/brightway-sales-state.json"),
    slackBotToken: String(api.config?.channels?.slack?.botToken || ""),
  };
}
