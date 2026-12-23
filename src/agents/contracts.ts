export type CandidateDecision = 'approved' | 'rejected' | 'needs-human' | 'current';

export interface PackageCandidate {
  name: string;
  currentVersion: string;
  targetVersion?: string;
  decision: CandidateDecision;
  reason: string;
  ageDays?: number;
}

export interface ScoutHandoff {
  schemaVersion: 1;
  cycleId: string;
  agent: 'scout';
  stopped: boolean;
  candidates: PackageCandidate[];
  dependencyNames: string[];
}

export interface FixerHandoff {
  schemaVersion: 1;
  cycleId: string;
  agent: 'fixer';
  status: 'updated' | 'refused' | 'no-update' | 'stopped';
  candidate?: PackageCandidate;
  worktreePath?: string;
  changedPaths: string[];
  originalDependencyNames: string[];
  updatedDependencyNames: string[];
  testsPassed: boolean;
  reason: string;
}

export interface GatekeeperHandoff {
  schemaVersion: 1;
  cycleId: string;
  agent: 'gatekeeper';
  decision: 'approve' | 'refuse';
  reason: string;
  pullRequestUrl?: string;
  changedPaths: string[];
}
