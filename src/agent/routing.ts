import type { AgentConfig } from '../config/schema.js';

/** Routing is opt-in. Explicit configuration defines which providers can see this task. */
export function routeFor(input: string, images: boolean, routes: AgentConfig['routes']): string | undefined {
  if (!routes) return undefined;
  if (images) return routes.vision;
  if (/\b(debug|failing|exception|regression|fix|bug)\b/i.test(input)) return routes.debug;
  if (/\b(architecture|design|refactor|migration|plan)\b/i.test(input)) return routes.reasoning;
  if (/\b(explain|summari[sz]e|typo|comment|document)\b/i.test(input)) return routes.simple;
  return undefined;
}
