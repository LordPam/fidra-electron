import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { verifyAndDecrypt } from './bundle-crypto';
import { cutoverDecisionSchema } from './cutover-protocol';
import { verifyOrganisationDecision } from './organisation-authority';
import type { FolderBinding } from './folder-binding';
const device = z.string().min(1).max(200);
const schema = z
  .object({
    version: z.literal(1),
    kind: z.enum(['cutover-accepted', 'recovery-cutover-accepted']),
    id: z.string().uuid(),
    groupId: z.string().uuid(),
    locationId: z.string().uuid(),
    ledgerDigest: z.string().regex(/^[a-f0-9]{64}$/),
    createdAt: z.iso.datetime(),
    requiredDevices: z.array(device).max(200),
    retiredDevices: z.array(device).max(200),
    reportHashes: z
      .array(
        z
          .object({
            deviceId: device,
            hash: z.string().regex(/^[a-f0-9]{64}$/),
          })
          .strict(),
      )
      .max(200),
  })
  .strict()
  .refine(
    (value) =>
      value.retiredDevices.every((id) => value.requiredDevices.includes(id)),
    'Invalid retired device decision',
  );
export type AcceptedCutover = z.infer<typeof schema>;
export function acceptedCutovers(
  folder: string,
  secret: string,
  binding: FolderBinding,
  id: string,
): AcceptedCutover[] {
  const dir = path.join(folder, 'cutovers');
  if (!fs.existsSync(dir) || !binding.authorityPublicKey) return [];
  const directory = fs.lstatSync(dir);
  if (!directory.isDirectory() || directory.isSymbolicLink())
    throw new Error('Invalid cutover record directory.');
  const records: AcceptedCutover[] = [];
  for (const name of fs
    .readdirSync(dir)
    .filter((value) => value.endsWith('.accepted'))) {
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1048576)
      throw new Error('Invalid cutover acceptance record.');
    const envelope = JSON.parse(
      verifyAndDecrypt(fs.readFileSync(file), secret).toString('utf8'),
    ) as { decision: unknown; signature: string };
    const record = schema.parse(envelope.decision);
    if (record.groupId !== binding.groupId || record.id !== id) continue;
    if (
      !verifyOrganisationDecision(
        binding.authorityPublicKey,
        envelope.decision,
        envelope.signature,
      )
    )
      throw new Error(
        'The device acceptance was not signed by the pinned team authority.',
      );
    records.push(record);
  }
  return records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
/** Scope reinstatement to moves already known at review time. A later move has
 * a fresh id and can retire this device again without inheriting old consent. */
export function knownRelocationIds(
  folder: string,
  secret: string,
  binding: FolderBinding,
): string[] {
  if (!binding.authorityPublicKey) return [];
  const ids = new Set<string>();
  for (const name of fs
    .readdirSync(folder)
    .filter(
      (value) => value.startsWith('.fidra-cutover-') && !value.endsWith('.tmp'),
    )) {
    const file = path.join(folder, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536)
      throw new Error('Invalid signed mailbox move.');
    const envelope = JSON.parse(
      verifyAndDecrypt(fs.readFileSync(file), secret).toString('utf8'),
    ) as { decision: unknown; signature: string };
    const record = cutoverDecisionSchema.parse(envelope.decision);
    if (
      record.kind !== 'relocation' ||
      record.from.groupId !== binding.groupId ||
      record.to.groupId !== binding.groupId ||
      record.from.authorityPublicKey !== binding.authorityPublicKey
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
        'A mailbox move lacks the pinned administrator signature.',
      );
    ids.add(record.id);
  }
  return [...ids];
}
export function acceptedRetirements(records: AcceptedCutover[]): string[] {
  return [...new Set(records.flatMap((record) => record.retiredDevices))];
}
export function matchingAcceptance(
  records: AcceptedCutover[],
  required: string[],
  retired: string[],
): AcceptedCutover | undefined {
  return records.find(
    (record) =>
      required.every((id) => record.requiredDevices.includes(id)) &&
      required.every(
        (id) => record.retiredDevices.includes(id) === retired.includes(id),
      ),
  );
}
