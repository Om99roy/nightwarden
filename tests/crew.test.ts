import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { describe, it } from 'node:test';
import { scoutDependencies } from '../src/agents/scout.js';
import { ensureCleanWorktree, fixApprovedPackage, gitExecutablePath, validateGitExecutablePath, type FixerAdapters } from '../src/agents/fixer.js';
import { gatekeeperReview } from '../src/agents/gatekeeper.js';
import { formatMorningReport, writeMorningReport } from '../src/agents/reporter.js';
import type { FixerHandoff, PackageCandidate, ScoutHandoff } from '../src/agents/contracts.js';
import { compareStableVersions, isSafePackageName, isStableVersion, vetPackageRelease } from '../src/guards/package-vetting.js';
import { loadPolicy } from '../src/guards/policy.js';
import { appendReceipt, readReceipts, verifyReceiptChain } from '../src/receipts/chain.js';
import { loadHandoff, loadWorkflowState, saveHandoff, saveWorkflowState, type SavedWorkflowState } from '../src/workflow/state.js';
import { cycleIntervalMinutes, runCycle, runNight } from '../src/workflow/night-run.js';
import { AgentWorkflowRunner, FileOmegaDurableTaskJournalStore, OmegaRuntime, ToolRegistry, defineWorkflow, inputStep, outputStep, toolStep, type ToolDefinition } from '@future-agi/omega-core';

const approved: PackageCandidate = { name: 'safe-lib', currentVersion: '1.0.0', targetVersion: '1.1.0', decision: 'approved', reason: 'Old enough and no install scripts' };
const registryPackage = (version: string, scripts: Record<string, string> = {}) => ({
  'dist-tags': { latest: version }, versions: { [version]: { scripts } }, time: { [version]: '2020-01-01T00:00:00.000Z' }
});

async function withTemp(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'nightwarden-crew-'));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}

describe('package vetting and Scout', () => {
  it('validates safe names and compares only stable versions', () => {
    assert.equal(isSafePackageName('@safe-scope/lib'), true);
    assert.equal(isSafePackageName('@omega/core'), false);
    assert.equal(isSafePackageName('../unsafe'), false);
    assert.equal(isStableVersion('v1.2.3'), true);
    assert.equal(isStableVersion('1.2.3-beta'), false);
    assert.equal(compareStableVersions('1.2.3', '1.2.0'), 3);
    assert.equal(compareStableVersions('1.2.3-beta', '1.2.0'), undefined);
  });

  it('requires existence, minimum release age, and no lifecycle install scripts', () => {
    const old = '2020-01-01T00:00:00.000Z';
    assert.equal(vetPackageRelease({ exists: false }, 7).decision, 'rejected');
    assert.equal(vetPackageRelease({ exists: true }, 7).decision, 'needs-human');
    assert.equal(vetPackageRelease({ exists: true, version: '1.0.0', publishedAt: 'bad' }, 7).decision, 'needs-human');
    assert.equal(vetPackageRelease({ exists: true, version: '1.0.0', publishedAt: new Date().toISOString() }, 7).decision, 'needs-human');
    assert.equal(vetPackageRelease({ exists: true, version: '1.0.0', publishedAt: old, installScripts: ['postinstall'] }, 7).decision, 'needs-human');
    assert.equal(vetPackageRelease({ exists: true, version: '1.0.0', publishedAt: old }, 7).decision, 'approved');
  });

  it('lists updates and applies the vetting guard to registry metadata', async () => withTemp(async (root) => {
    await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: { 'safe-lib': '^1.0.0', scripted: '1.0.0', current: '1.1.0', missing: '1.0.0', 'no-release': '1.0.0', 'bad-time': '1.0.0', fresh: '1.0.0' } }));
    const fetcher: typeof fetch = async (input, init) => {
      assert.equal(new Headers(init?.headers).get('accept'), 'application/json');
      const name = decodeURIComponent(String(input).slice('https://registry.test/'.length));
      if (name === 'missing') return new Response('', { status: 404 });
      if (name === 'no-release') return new Response(JSON.stringify({ 'dist-tags': { latest: '1.1.0' }, versions: {}, time: {} }), { status: 200 });
      const version = name === 'current' ? '1.1.0' : '1.2.0';
      const base = name === 'scripted' ? registryPackage('1.1.0', { postinstall: 'node setup.js' }) : registryPackage(version);
      const metadata = name === 'bad-time' ? { ...base, time: { [version]: 'not-a-date' } } : name === 'fresh' ? { ...base, time: { [version]: '2025-12-30T00:00:00.000Z' } } : base;
      return new Response(JSON.stringify(name === 'safe-lib' ? [metadata] : metadata), { status: 200 });
    };
    const result = await scoutDependencies(root, 7, { fetcher, now: () => Date.parse('2026-01-01T00:00:00.000Z'), registryUrl: 'https://registry.test' });
    assert.deepEqual(result.dependencyNames, ['bad-time', 'current', 'fresh', 'missing', 'no-release', 'safe-lib', 'scripted']);
    assert.equal(result.candidates.find((item) => item.name === 'safe-lib')?.decision, 'approved');
    assert.equal(result.candidates.find((item) => item.name === 'scripted')?.decision, 'needs-human');
    assert.equal(result.candidates.find((item) => item.name === 'current')?.decision, 'current');
    assert.equal(result.candidates.find((item) => item.name === 'missing')?.decision, 'rejected');
    assert.equal(result.candidates.find((item) => item.name === 'no-release')?.decision, 'needs-human');
    assert.equal(result.candidates.find((item) => item.name === 'bad-time')?.decision, 'needs-human');
    assert.equal(result.candidates.find((item) => item.name === 'fresh')?.decision, 'needs-human');
  }));

  it('requires human review for major updates while approving minor and patch updates', async () => withTemp(async (root) => {
    await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: { major: '4.17.21', minor: '1.0.0', patch: '1.0.0' } }));
    const targets: Record<string, string> = { major: '5.0.6', minor: '1.1.0', patch: '1.0.1' };
    const fetcher: typeof fetch = async (input) => {
      const name = decodeURIComponent(String(input).slice('https://registry.test/'.length));
      return new Response(JSON.stringify(registryPackage(targets[name]!)), { status: 200 });
    };
    const result = await scoutDependencies(root, 7, { fetcher, now: () => Date.parse('2026-01-01T00:00:00.000Z'), registryUrl: 'https://registry.test' });
    const candidates = new Map(result.candidates.map((candidate) => [candidate.name, candidate]));
    assert.equal(candidates.get('major')?.decision, 'needs-human');
    assert.equal(candidates.get('major')?.reason, 'major version change requires review');
    assert.equal(candidates.get('minor')?.decision, 'approved');
    assert.equal(candidates.get('patch')?.decision, 'approved');
  }));

  it('returns no candidates for an empty manifest without contacting the registry', async () => withTemp(async (root) => {
    await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: {}, devDependencies: {} }));
    const result = await scoutDependencies(root, 7, { fetcher: async () => { throw new Error('must not fetch'); } });
    assert.deepEqual(result, { candidates: [], dependencyNames: [] });
  }));

  it('stops Scout before its next package lookup when STOP is observed', async () => withTemp(async (root) => {
    await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: { 'safe-lib': '1.0.0' } }));
    const result = await scoutDependencies(root, 7, { stopRequested: async () => true, fetcher: async () => { throw new Error('must not fetch'); } });
    assert.deepEqual(result.candidates, []);
    assert.deepEqual(result.dependencyNames, ['safe-lib']);
  }));

  it('fails closed on unsupported ranges, malformed metadata, and registry errors', async () => withTemp(async (root) => {
    await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: { 'bad-range': 'workspace:*', 'broken-json': '1.0.0', 'network-down': '1.0.0' } }));
    const fetcher: typeof fetch = async (input) => {
      if (String(input).includes('network-down')) throw new Error('private details omitted');
      return String(input).includes('broken-json') ? new Response('[]', { status: 200 }) : new Response('{}', { status: 200 });
    };
    const result = await scoutDependencies(root, 7, { fetcher });
    assert.equal(result.candidates.every((candidate) => candidate.decision === 'needs-human'), true);
  }));
});

describe('Fixer isolation', () => {
  it('uses a fixed absolute Git executable and fails closed for invalid paths', async () => withTemp(async (root) => {
    const expected = process.platform === 'win32' ? 'C:\\Program Files\\Git\\cmd\\git.exe' : '/usr/bin/git';
    const executable = gitExecutablePath();
    assert.equal(executable, expected);
    assert.equal(isAbsolute(executable), true);
    assert.throws(() => validateGitExecutablePath('git'), /must be absolute/);
    assert.throws(() => validateGitExecutablePath(join(root, 'missing-git')), /not found at the configured path/);
    const directory = join(root, 'not-an-executable');
    await mkdir(directory);
    assert.throws(() => validateGitExecutablePath(directory), /does not refer to a file/);
  }));

  it('updates only the approved package in a worktree and hides token environment variables', async () => withTemp(async (root) => {
    const oldToken = process.env.GITHUB_TOKEN;
    const oldPath = process.env.PATH;
    process.env.GITHUB_TOKEN = 'must-not-pass';
    process.env.PATH = `${root};${oldPath ?? ''}`;
    let testRoot: string | undefined;
    const adapters: FixerAdapters = {
      async ensureWorktree(path) {
        await mkdir(join(path, 'target-repo'), { recursive: true });
        await writeFile(join(path, 'target-repo', 'package.json'), JSON.stringify({ dependencies: { 'safe-lib': '^1.0.0', stable: '2.0.0', alpha: '1.0.0', zebra: '1.0.0' } }));
      },
      async runTirion(_prompt, cwd, environment) {
        assert.equal(environment.GITHUB_TOKEN, undefined);
        assert.notEqual(environment.PATH, process.env.PATH);
        assert.equal(environment.PATH?.includes(root), false);
        const expectedPath = process.platform === 'win32' ? 'C:\\Program Files\\nodejs;C:\\Program Files\\Git\\cmd;C:\\Windows\\System32;C:\\Windows' : '/usr/local/bin:/usr/bin:/bin';
        assert.equal(environment.PATH, expectedPath);
        await writeFile(join(cwd, 'target-repo', 'package.json'), JSON.stringify({ dependencies: { 'safe-lib': '~1.1.0', stable: '2.0.0', alpha: '1.0.0', zebra: '1.0.0' } }));
      },
      async install() {}, async test(path) { testRoot = path; }, async changedPaths() { return ['target-repo/package.json', 'target-repo/package-lock.json']; }
    };
    try {
      const result = await fixApprovedPackage(root, 'cycle-1', approved, ['stable', 'safe-lib', 'zebra', 'alpha'], adapters);
      assert.equal(result.status, 'updated');
      assert.equal(result.testsPassed, true);
      assert.equal(result.changedPaths.length, 2);
      assert.deepEqual(result.updatedDependencyNames, ['alpha', 'safe-lib', 'stable', 'zebra']);
      assert.equal(testRoot, join(result.worktreePath ?? '', 'target-repo'));
      const nextCycle = await fixApprovedPackage(root, 'cycle-1b', approved, ['safe-lib', 'stable', 'alpha', 'zebra'], adapters);
      assert.equal(nextCycle.status, 'updated');
      assert.notEqual(nextCycle.worktreePath, result.worktreePath);
    } finally {
      if (oldToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = oldToken;
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
    }
  }));

  it('does not run for absent candidates and refuses stale or failed attempts', async () => withTemp(async (root) => {
    const noChange = await fixApprovedPackage(root, 'cycle-2', undefined, []);
    assert.equal(noChange.status, 'no-update');
    const withoutTarget: PackageCandidate = { name: 'safe-lib', currentVersion: '1.0.0', decision: 'approved', reason: 'missing target' };
    assert.equal((await fixApprovedPackage(root, 'cycle-2a', withoutTarget, ['safe-lib'])).status, 'no-update');
    await writeFile(join(root, 'STOP'), 'stop');
    const stopped = await fixApprovedPackage(root, 'cycle-2b', approved, ['safe-lib']);
    assert.equal(stopped.status, 'stopped');
    await rm(join(root, 'STOP'));
    const staleAdapters: FixerAdapters = {
      async ensureWorktree(path) { await mkdir(join(path, 'target-repo'), { recursive: true }); await writeFile(join(path, 'target-repo', 'package.json'), JSON.stringify({ dependencies: { 'safe-lib': '0.9.0' } })); },
      async runTirion() {}, async install() {}, async test() {}, async changedPaths() { return []; }
    };
    const mismatch = await fixApprovedPackage(root, 'cycle-3', approved, ['safe-lib'], staleAdapters);
    assert.equal(mismatch.status, 'refused');
    assert.match(mismatch.reason, /Dependency changed since Scout approved it/);
    const failingAdapters: FixerAdapters = { ...staleAdapters, async ensureWorktree(path) { await mkdir(join(path, 'target-repo'), { recursive: true }); await writeFile(join(path, 'target-repo', 'package.json'), JSON.stringify({ dependencies: { 'safe-lib': '1.0.0' } })); }, async runTirion() { throw new Error('not copied to receipt'); } };
    const failed = await fixApprovedPackage(root, 'cycle-4', approved, ['safe-lib'], failingAdapters);
    assert.equal(failed.status, 'refused');
    assert.match(failed.reason, /Tirion failed \(Error\)/);
    assert.doesNotMatch(failed.reason, /not copied to receipt/);
    let noOpInstalled = false;
    let noOpTested = false;
    const noOpAdapters: FixerAdapters = { ...staleAdapters, async ensureWorktree(path) { await mkdir(join(path, 'target-repo'), { recursive: true }); await writeFile(join(path, 'target-repo', 'package.json'), JSON.stringify({ dependencies: { 'safe-lib': '1.0.0' } })); }, async install() { noOpInstalled = true; }, async test() { noOpTested = true; } };
    const noOp = await fixApprovedPackage(root, 'cycle-4b', approved, ['safe-lib'], noOpAdapters);
    assert.equal(noOp.status, 'refused');
    assert.match(noOp.reason, /Tirion did not set the approved target version/);
    assert.equal(noOpInstalled, false);
    assert.equal(noOpTested, false);
    const stoppedAdapters: FixerAdapters = {
      async ensureWorktree(path) { await mkdir(join(path, 'target-repo'), { recursive: true }); await writeFile(join(path, 'target-repo', 'package.json'), JSON.stringify({ dependencies: { 'safe-lib': '1.0.0' } })); },
      async runTirion(_prompt, cwd) { await writeFile(join(cwd, 'target-repo', 'package.json'), JSON.stringify({ dependencies: { 'safe-lib': '1.1.0' } })); },
      async install() { await writeFile(join(root, 'STOP'), 'stop'); }, async test() { throw new Error('test must not run after STOP'); }, async changedPaths() { return []; }
    };
    assert.equal((await fixApprovedPackage(root, 'cycle-5', approved, ['safe-lib'], stoppedAdapters)).status, 'stopped');
  }));

  it('refuses a worktree registered to another repository', async () => withTemp(async (root) => {
    await mkdir(join(root, 'target-repo'), { recursive: true });
    await writeFile(join(root, 'target-repo', 'package.json'), JSON.stringify({ dependencies: {} }));
    execFileSync('git', ['init', '--quiet'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Nightwarden Test'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'nightwarden-test@example.invalid'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['add', 'target-repo/package.json'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '--quiet', '-m', 'baseline'], { cwd: root, stdio: 'ignore' });

    const foreignRepository = join(root, 'foreign-repository');
    const foreignFile = join(foreignRepository, 'package.json');
    await mkdir(foreignRepository, { recursive: true });
    await writeFile(foreignFile, JSON.stringify({ dependencies: {} }));
    execFileSync('git', ['init', '--quiet'], { cwd: foreignRepository, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Nightwarden Test'], { cwd: foreignRepository, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'nightwarden-test@example.invalid'], { cwd: foreignRepository, stdio: 'ignore' });
    execFileSync('git', ['add', 'package.json'], { cwd: foreignRepository, stdio: 'ignore' });
    execFileSync('git', ['commit', '--quiet', '-m', 'foreign baseline'], { cwd: foreignRepository, stdio: 'ignore' });

    const worktree = join(root, 'worktrees', 'foreign-cycle');
    await mkdir(join(root, 'worktrees'), { recursive: true });
    execFileSync('git', ['worktree', 'add', '--detach', worktree, 'HEAD'], { cwd: foreignRepository, stdio: 'ignore' });
    assert.throws(() => ensureCleanWorktree(worktree, root), /not registered to this Nightwarden repository/);
  }));

  it('resets a reused worktree to the current repo commit and removes stale files', async () => withTemp(async (root) => {
    const manifestPath = join(root, 'target-repo', 'package.json');
    const originalManifest = JSON.stringify({ dependencies: { 'safe-lib': '^1.0.0' } });
    await mkdir(join(root, 'target-repo'), { recursive: true });
    await writeFile(manifestPath, originalManifest);
    execFileSync('git', ['init', '--quiet'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Nightwarden Test'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'nightwarden-test@example.invalid'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['add', 'target-repo/package.json'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '--quiet', '-m', 'baseline'], { cwd: root, stdio: 'ignore' });
    const worktree = join(root, 'worktrees', 'test-cycle');
    ensureCleanWorktree(worktree, root);
    await writeFile(join(worktree, 'target-repo', 'package.json'), JSON.stringify({ dependencies: { 'safe-lib': '9.9.9' } }));
    const staleFile = join(worktree, 'stale-leftover.txt');
    await writeFile(staleFile, 'must be removed');
    ensureCleanWorktree(worktree, root);
    assert.equal(await readFile(join(worktree, 'target-repo', 'package.json'), 'utf8'), originalManifest);
    assert.equal(existsSync(staleFile), false);
  }));
});

describe('Gatekeeper decisions', () => {
  it('opens a PR only after scoped, dependency-safe, tested change passes branch Sonar', async () => {
    const policy = await loadPolicy();
    const fix: FixerHandoff = { schemaVersion: 1, cycleId: 'gate-1', agent: 'fixer', status: 'updated', candidate: approved, worktreePath: '/tmp/worktree', changedPaths: ['target-repo/package.json', 'target-repo/package-lock.json'], originalDependencyNames: ['zebra', 'safe-lib', 'alpha'], updatedDependencyNames: ['alpha', 'zebra', 'safe-lib'], testsPassed: true, reason: 'tests passed' };
    let opened = false;
    const result = await gatekeeperReview(fix, policy, { async checkSonarGate() { return { status: 'passed', reason: 'check run passed' }; }, async openPullRequest() { opened = true; return 'https://example.test/pr/1'; } });
    assert.equal(result.decision, 'approve');
    assert.equal(opened, true);
    assert.equal(result.pullRequestUrl, 'https://example.test/pr/1');
  });

  it('refuses failed scope, dependency changes, tests, and unknown Sonar results', async () => {
    const policy = await loadPolicy();
    const base: FixerHandoff = { schemaVersion: 1, cycleId: 'gate-2', agent: 'fixer', status: 'updated', candidate: approved, changedPaths: ['target-repo/package.json'], originalDependencyNames: ['zebra', 'safe-lib', 'alpha'], updatedDependencyNames: ['alpha', 'zebra', 'safe-lib'], testsPassed: true, reason: 'tests passed' };
    assert.equal((await gatekeeperReview({ ...base, changedPaths: ['.env'] }, policy)).decision, 'refuse');
    assert.equal((await gatekeeperReview({ ...base, updatedDependencyNames: ['safe-lib', 'new-dep'] }, policy)).decision, 'refuse');
    assert.equal((await gatekeeperReview({ ...base, testsPassed: false }, policy)).decision, 'refuse');
    assert.equal((await gatekeeperReview({ ...base, changedPaths: [] }, policy)).decision, 'refuse');
    assert.match((await gatekeeperReview(base, policy, { async checkSonarGate() { return { status: 'failed', reason: 'branch gate red' }; } })).reason, /SonarQube gate failed/);
    assert.match((await gatekeeperReview(base, policy, { async checkSonarGate() { return { status: 'passed', reason: 'ok' }; }, async openPullRequest() { throw new Error('hidden details'); } })).reason, /PR creation failed/);
    assert.match((await gatekeeperReview(base, policy)).reason, /SonarQube gate unknown/);
    assert.match((await gatekeeperReview(base, policy, { async checkSonarGate() { return { status: 'passed', reason: 'ok' }; } })).reason, /PR adapter is not configured/);
    assert.equal((await gatekeeperReview({ ...base, status: 'refused' }, policy)).decision, 'refuse');
  });
});

describe('saved state, receipts, and reports', () => {
  it('writes resumable state and typed agent handoffs atomically', async () => withTemp(async (root) => {
    const state: SavedWorkflowState = { schemaVersion: 1, date: '2026-01-05', cycle: 1, cycleId: '2026-01-05-cycle-1', status: 'running', input: { date: '2026-01-05', cycleId: '2026-01-05-cycle-1' }, updatedAt: new Date().toISOString() };
    await saveWorkflowState(root, state);
    assert.equal((await loadWorkflowState(root))?.cycleId, '2026-01-05-cycle-1');
    const handoff = { schemaVersion: 1 as const, cycleId: '2026-01-05-cycle-1', agent: 'scout' as const, stopped: false, candidates: [approved], dependencyNames: ['safe-lib'] };
    await saveHandoff(root, handoff);
    assert.equal((await loadHandoff<ScoutHandoff>(root, '2026-01-05-cycle-1', 'scout'))?.candidates.length, 1);
    assert.equal(await loadHandoff(root, 'missing', 'scout'), undefined);
    await assert.rejects(saveHandoff(root, { ...handoff, cycleId: '../escape' }), /Invalid handoff cycle ID/);
    await writeFile(join(root, 'state', 'handoffs', '2026-01-05-cycle-1-scout.json'), JSON.stringify({ ...handoff, agent: 'fixer' }));
    await assert.rejects(loadHandoff<ScoutHandoff>(root, '2026-01-05-cycle-1', 'scout'), /Invalid scout handoff/);
    await writeFile(join(root, 'state', 'current.json'), JSON.stringify({ schemaVersion: 1, cycleId: '../../escape' }));
    await assert.rejects(loadWorkflowState(root), /Invalid Nightwarden workflow state/);
  }));

  it('appends idempotent hash-chained receipts and detects tampering', async () => withTemp(async (root) => {
    const receipt = await appendReceipt(root, '2026-01-05', { idempotencyKey: 'one', agent: 'scout', action: 'scout-approved', reason: 'safe', evidence: { package: 'safe-lib' }, rollback: 'none' });
    assert.deepEqual(await appendReceipt(root, '2026-01-05', { idempotencyKey: 'one', agent: 'scout', action: 'scout-approved', reason: 'safe', evidence: { package: 'safe-lib' }, rollback: 'none' }), receipt);
    await appendReceipt(root, '2026-01-05', { idempotencyKey: 'two', agent: 'gatekeeper', action: 'gatekeeper-refused', reason: 'unknown gate', evidence: {}, rollback: 'none' });
    const records = await readReceipts(join(root, 'runs', '2026-01-05', 'receipts.jsonl'));
    assert.equal(records.length, 2);
    assert.equal(verifyReceiptChain(records), true);
    assert.equal(verifyReceiptChain([{ ...records[0]!, reason: 'tampered' }]), false);
    const report = formatMorningReport('2026-01-05', records);
    assert.match(report, /## Refused and why/);
    assert.match(report, /## Needs you/);
    await writeMorningReport(root, '2026-01-05');
    await assert.rejects(writeMorningReport(root, '../bad'));
  }));
});

describe('Omega checkpoint and nightly cycle', () => {
  it('resumes from a failed Omega checkpoint without repeating completed work', async () => withTemp(async (root) => {
    let firstCalls = 0;
    let secondCalls = 0;
    let failOnce = true;
    let checkpoint: import('@future-agi/omega-core').AgentWorkflowCheckpoint | undefined;
    const first: ToolDefinition = { name: 'step_one', description: 'first', annotations: { idempotent: true }, inputSchema: { type: 'object', properties: {}, additionalProperties: false }, execute: async () => { firstCalls += 1; return { done: true }; } };
    const second: ToolDefinition = { name: 'step_two', description: 'second', annotations: { idempotent: true }, inputSchema: { type: 'object', properties: {}, additionalProperties: false }, execute: async () => { secondCalls += 1; if (failOnce) { failOnce = false; throw new Error('transient'); } return { done: true }; } };
    const tools = new ToolRegistry({ validateInput: true, toolErrors: 'raise' });
    tools.register(first).register(second);
    const workflow = defineWorkflow({ id: 'resume-test', name: 'resume test', steps: [inputStep(), toolStep('one', 'step_one', { arguments: {} }), toolStep('two', 'step_two', { arguments: {} }), outputStep()] }).workflow;
    const runtime = new OmegaRuntime({ tools });
    const journalPath = join(root, 'tool-journal.json');
    const runner = new AgentWorkflowRunner({ runtime, durability: 'sync', journal: { store: new FileOmegaDurableTaskJournalStore(journalPath), runId: 'resume-run' }, onCheckpoint: (value) => { checkpoint = value; } });
    const firstRun = await runner.run(workflow, { input: {} });
    assert.equal(firstRun.status, 'failed');
    assert.ok(checkpoint);
    const resumed = await new AgentWorkflowRunner({ runtime, journal: { store: new FileOmegaDurableTaskJournalStore(journalPath), runId: 'resume-run' } }).resume(workflow, { input: {} }, { checkpoint: checkpoint! });
    assert.equal(resumed.status, 'succeeded');
    assert.equal(firstCalls, 1);
    assert.equal(secondCalls, 2);
  }));

  it('runs Scout, Fixer, Gatekeeper, and Reporter through Omega with a passed gate', async () => withTemp(async (root) => {
    await mkdir(join(root, 'target-repo'), { recursive: true });
    await writeFile(join(root, 'target-repo', 'package.json'), JSON.stringify({ dependencies: { 'safe-lib': '1.0.0' } }));
    const policy = await loadPolicy();
    const adapters = {
      fetcher: (async () => new Response(JSON.stringify(registryPackage('1.1.0')), { status: 200 })) as typeof fetch,
      now: () => Date.parse('2026-01-01T00:00:00.000Z'),
      fixer: {
        async ensureWorktree(path: string) { await mkdir(join(path, 'target-repo'), { recursive: true }); await writeFile(join(path, 'target-repo', 'package.json'), JSON.stringify({ dependencies: { 'safe-lib': '1.0.0' } })); },
        async runTirion(_prompt: string, cwd: string) { await writeFile(join(cwd, 'target-repo', 'package.json'), JSON.stringify({ dependencies: { 'safe-lib': '1.1.0' } })); },
        async install() {}, async test() {}, async changedPaths() { return ['target-repo/package.json', 'target-repo/package-lock.json']; }
      },
      gatekeeper: { async checkSonarGate() { return { status: 'passed' as const, reason: 'branch check passed' }; }, async openPullRequest() { return 'https://example.test/pr/2'; } }
    };
    const result = await runCycle(root, policy, adapters, '2026-01-05');
    assert.equal(result.status, 'succeeded');
    assert.equal((await loadWorkflowState(root))?.status, 'completed');
    const receipts = await readReceipts(join(root, 'runs', '2026-01-05', 'receipts.jsonl'));
    assert.equal(receipts.some((item) => item.action === 'gatekeeper-approved'), true);
    assert.equal(receipts.some((item) => item.action === 'workflow-checkpointed'), true);
    assert.match(await readFile(join(root, 'runs', '2026-01-05', 'morning-report.md'), 'utf8'), /example\.test\/pr\/2/);
  }));

  it('runs one complete empty cycle from the scheduler and then returns', async () => withTemp(async (root) => {
    await mkdir(join(root, 'target-repo'), { recursive: true });
    await writeFile(join(root, 'target-repo', 'package.json'), JSON.stringify({ dependencies: {} }));
    await runNight(root, await loadPolicy(), {}, { once: true, intervalMinutes: 1 });
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    assert.equal((await loadWorkflowState(root))?.status, 'completed');
    assert.match(await readFile(join(root, 'runs', date, 'morning-report.md'), 'utf8'), /## Crash\/resume events/);
  }));

  it('validates interval configuration and records a stop request without starting a cycle', async () => withTemp(async (root) => {
    const policy = await loadPolicy();
    assert.equal(cycleIntervalMinutes(undefined, 20), 20);
    assert.equal(cycleIntervalMinutes('5', 20), 5);
    assert.throws(() => cycleIntervalMinutes('0', 20));
    await writeFile(join(root, 'STOP'), 'stop');
    await runNight(root, policy, {}, { once: true, intervalMinutes: 1 });
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const records = await readReceipts(join(root, 'runs', date, 'receipts.jsonl'));
    assert.equal(records.some((item) => item.action === 'night-run-started'), true);
    assert.equal(records.some((item) => item.action === 'night-run-stopped'), true);
  }));
});
