import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { beforeEach, afterEach, it, expect } from 'vitest';
import { priorMailboxManifest } from '../prior-mailbox';
import {
  cutoverMarkerName,
  sealCutover,
  type CutoverDecision,
} from '../cutover-protocol';
import type { FolderBinding } from '../folder-binding';
let folder: string;
let binding: FolderBinding;
let first: CutoverDecision;
let second: CutoverDecision;
let privateKey: crypto.KeyObject;
const secret = 'synthetic-historical-mailbox-key';
function put(decision: CutoverDecision, signature?: string): void {
  const bytes = sealCutover(
    decision,
    signature ??
      crypto
        .sign(null, Buffer.from(JSON.stringify(decision)), privateKey)
        .toString('base64'),
    secret,
  );
  fs.writeFileSync(
    path.join(folder, cutoverMarkerName(decision.from.locationId)),
    bytes,
  );
}
beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'fidra-prior-mailbox-'));
  const keys = crypto.generateKeyPairSync('ed25519');
  privateKey = keys.privateKey;
  const publicKey = keys.publicKey
    .export({ type: 'spki', format: 'der' })
    .toString('base64');
  const groupId = crypto.randomUUID();
  const endpoint = (generation: number) => ({
    groupId,
    locationId: crypto.randomUUID(),
    generation,
    manifestHash: crypto.randomBytes(32).toString('hex'),
    authorityPublicKey: publicKey,
  });
  const a = endpoint(1);
  const b = endpoint(2);
  const c = endpoint(3);
  const decision = (from: typeof a, to: typeof a): CutoverDecision => ({
    version: 1,
    id: crypto.randomUUID(),
    kind: 'relocation',
    createdAt: new Date().toISOString(),
    from,
    to,
    requiredDevices: ['owner'],
    retiredDevices: [],
    minimumProtocol: 2,
  });
  first = decision(a, b);
  second = decision(b, c);
  binding = { version: 1, ...c, root: { realPath: folder, dev: '', ino: '' } };
});
afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));
it('recognises historical reports across two signed mailbox moves', () => {
  put(first);
  put(second);
  expect(
    priorMailboxManifest(folder, secret, binding, first.from.locationId),
  ).toBe(first.from.manifestHash);
});
it('refuses an incomplete chain even when the first link is valid', () => {
  put(first);
  expect(
    priorMailboxManifest(folder, secret, binding, first.from.locationId),
  ).toBeNull();
});
it('does not allow a transport-key holder to forge the historical location chain', () => {
  put(first);
  const signature = crypto
    .sign(null, Buffer.from(JSON.stringify(second)), privateKey)
    .toString('base64');
  put(
    { ...second, to: { ...second.to, manifestHash: 'f'.repeat(64) } },
    signature,
  );
  expect(
    priorMailboxManifest(folder, secret, binding, first.from.locationId),
  ).toBeNull();
});
