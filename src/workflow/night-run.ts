import { AgentWorkflowRunner, FileOmegaDurableTaskJournalStore, OmegaRuntime, ToolRegistry, defineWorkflow, inputStep, outputStep, toolStep, type AgentWorkflowCheckpoint, type JsonValue, type ToolDefinition } from '@future-agi/omega-core';
import { join } from 'node:path';
import { scoutDependencies, approvedCandidate, candidateEvidence } from '../agents/scout.js';
import { fixApprovedPackage, type FixerAdapters } from '../agents/fixer.js';
import { gatekeeperReview, type GatekeeperAdapters } from '../agents/gatekeeper.js';
import { writeMorningReport } from '../agents/reporter.js';
import type { FixerHandoff, GatekeeperHandoff, ScoutHandoff } from '../agents/contracts.js';
import { appendReceipt } from '../receipts/chain.js';
import { isKillSwitchActive } from '../guards/killswitch.js';
import type { NightwardenPolicy } from '../guards/policy.js';
import { loadHandoff, loadWorkflowState, saveHandoff, saveWorkflowState, type SavedWorkflowState } from './state.js';

export interface NightRunAdapters {
  fetcher?: typeof fetch;
  now?: () => number;
  fixer?: FixerAdapters;
  gatekeeper?: GatekeeperAdapters;
}

function agentTool(name: string, description: string, run: () => Promise<unknown>): ToolDefinition {
  return { name, description, annotations: { idempotent: true }, inputSchema: { type: 'object', properties: {}, additionalProperties: false }, execute: async () => await run() as JsonValue };
}

async function receipt(root: string, date: string, cycleId: string, agent: string, action: string, reason: string, evidence: Record<string, string | number | boolean | null> = {}): Promise<void> {
  await appendReceipt(root, date, { idempotencyKey: `${cycleId}:${agent}:${action}:${evidence.package ?? ''}`, agent, action, reason, evidence, rollback: 'No change was promoted to the main checkout; remove the isolated worktree to roll back.' });
}

function cycleWorkflow(): ReturnType<typeof defineWorkflow> {
  return defineWorkflow({
    id: 'nightwarden-cycle', name: 'Nightwarden safe dependency cycle',
    steps: [inputStep(), toolStep('scout', 'nightwarden_scout', { arguments: {} }), toolStep('fixer', 'nightwarden_fixer', { arguments: {} }), toolStep('gatekeeper', 'nightwarden_gatekeeper', { arguments: {} }), toolStep('reporter', 'nightwarden_reporter', { arguments: {} }), outputStep()]
  });
}

export async function runCycle(root: string, policy: NightwardenPolicy, adapters: NightRunAdapters = {}, requestedDate?: string): Promise<{ status: string; date: string; cycleId: string }> {
  const existing = await loadWorkflowState(root);
  const resume = Boolean(existing && existing.status !== 'completed');
  const date = resume && existing ? existing.date : requestedDate ?? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Cycle date must use YYYY-MM-DD');
  const cycle = resume && existing ? existing.cycle : existing?.date === date ? existing.cycle + 1 : 1;
  const cycleId = resume && existing ? existing.cycleId : `${date}-cycle-${cycle}`;
  let state: SavedWorkflowState = resume && existing ? { ...existing, status: 'running', updatedAt: new Date().toISOString() } : {
    schemaVersion: 1, date, cycle, cycleId, status: 'running', input: { date, cycleId }, updatedAt: new Date().toISOString()
  };
  await saveWorkflowState(root, state);
  if (resume) await receipt(root, date, cycleId, 'workflow', 'workflow-resumed', existing?.checkpoint ? 'Restarted from the latest saved Omega checkpoint' : 'Restarted the incomplete cycle; no checkpoint had been recorded yet', { cycle });
  const scoutTool = agentTool('nightwarden_scout', 'Read-only npm metadata and target manifest scout', async () => {
    const stopped = await isKillSwitchActive(join(root, 'STOP'));
    const result = stopped ? { candidates: [], dependencyNames: [] } : await scoutDependencies(join(root, policy.target.path), policy.packageVetting.minimumReleaseAgeDays, { ...(adapters.fetcher ? { fetcher: adapters.fetcher } : {}), ...(adapters.now ? { now: adapters.now } : {}), stopRequested: () => isKillSwitchActive(join(root, 'STOP')), majorVersionChangesRequireHuman: policy.packageVetting.majorVersionChangesRequireHuman });
    const handoff: ScoutHandoff = { schemaVersion: 1, cycleId, agent: 'scout', stopped: stopped || await isKillSwitchActive(join(root, 'STOP')), candidates: result.candidates, dependencyNames: result.dependencyNames };
    await saveHandoff(root, handoff);
    for (const candidate of handoff.candidates) await receipt(root, date, cycleId, 'scout', `scout-${candidate.decision}`, candidate.reason, candidateEvidence(candidate));
    await receipt(root, date, cycleId, 'scout', stopped ? 'scout-stopped' : 'scout-completed', stopped ? 'STOP observed before registry requests' : `Reviewed ${handoff.candidates.length} packages`, { packages: handoff.candidates.length });
    return handoff;
  });
  const fixerTool = agentTool('nightwarden_fixer', 'One-package updater in a throwaway git worktree', async () => {
    const scout = await loadHandoff<ScoutHandoff>(root, cycleId, 'scout');
    if (!scout) throw new Error('Scout handoff missing; refusing to fix');
    const handoff = await fixApprovedPackage(root, cycleId, approvedCandidate(scout.candidates), scout.dependencyNames, adapters.fixer);
    await saveHandoff(root, handoff);
    await receipt(root, date, cycleId, 'fixer', `fixer-${handoff.status}`, handoff.reason, { package: handoff.candidate?.name ?? null, targetVersion: handoff.candidate?.targetVersion ?? null, filesChanged: handoff.changedPaths.length });
    return handoff;
  });
  const gatekeeperTool = agentTool('nightwarden_gatekeeper', 'Allow-list, dependency, tests and branch SonarQube decision', async () => {
    const fix = await loadHandoff<FixerHandoff>(root, cycleId, 'fixer');
    if (!fix) throw new Error('Fixer handoff missing; refusing to gate');
    const stopped = await isKillSwitchActive(join(root, 'STOP'));
    const handoff: GatekeeperHandoff = stopped
      ? { schemaVersion: 1, cycleId, agent: 'gatekeeper', decision: 'refuse', reason: 'STOP observed before Gatekeeper review', changedPaths: fix.changedPaths }
      : await gatekeeperReview(fix, policy, adapters.gatekeeper);
    await saveHandoff(root, handoff);
    await receipt(root, date, cycleId, 'gatekeeper', `gatekeeper-${handoff.decision === 'approve' ? 'approved' : 'refused'}`, handoff.reason, { pullRequestUrl: handoff.pullRequestUrl ?? null, filesChanged: handoff.changedPaths.length });
    return handoff satisfies GatekeeperHandoff;
  });
  const reporterTool = agentTool('nightwarden_reporter', 'Write a timestamped morning report from verified receipts', async () => {
    const report = await writeMorningReport(root, date);
    await receipt(root, date, cycleId, 'reporter', 'report-written', 'Morning report written from the verified receipt chain', { characters: report.length });
    return { reportPath: `runs/${date}/morning-report.md` };
  });
  const registry = new ToolRegistry({ validateInput: true, toolErrors: 'raise' });
  for (const tool of [scoutTool, fixerTool, gatekeeperTool, reporterTool]) registry.register(tool);
  const runtime = new OmegaRuntime({ tools: registry });
  const workflow = cycleWorkflow().workflow;
  const runner = new AgentWorkflowRunner({ runtime, maxSupersteps: 8, durability: 'sync', journal: { store: new FileOmegaDurableTaskJournalStore(join(root, 'state', `${cycleId}.tool-journal.json`)), runId: cycleId }, onCheckpoint: async (checkpoint: AgentWorkflowCheckpoint) => {
    state = { ...state, status: 'running', checkpoint, updatedAt: new Date().toISOString() };
    await saveWorkflowState(root, state);
    await appendReceipt(root, date, { idempotencyKey: `${cycleId}:checkpoint:${checkpoint.id}`, agent: 'workflow', action: 'workflow-checkpointed', reason: 'Omega checkpoint durably saved', evidence: { superstep: checkpoint.superstep, completedNodes: checkpoint.completedNodeIds.length }, rollback: 'Resume from this checkpoint; completed nodes are not re-run.' });
  }, onEvent: async (event) => {
    if (!event.kind.startsWith('workflow.step.')) return;
    const key = `${cycleId}:${event.kind}:${event.nodeId ?? 'unknown'}:${event.timestamp}`;
    await appendReceipt(root, date, { idempotencyKey: key, agent: 'workflow', action: event.kind.replace('workflow.', 'workflow-'), reason: `Omega ${event.kind}${event.nodeId ? ` at ${event.nodeId}` : ''}`, evidence: { node: event.nodeId ?? null, superstep: event.superstep ?? null }, rollback: 'Resume from the latest saved Omega checkpoint.' });
  } });
  const input = { input: { date, cycleId } };
  const output = resume && state.checkpoint ? await runner.resume(workflow, input, { checkpoint: state.checkpoint }) : await runner.run(workflow, input);
  const finalCheckpoint = output.checkpoints.at(-1);
  state = { ...state, status: output.status === 'succeeded' ? 'completed' : 'failed', ...(finalCheckpoint ? { checkpoint: finalCheckpoint } : {}), updatedAt: new Date().toISOString() };
  await saveWorkflowState(root, state);
  if (output.status !== 'succeeded') await receipt(root, date, cycleId, 'workflow', 'workflow-failed', `Omega workflow ended with status ${output.status}`, { status: output.status });
  return { status: output.status, date, cycleId };
}

export function cycleIntervalMinutes(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1440) throw new Error('NIGHTWARDEN_INTERVAL_MINUTES must be an integer from 1 to 1440');
  return parsed;
}

export async function runNight(root: string, policy: NightwardenPolicy, adapters: NightRunAdapters = {}, options: { once?: boolean; intervalMinutes?: number } = {}): Promise<void> {
  const intervalMinutes = options.intervalMinutes ?? cycleIntervalMinutes(process.env.NIGHTWARDEN_INTERVAL_MINUTES, policy.schedule.cycleMinutes);
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  await receipt(root, date, `night-${date}`, 'workflow', 'night-run-started', `Cycle interval is ${intervalMinutes} minute(s)`, { intervalMinutes });
  while (!(await isKillSwitchActive(join(root, 'STOP')))) {
    await runCycle(root, policy, adapters);
    if (options.once) return;
    const deadline = Date.now() + intervalMinutes * 60_000;
    while (Date.now() < deadline && !(await isKillSwitchActive(join(root, 'STOP')))) await new Promise((resolve) => setTimeout(resolve, Math.min(1000, deadline - Date.now())));
  }
  await receipt(root, date, `night-${date}`, 'workflow', 'night-run-stopped', 'STOP file detected; no new cycle will start');
}
