import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { appendReceipt } from './receipts/chain.js';
import { loadPolicy } from './guards/policy.js';
import { runNight } from './workflow/night-run.js';

function istDate(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
}

async function main(): Promise<void> {
  const root = process.cwd();
  const command = process.argv[2] ?? 'start';
  if (command === 'start') {
    const policy = await loadPolicy(join(root, 'nightwarden.policy.yaml'));
    await runNight(root, policy);
    return;
  }
  if (command === 'pull-the-plug' || command === 'stop') {
    const date = istDate();
    await writeFile(join(root, 'STOP'), `Stop requested at ${new Date().toISOString()}\n`, { flag: 'w' });
    await appendReceipt(root, date, { idempotencyKey: `stop:${date}:${Date.now()}`, agent: 'operator', action: 'stop-requested', reason: 'STOP file created; active work will stop at its next safe point', evidence: {}, rollback: 'Remove the STOP file to permit a later start.' });
    console.log('STOP created. Active work will stop at its next safe point.');
    return;
  }
  throw new Error('Usage: npm run start-night | npm run pull-the-plug');
}

main().catch(() => {
  console.error('Nightwarden command failed. Check local policy, state, and receipt files; no environment values were printed.');
  process.exitCode = 1;
});
