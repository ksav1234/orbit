/**
 * Redaction is applied to everything that can reach a log file or the screen.
 * Orbit never renders or persists API keys, tokens or authorization headers.
 */

const SECRET_PATTERNS: Array<{ re: RegExp; replace: string }> = [
  // Provider key formats.
  { re: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replace: 'sk-***' },
  { re: /\bsk-or-v1-[A-Za-z0-9_-]{16,}\b/g, replace: 'sk-or-v1-***' },
  { re: /\bnvapi-[A-Za-z0-9_-]{16,}\b/g, replace: 'nvapi-***' },
  { re: /\bAIza[0-9A-Za-z_-]{20,}\b/g, replace: 'AIza***' },
  { re: /\bgsk_[A-Za-z0-9]{20,}\b/g, replace: 'gsk_***' },
  { re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, replace: 'gh*_***' },
  { re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replace: 'github_pat_***' },
  { re: /\bhf_[A-Za-z0-9]{20,}\b/g, replace: 'hf_***' },
  { re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replace: 'AKIA***' },
  { re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replace: 'xox*-***' },
  // JSON Web Tokens: three base64url segments, the first an encoded `{"`.
  { re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, replace: 'jwt-***' },
  // Headers.
  { re: /(authorization"?\s*[:=]\s*"?)(bearer\s+)?[^"\s,}]+/gi, replace: '$1***' },
  // A bare bearer token, as in error text or a pasted curl command.
  { re: /\b(bearer\s+)[A-Za-z0-9._~+/-]{10,}=*/gi, replace: '$1***' },
  { re: /(x-api-key"?\s*[:=]\s*"?)[^"\s,}]+/gi, replace: '$1***' },
  // Generic key/value assignments.
  {
    re: /((?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|secret|password|passwd|private[_-]?key)"?\s*[:=]\s*"?)([^"\s,}]{6,})/gi,
    replace: '$1***',
  },
  // PEM blocks.
  {
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replace: '[redacted private key]',
  },
];

/** Extra literal values (the configured API keys) registered at runtime. */
const literalSecrets = new Set<string>();

export function registerSecret(value: string | undefined | null): void {
  if (typeof value === 'string' && value.trim().length >= 8) literalSecrets.add(value.trim());
}

export function clearRegisteredSecrets(): void {
  literalSecrets.clear();
}

export function redact(input: string): string {
  let out = input;
  for (const secret of literalSecrets) {
    if (secret && out.includes(secret)) out = out.split(secret).join('***');
  }
  for (const { re, replace } of SECRET_PATTERNS) {
    out = out.replace(re, replace);
  }
  return out;
}

/**
 * Key names whose values are secret, matched anywhere in the name so that
 * `accessToken`, `clientSecret` and `x-goog-api-key` are all covered. `token`
 * only counts at the end: `promptTokens` and `tokenCount` are usage numbers.
 */
const SECRET_KEY =
  /(api[-_]?key|token$|secret|password|passwd|authorization|cookie|credential|private[-_]?key|bearer)/i;

/** Deep-redact an arbitrary value for logging. */
export function redactValue<T>(value: T, seen: WeakSet<object> = new WeakSet()): T {
  if (typeof value === 'string') return redact(value) as unknown as T;
  if (value && typeof value === 'object') {
    // A circular structure would otherwise recurse until the stack overflows.
    if (seen.has(value)) return '[circular]' as unknown as T;
    seen.add(value);
    if (Array.isArray(value)) return value.map((v) => redactValue(v, seen)) as unknown as T;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEY.test(k) && v !== null && typeof v !== 'object' ? '***' : redactValue(v, seen);
    }
    return out as unknown as T;
  }
  return value;
}

/** Mask a key for display: keeps enough to identify it, never enough to use it. */
export function maskKey(key: string | undefined): string {
  if (!key) return 'not set';
  const trimmed = key.trim();
  if (trimmed.length <= 8) return '*'.repeat(Math.max(trimmed.length, 4));
  return `${'*'.repeat(12)}${trimmed.slice(-4)}`;
}
