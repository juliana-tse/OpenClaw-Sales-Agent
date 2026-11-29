import { readFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { getCallerInfo } from "./access.js";
import { writeFileAtomic, withFileLock } from "./files.js";

export async function loadState(cfg) {
  try {
    const raw = await readFile(cfg.statePath, "utf8");
    const parsed = JSON.parse(raw);
    return {
      nextSeq: Number(parsed.nextSeq || 1),
      processedMessages: parsed.processedMessages || {},
      approvals: parsed.approvals || {},
      auditLog: Array.isArray(parsed.auditLog) ? parsed.auditLog : [],
    };
  } catch (err) {
    if (err.code === "ENOENT") {
      return { nextSeq: 1, processedMessages: {}, approvals: {}, auditLog: [] };
    }
    throw err;
  }
}

export async function saveState(cfg, state) {
  if (state.auditLog.length > 200) {
    state.auditLog = state.auditLog.slice(-200);
  }
  await mkdir(dirname(cfg.statePath), { recursive: true, mode: 0o700 });
  await writeFileAtomic(cfg.statePath, state);
}

export function markProcessed(state, gmailMessageId, fields) {
  state.processedMessages[gmailMessageId] = { ...state.processedMessages[gmailMessageId], ...fields };
}

export async function recordAudit(cfg, state, action, toolContext, allowed, detail = "") {
  const caller = getCallerInfo(toolContext);
  state.auditLog.push({
    ts: new Date().toISOString(),
    action,
    senderId: caller.senderId || (caller.isCron ? "cron" : caller.isLocalMainOwner ? "owner-cli" : "unknown"),
    sessionKey: caller.sessionKey || null,
    allowed,
    detail: String(detail).slice(0, 200),
  });
  await saveState(cfg, state);
}

export async function appendAuditLocked(cfg, action, toolContext, allowed, detail = "") {
  return withFileLock(cfg.statePath, async () => {
    const state = await loadState(cfg);
    await recordAudit(cfg, state, action, toolContext, allowed, detail);
  });
}
