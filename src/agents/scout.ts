import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { compareStableVersions, isSafePackageName, isStableVersion, vetPackageRelease } from '../guards/package-vetting.js';
import type { PackageCandidate } from './contracts.js';

type RegistryObject = Record<string, unknown>;
export interface ScoutOptions {
  fetcher?: typeof fetch;
  now?: () => number;
  registryUrl?: string;
  stopRequested?: () => Promise<boolean>;
  majorVersionChangesRequireHuman?: true;
}

function record(value: unknown): RegistryObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RegistryObject : undefined;
}

function registryPackument(value: unknown): RegistryObject | undefined {
  if (Array.isArray(value)) return value.length === 1 ? record(value[0]) : undefined;
  return record(value);
}

function releasePublishedAt(metadata: RegistryObject, version: string): string | undefined {
  const time = metadata.time;
  const timeMap = Array.isArray(time) ? (time.length === 1 ? record(time[0]) : undefined) : record(time);
  const publishedAt = timeMap?.[version];
  return typeof publishedAt === 'string' ? publishedAt : undefined;
}

function dependencyEntries(manifest: RegistryObject): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const section of ['dependencies', 'devDependencies']) {
    const dependencies = record(manifest[section]);
    if (dependencies) for (const [name, version] of Object.entries(dependencies)) {
      if (typeof version === 'string' && !entries.some(([existing]) => existing === name)) entries.push([name, version]);
    }
  }
  return entries.sort(([left], [right]) => left.localeCompare(right));
}

function versionMajor(version: string): string | undefined {
  return /^v?(\d+)\./.exec(version)?.[1];
}

function metadataCandidate(name: string, currentVersion: string, metadata: RegistryObject, minimumAgeDays: number, now: number, majorVersionChangesRequireHuman: boolean): PackageCandidate {
  const tags = record(metadata['dist-tags']);
  const targetVersion = typeof tags?.latest === 'string' ? tags.latest : undefined;
  if (!targetVersion || !isStableVersion(targetVersion)) {
    return { name, currentVersion, decision: 'needs-human', reason: 'Registry latest tag is not a stable version' };
  }
  const comparison = compareStableVersions(targetVersion, currentVersion);
  if (comparison === undefined) return { name, currentVersion, targetVersion, decision: 'needs-human', reason: 'Current dependency version is not a stable version' };
  if (majorVersionChangesRequireHuman && versionMajor(currentVersion) !== versionMajor(targetVersion)) {
    return { name, currentVersion, targetVersion, decision: 'needs-human', reason: 'major version change requires review' };
  }
  if (comparison <= 0) return { name, currentVersion, targetVersion, decision: 'current', reason: 'No newer stable release is available' };
  const versions = record(metadata.versions);
  const release = record(versions?.[targetVersion]);
  if (!release) return { name, currentVersion, targetVersion, decision: 'needs-human', reason: 'Registry release metadata is missing' };
  const scripts = record(release.scripts);
  const installScripts = scripts ? ['preinstall', 'install', 'postinstall'].filter((key) => Object.prototype.hasOwnProperty.call(scripts, key)) : [];
  const publishedAt = releasePublishedAt(metadata, targetVersion);
  const vetted = vetPackageRelease({ exists: true, version: targetVersion, ...(publishedAt === undefined ? {} : { publishedAt }), installScripts }, minimumAgeDays, now);
  return { name, currentVersion, targetVersion, decision: vetted.decision, reason: vetted.reason, ...(vetted.ageDays === undefined ? {} : { ageDays: vetted.ageDays }) };
}

export async function scoutDependencies(targetRoot: string, minimumAgeDays: number, options: ScoutOptions = {}): Promise<{ candidates: PackageCandidate[]; dependencyNames: string[] }> {
  const manifest = record(JSON.parse(await readFile(join(targetRoot, 'package.json'), 'utf8')));
  if (!manifest) throw new Error('target-repo/package.json must contain a JSON object');
  const dependencies = dependencyEntries(manifest);
  const fetcher = options.fetcher ?? fetch;
  const now = options.now?.() ?? Date.now();
  const registryUrl = options.registryUrl ?? 'https://registry.npmjs.org';
  const candidates: PackageCandidate[] = [];
  for (const [name, currentVersion] of dependencies) {
    if (await options.stopRequested?.()) break;
    if (!isSafePackageName(name)) {
      candidates.push({ name, currentVersion, decision: 'needs-human', reason: 'Package name is not a supported npm package name' });
      continue;
    }
    if (!isStableVersion(currentVersion.replace(/^[~^]/, ''))) {
      candidates.push({ name, currentVersion, decision: 'needs-human', reason: 'Dependency range is not a simple stable version' });
      continue;
    }
    try {
      const response = await fetcher(`${registryUrl}/${encodeURIComponent(name)}`, { headers: { accept: 'application/json' } });
      if (response.status === 404) {
        candidates.push({ name, currentVersion, decision: 'rejected', reason: 'Package does not exist on the npm registry' });
      } else if (!response.ok) {
        candidates.push({ name, currentVersion, decision: 'needs-human', reason: `Registry returned HTTP ${response.status}` });
      } else {
        const metadata = registryPackument(await response.json());
        candidates.push(metadata ? metadataCandidate(name, currentVersion.replace(/^[~^]/, ''), metadata, minimumAgeDays, now, options.majorVersionChangesRequireHuman ?? true) : { name, currentVersion, decision: 'needs-human', reason: 'Registry response is not a JSON object' });
      }
    } catch {
      candidates.push({ name, currentVersion, decision: 'needs-human', reason: 'Registry request failed; no update was approved' });
    }
  }
  return { candidates, dependencyNames: dependencies.map(([name]) => name) };
}

export function approvedCandidate(candidates: readonly PackageCandidate[]): PackageCandidate | undefined {
  return candidates.find((candidate) => candidate.decision === 'approved' && candidate.targetVersion !== undefined);
}

export function candidateEvidence(candidate: PackageCandidate): Record<string, string | number | boolean | null> {
  return { package: candidate.name, currentVersion: candidate.currentVersion, targetVersion: candidate.targetVersion ?? null, decision: candidate.decision, ageDays: candidate.ageDays ?? null };
}
