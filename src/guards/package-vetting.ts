export type VettingDecision = 'approved' | 'rejected' | 'needs-human';

export interface ReleaseEvidence {
  exists: boolean;
  version?: string;
  publishedAt?: string;
  installScripts?: readonly string[];
}

export interface VettingResult {
  decision: VettingDecision;
  reason: string;
  ageDays?: number;
}

const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const STABLE_VERSION = /^v?(\d+)\.(\d+)\.(\d+)$/;

export function isSafePackageName(name: string): boolean {
  return !name.toLowerCase().startsWith('@omega/') && PACKAGE_NAME.test(name);
}

export function isStableVersion(version: string): boolean {
  return STABLE_VERSION.test(version);
}

export function compareStableVersions(left: string, right: string): number | undefined {
  const parse = (value: string): number[] | undefined => {
    const match = STABLE_VERSION.exec(value);
    return match ? match.slice(1).map(Number) : undefined;
  };
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return undefined;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return (a[index] ?? 0) - (b[index] ?? 0);
  }
  return 0;
}

export function vetPackageRelease(evidence: ReleaseEvidence, minimumAgeDays: number, now = Date.now()): VettingResult {
  if (!evidence.exists) return { decision: 'rejected', reason: 'Package does not exist on the npm registry' };
  if (!evidence.version || !isStableVersion(evidence.version)) {
    return { decision: 'needs-human', reason: 'Registry did not provide a stable release version' };
  }
  const publishedAt = evidence.publishedAt ? Date.parse(evidence.publishedAt) : Number.NaN;
  if (!Number.isFinite(publishedAt)) return { decision: 'needs-human', reason: 'Release publish date is missing or invalid' };
  const ageDays = Math.floor((now - publishedAt) / 86_400_000);
  if (ageDays < minimumAgeDays) {
    return { decision: 'needs-human', reason: `Release is younger than ${minimumAgeDays} days`, ageDays };
  }
  if ((evidence.installScripts?.length ?? 0) > 0) {
    return { decision: 'needs-human', reason: `Release has install scripts: ${evidence.installScripts?.join(', ')}`, ageDays };
  }
  return { decision: 'approved', reason: `Release is ${ageDays} days old and has no install scripts`, ageDays };
}
