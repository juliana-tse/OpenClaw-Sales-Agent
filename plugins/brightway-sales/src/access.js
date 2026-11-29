export function normalizeSenderId(raw) {
  if (!raw) return "";
  const s = String(raw).trim();
  const tail = s.includes(":") ? s.split(":").pop() : s;
  return tail.trim().toUpperCase();
}

export function getCallerInfo(toolContext) {
  const senderId = normalizeSenderId(toolContext?.requesterSenderId);
  const sessionKey = String(toolContext?.sessionKey || "");
  const messageChannel = String(toolContext?.messageChannel || "").toLowerCase();
  const nativeChannelId = String(toolContext?.nativeChannelId || "").toUpperCase();
  const isCron = /^agent:[^:]+:cron:/.test(sessionKey);
  const isSlack =
    !isCron &&
    (messageChannel === "slack" ||
      sessionKey.includes(":slack:") ||
      /^U[A-Z0-9]{6,}$/.test(senderId) ||
      /^[CDG][A-Z0-9]{6,}$/.test(nativeChannelId));
  const isSharedChannel =
    sessionKey.includes(":channel:") ||
    sessionKey.includes(":group:") ||
    /^[CG][A-Z0-9]{6,}$/.test(nativeChannelId);
  const isLocalMainOwner =
    !isSlack &&
    !isCron &&
    (toolContext?.senderIsOwner === true ||
      senderId === "GATEWAY-OWNER" ||
      sessionKey === "agent:sales-agent:main" ||
      sessionKey === "");
  return { senderId, sessionKey, nativeChannelId, isSlack, isSharedChannel, isCron, isLocalMainOwner };
}

export function canUseSalesTools(toolContext, cfg) {
  const caller = getCallerInfo(toolContext);
  if (caller.isSlack) {
    return Boolean(caller.senderId && cfg.crmAllowedUserIds.has(caller.senderId));
  }
  return caller.isCron || caller.isLocalMainOwner;
}

export function canApprove(toolContext, cfg) {
  const caller = getCallerInfo(toolContext);
  if (!caller.isSlack || !caller.senderId) return false;
  return cfg.approverUserIds.has(caller.senderId);
}
