import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { checkBudget } from '../src/guards/budget.js';
import { checkDiffScope } from '../src/guards/diff-scope.js';
import { loadPolicy, validatePolicy } from '../src/guards/policy.js';
import { assertSafePoint, isKillSwitchActive } from '../src/guards/killswitch.js';

describe('policy and safety guards', () => {
  it('loads policy and rejects invalid configuration', async () => {
    const policy = await loadPolicy();
    assert.equal(policy.budget.maxRuntimeMinutes, 420);
    assert.equal(policy.schedule.cycleMinutes, 20);
    assert.equal(policy.packageVetting.majorVersionChangesRequireHuman, true);
    assert.throws(() => validatePolicy({ version: 1 }), /invalid_type/);
    assert.throws(() => validatePolicy({ ...policy, packageVetting: { ...policy.packageVetting, majorVersionChangesRequireHuman: false } }));
  });

  it('enforces allow-listed and forbidden diff paths', async () => {
    const policy = await loadPolicy();
    assert.deepEqual(checkDiffScope(['target-repo/package.json'], policy), { allowed: true });
    assert.equal(checkDiffScope(['.github/workflows/ci.yml'], policy).allowed, false);
    assert.equal(checkDiffScope(['target-repo/unknown.ts'], policy).allowed, false);
    assert.equal(checkDiffScope(['../package.json'], policy).allowed, false);
  });

  it('enforces resource budgets and rejects invalid usage', async () => {
    const policy = await loadPolicy();
    assert.deepEqual(checkBudget({ pullRequests: 1, filesChanged: 2, tokens: 500, runtimeMinutes: 60 }, policy), { allowed: true });
    assert.equal(checkBudget({ pullRequests: 6, filesChanged: 2, tokens: 500, runtimeMinutes: 60 }, policy).allowed, false);
    assert.equal(checkBudget({ pullRequests: -1, filesChanged: 0, tokens: 0, runtimeMinutes: 0 }, policy).allowed, false);
  });

  it('detects STOP at safe points and propagates unexpected filesystem errors', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'nightwarden-'));
    const stopPath = join(directory, 'STOP');
    try {
      assert.equal(await isKillSwitchActive(stopPath), false);
      await assertSafePoint(stopPath);
      await writeFile(stopPath, 'stop');
      assert.equal(await isKillSwitchActive(stopPath), true);
      await assert.rejects(assertSafePoint(stopPath), /STOP file detected/);
      await assert.rejects(isKillSwitchActive('\0'));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
