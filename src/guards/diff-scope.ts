import picomatch from 'picomatch';
import type { NightwardenPolicy } from './policy.js';

export type ScopeResult = { allowed: true } | { allowed: false; reason: string };

export function checkDiffScope(paths: readonly string[], policy: NightwardenPolicy): ScopeResult {
  const normalized = paths.map((path) => path.replaceAll('\\', '/').replace(/^\.\//, ''));
  if (normalized.some((path) => path.startsWith('/') || path.split('/').includes('..'))) {
    return { allowed: false, reason: 'Diff contains an absolute or parent-traversal path' };
  }
  for (const path of normalized) {
    if (policy.scope.forbidden.some((pattern) => picomatch.isMatch(path, pattern, { dot: true }))) {
      return { allowed: false, reason: `Forbidden path changed: ${path}` };
    }
    if (!policy.scope.allow.some((pattern) => picomatch.isMatch(path, pattern, { dot: true }))) {
      return { allowed: false, reason: `Path is not allow-listed: ${path}` };
    }
  }
  return { allowed: true };
}
