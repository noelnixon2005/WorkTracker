// Clipboard copies on phones can contain wrapped lines or surrounding spaces.
// OneSignal verifies the credential; do not guess its private token format.
export function normalizeConnectionKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const key = value.replace(/\s+/g, "");
  return /^[\x21-\x7E]{20,1024}$/.test(key) ? key : null;
}
