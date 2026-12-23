import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { FixerHandoff, PackageCandidate } from './contracts.js';
import { compareStableVersions, isSafePackageName, isStableVersion } from '../guards/package-vetting.js';
import { isKillSwitchActive } from '../guards/killswitch.js';

const FIXED_WINDOWS_PATH = ['C:\\Program Files\\nodejs', 'C:\\Program Files\\Git\\cmd', 'C:\\Windows\\System32', 'C:\\Windows'].join(';');
const FIXED_POSIX_PATH = ['/usr/local/bin', '/usr/bin', '/bin'].join(':');
const FIXED_GIT_EXECUTABLE = process.platform === 'win32' ? 'C:\\Program Files\\Git\\cmd\\git.exe' : '/usr/bin/git';

export function validateGitExecutablePath(executablePath: string): string {
  if (!isAbsolute(executablePath)) throw new Error('Trusted Git executable path must be absolute');
  let executableIsFile: boolean;
  try {
    executableIsFile = statSync(executablePath).isFile();
  } catch {
    throw new Error('Trusted Git executable was not found at the configured path');
  }
  if (!executableIsFile) throw new Error('Trusted Git executable path does not refer to a file');
  return executablePath;
}

export function gitExecutablePath(): string {
  return validateGitExecutablePath(FIXED_GIT_EXECUTABLE);
}

function tirionExecutable(environment: NodeJS.ProcessEnv): string {
  return process.platform === 'win32' ? join(environment.LOCALAPPDATA ?? '', 'Programs', 'tirion', 'tirion.exe') : '/usr/local/bin/tirion';
}

function gitOutput(cwd: string, args: string[]): string {
  return execFileSync(gitExecutablePath(), ['-C', cwd, ...args], { encoding: 'utf8', env: safeEnvironment() }).trim();
}

function runGit(cwd: string, args: string[]): void {
  execFileSync(gitExecutablePath(), ['-C', cwd, ...args], { stdio: 'ignore', env: safeEnvironment() });
}

export function ensureCleanWorktree(worktreePath: string, root: string): void {
  const repository = resolve(root);
  const worktree = resolve(worktreePath);
  const relativePath = relative(resolve(repository, 'worktrees'), worktree);
  if (!relativePath || relativePath.startsWith('..') || isAbsolute(relativePath)) throw new Error('Fixer worktree path is outside the managed worktrees directory');
  const commonDir = gitOutput(repository, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const baseCommit = gitOutput(repository, ['rev-parse', 'HEAD']);
  if (existsSync(worktree)) {
    const registeredRoot = realpathSync(gitOutput(worktree, ['rev-parse', '--show-toplevel']));
    const registeredCommonDir = resolve(gitOutput(worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
    if (registeredRoot !== realpathSync(worktree) || registeredCommonDir !== resolve(commonDir)) throw new Error('Existing worktree is not registered to this Nightwarden repository');
    runGit(worktree, ['reset', '--hard', baseCommit]);
    runGit(worktree, ['clean', '-ffdx']);
    return;
  }
  mkdirSync(dirname(worktree), { recursive: true });
  runGit(repository, ['worktree', 'add', '--detach', worktree, baseCommit]);
}

function sameStableVersion(actual: string | undefined, expected: string): boolean {
  if (actual === undefined) return false;
  const removeSimpleRange = (version: string): string => version.replace(/^[~^]/, '');
  const actualVersion = removeSimpleRange(actual);
  const expectedVersion = removeSimpleRange(expected);
  return isStableVersion(actualVersion) && isStableVersion(expectedVersion) && compareStableVersions(actualVersion, expectedVersion) === 0;
}

class FixerCommandError extends Error {
  constructor(operation: string, detail: string) {
    super(`${operation} ${detail}`);
    this.name = 'FixerCommandError';
  }
}

function safeProcessErrorCode(error: Error): string {
  const code = (error as NodeJS.ErrnoException).code;
  return code && /^[A-Z0-9_]{1,40}$/.test(code) ? code : 'spawn error';
}

function safeFailureDetail(error: unknown): string {
  if (error instanceof FixerCommandError) return error.message;
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(error.code)) return error.code;
  if (error && typeof error === 'object' && 'status' in error && typeof error.status === 'number') return `exit status ${error.status}`;
  return error instanceof Error ? error.name : 'unknown failure';
}

export interface FixerAdapters {
  ensureWorktree(path: string, root: string): Promise<void>;
  runTirion(prompt: string, cwd: string, environment: NodeJS.ProcessEnv): Promise<void>;
  install(targetRoot: string, environment: NodeJS.ProcessEnv): Promise<void>;
  test(root: string, environment: NodeJS.ProcessEnv): Promise<void>;
  changedPaths(worktree: string): Promise<string[]>;
}

function safeEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { PATH: process.platform === 'win32' ? FIXED_WINDOWS_PATH : FIXED_POSIX_PATH };
  const allowed = ['TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'];
  for (const key of allowed) if (process.env[key] !== undefined) environment[key] = process.env[key];
  if (process.platform === 'win32') {
    environment.PATHEXT = '.COM;.EXE;.BAT;.CMD';
    environment.SystemRoot = 'C:\\Windows';
    environment.WINDIR = 'C:\\Windows';
    environment.ComSpec = 'C:\\Windows\\System32\\cmd.exe';
  }
  return environment;
}

function packageNames(manifest: Record<string, unknown>): string[] {
  const names = new Set<string>();
  for (const section of ['dependencies', 'devDependencies']) {
    const value = manifest[section];
    if (value && typeof value === 'object' && !Array.isArray(value)) for (const name of Object.keys(value)) names.add(name);
  }
  return [...names].sort((a, b) => a.localeCompare(b));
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

function runNpm(script: 'install' | 'test', cwd: string, environment: NodeJS.ProcessEnv): void {
  const args = script === 'install' ? ['ci', '--ignore-scripts'] : ['test'];
  const npmPath = join(dirname(process.execPath), process.platform === 'win32' ? 'npm.cmd' : 'npm');
  const commandName = process.platform === 'win32' ? `\"${npmPath}\"` : npmPath;
  const shell = process.platform === 'win32' ? 'C:\\Windows\\System32\\cmd.exe' : false;
  const result = spawnSync(commandName, args, { cwd, env: environment, encoding: 'utf8', timeout: 600_000, shell, stdio: 'ignore' });
  if (result.error) throw new FixerCommandError(`npm ${script}`, safeProcessErrorCode(result.error));
  if (result.status !== 0) throw new FixerCommandError(`npm ${script}`, `exited with status ${result.status}`);
}

function defaultAdapters(): FixerAdapters {
  return {
    async ensureWorktree(path, root) {
      ensureCleanWorktree(path, root);
    },
    async runTirion(prompt, cwd, environment) {
      const result = spawnSync(tirionExecutable(environment), ['--prompt', prompt, '--prompt-permission-mode', 'fail-on-ask', '--ephemeral'], { cwd, env: environment, encoding: 'utf8', timeout: 600_000, stdio: 'ignore' });
      if (result.error) throw new FixerCommandError('Tirion', safeProcessErrorCode(result.error));
      if (result.status !== 0) throw new FixerCommandError('Tirion', `exited with status ${result.status}`);
    },
    async install(targetRoot, environment) {
      runNpm('install', targetRoot, environment);
    },
    async test(root, environment) {
      runNpm('test', root, environment);
    },
    async changedPaths(worktree) {
      const diff = gitOutput(worktree, ['diff', '--name-only', 'HEAD']).split(/\r?\n/).filter(Boolean);
      const untracked = gitOutput(worktree, ['ls-files', '--others', '--exclude-standard']).split(/\r?\n/).filter(Boolean);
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
  const key = createHash('sha256').update(`${cycleId}:${candidate.name}@${candidate.targetVersion}`).digest('hex').slice(0, 12);
  const worktreePath = resolve(root, 'worktrees', key);
  let stage = 'worktree preparation';
  try {
    await adapters.ensureWorktree(worktreePath, root);
    if (await isKillSwitchActive(join(root, 'STOP'))) return { ...base, status: 'stopped', candidate, worktreePath, reason: 'STOP file detected before Tirion started' };
    const targetRoot = join(worktreePath, 'target-repo');
    const before = readManifest(targetRoot);
    const actual = currentVersion(before, candidate.name);
    if (!sameStableVersion(actual, candidate.currentVersion) && !sameStableVersion(actual, candidate.targetVersion)) return { ...base, status: 'refused', candidate, worktreePath, reason: 'Dependency changed since Scout approved it' };
    const environment = safeEnvironment();
    if (!sameStableVersion(actual, candidate.targetVersion)) {
      stage = 'Tirion';
      await adapters.runTirion(fixerPrompt(candidate), worktreePath, environment);
    }
    const afterTirion = currentVersion(readManifest(targetRoot), candidate.name);
    if (!sameStableVersion(afterTirion, candidate.targetVersion)) return { ...base, status: 'refused', candidate, worktreePath, reason: 'Tirion did not set the approved target version' };
    if (await isKillSwitchActive(join(root, 'STOP'))) return { ...base, status: 'stopped', candidate, worktreePath, reason: 'STOP file detected before install and tests' };
    stage = 'npm ci --ignore-scripts';
    await adapters.install(targetRoot, environment);
    if (await isKillSwitchActive(join(root, 'STOP'))) return { ...base, status: 'stopped', candidate, worktreePath, reason: 'STOP file detected after install and before tests' };
    stage = 'npm test';
    await adapters.test(targetRoot, environment);
    stage = 'manifest verification';
    const after = readManifest(targetRoot);
    const updated = currentVersion(after, candidate.name);
    if (!sameStableVersion(updated, candidate.targetVersion)) return { ...base, status: 'refused', candidate, worktreePath, reason: 'Tirion did not set the approved target version' };
    stage = 'diff collection';
    return { ...base, status: 'updated', candidate, worktreePath, changedPaths: await adapters.changedPaths(worktreePath), updatedDependencyNames: packageNames(after), testsPassed: true, reason: 'One approved update was applied in a throwaway worktree and tests passed' };
  } catch (error) {
    return { ...base, status: 'refused', candidate, worktreePath, reason: `${stage} failed (${safeFailureDetail(error)}); no change was promoted` };
  }
}
