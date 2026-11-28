import {
  acceptedCutovers,
  acceptedRetirements,
  matchingAcceptance,
} from './cutover-acceptance';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { z } from 'zod';
import { setImmediate as yieldToApplication } from 'node:timers/promises';
import {
  captureCurrentLedger,
  isWithin,
  type RecoverySource,
} from './recovery-database';
import { reviewedPredecessors } from './reviewed-predecessors';
import { sourceFingerprint, rejoinFingerprint, sha256 } from './recovery-state';
import {
  assertFolderBinding,
  assertFolderIdentity,
  getFolderBinding,
  readFolderManifest,
  encodeFolderManifest,
  bindAuthorisedMailbox,
  type FolderBinding,
} from './folder-binding';
import {
  inventoryMailboxes,
  verifyInventory,
  type RecoveryInventory,
} from './recovery-inventory';
import { recoveredCutoverStatus } from './recovery-cutover';
import { latestCutoverCheck } from './cutover-checks';
import { currentLedgerProof, StateReports } from './state-reports';
import {
  hasOrganisationAuthority,
  signOrganisationDecision,
} from './organisation-authority';
import {
  cutoverMarkerName,
  sealCutover,
  readCutover,
  writeImmutableRoot,
  type CutoverDecision,
} from './cutover-protocol';
import { encryptAndSign, verifyAndDecrypt } from './bundle-crypto';
import { OutboundBundles } from './outbound-bundles';
import { createSnapshot } from './compaction';
import { assertSyncRootExists, writeSyncFileExclusively } from './bundle-io';
import { bundleFileName } from './bundle-format';
import {
  attachmentFileName,
  decodeAttachmentBytes,
} from './attachment-transport';
import {
  inspectLocation,
  assertProviderContinuity,
  type ProviderEvidence,
} from './location-reference';
import type {
  CutoverStatus,
  RelocationPublishInput,
} from '../../shared/sync-cutover-types';
import { SyncOrchestrator } from './sync-orchestrator';
interface Packet {
  relative: string;
  evidencePath: string;
  hash: string;
}
interface RelocationJournal {
  version: 1;
  id: string;
  phase: CutoverStatus['phase'];
  sourceDbPath: string;
  sourceFingerprint: string;
  sourceFolder: string;
  destinationFolder: string;
  additionalDevices?: string[];
  destinationIdentity: string;
  destinationProvider: ProviderEvidence;
  binding: FolderBinding;
  decision: CutoverDecision;
  manifest: string;
  notice: string;
  inventory: RecoveryInventory;
  packets: Packet[];
  completedAt: string | null;
}
function metadata(
  db: RecoverySource['sqlite'],
  key: string,
): string | undefined {
  return db
    .prepare('SELECT value FROM sync_meta WHERE key=?')
    .pluck()
    .get(key) as string | undefined;
}
function meta(db: RecoverySource['sqlite'], key: string, value: string): void {
  db.prepare(
    'INSERT INTO sync_meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
  ).run(key, value);
}
function directory(source: RecoverySource, id: string): string {
  return path.join(
    os.homedir(),
    '.fidra',
    'relocations',
    z.string().uuid().parse(source.databaseId),
    z.string().uuid().parse(id),
  );
}
function rootIdentity(folder: string): string {
  assertSyncRootExists(folder);
  const stat = fs.statSync(folder, { bigint: true });
  return JSON.stringify({
    path: fs.realpathSync(folder),
    dev: String(stat.dev),
    ino: String(stat.ino),
  });
}
function save(
  source: RecoverySource,
  journal: RelocationJournal,
  secret: string,
): void {
  const dir = directory(source, journal.id);
  const temporary = path.join(dir, `${crypto.randomUUID()}.tmp`);
  fs.writeFileSync(
    temporary,
    encryptAndSign(Buffer.from(JSON.stringify(journal)), secret),
    { flag: 'wx', flush: true, mode: 0o600 },
  );
  fs.renameSync(temporary, path.join(dir, 'move.journal'));
  meta(source.sqlite, 'relocation.latest', journal.id);
}
function load(
  source: RecoverySource,
  id: string,
  secret: string,
): RelocationJournal {
  const dir = directory(source, id);
  if (fs.lstatSync(dir).isSymbolicLink())
    throw new Error('Invalid relocation journal.');
  const journal = JSON.parse(
    verifyAndDecrypt(
      fs.readFileSync(path.join(dir, 'move.journal')),
      secret,
    ).toString('utf8'),
  ) as RelocationJournal;
  if (
    journal.version !== 1 ||
    journal.id !== id ||
    journal.sourceDbPath !== fs.realpathSync(source.dbPath)
  )
    throw new Error('This mailbox move belongs to another account.');
  return journal;
}
function currentFolder(source: RecoverySource): string {
  const folder = source.sqlite
    .prepare("SELECT value FROM settings WHERE key='localSync.syncFolder'")
    .pluck()
    .get() as string | undefined;
  if (!folder)
    throw new Error('Configure Local Sync before moving its mailbox.');
  return folder;
}
function ownDevice(source: RecoverySource): string {
  return z.string().min(1).parse(metadata(source.sqlite, 'device.id'));
}
function rememberParticipants(
  source: RecoverySource,
  id: string,
  devices: string[],
): string[] {
  const key = `cutover.participants.${id}`;
  const previous = metadata(source.sqlite, key);
  const all = [
    ...new Set([
      ...(previous ? (JSON.parse(previous) as string[]) : []),
      ...devices,
    ]),
  ].sort();
  meta(source.sqlite, key, JSON.stringify(all));
  return all;
}
function requiredDevices(
  source: RecoverySource,
  inventory: RecoveryInventory,
): string[] {
  return [
    ...new Set([
      ownDevice(source),
      ...inventory.devices,
      ...(source.sqlite
        .prepare('SELECT device_id FROM personnel WHERE device_id IS NOT NULL')
        .pluck()
        .all() as string[]),
    ]),
  ].sort();
}

function packetSet(
  source: RecoverySource,
  journal: RelocationJournal,
): Packet[] {
  const packets = new Map<string, Packet>();
  for (const file of journal.inventory.files) {
    if (
      file.relativePath === '.fidra-sync' ||
      file.relativePath === cutoverMarkerName(journal.binding.locationId)
    )
      continue;
    packets.set(file.relativePath, {
      relative: file.relativePath,
      evidencePath: file.evidencePath,
      hash: file.sha256,
    });
  }
  for (const bundle of new OutboundBundles(source.sqlite).all(
    ownDevice(source),
  )) {
    const name = path.join(
      'sync',
      bundleFileName(bundle.device_id, bundle.sequence_number),
    );
    const hash = sha256(bundle.payload);
    const old = packets.get(name);
    if (old && old.hash !== hash)
      throw new Error(
        'A retained local export differs from the shared bundle. Review its fork before moving.',
      );
    const evidencePath = path.join(
      directory(source, journal.id),
      'evidence',
      `${hash}.outbox`,
    );
    if (!fs.existsSync(evidencePath))
      fs.writeFileSync(evidencePath, bundle.payload, {
        flag: 'wx',
        flush: true,
        mode: 0o600,
      });
    packets.set(name, { relative: name, evidencePath, hash });
  }
  return [...packets.values()].sort((a, b) =>
    a.relative.localeCompare(b.relative),
  );
}
function requireAuthority(
  source: RecoverySource,
  binding: FolderBinding,
): void {
  source.verifyAccess?.();
  if (
    !binding.authorityPublicKey ||
    !binding.generation ||
    !hasOrganisationAuthority(source.sqlite, binding.authorityPublicKey)
  )
    throw new Error(
      'Use the authorising administrator’s device to move the team mailbox. Knowledge of the shared passphrase cannot authorise a move.',
    );
}
function requireAttachments(
  source: RecoverySource,
  folder: string,
  groupId: string,
  secret: string,
): void {
  const proof = currentLedgerProof(source.sqlite);
  if (proof.pendingConflicts)
    throw new Error(
      'Resolve current financial conflicts before staging a mailbox move.',
    );
  for (const row of source.sqlite
    .prepare('SELECT id,stored_name FROM attachments')
    .all() as { id: string; stored_name: string }[]) {
    const file = path.join(
      folder,
      'attachments',
      attachmentFileName(groupId, row.stored_name),
    );
    if (
      !proof.attachmentHashes[row.id] ||
      !fs.existsSync(file) ||
      sha256(
        decodeAttachmentBytes(
          fs.readFileSync(file),
          row.stored_name,
          secret,
          groupId,
        ),
      ) !== proof.attachmentHashes[row.id]
    )
      throw new Error(
        'Every referenced attachment must have a verified local and encrypted mailbox copy before relocation. Use file recovery first.',
      );
  }
}
function reviewDigest(journal: RelocationJournal): string {
  return sha256(
    JSON.stringify({
      id: journal.id,
      from: journal.decision.from,
      to: journal.decision.to,
      source: journal.sourceFingerprint,
      files: journal.packets.map((file) => [file.relative, file.hash]),
      required: journal.decision.requiredDevices,
    }),
  );
}

export async function prepareRelocation(
  source: RecoverySource,
  destination: string,
  secret: string,
): Promise<CutoverStatus> {
  const folder = currentFolder(source);
  const binding = assertFolderBinding(source.sqlite, folder);
  requireAuthority(source, binding);
  const recovered = recoveredCutoverStatus(source, secret);
  if (recovered && recovered.phase !== 'complete')
    throw new Error(
      'Finish the recovered team’s predecessor checks before staging another mailbox move.',
    );
  const active = activeCutoverId(source);
  if (active && relocationStatus(source, active, secret).phase !== 'complete')
    throw new Error(
      'Resume and complete the current mailbox move before starting another.',
    );
  if (metadata(source.sqlite, 'relocation.pending'))
    throw new Error('Resume the current mailbox move before staging another.');
  if (isWithin(folder, destination) || isWithin(destination, folder))
    throw new Error(
      'Choose a separate dedicated destination outside the current mailbox.',
    );
  const identity = rootIdentity(destination);
  if (fs.readdirSync(destination).some((name) => name !== '.DS_Store'))
    throw new Error(
      'The destination mailbox must be empty. Existing data was preserved.',
    );
  requireAttachments(source, folder, binding.groupId, secret);
  const id = crypto.randomUUID();
  const dir = directory(source, id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  captureCurrentLedger(source, path.join(dir, 'before-move.fdra'));
  const sequence = Number(metadata(source.sqlite, 'sync.sequenceNumber') ?? 0);
  createSnapshot(
    source.sqlite,
    folder,
    ownDevice(source),
    source.sqlite.prepare('SELECT crsql_site_id()').pluck().get() as Buffer,
    sequence,
    secret,
  );
  const inventory = await inventoryMailboxes(
    [folder],
    secret,
    path.join(dir, 'evidence'),
    binding.groupId,
  );
  if (inventory.issues.length) throw new Error(inventory.issues.join('\n'));
  const original = readFolderManifest(folder, secret);
  const moved = {
    ...original,
    version: 2 as const,
    locationId: crypto.randomUUID(),
    generation: binding.generation! + 1,
    previousLocationId: binding.locationId,
    migrationId: id,
  };
  const manifest = encodeFolderManifest(moved, secret);
  const decision: CutoverDecision = {
    version: 1,
    id,
    kind: 'relocation',
    createdAt: new Date().toISOString(),
    from: {
      groupId: binding.groupId,
      locationId: binding.locationId,
      generation: binding.generation!,
      manifestHash: binding.manifestHash,
      authorityPublicKey: binding.authorityPublicKey!,
    },
    to: {
      groupId: moved.groupId,
      locationId: moved.locationId,
      generation: moved.generation,
      manifestHash: sha256(manifest),
      authorityPublicKey: binding.authorityPublicKey!,
    },
    requiredDevices: requiredDevices(source, inventory),
    retiredDevices: [],
    minimumProtocol: 2,
  };
  const journal: RelocationJournal = {
    version: 1,
    id,
    phase: 'prepared',
    sourceDbPath: fs.realpathSync(source.dbPath),
    sourceFingerprint: sourceFingerprint(source.sqlite),
    sourceFolder: folder,
    destinationFolder: path.resolve(destination),
    destinationIdentity: identity,
    destinationProvider: inspectLocation(destination, true).provider,
    binding,
    decision,
    manifest: manifest.toString('base64'),
    notice: '',
    inventory: { ...inventory, bundles: [] },
    packets: [],
    completedAt: null,
  };
  journal.packets = packetSet(source, journal);
  save(source, journal, secret);
  return relocationStatus(source, id, secret);
}

export async function publishRelocation(
  source: RecoverySource,
  input: RelocationPublishInput,
  secret: string,
): Promise<CutoverStatus> {
  const journal = load(source, input.id, secret);
  requireAuthority(source, journal.binding);
  if (journal.phase === 'published' || journal.phase === 'complete') {
    const current = getFolderBinding(source.sqlite);
    if (current?.locationId !== journal.decision.to.locationId) {
      // Files may have committed before a source SQLite failure. The old
      // durable pause survives; repair only this exact authorised destination.
      const notice = Buffer.from(journal.notice, 'base64');
      readCutover(notice, secret, journal.decision.from);
      for (const packet of journal.packets) {
        const file = path.join(journal.destinationFolder, packet.relative);
        if (
          !fs.existsSync(file) ||
          sha256(fs.readFileSync(file)) !== packet.hash
        )
          throw new Error(
            'The prepared destination is incomplete. Preserve its evidence and retry the staged copy.',
          );
      }
      source.sqlite
        .transaction(() => {
          bindAuthorisedMailbox(
            source.sqlite,
            journal.destinationFolder,
            secret,
            journal.decision.to,
          );
          source.sqlite
            .prepare(
              "UPDATE settings SET value=? WHERE key='localSync.syncFolder'",
            )
            .run(journal.destinationFolder);
          meta(
            source.sqlite,
            'cutover.active',
            JSON.stringify({
              decision: journal.decision,
              notice: journal.notice,
              sourceFolder: journal.sourceFolder,
              destinationFolder: journal.destinationFolder,
            }),
          );
        })
        .immediate();
    }
    return relocationStatus(source, input.id, secret);
  }
  const pending = metadata(source.sqlite, 'relocation.pending');
  if (pending && JSON.parse(pending).id !== journal.id)
    throw new Error(
      'Another mailbox move reached its commit. Resume that move first.',
    );
  if (!input.confirmOldClientsPaused)
    throw new Error(
      'Pause and upgrade old clients before publishing the mailbox move.',
    );
  if (reviewDigest(journal) !== input.reviewDigest)
    throw new Error('The staged move changed. Reload its review.');
  if (sourceFingerprint(source.sqlite) !== journal.sourceFingerprint)
    throw new Error(
      'Local work changed. Refresh the staged history before publishing.',
    );
  assertFolderIdentity(source.sqlite, journal.sourceFolder);
  const marker = cutoverMarkerName(journal.binding.locationId);
  const additions = journal.notice
    ? [
        {
          source: journal.sourceFolder,
          relativePath: marker,
          sha256: sha256(Buffer.from(journal.notice, 'base64')),
        },
      ]
    : [];
  await verifyInventory(journal.inventory, additions);
  if (rootIdentity(journal.destinationFolder) !== journal.destinationIdentity)
    throw new Error('The destination was replaced or moved.');
  assertProviderContinuity(
    journal.destinationProvider,
    inspectLocation(journal.destinationFolder, true).provider,
  );
  if (journal.phase === 'prepared') {
    if (
      fs
        .readdirSync(journal.destinationFolder)
        .some((name) => name !== '.DS_Store')
    )
      throw new Error('The destination is no longer empty.');
    if (
      input.retiredDevices.some(
        (id) =>
          !journal.decision.requiredDevices.includes(id) ||
          id === ownDevice(source),
      )
    )
      throw new Error('Retire only a known other device.');
    journal.decision.retiredDevices = [...new Set(input.retiredDevices)].sort();
    journal.notice = sealCutover(
      journal.decision,
      signOrganisationDecision(
        source.sqlite,
        journal.binding.authorityPublicKey!,
        secret,
        journal.decision,
      ),
      secret,
    ).toString('base64');
    journal.phase = 'publishing';
    save(source, journal, secret);
  } else if (
    JSON.stringify([...input.retiredDevices].sort()) !==
    JSON.stringify(journal.decision.retiredDevices)
  )
    throw new Error('Retry with the original reviewed device decisions.');
  const notice = Buffer.from(journal.notice, 'base64');
  meta(
    source.sqlite,
    'relocation.pending',
    JSON.stringify({
      id: journal.id,
      fromLocationId: journal.binding.locationId,
    }),
  );
  writeImmutableRoot(journal.sourceFolder, marker, notice);
  for (const packet of journal.packets) {
    await yieldToApplication();
    if (rootIdentity(journal.destinationFolder) !== journal.destinationIdentity)
      throw new Error('Destination identity changed during copy.');
    const bytes = fs.readFileSync(packet.evidencePath);
    if (sha256(bytes) !== packet.hash)
      throw new Error('Preserved move evidence changed.');
    const parts = packet.relative.split(path.sep);
    if (parts.length === 1)
      writeImmutableRoot(journal.destinationFolder, parts[0], bytes);
    else if (parts.length === 2)
      writeSyncFileExclusively(
        journal.destinationFolder,
        parts[0] as 'sync',
        parts[1],
        bytes,
      );
    else
      throw new Error(
        'Unexpected nested mailbox object requires recovery review.',
      );
  }
  await verifyInventory(journal.inventory, [
    {
      source: journal.sourceFolder,
      relativePath: marker,
      sha256: sha256(notice),
    },
  ]);
  source.sqlite
    .transaction(() => {
      requireAuthority(source, journal.binding);
      if (sourceFingerprint(source.sqlite) !== journal.sourceFingerprint)
        throw new Error(
          'Local work arrived during copy. Refresh the saved move.',
        );
      if (
        rootIdentity(journal.destinationFolder) !== journal.destinationIdentity
      )
        throw new Error('The destination changed before commit.');
      writeImmutableRoot(journal.destinationFolder, marker, notice);
      writeImmutableRoot(
        journal.destinationFolder,
        '.fidra-sync',
        Buffer.from(journal.manifest, 'base64'),
      );
      bindAuthorisedMailbox(
        source.sqlite,
        journal.destinationFolder,
        secret,
        journal.decision.to,
      );
      source.sqlite
        .prepare(
          "INSERT INTO settings(key,value,scope) VALUES ('localSync.syncFolder',?,'device') ON CONFLICT(key) DO UPDATE SET value=excluded.value,scope='device'",
        )
        .run(journal.destinationFolder);
      meta(
        source.sqlite,
        'cutover.active',
        JSON.stringify({
          decision: journal.decision,
          notice: journal.notice,
          sourceFolder: journal.sourceFolder,
          destinationFolder: journal.destinationFolder,
        }),
      );
      journal.phase = 'published';
      save(source, journal, secret);
    })
    .immediate();
  return relocationStatus(source, input.id, secret);
}

export async function refreshRelocation(
  source: RecoverySource,
  id: string,
  secret: string,
): Promise<CutoverStatus> {
  const journal = load(source, id, secret);
  requireAuthority(source, journal.binding);
  if (journal.phase === 'published' || journal.phase === 'complete')
    return collectLateHistory(source, id, secret);
  assertFolderIdentity(source.sqlite, journal.sourceFolder);
  new SyncOrchestrator({
    db: source.sqlite,
    syncFolder: journal.sourceFolder,
    deviceId: ownDevice(source),
    passphrase: secret,
  }).exportNow();
  const inventory = await inventoryMailboxes(
    [journal.sourceFolder],
    secret,
    path.join(directory(source, id), 'evidence'),
    journal.binding.groupId,
  );
  if (inventory.issues.length) throw new Error(inventory.issues.join('\n'));
  // The first signed pause remains immutable. New participants are carried into
  // the final signed acceptance record; none can disappear from accounting.
  const known = requiredDevices(source, inventory);
  (
    journal as RelocationJournal & { additionalDevices?: string[] }
  ).additionalDevices = known.filter(
    (device) => !journal.decision.requiredDevices.includes(device),
  );
  rememberParticipants(source, id, known);
  if (journal.notice) {
    const marker = cutoverMarkerName(journal.binding.locationId);
    const gate = inventory.files.find((file) => file.relativePath === marker);
    if (!gate || gate.sha256 !== sha256(Buffer.from(journal.notice, 'base64')))
      throw new Error('The signed old-mailbox pause changed.');
    inventory.files = inventory.files.filter(
      (file) => file.relativePath !== marker,
    );
  }
  journal.inventory = { ...inventory, bundles: [] };
  journal.sourceFingerprint = sourceFingerprint(source.sqlite);
  journal.packets = packetSet(source, journal);
  save(source, journal, secret);
  return relocationStatus(source, id, secret);
}
function activeJournal(
  source: RecoverySource,
  id: string,
  secret: string,
):
  | RelocationJournal
  | {
      decision: CutoverDecision;
      phase: 'published';
      sourceFolder: string;
      destinationFolder: string;
      completedAt: null;
    } {
  try {
    return load(source, id, secret);
  } catch (error) {
    const raw = metadata(source.sqlite, 'cutover.active');
    if (!raw) throw error;
    const active = JSON.parse(raw) as {
      decision: CutoverDecision;
      sourceFolder: string;
      destinationFolder: string;
    };
    if (active.decision.id !== id) throw error;
    return { ...active, phase: 'published', completedAt: null };
  }
}
export function activeCutoverId(source: RecoverySource): string | null {
  const latest = metadata(source.sqlite, 'relocation.latest');
  if (latest) return latest;
  const active = metadata(source.sqlite, 'cutover.active');
  return active
    ? (JSON.parse(active) as { decision: CutoverDecision }).decision.id
    : (metadata(source.sqlite, 'relocation.latest') ?? null);
}
export function relocationStatus(
  source: RecoverySource,
  id: string,
  secret: string,
  retireOverride?: string[],
): CutoverStatus {
  const journal = activeJournal(source, id, secret);
  const binding = getFolderBinding(source.sqlite);
  if (!binding) throw new Error('Mailbox identity is not pinned.');
  const proof = currentLedgerProof(source.sqlite);
  const reports = new StateReports(source.sqlite, ownDevice(source));
  const target =
    binding.locationId === journal.decision.to.locationId
      ? binding
      : { version: 1 as const, ...journal.decision.to, root: binding.root };
  const observed = reports.latest(target);
  const records =
    binding.locationId === journal.decision.to.locationId
      ? acceptedCutovers(journal.destinationFolder, secret, binding, id)
      : [];
  const extra =
    'additionalDevices' in journal
      ? (journal.additionalDevices as string[])
      : [];
  const remembered = rememberParticipants(source, id, [
    ...journal.decision.requiredDevices,
    ...records.flatMap((record) => record.requiredDevices),
    ...(extra ?? []),
    ...observed
      .filter(
        (row) =>
          row.report.followedFromLocationId ===
          journal.decision.from.locationId,
      )
      .map((row) => row.report.deviceId),
  ]);
  const required = remembered;
  const reinstated =
    binding.locationId === journal.decision.to.locationId
      ? reviewedPredecessors(journal.destinationFolder, secret, id)
          .reinstatedDevices
      : [];

  const retired =
    retireOverride ??
    [
      ...new Set([
        ...journal.decision.retiredDevices,
        ...acceptedRetirements(records),
      ]),
    ].filter((device) => !reinstated.includes(device));
  if (
    retired.some(
      (device) => !required.includes(device) || device === ownDevice(source),
    )
  )
    throw new Error('Retire only a known other predecessor device.');
  const check = latestCutoverCheck(
    journal.destinationFolder,
    secret,
    target,
    id,
  );
  const peers = required.map((deviceId) => {
    const item = observed.find((row) => row.report.deviceId === deviceId);
    const person = source.sqlite
      .prepare('SELECT name FROM personnel WHERE device_id=?')
      .pluck()
      .get(deviceId) as string | undefined;
    const status = !item
      ? 'awaiting-report'
      : !check || item.report.checkRound !== check.round
        ? 'awaiting-report'
        : item.collision
          ? 'review-required'
          : !item.report.capabilities.includes('cutover-v1')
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
      deviceId,
      name:
        person ??
        (deviceId === ownDevice(source)
          ? source.actorName
          : 'Unidentified device'),
      retired: retired.includes(deviceId),
      status: status as CutoverStatus['peers'][number]['status'],
      reportedAt: item?.report.createdAt ?? null,
      reportHash: item?.payloadHash ?? null,
    };
  });
  const completed = matchingAcceptance(records, required, retired);
  const completedAt = completed?.createdAt ?? null;
  return {
    id,
    kind: journal.decision.kind,
    phase: completedAt ? 'complete' : journal.phase,
    sourceFolder: journal.sourceFolder,
    destinationFolder: journal.destinationFolder,
    files: 'packets' in journal ? journal.packets.length : 0,
    reviewDigest: 'packets' in journal ? reviewDigest(journal) : '',
    ledgerDigest: proof.ledgerDigest,
    peers,
    canComplete:
      !!check &&
      binding.locationId === journal.decision.to.locationId &&
      proof.pendingConflicts === 0 &&
      Object.values(proof.attachmentHashes).every(Boolean) &&
      peers.every((peer) => peer.retired || peer.status === 'matched'),
    completedAt,
    canAuthorize:
      !!binding.authorityPublicKey &&
      hasOrganisationAuthority(source.sqlite, binding.authorityPublicKey),
    detail:
      'State reports are authenticated historical observations. Matching reports include ledger fields, references and attachment contents; they do not prove an offline device is currently online.',
  };
}

export function followRelocation(
  source: RecoverySource,
  destination: string,
  secret: string,
): CutoverStatus {
  source.verifyAccess?.();
  const previous = getFolderBinding(source.sqlite);
  if (!previous?.authorityPublicKey || !previous.generation)
    throw new Error(
      'Reconnect to the previously pinned mailbox once to save its administrator authority before following a move.',
    );
  const marker = cutoverMarkerName(previous.locationId);
  const file = path.join(destination, marker);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink())
    throw new Error('Invalid move notice.');
  const notice = fs.readFileSync(file);
  const decision = readCutover(notice, secret, {
    ...previous,
    authorityPublicKey: previous.authorityPublicKey,
    generation: previous.generation,
  });
  const retiredAtAcceptance = acceptedRetirements(
    acceptedCutovers(
      destination,
      secret,
      { ...previous, ...decision.to },
      decision.id,
    ),
  );
  if (
    [...decision.retiredDevices, ...retiredAtAcceptance].includes(
      ownDevice(source),
    )
  ) {
    const reviewed = reviewedPredecessors(destination, secret, decision.id);
    if (
      !reviewed.reinstatedDevices.includes(ownDevice(source)) ||
      !reviewed.predecessors.some(
        (row) =>
          row.deviceId === ownDevice(source) &&
          row.fingerprint === rejoinFingerprint(source.sqlite),
      )
    )
      throw new Error(
        'This device was retired during cutover. Preserve and review its late ledger before rejoining.',
      );
  }
  if (decision.kind !== 'relocation')
    throw new Error(
      'This notice moves to a recovered team identity. Join it using the administrator’s verified invitation; retain this original account for any late edits.',
    );
  const oldFolder = currentFolder(source);
  source.sqlite
    .transaction(() => {
      bindAuthorisedMailbox(source.sqlite, destination, secret, decision.to);
      source.sqlite
        .prepare("UPDATE settings SET value=? WHERE key='localSync.syncFolder'")
        .run(destination);
      meta(
        source.sqlite,
        'cutover.active',
        JSON.stringify({
          decision,
          notice: notice.toString('base64'),
          sourceFolder: oldFolder,
          destinationFolder: path.resolve(destination),
        }),
      );
    })
    .immediate();
  return relocationStatus(source, decision.id, secret);
}

export async function collectLateHistory(
  source: RecoverySource,
  id: string,
  secret: string,
): Promise<CutoverStatus> {
  const journal = activeJournal(source, id, secret);
  const current = getFolderBinding(source.sqlite);
  if (
    !current ||
    current.groupId !== journal.decision.to.groupId ||
    current.locationId !== journal.decision.to.locationId
  )
    throw new Error('Follow the move before collecting late history.');
  assertFolderBinding(source.sqlite, currentFolder(source));
  if (!fs.existsSync(journal.sourceFolder))
    throw new Error(
      'The previous local mailbox is unavailable. Its uncollected history is still unverified; reconnect it before accepting cutover.',
    );
  const evidence = path.join(
    os.homedir(),
    '.fidra',
    'late-mailbox-evidence',
    source.databaseId,
    id,
  );
  const inventory = await inventoryMailboxes(
    [journal.sourceFolder],
    secret,
    evidence,
    current.groupId,
  );
  if (inventory.issues.length) throw new Error(inventory.issues.join('\n'));
  for (const bundle of inventory.bundles) {
    await yieldToApplication();
    if (
      bundle.payload.version !== 2 ||
      bundle.payload.groupId !== current.groupId
    )
      throw new Error(
        'Legacy late history needs explicit contribution review.',
      );
    const bytes = fs.readFileSync(bundle.file.evidencePath);
    writeSyncFileExclusively(
      currentFolder(source),
      'sync',
      bundleFileName(bundle.payload.deviceId, bundle.payload.sequenceNumber),
      bytes,
    );
  }
  for (const file of inventory.files.filter(
    (row) =>
      row.kind === 'attachment' && row.relativePath.endsWith('.attachment'),
  )) {
    await yieldToApplication();
    writeSyncFileExclusively(
      currentFolder(source),
      'attachments',
      path.basename(file.relativePath),
      fs.readFileSync(file.evidencePath),
    );
  }
  rememberParticipants(source, id, inventory.devices);
  if ('packets' in journal) {
    journal.inventory = { ...inventory, bundles: [] };
    (
      journal as RelocationJournal & { additionalDevices?: string[] }
    ).additionalDevices = inventory.devices.filter(
      (device) => !journal.decision.requiredDevices.includes(device),
    );
    save(source, journal, secret);
  }
  return relocationStatus(source, id, secret);
}

export function completeRelocation(
  source: RecoverySource,
  id: string,
  secret: string,
  retiredDevices: string[],
  confirmStopped: boolean,
): CutoverStatus {
  source.verifyAccess?.();
  if (!confirmStopped)
    throw new Error(
      'Confirm all old clients are stopped and required devices have rejoined.',
    );
  const binding = assertFolderBinding(source.sqlite, currentFolder(source));
  requireAuthority(source, binding);
  const prior = relocationStatus(source, id, secret);
  if (
    prior.peers.some(
      (peer) => peer.retired && !retiredDevices.includes(peer.deviceId),
    )
  )
    throw new Error(
      'A retired device requires a reviewed contribution before reinstatement.',
    );
  if (
    retiredDevices.some((device) =>
      reviewedPredecessors(
        currentFolder(source),
        secret,
        id,
      ).reinstatedDevices.includes(device),
    )
  )
    throw new Error(
      'A reviewed reinstatement cannot be reversed within the same cutover. Retire this device through a new reviewed mailbox cutover.',
    );
  const status = relocationStatus(source, id, secret, retiredDevices);
  if (!status.canComplete)
    throw new Error(
      'Every required predecessor must report the matching current ledger with no unresolved conflicts or missing attachments, or be explicitly retired.',
    );
  const decision = {
    version: 1,
    kind: 'cutover-accepted',
    id,
    groupId: binding.groupId,
    locationId: binding.locationId,
    ledgerDigest: status.ledgerDigest,
    createdAt: new Date().toISOString(),
    requiredDevices: status.peers.map((peer) => peer.deviceId),
    retiredDevices,
    reportHashes: status.peers
      .filter((peer) => !peer.retired)
      .map((peer) => ({ deviceId: peer.deviceId, hash: peer.reportHash })),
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
    currentFolder(source),
    'cutovers',
    `${id}_${sha256(bytes)}.accepted`,
    bytes,
  );
  meta(source.sqlite, `cutover.completed.${id}`, JSON.stringify(decision));
  return relocationStatus(source, id, secret, retiredDevices);
}
