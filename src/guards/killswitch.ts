import { access } from 'node:fs/promises';
import { constants } from 'node:fs';

export async function isKillSwitchActive(path = 'STOP'): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
}

export async function assertSafePoint(path = 'STOP'): Promise<void> {
  if (await isKillSwitchActive(path)) throw new Error('Nightwarden stopped: STOP file detected');
}
