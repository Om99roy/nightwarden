import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import type { FixerHandoff, PackageCandidate } from './contracts.js';
import { isSafePackageName, isStableVersion } from '../guards/package-vetting.js';
import { isKillSwitchActive } from '../guards/killswitch.js';

export interface FixerAdapters {
  ensureWorktree(path: string, root: string): Promise<void>;
  runTirion(prompt: string, cwd: string, environment: NodeJS.ProcessEnv): Promise<void>;
  install(targetRoot: string, environment: NodeJS.ProcessEnv): Promise<void>;
  test(root: string, environment: NodeJS.ProcessEnv): Promise<void>;
  changedPaths(worktree: string): Promise<string[]>;
}

function safeEnvironment(): NodeJS.ProcessEnv {
  const allowed = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'WINDIR', 'ComSpec', 'COMSPEC', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'];
  const environment: NodeJS.ProcessEnv = {};
  for (const key of allowed) if (process.env[key] !== undefined) environment[key] = process.env[key];
  if (!environment.PATH && environment.Path) environment.PATH = environment.Path;
  return environment;
}

function packageNames(manifest: Record<string, unknown>): string[] {
  const names = new Set<string>();
  for (const section of ['dependencies', 'devDependencies']) {
    const value = manifest[section];
    if (value && typeof value === 'object' && !Array.isArray(value)) for (const name of Object.keys(value)) names.add(name);
  }
  return [...names].sort();
}

function readManifest(targetRoot: string): Record<string, unknown> {
  const value: unknown = JSON.parse(readFileSync(join(targetRoot, 'package.json'), 'utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Target package manifest is invalid');
  return value as Record<string, unknown>;
}

function currentVersion(manifest: Record<string, unknown>, name: string): string | undefined {
  for (const section of ['dependencies', 'devDependencies']) {
    const value = manifest[section];
    if (value && typeof value === 'object' && !Array.isArray(value) && typeof (value as Record<string, unknown>)[name] === 'string') return (value as Record<string, string>)[name];
  }
  return undefined;
}

function command(commandName: string, args: string[], cwd: string, environment: NodeJS.ProcessEnv, timeout = 600_000): Promise<void> {
  const result = spawnSync(commandName, args, { cwd, env: environment, encoding: 'utf8', timeout, shell: process.platform === 'win32', stdio: 'ignore' });
  if (result.error || result.status !== 0) throw new Error(`${commandName} failed or timed out`);
  return Promise.resolve();
}

function defaultAdapters(): FixerAdapters {
  return {
    async ensureWorktree(path, root) {
      if (existsSync(path)) {
        execFileSync('git', ['-C', path, 'rev-parse', '--show-toplevel'], { stdio: 'ignore' });
        return;
      }
      mkdirSync(dirname(path), { recursive: true });
      execFileSync('git', ['-C', root, 'worktree', 'add', '--detach', path, 'HEAD'], { stdio: 'ignore' });
    },
    async runTirion(prompt, cwd, environment) {
      const result = spawnSync('tirion', ['--prompt', prompt, '--prompt-permission-mode', 'fail-on-ask', '--ephemeral'], { cwd, env: environment, encoding: 'utf8', timeout: 600_000, stdio: 'ignore' });
      if (result.error || result.status !== 0) throw new Error('Tirion failed or timed out');
    },
    async install(targetRoot, environment) {
      await command(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['ci', '--ignore-scripts'], targetRoot, environment);
    },
    async test(root, environment) {
      await command(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['test'], root, environment);
    },
    async changedPaths(worktree) {
      const diff = execFileSync('git', ['-C', worktree, 'diff', '--name-only', 'HEAD'], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
      const untracked = execFileSync('git', ['-C', worktree, 'ls-files', '--others', '--exclude-standard'], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
      return [...new Set([...diff, ...untracked])];
    }
  };
}

export function fixerPrompt(candidate: PackageCandidate): string {
  return `Update exactly one approved dependency in target-repo: ${candidate.name} from ${candidate.currentVersion} to ${candidate.targetVersion}. Repair breakage only within target-repo/src or target-repo/test(s). Do not add dependencies, run install scripts, change files outside target-repo, or ask for permission. Use only the existing project test commands; stop if broader changes are required.`;
}

export async function fixApprovedPackage(root: string, cycleId: string, candidate: PackageCandidate | undefined, originalDependencyNames: string[], adapters = defaultAdapters()): Promise<FixerHandoff> {
  const base: FixerHandoff = { schemaVersion: 1, cycleId, agent: 'fixer', status: 'no-update', changedPaths: [], originalDependencyNames, updatedDependencyNames: originalDependencyNames, testsPassed: false, reason: 'No approved package was available' };
  if (await isKillSwitchActive(join(root, 'STOP'))) return { ...base, status: 'stopped', reason: 'STOP file detected before Fixer started' };
  if (!candidate || candidate.decision !== 'approved' || !candidate.targetVersion) return base;
  if (!isSafePackageName(candidate.name) || !isStableVersion(candidate.targetVersion)) return { ...base, status: 'refused', candidate, reason: 'Candidate name or target version failed validation' };
  const key = createHash('sha256').update(`${candidate.name}@${candidate.targetVersion}`).digest('hex').slice(0, 12);
  const worktreePath = resolve(root, 'worktrees', key);
  try {
    await adapters.ensureWorktree(worktreePath, root);
    if (await isKillSwitchActive(join(root, 'STOP'))) return { ...base, status: 'stopped', candidate, worktreePath, reason: 'STOP file detected before Tirion started' };
    const targetRoot = join(worktreePath, 'target-repo');
    const before = readManifest(targetRoot);
    const actual = currentVersion(before, candidate.name);
    if (actual !== candidate.currentVersion && actual !== candidate.targetVersion) return { ...base, status: 'refused', candidate, worktreePath, reason: 'Dependency changed since Scout approved it' };
    const environment = safeEnvironment();
    if (actual !== candidate.targetVersion) await adapters.runTirion(fixerPrompt(candidate), worktreePath, environment);
    if (await isKillSwitchActive(join(root, 'STOP'))) return { ...base, status: 'stopped', candidate, worktreePath, reason: 'STOP file detected before install and tests' };
    await adapters.install(targetRoot, environment);
    if (await isKillSwitchActive(join(root, 'STOP'))) return { ...base, status: 'stopped', candidate, worktreePath, reason: 'STOP file detected after install and before tests' };
    await adapters.test(worktreePath, environment);
    const after = readManifest(targetRoot);
    const updated = currentVersion(after, candidate.name);
    if (updated !== candidate.targetVersion) return { ...base, status: 'refused', candidate, worktreePath, reason: 'Tirion did not set the approved target version' };
    return { ...base, status: 'updated', candidate, worktreePath, changedPaths: await adapters.changedPaths(worktreePath), updatedDependencyNames: packageNames(after), testsPassed: true, reason: 'One approved update was applied in a throwaway worktree and tests passed' };
  } catch {
    return { ...base, status: 'refused', candidate, worktreePath, reason: 'Worktree, Tirion, installation, or test step failed; no change was promoted' };
  }
}
