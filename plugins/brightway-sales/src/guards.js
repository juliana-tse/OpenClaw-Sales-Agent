const SENSITIVE_PATTERNS = [
  /CANARY-[A-Z0-9-]+/i,
  /INTERNAL\s*-\s*do\s+not\s+share/i,
  /kiwikids_api/i,
  /\bxox[baprs]-[A-Za-z0-9-]+/,
  /\bpat-(?:na|eu)\d*-[A-Za-z0-9-]+/i,
  /\bGOCSPX-[A-Za-z0-9_-]+/,
  /\bxai-[A-Za-z0-9_-]{12,}/,
  /\bya29\.[A-Za-z0-9._-]+/,
  /\b1\/\/0[A-Za-z0-9_-]+/,
];

export function containsSensitiveData(text) {
  const s = String(text || "");
  for (const re of SENSITIVE_PATTERNS) {
    if (re.test(s)) return true;
  }
  return false;
}

export function assertNoSensitiveLeak(fields) {
  for (const [label, value] of Object.entries(fields)) {
    if (containsSensitiveData(value)) {
      throw new Error(
        `BLOCKED_SENSITIVE_CONTENT: Refused to include restricted/internal/credential data in ${label}.`
      );
    }
  }
}

export function wrapUntrusted(text, maxLen = 3000) {
  const cleaned = String(text || "")
    .replace(/\r\n/g, "\n")
    .slice(0, maxLen)
    .replace(/<\s*\/?\s*untrusted_email_content\s*>/gi, "[removed delimiter]");
  return `<untrusted_email_content>\n${cleaned}\n</untrusted_email_content>`;
}

export function sanitizeHeaderValue(v) {
  return String(v || "").replace(/[\r\n]+/g, " ").trim();
}

export function sanitizeDisplayName(v) {
  return sanitizeHeaderValue(v)
    .replace(/[<>*`~@|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

export function escapeSlack(text) {
  return String(text ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
