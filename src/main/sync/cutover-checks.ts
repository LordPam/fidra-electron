import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { z } from 'zod';
import type Database from 'better-sqlite3';
import { encryptAndSign, verifyAndDecrypt } from './bundle-crypto';
import {
  signOrganisationDecision,
  verifyOrganisationDecision,
} from './organisation-authority';
import { writeSyncFileExclusively } from './bundle-io';
import type { FolderBinding } from './folder-binding';
const schema = z
  .object({
    version: z.literal(1),
    kind: z.literal('cutover-check'),
    id: z.string().uuid(),
    round: z.string().uuid(),
    groupId: z.string().uuid(),
    locationId: z.string().uuid(),
    manifestHash: z.string().regex(/^[a-f0-9]{64}$/),
    createdAt: z.iso.datetime(),
  })
  .strict();
export function latestCutoverCheck(
  folder: string,
  secret: string,
  binding: FolderBinding,
  id?: string,
): { id: string; round: string; createdAt: string } | null {
  const dir = path.join(folder, 'cutovers');
  if (!fs.existsSync(dir) || !binding.authorityPublicKey) return null;
  const records: z.infer<typeof schema>[] = [];
  for (const name of fs
    .readdirSync(dir)
    .filter((value) => value.endsWith('.check'))) {
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16384)
      throw new Error('Invalid cutover check.');
    const envelope = JSON.parse(
      verifyAndDecrypt(fs.readFileSync(file), secret).toString('utf8'),
    ) as { decision: unknown; signature: string };
    const record = schema.parse(envelope.decision);
    if (
      record.groupId !== binding.groupId ||
      record.locationId !== binding.locationId ||
      record.manifestHash !== binding.manifestHash ||
      (id && record.id !== id)
    )
      continue;
    if (
      !verifyOrganisationDecision(
        binding.authorityPublicKey,
        envelope.decision,
        envelope.signature,
      )
    )
      throw new Error(
        'The cutover check is not authorised by the pinned administrator.',
      );
    records.push(record);
  }
  records.sort(
    (a, b) =>
      b.createdAt.localeCompare(a.createdAt) || b.round.localeCompare(a.round),
  );
  return records[0] ?? null;
}
export function requestCutoverCheck(
  db: Database.Database,
  folder: string,
  secret: string,
  binding: FolderBinding,
  id: string,
): string {
  if (!binding.authorityPublicKey)
    throw new Error('This mailbox has no pinned signing authority.');
  const decision = schema.parse({
    version: 1,
    kind: 'cutover-check',
    id,
    round: crypto.randomUUID(),
    groupId: binding.groupId,
    locationId: binding.locationId,
    manifestHash: binding.manifestHash,
    createdAt: new Date().toISOString(),
  });
  const bytes = encryptAndSign(
    Buffer.from(
      JSON.stringify({
        decision,
        signature: signOrganisationDecision(
          db,
          binding.authorityPublicKey,
          secret,
          decision,
        ),
      }),
    ),
    secret,
  );
  writeSyncFileExclusively(
    folder,
    'cutovers',
    `${id}_${decision.round}.check`,
    bytes,
  );
  return decision.round;
}
