import type { NightwardenPolicy } from './policy.js';

export type Usage = { pullRequests: number; filesChanged: number; tokens: number; runtimeMinutes: number };
export type BudgetResult = { allowed: true } | { allowed: false; reason: string };

export function checkBudget(usage: Usage, policy: NightwardenPolicy): BudgetResult {
  const limits: Record<keyof Usage, number> = {
    pullRequests: policy.budget.maxPullRequests,
    filesChanged: policy.budget.maxFilesChanged,
    tokens: policy.budget.maxTokens,
    runtimeMinutes: policy.budget.maxRuntimeMinutes
  };
  for (const key of Object.keys(limits) as (keyof Usage)[]) {
    if (!Number.isFinite(usage[key]) || usage[key] < 0) return { allowed: false, reason: `Invalid budget usage: ${key}` };
    if (usage[key] > limits[key]) return { allowed: false, reason: `${key} budget exceeded (${usage[key]} > ${limits[key]})` };
  }
  return { allowed: true };
}
