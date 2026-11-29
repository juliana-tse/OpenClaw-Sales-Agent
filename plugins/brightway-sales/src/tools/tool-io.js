export function toolResult(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    details: payload,
  };
}

export function requireText(params, field) {
  const value = String(params[field] ?? "").trim();
  if (!value) throw new Error(`${field} is required and must not be blank.`);
  return value;
}
