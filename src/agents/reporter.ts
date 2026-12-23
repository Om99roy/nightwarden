import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readReceipts, type Receipt } from '../receipts/chain.js';

function compact(receipt: Receipt): string {
  const suffix = receipt.action === 'gatekeeper-approved' && typeof receipt.evidence.pullRequestUrl === 'string' ? ` — ${receipt.evidence.pullRequestUrl}` : '';
  return `- ${receipt.agent}: ${receipt.reason}${suffix}`;
}

export function formatMorningReport(date: string, receipts: readonly Receipt[]): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Report date must use YYYY-MM-DD');
  const done = receipts.filter((item) => ['fixer-updated', 'gatekeeper-approved'].includes(item.action));
  const refused = receipts.filter((item) => item.action.includes('refused') || item.action.includes('rejected'));
  const needsYou = receipts.filter((item) => item.action.includes('needs-human') || item.action === 'gatekeeper-refused');
  const resumptions = receipts.filter((item) => item.action === 'workflow-resumed' || item.action === 'workflow-checkpointed');
  const lines = [
    `# Nightwarden morning report — ${date}`,
    '',
    '## Done',
    ...(done.length ? done.map(compact) : ['- No dependency update or pull request completed.']),
    '',
    '## Refused and why',
    ...(refused.length ? refused.map(compact) : ['- None.']),
    '',
    '## Needs you',
    ...(needsYou.length ? needsYou.map(compact) : ['- None.']),
    '',
    '## Crash/resume events',
    ...(resumptions.length ? resumptions.map(compact) : ['- None recorded.']),
    ''
  ];
  return lines.join('\n');
}

export async function writeMorningReport(root: string, date: string): Promise<string> {
  const runDirectory = join(root, 'runs', date);
  const receipts = await readReceipts(join(runDirectory, 'receipts.jsonl'));
  const report = formatMorningReport(date, receipts);
  await mkdir(runDirectory, { recursive: true });
  await writeFile(join(runDirectory, 'morning-report.md'), report, 'utf8');
  return report;
}
