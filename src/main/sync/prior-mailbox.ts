import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { verifyAndDecrypt } from './bundle-crypto';
import { cutoverDecisionSchema, cutoverMarkerName } from './cutover-protocol';
import { verifyOrganisationDecision } from './organisation-authority';
import type { FolderBinding } from './folder-binding';
const schema = z
  .object({
    decision: cutoverDecisionSchema,
    signature: z.string().min(1).max(1024),
  })
  .strict();
const verified = new Map<string, string>();
/** Historical observations are retained only across an authority-signed chain
 * ending at this exact pinned mailbox. They never credit current delivery. */
export function priorMailboxManifest(
  folder: string,
  secret: string,
  binding: FolderBinding,
  locationId: string,
): string | null {
  if (
    !binding.authorityPublicKey ||
    !binding.generation ||
    locationId === binding.locationId
  )
    return null;
  const key = JSON.stringify([
    binding.authorityPublicKey,
    binding.manifestHash,
    locationId,
  ]);
  const saved = verified.get(key);
  if (saved) return saved;
  let current = locationId;
  let prior: { manifestHash: string; generation: number } | null = null;
  let origin: string | null = null;
  const seen = new Set<string>();
  for (let count = 0; count < 128; count++) {
    if (seen.has(current)) return null;
    seen.add(current);
    const file = path.join(folder, cutoverMarkerName(current));
    if (!fs.existsSync(file)) return null;
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536)
      return null;
    const envelope = schema.parse(
      JSON.parse(
        verifyAndDecrypt(fs.readFileSync(file), secret).toString('utf8'),
      ),
    );
    const decision = envelope.decision;
    if (
      decision.kind !== 'relocation' ||
      decision.from.groupId !== binding.groupId ||
      decision.from.locationId !== current ||
      decision.from.authorityPublicKey !== binding.authorityPublicKey ||
      decision.to.authorityPublicKey !== binding.authorityPublicKey ||
      !verifyOrganisationDecision(
        binding.authorityPublicKey,
        decision,
        envelope.signature,
      )
    )
      return null;
    if (
      prior &&
      (decision.from.manifestHash !== prior.manifestHash ||
        decision.from.generation !== prior.generation)
    )
      return null;
    origin ??= decision.from.manifestHash;
    if (decision.to.locationId === binding.locationId) {
      if (
        decision.to.manifestHash !== binding.manifestHash ||
        decision.to.generation !== binding.generation
      )
        return null;
      verified.set(key, origin);
      return origin;
    }
    if (decision.to.generation >= binding.generation) return null;
    current = decision.to.locationId;
    prior = decision.to;
  }
  return null;
}
