export const FETCH_TIMEOUT_MS = 30_000;

export function parseResponseBody(text, fallbackKey) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { [fallbackKey]: text };
  }
}
