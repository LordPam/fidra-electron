import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { z } from 'zod';
import { verifyAndDecrypt } from './bundle-crypto';
import { verifyOrganisationDecision } from './organisation-authority';
import type { FolderBinding } from './folder-binding';

export const REPAIR_HISTORY_PREFIX = '.fidra-folder-repair-';
export const repairHistorySchema = z.object({
  version: z.literal(1), id: z.string().uuid(), groupId: z.string().uuid(),
  manifestHash: z.string().regex(/^[a-f0-9]{64}$/),
  legacyTeam: z.object({ administratorId: z.string().min(1).max(255) }).strict().optional(),
  objects: z.array(z.object({
    relative: z.string().regex(/^(sync|snapshots)\/[^/\\]+\.(bundle|snapshot)$/),
    hash: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict()).max(100_000),
}).strict();
export type RepairHistory = z.infer<typeof repairHistorySchema>;
type Identity = Pick<FolderBinding, 'groupId' | 'manifestHash' | 'authorityPublicKey'>;
const verified = new Map<string, RepairHistory>();
const digest = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');

/** Exact, administrator-reviewed legacy bytes only. No protocol-wide exception,
 * snapshot application, inferred receipt, or permission to replace an object. */
export function* verifiedRepairHistories(folder: string, secret: string, binding: Identity): Generator<RepairHistory> {
  if (!binding.authorityPublicKey) return;
  for (const name of fs.readdirSync(folder).filter((entry) => entry.startsWith(REPAIR_HISTORY_PREFIX) && !entry.endsWith('.tmp'))) {
    const file = path.join(folder, name); const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 32 * 1024 * 1024) throw new Error('Invalid folder-repair history record.');
    const sealed = fs.readFileSync(file);
    const key = `${binding.manifestHash}:${binding.authorityPublicKey}:${digest(sealed)}`;
    let record = verified.get(key);
    if (!record) {
      const envelope = z.object({ decision: repairHistorySchema, signature: z.string().min(1).max(1024) }).strict()
        .parse(JSON.parse(verifyAndDecrypt(sealed, secret).toString('utf8')));
      if (envelope.decision.groupId !== binding.groupId || envelope.decision.manifestHash !== binding.manifestHash
        || !verifyOrganisationDecision(binding.authorityPublicKey, envelope.decision, envelope.signature)) {
        throw new Error('Folder-repair history is not signed by this mailbox’s pinned authority.');
      }
      record = envelope.decision;
      if (verified.size > 128) verified.clear();
      verified.set(key, record);
    }
    yield record;
  }
}

export function isReviewedLegacyObject(
  folder: string, secret: string, binding: Identity, relative: string, bytes: Buffer,
): boolean {
  const objectHash = digest(bytes);
  for (const record of verifiedRepairHistories(folder, secret, binding)) {
    if (record.objects.some((item) => item.relative === relative && item.hash === objectHash)) return true;
  }
  return false;
}
