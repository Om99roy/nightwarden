import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export interface ReceiptInput {
  idempotencyKey: string;
  agent: string;
  action: string;
  reason: string;
  evidence: Record<string, string | number | boolean | null>;
  rollback: string;
}

export interface Receipt extends ReceiptInput {
  timestamp: string;
  previousHash: string | null;
  hash: string;
}

function receiptHash(receipt: Omit<Receipt, 'hash'>): string {
  return createHash('sha256').update(JSON.stringify(receipt)).digest('hex');
}

export function verifyReceiptChain(receipts: readonly Receipt[]): boolean {
  let previousHash: string | null = null;
  for (const receipt of receipts) {
    const { hash, ...body } = receipt;
    if (receipt.previousHash !== previousHash || receiptHash(body) !== hash) return false;
    previousHash = hash;
  }
  return true;
}

export async function readReceipts(path: string): Promise<Receipt[]> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
  const receipts = text.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as Receipt);
  if (!verifyReceiptChain(receipts)) throw new Error('Receipt hash chain is invalid; refusing to continue');
  return receipts;
}

export async function appendReceipt(root: string, date: string, input: ReceiptInput, now = new Date()): Promise<Receipt> {
  const directory = join(root, 'runs', date);
  const receiptPath = join(directory, 'receipts.jsonl');
  const receipts = await readReceipts(receiptPath);
  const existing = receipts.find((receipt) => receipt.idempotencyKey === input.idempotencyKey);
  if (existing) return existing;
  const previousHash = receipts.at(-1)?.hash ?? null;
  const body: Omit<Receipt, 'hash'> = { ...input, timestamp: now.toISOString(), previousHash };
  const receipt: Receipt = { ...body, hash: receiptHash(body) };
  await mkdir(dirname(receiptPath), { recursive: true });
  await appendFile(receiptPath, `${JSON.stringify(receipt)}\n`, 'utf8');
  await mkdir(directory, { recursive: true });
  await appendFile(join(directory, 'night-shift.log'), `${receipt.timestamp} [${receipt.agent}] ${receipt.action}: ${receipt.reason}\n`, 'utf8');
  return receipt;
}
