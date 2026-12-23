import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentWorkflowCheckpoint } from '@future-agi/omega-core';
import type { FixerHandoff, GatekeeperHandoff, ScoutHandoff } from '../agents/contracts.js';

export interface SavedWorkflowState {
  schemaVersion: 1;
  date: string;
  cycle: number;
  cycleId: string;
  status: 'running' | 'completed' | 'failed';
  input: { date: string; cycleId: string };
  checkpoint?: AgentWorkflowCheckpoint;
  updatedAt: string;
}

export type SavedHandoff = ScoutHandoff | FixerHandoff | GatekeeperHandoff;

function safeCycleId(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}-cycle-[1-9]\d*$/.test(value);
}

async function writeAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value)}\n`, 'utf8');
  await rename(temporary, path);
}

export async function saveWorkflowState(root: string, state: SavedWorkflowState): Promise<void> {
  await writeAtomic(join(root, 'state', 'current.json'), state);
}

export async function loadWorkflowState(root: string): Promise<SavedWorkflowState | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(root, 'state', 'current.json'), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !('schemaVersion' in parsed) || parsed.schemaVersion !== 1 || !('date' in parsed) || typeof parsed.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(parsed.date) || !('cycle' in parsed) || !Number.isInteger(parsed.cycle) || (parsed.cycle as number) < 1 || !('cycleId' in parsed) || !safeCycleId(parsed.cycleId) || !('status' in parsed) || !['running', 'completed', 'failed'].includes(String(parsed.status)) || !('input' in parsed) || !parsed.input || typeof parsed.input !== 'object' || !('updatedAt' in parsed) || typeof parsed.updatedAt !== 'string') {
      throw new Error('Invalid Nightwarden workflow state');
    }
    return parsed as SavedWorkflowState;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function saveHandoff(root: string, handoff: SavedHandoff): Promise<void> {
  if (!safeCycleId(handoff.cycleId)) throw new Error('Invalid handoff cycle ID');
  await writeAtomic(join(root, 'state', 'handoffs', `${handoff.cycleId}-${handoff.agent}.json`), handoff);
}

export async function loadHandoff<T extends SavedHandoff>(root: string, cycleId: string, agent: T['agent']): Promise<T | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(root, 'state', 'handoffs', `${cycleId}-${agent}.json`), 'utf8'));
    if (!safeCycleId(cycleId) || !parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !('schemaVersion' in parsed) || parsed.schemaVersion !== 1 || !('cycleId' in parsed) || parsed.cycleId !== cycleId || !('agent' in parsed) || parsed.agent !== agent) {
      throw new Error(`Invalid ${agent} handoff`);
    }
    return parsed as T;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}
