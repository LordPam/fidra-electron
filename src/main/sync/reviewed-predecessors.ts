import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { readFolderManifest } from './folder-binding';
import { verifyAndDecrypt } from './bundle-crypto';
import { verifyOrganisationDecision } from './organisation-authority';
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const predecessor = z
  .object({
    deviceId: z.string().min(1).max(200),
    fingerprint: hash,
    groupId: z.string().uuid().nullable().optional(),
  })
  .strict();
const schema = z
  .object({
    version: z.literal(1),
    kind: z.literal('reviewed-contribution'),
    id: z.string().uuid(),
    groupId: z.string().uuid(),
    locationId: z.string().uuid(),
    createdAt: z.iso.datetime(),
    reviewedLedgerDigest: hash,
    appliedLedgerDigest: hash,
    predecessors: z.array(predecessor).max(200),
    reinstatedDevices: z.array(z.string().min(1).max(200)).max(200),
    cutoverIds: z.array(z.string().uuid()).max(200).optional(),
  })
  .strict();
export function reviewedPredecessors(
  folder: string,
  secret: string,
  cutoverId?: string,
): {
  predecessors: z.infer<typeof predecessor>[];
  reinstatedDevices: string[];
} {
  const manifest = readFolderManifest(folder, secret);
  const directory = path.join(folder, 'receipts');
  const predecessors: z.infer<typeof predecessor>[] = [];
  const reinstated = new Set<string>();
  if (!fs.existsSync(directory)) return { predecessors, reinstatedDevices: [] };
  for (const name of fs
    .readdirSync(directory)
    .filter((value) => value.endsWith('.contribution'))) {
    const file = path.join(directory, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1048576)
      throw new Error('Invalid predecessor contribution record.');
    const envelope = JSON.parse(
      verifyAndDecrypt(fs.readFileSync(file), secret).toString('utf8'),
    ) as { decision: unknown; signature: string };
    const decision = schema.parse(envelope.decision);
    if (
      decision.groupId !== manifest.groupId ||
      !manifest.authorityPublicKey ||
      !verifyOrganisationDecision(
        manifest.authorityPublicKey,
        envelope.decision,
        envelope.signature,
      )
    )
      throw new Error(
        'The predecessor contribution is not authorised by this team.',
      );
    predecessors.push(...decision.predecessors);
    for (const id of decision.reinstatedDevices) {
      if (!decision.predecessors.some((row) => row.deviceId === id))
        throw new Error('A reinstated predecessor lacks reviewed history.');
      if (cutoverId && decision.cutoverIds?.includes(cutoverId))
        reinstated.add(id);
    }
  }
  return { predecessors, reinstatedDevices: [...reinstated] };
}
