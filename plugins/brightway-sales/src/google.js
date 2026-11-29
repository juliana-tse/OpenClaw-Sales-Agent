import { readFile } from "node:fs/promises";
import { sanitizeHeaderValue } from "./guards.js";
import { FETCH_TIMEOUT_MS, parseResponseBody } from "./http.js";
import { writeFileAtomic, withFileLock } from "./files.js";

const GOOGLE_SCOPE = "https://www.googleapis.com/auth/";

// Google lets a refresh request a subset of the grant, so access tokens never carry
// unused scopes (Drive/Docs/...) even when the stored grant is broader. Requesting a
// scope outside the grant is rejected, hence the intersection.
function runtimeGoogleScopes(grantedScope) {
  const granted = new Set(String(grantedScope || "").split(/\s+/).filter(Boolean));
  if (granted.size === 0) return null;
  const read = [`${GOOGLE_SCOPE}gmail.readonly`, `${GOOGLE_SCOPE}gmail.modify`].find((s) => granted.has(s));
  const scopes = [read, `${GOOGLE_SCOPE}gmail.send`, `${GOOGLE_SCOPE}calendar.events`].filter((s) => s && granted.has(s));
  return scopes.join(" ");
}

function isTokenFresh(tok) {
  return Boolean(tok.access_token && tok.expiry_date && tok.expiry_date > Date.now() + 60_000);
}

export async function getGoogleAccessToken(cfg) {
  const credsRaw = JSON.parse(await readFile(cfg.credentialsPath, "utf8"));
  const creds = credsRaw.installed || credsRaw.web;
  if (!creds?.client_id || !creds?.client_secret) {
    throw new Error("Invalid Google OAuth credentials file.");
  }
  const initial = JSON.parse(await readFile(cfg.tokenPath, "utf8"));
  if (isTokenFresh(initial)) return initial.access_token;

  // Multiple tools may discover an expired token concurrently. Serialize by
  // token path, then re-read so only the first caller performs the refresh.
  return withFileLock(cfg.tokenPath, async () => {
    const tok = JSON.parse(await readFile(cfg.tokenPath, "utf8"));
    if (isTokenFresh(tok)) return tok.access_token;
    if (!tok.refresh_token) {
      throw new Error("Google OAuth refresh_token missing; re-authorize agent-test@kazootechnology.com.");
    }
    const scope = runtimeGoogleScopes(tok.scope);
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: creds.client_id,
        client_secret: creds.client_secret,
        refresh_token: tok.refresh_token,
        grant_type: "refresh_token",
        ...(scope ? { scope } : {}),
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(`Google token refresh failed (${res.status}): ${data.error_description || data.error}`);
    }
    const updated = {
      ...tok,
      access_token: data.access_token,
      expiry_date: Date.now() + Number(data.expires_in || 3600) * 1000,
      scope: tok.scope || data.scope,
      token_type: data.token_type || tok.token_type,
    };
    await writeFileAtomic(cfg.tokenPath, updated);
    return updated.access_token;
  });
}

export async function googleFetch(cfg, url, { method = "GET", body } = {}) {
  const token = await getGoogleAccessToken(cfg);
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const data = parseResponseBody(await res.text(), "raw");
  if (!res.ok) {
    const err = new Error(`Google API ${res.status}: ${data?.error?.message || data?.error || res.statusText}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function decodeBase64Url(str) {
  return Buffer.from(str, "base64url").toString("utf8");
}

function extractEmailBody(payload) {
  if (!payload) return "";
  if (payload.mimeType === "text/plain" && payload.body?.data) {
    return decodeBase64Url(payload.body.data);
  }
  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      if (part.mimeType === "text/plain" && part.body?.data) {
        return decodeBase64Url(part.body.data);
      }
    }
    for (const part of payload.parts) {
      const nested = extractEmailBody(part);
      if (nested) return nested;
    }
  }
  if (payload.body?.data) {
    return decodeBase64Url(payload.body.data).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  }
  return "";
}

function headersMap(headers = []) {
  const out = {};
  for (const h of headers) {
    out[String(h.name || "").toLowerCase()] = h.value;
  }
  return out;
}

function parseFromHeader(fromHeader) {
  const raw = String(fromHeader || "").trim();
  const angle = raw.match(/^(?:"?([^"]*)"?\s*)?<([^>\s]+@[^>\s]+)>$/);
  if (angle) {
    return { name: (angle[1] || "").trim(), email: angle[2].trim().toLowerCase() };
  }
  const bare = raw.match(/([^\s<>]+@[^\s<>]+)/);
  return { name: "", email: bare ? bare[1].trim().toLowerCase() : "" };
}

export async function fetchGmailMessage(cfg, messageId) {
  const m = await googleFetch(
    cfg,
    `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(messageId)}?format=full`
  );
  const h = headersMap(m.payload?.headers);
  const parsedFrom = parseFromHeader(h.from);
  return {
    id: m.id,
    threadId: m.threadId,
    labelIds: m.labelIds || [],
    date: h.date || null,
    fromRaw: h.from || "",
    senderName: parsedFrom.name,
    senderEmail: parsedFrom.email,
    to: h.to || "",
    subject: h.subject || "",
    messageIdHeader: h["message-id"] || null,
    referencesHeader: h.references || null,
    snippet: m.snippet || "",
    body: extractEmailBody(m.payload),
  };
}

const REQUEST_KEY_HEADER = "X-Brightway-Request-Key";

export async function findSentReplyInThread(cfg, threadId, requestKey) {
  const params = new URLSearchParams({ format: "metadata", metadataHeaders: REQUEST_KEY_HEADER });
  const thread = await googleFetch(
    cfg,
    `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(threadId)}?${params}`
  );
  const match = (thread.messages || []).find(
    (m) => headersMap(m.payload?.headers)[REQUEST_KEY_HEADER.toLowerCase()] === requestKey
  );
  return match?.id || null;
}

export async function sendGmailReply(cfg, { to, subject, body, threadId, inReplyTo, references, requestKey }) {
  const lines = [
    `From: Brightway Academy <${cfg.mailbox}>`,
    `To: ${sanitizeHeaderValue(to)}`,
    `Subject: ${sanitizeHeaderValue(subject)}`,
    `${REQUEST_KEY_HEADER}: ${requestKey}`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
  ];
  if (inReplyTo) {
    lines.push(`In-Reply-To: ${sanitizeHeaderValue(inReplyTo)}`);
    const refs = references ? `${sanitizeHeaderValue(references)} ${sanitizeHeaderValue(inReplyTo)}` : sanitizeHeaderValue(inReplyTo);
    lines.push(`References: ${refs}`);
  }
  lines.push("", String(body || "").replace(/\r\n/g, "\n"));
  const raw = Buffer.from(lines.join("\r\n"), "utf8").toString("base64url");
  return googleFetch(cfg, "https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
    method: "POST",
    body: threadId ? { raw, threadId } : { raw },
  });
}
