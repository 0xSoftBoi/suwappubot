/** Replaces every occurrence of each secret (and its Bearer/header forms) with a placeholder. */
export function redactSecrets(text: string, secrets: (string | undefined)[]): string {
  let out = text;
  for (const s of secrets) {
    if (!s || s.length < 4) continue;
    out = out.split(s).join("[REDACTED]");
  }
  // Defense in depth: scrub anything that still looks like an auth header value.
  out = out.replace(/(authorization|x-api-key)(["']?\s*[:=]\s*["']?)(bearer\s+)?[^\s"',;]+/gi, "$1$2[REDACTED]");
  return out;
}
