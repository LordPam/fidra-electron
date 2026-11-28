import {
  acceptedCutovers,
  acceptedRetirements,
  matchingAcceptance,
} from './cutover-acceptance';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type Database from 'better-sqlite3';
import { readFolderManifest, getFolderBinding } from './folder-binding';
import { encryptAndSign, verifyAndDecrypt } from './bundle-crypto';
import {
  verifyOrganisationDecision,
  hasOrganisationAuthority,
  signOrganisationDecision,
} from './organisation-authority';
import { sourceFingerprint, rejoinFingerprint, sha256 } from './recovery-state';
import { reviewedPredecessors } from './reviewed-predecessors';
import { latestCutoverCheck } from './cutover-checks';
import { currentLedgerProof, StateReports } from './state-reports';
import { writeSyncFileExclusively } from './bundle-io';
import { capturePeerLedger, type RecoverySource } from './recovery-database';
import type { CutoverStatus } from '../../shared/sync-cutover-types';
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const uuid = z.string().uuid();
const predecessor = z
  .object({
    deviceId: z.string().min(1).max(200),
    fingerprint: hash,
    groupId: uuid.nullable().optional(),
  })
  .strict();
export const recoveryCertificateSchema = z
  .object({
    version: z.literal(1),
    migrationId: uuid,
    groupId: uuid,
    locationId: uuid,
    authorityPublicKey: z.string().min(1).max(4096),
    manifestHash: hash,
    retiredDevices: z.array(z.string().min(1).max(200)).max(200),
    predecessors: z.array(predecessor).max(200),
    reviewedLedgerDigest: hash,
    createdAt: z.iso.datetime(),
    fingerprintKind: z.literal('ledger-rejoin-v1').optional(),
    requiredDevices: z.array(z.string().min(1).max(200)).max(200).optional(),
  })
  .strict();
export type RecoveryCertificate = z.infer<typeof recoveryCertificateSchema>;
interface Envelope {
  decision: RecoveryCertificate;
  signature: string;
}
export function readRecoveryCertificate(
  folder: string,
  secret: string,
): RecoveryCertificate | null {
  const manifest = readFolderManifest(folder, secret);
  if (!manifest.authorityPublicKey) return null;
  const directory = path.join(folder, 'receipts');
  if (!fs.existsSync(directory)) return null;
  let found: RecoveryCertificate | null = null;
  for (const name of fs
    .readdirSync(directory)
    .filter((value) => value.endsWith('.recovery'))) {
    const file = path.join(directory, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1048576)
      throw new Error('Invalid recovery cutover certificate.');
    const envelope = JSON.parse(
      verifyAndDecrypt(fs.readFileSync(file), secret).toString('utf8'),
    ) as Envelope;
    const certificate = recoveryCertificateSchema.parse(envelope.decision);
    if (
      certificate.groupId !== manifest.groupId ||
      certificate.authorityPublicKey !== manifest.authorityPublicKey
    )
      continue;
    if (
      !verifyOrganisationDecision(
        manifest.authorityPublicKey,
        envelope.decision,
        envelope.signature,
      )
    )
      throw new Error(
        'Recovery cutover was not signed by the pinned team authority.',
      );
    if (found && found.migrationId !== certificate.migrationId)
      throw new Error(
        'Several different recovery cutovers require administrator review.',
      );
    found = certificate;
  }
  return found;
}
export function acceptedPredecessors(
  folder: string,
  secret: string,
): {
  certificate: RecoveryCertificate;
  predecessors: RecoveryCertificate['predecessors'];
  retiredDevices: string[];
} | null {
  const certificate = readRecoveryCertificate(folder, secret);
  if (!certificate) return null;
  const reviewed = reviewedPredecessors(
    folder,
    secret,
    certificate.migrationId,
  );
  const predecessors = [...certificate.predecessors, ...reviewed.predecessors];
  const binding = readFolderManifest(folder, secret);
  const records = acceptedCutovers(
    folder,
    secret,
    {
      version: 1,
      groupId: certificate.groupId,
      locationId: binding.locationId,
      manifestHash: certificate.manifestHash,
      authorityPublicKey: binding.authorityPublicKey,
      root: { realPath: folder, dev: '', ino: '' },
    },
    certificate.migrationId,
  );
  const retired = new Set([
    ...certificate.retiredDevices,
    ...acceptedRetirements(records),
  ]);
  for (const id of reviewed.reinstatedDevices) retired.delete(id);
  return { certificate, predecessors, retiredDevices: [...retired] };
}
export function predecessorForJoin(
  db: Database.Database,
  folder: string,
  secret: string,
): { deviceId: string; fingerprint: string } | undefined {
  const accepted = acceptedPredecessors(folder, secret);
  if (!accepted) return undefined;
  const deviceId = db
    .prepare("SELECT value FROM sync_meta WHERE key='device.id'")
    .pluck()
    .get() as string | undefined;
  if (!deviceId) return undefined;
  const required = accepted.predecessors.filter(
    (row) => row.deviceId === deviceId,
  );
  if (!required.length) return undefined;
  if (accepted.retiredDevices.includes(deviceId))
    throw new Error(
      'This predecessor device was retired. Its late edits need reviewed contribution before rejoining.',
    );
  const fingerprint =
    accepted.certificate.fingerprintKind === 'ledger-rejoin-v1'
      ? rejoinFingerprint(db)
      : sourceFingerprint(db);
  if (!required.some((row) => row.fingerprint === fingerprint))
    throw new Error(
      'This original account has edits made after its recovery backup. Keep it and ask the administrator to review its late contribution before joining.',
    );
  return { deviceId, fingerprint };
}
export function linkClosedPredecessor(
  source: RecoverySource,
  file: string,
  secret: string,
): void {
  const folder = source.sqlite
    .prepare("SELECT value FROM settings WHERE key='localSync.syncFolder'")
    .pluck()
    .get() as string;
  const accepted = acceptedPredecessors(folder, secret);
  if (!accepted)
    throw new Error('This mailbox has no recovered predecessor cutover.');
  const capture = capturePeerLedger(file);
  const matching = accepted.predecessors.filter(
    (row) => row.deviceId === capture.deviceId,
  );
  if (
    accepted.retiredDevices.includes(capture.deviceId) ||
    !matching.some(
      (row) =>
        row.fingerprint ===
        (accepted.certificate.fingerprintKind === 'ledger-rejoin-v1'
          ? capture.rejoinFingerprint
          : capture.fingerprint),
    )
  )
    throw new Error(
      'The selected account was retired or has unreviewed late edits. Preserve it for contribution review.',
    );
  source.sqlite
    .transaction(() => {
      source.sqlite
        .prepare(
          "INSERT INTO sync_meta(key,value) VALUES ('cutover.predecessor',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
        .run(
          JSON.stringify({
            deviceId: capture.deviceId,
            fingerprint:
              accepted.certificate.fingerprintKind === 'ledger-rejoin-v1'
                ? capture.rejoinFingerprint
                : capture.fingerprint,
          }),
        );
      source.sqlite
        .prepare(
          "INSERT INTO sync_meta(key,value) VALUES ('cutover.predecessorPath',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
        .run(fs.realpathSync(file));
      source.sqlite
        .prepare(
          "INSERT INTO sync_meta(key,value) VALUES ('cutover.predecessorKind',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
        .run(accepted.certificate.fingerprintKind ?? 'full-v1');
    })
    .immediate();
}
export function recoveredCutoverStatus(
  source: RecoverySource,
  secret: string,
  retiredOverride?: string[],
): CutoverStatus | null {
  const folder = source.sqlite
    .prepare("SELECT value FROM settings WHERE key='localSync.syncFolder'")
    .pluck()
    .get() as string | undefined;
  if (!folder) return null;
  const accepted = acceptedPredecessors(folder, secret);
  if (!accepted) return null;
  const certificate = accepted.certificate;
  const binding = getFolderBinding(source.sqlite);
  if (!binding) return null;
  const deviceId = source.sqlite
    .prepare("SELECT value FROM sync_meta WHERE key='device.id'")
    .pluck()
    .get() as string;
  const proof = currentLedgerProof(source.sqlite);
  const reports = new StateReports(source.sqlite, deviceId).latest(binding);
  const required = [
    ...new Set([
      ...(certificate.requiredDevices ?? []),
      ...acceptedCutovers(
        folder,
        secret,
        binding,
        certificate.migrationId,
      ).flatMap((record) => record.requiredDevices),
      ...accepted.predecessors
        .filter((row) => row.groupId !== certificate.groupId)
        .map((row) => row.deviceId),
    ]),
  ];
  const retired = retiredOverride ?? accepted.retiredDevices;
  if (retired.some((id) => !required.includes(id)))
    throw new Error('Retire only an identified predecessor.');
  const ownRaw = source.sqlite
    .prepare("SELECT value FROM sync_meta WHERE key='cutover.predecessor'")
    .pluck()
    .get() as string | undefined;
  const own = ownRaw ? (JSON.parse(ownRaw) as { deviceId: string }) : null;
  if (own && retired.includes(own.deviceId))
    throw new Error(
      'The authorising device cannot retire its own current predecessor.',
    );
  const check = latestCutoverCheck(
    folder,
    secret,
    binding,
    certificate.migrationId,
  );
  const peers = required.map((oldId) => {
    const candidates = reports.filter(
      (row) => row.report.predecessor?.deviceId === oldId,
    );
    const blocked = reports.find(
      (row) => row.report.blockedPredecessorDeviceId === oldId,
    );
    const item =
      candidates.find((row) =>
        accepted.predecessors.some(
          (prior) =>
            prior.deviceId === oldId &&
            prior.fingerprint === row.report.predecessor?.fingerprint,
        ),
      ) ?? blocked;
    const status = !item
      ? 'awaiting-rejoin'
      : item.report.blockedPredecessorDeviceId
        ? 'review-required'
        : !check || item.report.checkRound !== check.round
          ? 'awaiting-report'
          : item.collision
            ? 'review-required'
            : !item.report.capabilities.includes('contribution-v1')
              ? 'upgrade-required'
              : item.report.pendingConflicts
                ? 'review-required'
                : Object.values(item.report.attachmentHashes).some(
                      (hash) => !hash,
                    )
                  ? 'missing-attachments'
                  : item.report.ledgerDigest !== proof.ledgerDigest
                    ? 'different-state'
                    : 'matched';
    return {
      deviceId: oldId,
      name: oldId === own?.deviceId ? source.actorName : 'Predecessor device',
      retired: retired.includes(oldId),
      status: status as CutoverStatus['peers'][number]['status'],
      reportedAt: item?.report.createdAt ?? null,
      reportHash: item?.payloadHash ?? null,
    };
  });
  const completed = matchingAcceptance(
    acceptedCutovers(folder, secret, binding, certificate.migrationId),
    required,
    retired,
  );
  return {
    id: certificate.migrationId,
    kind: 'recovery',
    phase: completed ? 'complete' : 'published',
    sourceFolder: '',
    destinationFolder: folder,
    files: 0,
    reviewDigest: '',
    ledgerDigest: proof.ledgerDigest,
    peers,
    canComplete:
      !!check &&
      proof.pendingConflicts === 0 &&
      Object.values(proof.attachmentHashes).every(Boolean) &&
      peers.every((row) => row.retired || row.status === 'matched'),
    canAuthorize: hasOrganisationAuthority(
      source.sqlite,
      manifestKey(binding.authorityPublicKey),
    ),
    completedAt: completed?.createdAt ?? null,
    detail:
      'Each predecessor is counted only after a native check of its captured or reviewed fingerprint. These authenticated reports record a past matching state; they do not prove an offline client is currently online.',
  };
}
function manifestKey(key: string | undefined): string {
  return key ?? '';
}
export function completeRecoveredCutover(
  source: RecoverySource,
  secret: string,
  retiredDevices: string[],
  confirmStopped: boolean,
): CutoverStatus {
  source.verifyAccess?.();
  if (!confirmStopped)
    throw new Error(
      'Confirm all old clients are stopped and the retained accounts have been rejoined or retired.',
    );
  const current = recoveredCutoverStatus(source, secret);
  if (
    current?.peers.some(
      (peer) => peer.retired && !retiredDevices.includes(peer.deviceId),
    )
  )
    throw new Error(
      'A retired predecessor requires a reviewed contribution before reinstatement.',
    );
  if (
    current &&
    retiredDevices.some((id) =>
      reviewedPredecessors(
        current.destinationFolder,
        secret,
        current.id,
      ).reinstatedDevices.includes(id),
    )
  )
    throw new Error(
      'A reviewed reinstatement cannot be reversed within the same cutover. Retire this device through a new reviewed mailbox cutover.',
    );
  const status = recoveredCutoverStatus(source, secret, retiredDevices);
  if (!status || !status.canAuthorize || !status.canComplete)
    throw new Error(
      'All predecessor devices need matching state reports without unresolved review or missing files, or explicit retirement by the authorising administrator.',
    );
  const folder = status.destinationFolder;
  const binding = getFolderBinding(source.sqlite)!;
  const decision = {
    version: 1,
    kind: 'recovery-cutover-accepted',
    id: status.id,
    groupId: binding.groupId,
    locationId: binding.locationId,
    ledgerDigest: status.ledgerDigest,
    createdAt: new Date().toISOString(),
    requiredDevices: status.peers.map((row) => row.deviceId),
    retiredDevices,
    reportHashes: status.peers
      .filter((row) => !row.retired)
      .map((row) => ({ deviceId: row.deviceId, hash: row.reportHash })),
  };
  const bytes = encryptAndSign(
    Buffer.from(
      JSON.stringify({
        decision,
        signature: signOrganisationDecision(
          source.sqlite,
          binding.authorityPublicKey!,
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
    `${status.id}_${sha256(bytes)}.accepted`,
    bytes,
  );
  source.sqlite
    .prepare(
      'INSERT INTO sync_meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    )
    .run(`cutover.completed.${status.id}`, JSON.stringify(decision));
  return recoveredCutoverStatus(source, secret, retiredDevices)!;
}
