import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { z } from 'zod';
import { encryptAndSign, verifyAndDecrypt } from './bundle-crypto';
import { verifyOrganisationDecision } from './organisation-authority';
import { assertSyncRootExists } from './bundle-io';
const uuid = z.string().uuid();
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const device = z.string().min(1).max(200);
const endpoint = z
  .object({
    groupId: uuid,
    locationId: uuid,
    generation: z.number().int().positive(),
    manifestHash: hash,
    authorityPublicKey: z.string().min(1).max(4096),
  })
  .strict();
export const cutoverDecisionSchema = z
  .object({
    version: z.literal(1),
    id: uuid,
    kind: z.enum(['relocation', 'recovery']),
    createdAt: z.iso.datetime(),
    from: endpoint,
    to: endpoint,
    requiredDevices: z.array(device).max(200),
    retiredDevices: z.array(device).max(200),
    minimumProtocol: z.literal(2),
  })
  .strict()
  .refine(
    (value) =>
      new Set(value.requiredDevices).size === value.requiredDevices.length &&
      new Set(value.retiredDevices).size === value.retiredDevices.length &&
      value.retiredDevices.every((id) => value.requiredDevices.includes(id)),
    'Invalid cutover participant decisions',
  )
  .refine(
    (value) =>
      value.kind !== 'relocation' ||
      (value.from.groupId === value.to.groupId &&
        value.to.generation === value.from.generation + 1 &&
        value.from.authorityPublicKey === value.to.authorityPublicKey),
    'Relocation must retain the team authority and advance its generation',
  );
export type CutoverDecision = z.infer<typeof cutoverDecisionSchema>;
const envelopeSchema = z
  .object({
    decision: cutoverDecisionSchema,
    signature: z.string().min(1).max(1024),
  })
  .strict();
export function cutoverMarkerName(locationId: string): string {
  return `.fidra-cutover-${uuid.parse(locationId)}`;
}
export function sealCutover(
  decision: CutoverDecision,
  signature: string,
  passphrase: string,
): Buffer {
  return encryptAndSign(
    Buffer.from(JSON.stringify(envelopeSchema.parse({ decision, signature }))),
    passphrase,
  );
}
export function readCutover(
  bytes: Buffer,
  passphrase: string,
  trusted: {
    groupId: string;
    locationId: string;
    manifestHash: string;
    authorityPublicKey: string;
    generation: number;
  },
): CutoverDecision {
  if (bytes.length > 65536)
    throw new Error('The mailbox move notice is too large.');
  const envelope = envelopeSchema.parse(
    JSON.parse(verifyAndDecrypt(bytes, passphrase).toString('utf8')),
  );
  const value = envelope.decision;
  if (
    value.from.groupId !== trusted.groupId ||
    value.from.locationId !== trusted.locationId ||
    value.from.manifestHash !== trusted.manifestHash ||
    value.from.generation !== trusted.generation ||
    value.from.authorityPublicKey !== trusted.authorityPublicKey ||
    !verifyOrganisationDecision(
      trusted.authorityPublicKey,
      value,
      envelope.signature,
    )
  )
    throw new Error(
      'The mailbox move is not authorised by this ledger’s pinned administrator authority.',
    );
  return value;
}
export function hashBytes(bytes: Buffer | string): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}
/** Exact immutable writes, including root commit markers. */
export function writeImmutableRoot(
  folder: string,
  name: string,
  bytes: Buffer,
): void {
  assertSyncRootExists(folder);
  if (!name || name.includes('..') || /[\\/\0]/.test(name))
    throw new Error('Invalid mailbox marker name.');
  const target = path.join(folder, name);
  if (fs.existsSync(target)) {
    const stat = fs.lstatSync(target);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      !fs.readFileSync(target).equals(bytes)
    )
      throw new Error(
        'Different mailbox history already occupies this marker. Original bytes were preserved.',
      );
    return;
  }
  const temporary = path.join(folder, `${name}.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, bytes, {
      flag: 'wx',
      flush: true,
      mode: 0o600,
    });
    try {
      fs.linkSync(temporary, target);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== 'EEXIST' ||
        fs.lstatSync(target).isSymbolicLink() ||
        !fs.readFileSync(target).equals(bytes)
      )
        throw error;
    }
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  if (!fs.readFileSync(target).equals(bytes))
    throw new Error('The mailbox marker could not be verified.');
}
