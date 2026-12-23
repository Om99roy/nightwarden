import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { z } from 'zod';

const PolicySchema = z.object({
  version: z.literal(1),
  target: z.object({ kind: z.literal('sample'), path: z.literal('target-repo') }).strict(),
  packageVetting: z.object({
    minimumReleaseAgeDays: z.number().int().min(1).max(365),
    majorVersionChangesRequireHuman: z.literal(true),
    publisherChangesRequireHuman: z.boolean(),
    installScriptsRequireHuman: z.boolean(),
    maxNameDistance: z.number().int().min(0).max(2)
  }).strict(),
  scope: z.object({ allow: z.array(z.string().min(1)).min(1), forbidden: z.array(z.string().min(1)).min(1) }).strict(),
  budget: z.object({
    maxPullRequests: z.number().int().min(0),
    maxFilesChanged: z.number().int().min(0),
    maxTokens: z.number().int().min(0),
    maxRuntimeMinutes: z.number().int().min(1).max(1440)
  }).strict(),
  schedule: z.object({ cycleMinutes: z.number().int().min(1), runHours: z.number().int().min(6).max(24) }).strict()
}).strict();

export type NightwardenPolicy = z.infer<typeof PolicySchema>;

export async function loadPolicy(path = 'nightwarden.policy.yaml'): Promise<NightwardenPolicy> {
  const contents = await readFile(path, 'utf8');
  return PolicySchema.parse(parse(contents));
}

export function validatePolicy(value: unknown): NightwardenPolicy {
  return PolicySchema.parse(value);
}
