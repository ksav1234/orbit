import { randomBytes } from 'node:crypto';

export function shortId(bytes = 4): string {
  return randomBytes(bytes).toString('hex');
}

export function slugify(input: string, maxWords = 4): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .trim()
    .split(/[\s-]+/)
    .filter(Boolean)
    .slice(0, maxWords)
    .join('-')
    .slice(0, 48);
}

/**
 * Session ids read like `2026-08-29-auth-fix-3f2a9c01`. The checkpoint index is
 * named after the id, so two same-day sessions with the same title must not
 * collide: 32 random bits, not 16.
 */
export function sessionId(title?: string): string {
  const date = new Date().toISOString().slice(0, 10);
  const slug = slugify(title ?? '') || 'session';
  return `${date}-${slug}-${shortId(4)}`;
}
