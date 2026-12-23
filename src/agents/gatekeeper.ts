import { checkBudget } from '../guards/budget.js';
import { checkDiffScope } from '../guards/diff-scope.js';
import type { NightwardenPolicy } from '../guards/policy.js';
import type { FixerHandoff, GatekeeperHandoff } from './contracts.js';

export type SonarGateResult = { status: 'passed' | 'failed' | 'unknown'; reason: string };
export interface GatekeeperAdapters {
  checkSonarGate(fix: FixerHandoff): Promise<SonarGateResult>;
  /** Must use fix.cycleId as an idempotency key so Omega journal replay cannot duplicate a PR. */
  openPullRequest?(fix: FixerHandoff): Promise<string>;
}

const unavailableGate: GatekeeperAdapters['checkSonarGate'] = async () => ({ status: 'unknown', reason: 'Branch-specific SonarQube gate adapter is not configured' });

function refuse(cycleId: string, fix: FixerHandoff, reason: string): GatekeeperHandoff {
  return { schemaVersion: 1, cycleId, agent: 'gatekeeper', decision: 'refuse', reason, changedPaths: fix.changedPaths };
}

const defaultAdapters: GatekeeperAdapters = { checkSonarGate: unavailableGate };

export async function gatekeeperReview(fix: FixerHandoff, policy: NightwardenPolicy, adapters?: GatekeeperAdapters): Promise<GatekeeperHandoff> {
  const gatekeeperAdapters = adapters ?? defaultAdapters;
  if (fix.status !== 'updated' || !fix.candidate) return refuse(fix.cycleId, fix, 'Fixer did not produce an update to review');
  if (!fix.testsPassed) return refuse(fix.cycleId, fix, 'Fixer test result is not passing');
  if (fix.changedPaths.length === 0) return refuse(fix.cycleId, fix, 'No changed files were provided for review');
  const scope = checkDiffScope(fix.changedPaths, policy);
  if (!scope.allowed) return refuse(fix.cycleId, fix, scope.reason);
  if (fix.changedPaths.length > policy.budget.maxFilesChanged) return refuse(fix.cycleId, fix, 'Changed-file budget exceeded');
  const budget = checkBudget({ pullRequests: 1, filesChanged: fix.changedPaths.length, tokens: 0, runtimeMinutes: 0 }, policy);
  if (!budget.allowed) return refuse(fix.cycleId, fix, budget.reason);
  const before = [...fix.originalDependencyNames].sort((a, b) => a.localeCompare(b));
  const after = [...fix.updatedDependencyNames].sort((a, b) => a.localeCompare(b));
  if (before.length !== after.length || before.some((name, index) => name !== after[index])) {
    return refuse(fix.cycleId, fix, 'Dependency set changed; new or removed dependencies are forbidden');
  }
  const sonar = await gatekeeperAdapters.checkSonarGate(fix);
  if (sonar.status !== 'passed') return refuse(fix.cycleId, fix, `SonarQube gate ${sonar.status}: ${sonar.reason}`);
  if (!gatekeeperAdapters.openPullRequest) return refuse(fix.cycleId, fix, 'SonarQube passed, but the Gatekeeper PR adapter is not configured');
  try {
    const pullRequestUrl = await gatekeeperAdapters.openPullRequest(fix);
    return { schemaVersion: 1, cycleId: fix.cycleId, agent: 'gatekeeper', decision: 'approve', reason: 'Allow-list, dependency, test, and branch SonarQube checks passed', pullRequestUrl, changedPaths: fix.changedPaths };
  } catch {
    return refuse(fix.cycleId, fix, 'PR creation failed after the branch SonarQube gate passed');
  }
}
