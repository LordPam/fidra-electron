import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { setImmediate as yieldToApplication } from 'node:timers/promises';
import { z } from 'zod';
import { encryptAndSign, verifyAndDecrypt } from './bundle-crypto';
import { packBundle, unpackBundle, bundleFileName, type UnpackedBundle } from './bundle-format';
import { captureCurrentLedger, isWithin, type RecoverySource } from './recovery-database';
import { sourceFingerprint, sha256 } from './recovery-state';
import { inventoryMailboxes, verifyInventory, type RecoveryInventory } from './recovery-inventory';
import { getFolderBinding, readFolderManifest, encodeFolderManifest, bindExistingSyncFolder, assertFolderBinding } from './folder-binding';
import { ensureOrganisationAuthority, signOrganisationDecision, hasOrganisationAuthority } from './organisation-authority';
import { repairHistorySchema, REPAIR_HISTORY_PREFIX } from './folder-repair-history';
import { isKnownLegacyHistory } from './legacy-team-identity';
import { assertSyncRootExists, ensureSyncSubdirectory } from './bundle-io';
import { writeImmutableRoot, cutoverMarkerName } from './cutover-protocol';
import { attachmentFileName, decodeAttachmentBytes } from './attachment-transport';
import { getAttachmentStoragePath } from '../database/connection';
import { settingsKey } from './settings-filter';
import { OutboundBundles } from './outbound-bundles';
import { CausalHistory } from './causal-history';
import { ConflictQueue } from './conflict-queue';
import { CRR_SCHEMA_VERSION } from './crr-schema';
import type { FolderRepairPreview, FolderRepairApply } from '../../shared/sync-folder-repair-types';

interface Packet { relative: string; file: string; hash: string }
interface Journal {
  id: string; phase: FolderRepairPreview['phase']; sourceDbPath: string;
  sourceFingerprint: string; sourceFolder: string; destinationFolder: string;
  destinationIdentity: string; groupId: string; deviceId: string;
  legacyTeam?: boolean;
  sequenceBefore: number; baselineSequence: number; baselineFile: string;
  manifest: string; certificate: string; inventory: RecoveryInventory;
  packets: Packet[]; localAttachments: { path: string; hash: string }[]; missingAttachments: string[]; upgradeIdentity: boolean;
  changesRetained: number; filesAlreadyPresent: number; reviewDigest: string;
}
const meta = (source: RecoverySource, key: string) => source.sqlite.prepare('SELECT value FROM sync_meta WHERE key=?').pluck().get(key) as string | undefined;
function setMeta(source: RecoverySource, key: string, value: string): void {
  source.sqlite.prepare('INSERT INTO sync_meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
}
function directory(source: RecoverySource, id: string): string {
  return path.join(os.homedir(), '.fidra', 'folder-repairs', z.string().uuid().parse(source.databaseId), z.string().uuid().parse(id));
}
function rootIdentity(folder: string): string {
  assertSyncRootExists(folder); const stat = fs.statSync(folder, { bigint: true });
  // A symlinked ancestor must not disguise an ordinary directory as the provider root.
  if (fs.realpathSync(folder) !== path.resolve(folder)) throw new Error('Choose the actual shared folder, without a symbolic-link ancestor.');
  return JSON.stringify([fs.realpathSync(folder), String(stat.dev), String(stat.ino)]);
}
function save(source: RecoverySource, journal: Journal, secret: string): void {
  const dir = directory(source, journal.id); const temporary = path.join(dir, `${crypto.randomUUID()}.tmp`);
  fs.writeFileSync(temporary, encryptAndSign(Buffer.from(JSON.stringify(journal)), secret), { flag: 'wx', flush: true, mode: 0o600 });
  fs.renameSync(temporary, path.join(dir, 'repair.journal'));
  setMeta(source, 'folder.repair.latest', journal.id);
}
function load(source: RecoverySource, id: string, secret: string): Journal {
  const dir = directory(source, id);
  if (fs.lstatSync(dir).isSymbolicLink()) throw new Error('Invalid private folder-repair directory.');
  const value = JSON.parse(verifyAndDecrypt(fs.readFileSync(path.join(dir, 'repair.journal')), secret).toString('utf8')) as Journal;
  if (value.id !== id || value.sourceDbPath !== fs.realpathSync(source.dbPath)) throw new Error('This repair belongs to another account.');
  for (const packet of value.packets) {
    if (!/^(sync|snapshots|attachments)\/[^/\\]+$/.test(packet.relative) || !/^[a-f0-9]{64}\.packet$/.test(packet.file)) throw new Error('Invalid private repair packet.');
    if (sha256(fs.readFileSync(path.join(dir, packet.file))) !== packet.hash) throw new Error('A privately preserved repair file changed.');
  }
  return value;
}
function preview(journal: Journal): FolderRepairPreview {
  return { id: journal.id, phase: journal.phase, sourceFolder: journal.sourceFolder, destinationFolder: journal.destinationFolder,
    groupId: journal.groupId, deviceId: journal.deviceId, upgradeIdentity: journal.upgradeIdentity,
    filesToCopy: journal.packets.length - journal.filesAlreadyPresent, filesAlreadyPresent: journal.filesAlreadyPresent,
    changesRetained: journal.changesRetained, missingAttachments: journal.missingAttachments, reviewDigest: journal.reviewDigest,
    warnings: ['Folder checks verify local files. OneDrive upload and partner receipt are confirmed separately.',
      ...(journal.missingAttachments.length ? ['Some receipt files are unavailable. Their ledger entries are retained; file recovery can be completed separately.'] : [])] };
}
export function latestFolderRepair(source: RecoverySource, secret: string): FolderRepairPreview | null {
  source.verifyAccess?.(); const id = meta(source, 'folder.repair.latest');
  return id ? preview(load(source, id, secret)) : null;
}

/** Checks transport ancestry, not domain merges. No existing account, user,
 * device, CRR site, sequence, receipt or financial value is replaced. */
export async function prepareFolderRepair(source: RecoverySource, destination: string, secret: string): Promise<FolderRepairPreview> {
  source.verifyAccess?.();
  const pending = meta(source, 'folder.repair.pending');
  if (pending && path.resolve(destination) !== load(source, pending, secret).destinationFolder) throw new Error('Resume or refresh the pending repair in the same shared folder before choosing another destination.');
  for (const key of ['recovery.published', 'recovery.rejoined', 'recovery.rejoinPending', 'recovery.pending', 'relocation.pending']) {
    if (meta(source, key)) throw new Error('This account has a recovery or mailbox move in progress. Open its prepared account or finish that operation first.');
  }
  if (new ConflictQueue(source.sqlite).count()) throw new Error('Review outstanding financial conflicts before preparing this folder repair.');
  const configured = source.sqlite.prepare("SELECT value FROM settings WHERE key='localSync.syncFolder'").pluck().get() as string | undefined;
  if (!configured) throw new Error('This account has no saved sync folder to repair.');
  const sourceFolder = path.resolve(configured); const destinationFolder = path.resolve(destination);
  const destinationIdentity = rootIdentity(destinationFolder);
  rootIdentity(sourceFolder);
  if (sourceFolder !== destinationFolder && (isWithin(sourceFolder, destinationFolder) || isWithin(destinationFolder, sourceFolder))) {
    throw new Error('Choose the shared mailbox root, not a parent or child of the saved folder.');
  }
  const savedGroup = source.sqlite.prepare("SELECT value FROM settings WHERE key='localSync.groupId'").pluck().get() as string | undefined;
  const legacyTeam = savedGroup === undefined;
  const proposedGroup = legacyTeam ? meta(source, 'folder.repair.legacyGroupId') ?? crypto.randomUUID() : savedGroup;
  const groupId = z.string().uuid().parse(proposedGroup);
  if (legacyTeam) setMeta(source, 'folder.repair.legacyGroupId', groupId);
  const deviceId = z.string().min(1).parse(meta(source, 'device.id'));
  const previous = getFolderBinding(source.sqlite);
  if (previous && !pending) assertFolderBinding(source.sqlite, sourceFolder);
  let manifest: Buffer;
  const targetManifest = path.join(destinationFolder, '.fidra-sync');
  if (fs.existsSync(targetManifest)) {
    const selected = readFolderManifest(destinationFolder, secret);
    if (fs.existsSync(path.join(destinationFolder, cutoverMarkerName(selected.locationId)))) throw new Error('This folder has an authorised mailbox move pending. Follow that move before repairing its location.');
    manifest = fs.readFileSync(targetManifest);
    if (selected.groupId !== groupId) throw new Error('The selected folder belongs to another team.');
    if (previous && previous.manifestHash !== sha256(manifest)) throw new Error('This is a different mailbox identity. Follow its signed move instead of repairing this device’s path.');
    if (!selected.authorityPublicKey || !hasOrganisationAuthority(source.sqlite, selected.authorityPublicKey)) {
      throw new Error('This team folder already has its identity. Use Reconnect this computer; only its authorising administrator can add old exports.');
    }
  } else if (previous) {
    const original = path.join(sourceFolder, '.fidra-sync');
    manifest = fs.readFileSync(original);
    if (sha256(manifest) !== previous.manifestHash || readFolderManifest(sourceFolder, secret).groupId !== groupId) {
      throw new Error('The saved mailbox identity changed. Its original history must be reviewed separately.');
    }
  } else {
    manifest = encodeFolderManifest({ version: 2, groupId, locationId: crypto.randomUUID(), createdAt: new Date().toISOString(),
      authorityPublicKey: ensureOrganisationAuthority(source.sqlite, secret), generation: 1 }, secret);
  }
  const manifestData = JSON.parse(verifyAndDecrypt(manifest, secret).toString('utf8')) as { authorityPublicKey: string };
  if (!hasOrganisationAuthority(source.sqlite, manifestData.authorityPublicKey)) throw new Error('Use the administrator device holding this team folder’s signing authority.');
  const id = crypto.randomUUID(); const dir = directory(source, id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const captured = captureCurrentLedger(source, path.join(dir, 'before-repair.fdra'));
  const inventory = await inventoryMailboxes([sourceFolder, destinationFolder], secret, path.join(dir, 'evidence'), groupId);
  if (inventory.issues.length) throw new Error(`Folder repair stopped before copying: ${inventory.issues.join('; ')}`);
  source.verifyAccess?.();
  if (captured.fingerprint !== sourceFingerprint(source.sqlite)) throw new Error('The account changed during inspection. Prepare a fresh folder review.');
  const packets = new Map<string, Packet>(); const histories: { relative: string; hash: string }[] = [];
  let targetTeamVerified = sourceFolder === destinationFolder || fs.existsSync(targetManifest);
  const sequenceBefore = Number(meta(source, 'sync.sequenceNumber') ?? 0);
  if (!Number.isSafeInteger(sequenceBefore) || sequenceBefore < 0 || sequenceBefore >= 9_999_999_999) throw new Error('Invalid saved export sequence.');
  const retain = (relative: string, bytes: Buffer) => {
    const hash = sha256(bytes); const existing = packets.get(relative);
    if (existing && existing.hash !== hash) throw new Error(`Different history occupies ${relative}. Both originals were retained.`);
    const file = `${hash}.packet`; const local = path.join(dir, file);
    if (!fs.existsSync(local)) fs.writeFileSync(local, bytes, { flag: 'wx', flush: true, mode: 0o600 });
    const target = path.join(destinationFolder, relative);
    if (fs.existsSync(target)) {
      const stat = fs.lstatSync(target);
      if (!stat.isFile() || stat.isSymbolicLink() || sha256(fs.readFileSync(target)) !== hash) throw new Error(`The shared folder has different bytes at ${relative}. Existing files were preserved.`);
    }
    packets.set(relative, { relative, file, hash });
  };
  const inspectHistory = (bundle: UnpackedBundle, hash: string, relative: string, fromTarget: boolean) => {
    if (bundle.groupId && bundle.groupId !== groupId) throw new Error('History belongs to another team.');
    if (bundle.changesets.some((row) => typeof row.pk === 'string' && row.pk.includes('\uFFFD'))) throw new Error('An old export lost primary-key bytes. Preserve it for history recovery instead of guessing.');
    for (const row of bundle.changesets) if (row.table === 'settings' && settingsKey(row) === 'localSync.groupId' && row.cid === 'value') {
      if (row.val !== groupId) throw new Error('History contains a different team identity.');
      if (fromTarget) targetTeamVerified = true;
    }
    if (fromTarget && bundle.groupId === groupId) targetTeamVerified = true;
    if (fromTarget && legacyTeam && isKnownLegacyHistory(source.sqlite, bundle, hash)) targetTeamVerified = true;
    for (const pin of captured.historyPins) if ((pin.bundleId === bundle.bundleId || (pin.deviceId === bundle.deviceId && pin.sequence === bundle.sequenceNumber)) && pin.hash !== hash) {
      throw new Error('A previously sent or received export has different ciphertext. Preserve both histories for review.');
    }
    if (bundle.deviceId === deviceId && relative.startsWith('sync/')) {
      if (bundle.siteId !== captured.siteId || bundle.sequenceNumber > sequenceBefore) throw new Error('This account is behind or differs from its own exported history. Use the latest local account before repairing its folder.');
    }
    histories.push({ relative, hash });
  };
  const verifiedBundles = new Map(inventory.bundles.map((item) => [item.file.sha256, item.payload]));
  for (const file of inventory.files.filter((item) => item.kind === 'bundle' || item.kind === 'snapshot')) {
    await yieldToApplication();
    const bytes = fs.readFileSync(file.evidencePath); const bundle = verifiedBundles.get(file.sha256) ?? unpackBundle(bytes, secret);
    const relative = file.kind === 'bundle' ? `sync/${bundleFileName(bundle.deviceId, bundle.sequenceNumber)}` : file.relativePath.split(path.sep).join('/');
    inspectHistory(bundle, file.sha256, relative, path.resolve(file.source) === destinationFolder);
    retain(relative, bytes);
  }
  if (!targetTeamVerified && inventory.files.some((file) => path.resolve(file.source) === destinationFolder && (file.kind === 'bundle' || file.kind === 'snapshot'))) {
    throw new Error('The selected folder’s encrypted history does not establish this account’s team identity. Choose the correct shared folder.');
  }
  const outbox = new OutboundBundles(source.sqlite);
  for (const item of outbox.all(deviceId)) {
    const relative = `sync/${bundleFileName(deviceId, item.sequence_number)}`;
    inspectHistory(unpackBundle(item.payload, secret), item.payload_hash, relative, false); retain(relative, item.payload);
  }
  const missingAttachments: string[] = []; const localAttachments: Journal['localAttachments'] = [];
  for (const item of captured.state.attachments as { stored_name: string; filename: string }[]) {
    await yieldToApplication(); const stored = item.stored_name; const name = attachmentFileName(groupId, stored);
    const choices = new Map<string, Buffer>();
    const local = path.join(getAttachmentStoragePath(source.databaseId), stored);
    if (fs.existsSync(local)) {
      const stat = fs.lstatSync(local);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 100 * 1024 * 1024) throw new Error('Invalid local attachment.');
      const bytes = fs.readFileSync(local); choices.set(sha256(bytes), bytes); localAttachments.push({ path: local, hash: sha256(bytes) });
    }
    let existingSealed: Buffer | undefined;
    for (const file of inventory.files.filter((entry) => entry.kind === 'attachment')) {
      const basename = path.basename(file.relativePath); if (![stored, `${stored}.enc`, name].includes(basename)) continue;
      const sealed = fs.readFileSync(file.evidencePath);
      const bytes = basename === name ? decodeAttachmentBytes(sealed, stored, secret, groupId)
        : basename.endsWith('.enc') ? verifyAndDecrypt(sealed, secret) : sealed;
      if (bytes.length > 100 * 1024 * 1024) throw new Error('Attachment exceeds 100 MiB.');
      choices.set(sha256(bytes), bytes);
      if (basename === name) existingSealed = sealed;
    }
    if (choices.size > 1) throw new Error(`Different contents exist for receipt ${item.filename}. Review its alternatives before repairing.`);
    if (!choices.size) { missingAttachments.push(item.filename); continue; }
    const [hash, bytes] = [...choices][0];
    const sealed = existingSealed ?? encryptAndSign(Buffer.from(JSON.stringify({ version: 1, groupId, storedName: stored, sha256: hash, content: bytes.toString('base64') })), secret);
    retain(`attachments/${name}`, sealed);
  }
  // A full lossless current-state export repairs old watermarks without resetting
  // counters or pretending that a partner has received anything. No domain rows change.
  const history = new CausalHistory(source.sqlite);
  const baselineSequence = sequenceBefore + 1;
  const baseline = packBundle({ deviceId, siteId: Buffer.from(captured.siteId, 'hex'), sequenceNumber: baselineSequence,
    schemaVersion: CRR_SCHEMA_VERSION, changesets: captured.rows, groupId, observedBundles: history.observedContext(), passphrase: secret });
  const baselineRelative = `sync/${bundleFileName(deviceId, baselineSequence)}`; retain(baselineRelative, baseline);
  const decision = repairHistorySchema.parse({ version: 1, id, groupId, manifestHash: sha256(manifest),
    legacyTeam: legacyTeam ? { administratorId: source.actorId } : undefined,
    objects: [...new Map(histories.map((item) => [item.relative, item])).values()].sort((a, b) => a.relative.localeCompare(b.relative)) });
  const certificate = encryptAndSign(Buffer.from(JSON.stringify({ decision,
    signature: signOrganisationDecision(source.sqlite, manifestData.authorityPublicKey, secret, decision) })), secret);
  const all = [...packets.values()];
  const baselinePacket = packets.get(baselineRelative);
  if (!baselinePacket) throw new Error('The private full-state export was not preserved.');
  const journal: Journal = { id, phase: 'review', sourceDbPath: fs.realpathSync(source.dbPath), sourceFingerprint: captured.fingerprint,
    sourceFolder, destinationFolder, destinationIdentity, groupId, deviceId, legacyTeam, sequenceBefore, baselineSequence,
    baselineFile: baselinePacket.file, manifest: manifest.toString('base64'), certificate: certificate.toString('base64'), inventory: { ...inventory, bundles: [] }, packets: all,
    localAttachments, missingAttachments: [...new Set(missingAttachments)], upgradeIdentity: !previous, changesRetained: captured.state.transactions.length,
    filesAlreadyPresent: all.filter((packet) => fs.existsSync(path.join(destinationFolder, packet.relative))).length, reviewDigest: '' };
  journal.reviewDigest = sha256(JSON.stringify({ ...journal, inventory: journal.inventory.files.map((file) => [file.originalPath, file.sha256]), phase: undefined, reviewDigest: undefined }));
  save(source, journal, secret);
  return preview(journal);
}

export async function applyFolderRepair(source: RecoverySource, input: FolderRepairApply, secret: string): Promise<FolderRepairPreview> {
  source.verifyAccess?.(); const journal = load(source, input.id, secret);
  if (meta(source, 'folder.repair.latest') !== journal.id) throw new Error('A newer folder review is available. Open the latest review before copying.');
  if (input.reviewDigest !== journal.reviewDigest || !input.confirmSharedFolder) throw new Error('Review and confirm the selected shared folder before repairing.');
  if (journal.phase === 'complete') return preview(journal);
  if (meta(source, `folder.repair.applied.${journal.id}`) === 'committed') {
    if (getFolderBinding(source.sqlite)?.manifestHash !== sha256(Buffer.from(journal.manifest, 'base64'))) throw new Error('The account moved after this repair. Inspect its current sync settings.');
    journal.phase = 'complete'; save(source, journal, secret); return preview(journal);
  }
  if (sourceFingerprint(source.sqlite) !== journal.sourceFingerprint) throw new Error('The account changed after review. Prepare a fresh folder review.');
  if (rootIdentity(journal.destinationFolder) !== journal.destinationIdentity) throw new Error('The selected shared folder moved or was replaced. Review its location again.');
  const dir = directory(source, journal.id); const manifest = Buffer.from(journal.manifest, 'base64');
  const marker = `${REPAIR_HISTORY_PREFIX}${journal.id}`;
  const completed = meta(source, `folder.repair.baseline.${journal.id}`) === 'committed';
  const expectedSequence = completed ? journal.baselineSequence : journal.sequenceBefore;
  if (Number(meta(source, 'sync.sequenceNumber') ?? 0) !== expectedSequence) throw new Error('Outgoing history changed after review. Prepare a fresh folder review.');
  const additions = [
    ...journal.packets.map((packet) => ({ source: journal.destinationFolder, relativePath: packet.relative, sha256: packet.hash })),
    { source: journal.destinationFolder, relativePath: '.fidra-sync', sha256: sha256(manifest) },
    { source: journal.destinationFolder, relativePath: marker, sha256: sha256(Buffer.from(journal.certificate, 'base64')) },
  ].filter((item) => !journal.inventory.files.some((file) => file.source === item.source && file.relativePath === item.relativePath));
  await verifyInventory(journal.inventory, additions);
  for (const item of journal.localAttachments) {
    const stat = fs.lstatSync(item.path);
    if (!stat.isFile() || stat.isSymbolicLink() || sha256(fs.readFileSync(item.path)) !== item.hash) throw new Error('A receipt changed after review. Prepare a fresh folder review.');
  }
  source.verifyAccess?.();
  if (sourceFingerprint(source.sqlite) !== journal.sourceFingerprint) throw new Error('The account changed while checking the folder. Prepare a fresh review.');
  journal.phase = 'copying'; save(source, journal, secret);
  setMeta(source, 'folder.repair.pending', journal.id);
  if (!completed) source.sqlite.transaction(() => {
    const bytes = fs.readFileSync(path.join(dir, journal.baselineFile)); const baseline = unpackBundle(bytes, secret);
    new OutboundBundles(source.sqlite).insert(journal.deviceId, journal.baselineSequence, bytes);
    new CausalHistory(source.sqlite).record({ deviceId: journal.deviceId, sequenceNumber: journal.baselineSequence, observed: baseline.observedBundles ?? {} }, baseline.changesets, true);
    setMeta(source, 'sync.sequenceNumber', String(journal.baselineSequence));
    const maximum = source.sqlite.prepare('SELECT COALESCE(MAX(db_version),0) FROM crsql_changes').pluck().get() as number;
    setMeta(source, 'sync.lastExportedVersion', String(maximum));
    setMeta(source, `folder.repair.baseline.${journal.id}`, 'committed');
  }).immediate();
  for (const packet of journal.packets) {
    await yieldToApplication(); source.verifyAccess?.();
    if (rootIdentity(journal.destinationFolder) !== journal.destinationIdentity) throw new Error('The shared folder changed while copying. Original exports are retained; resume after checking its location.');
    const [subdirectory, name] = packet.relative.split('/') as ['sync' | 'snapshots' | 'attachments', string];
    const child = ensureSyncSubdirectory(journal.destinationFolder, subdirectory);
    writeImmutableRoot(child, name, fs.readFileSync(path.join(dir, packet.file)));
  }
  source.verifyAccess?.();
  if (sourceFingerprint(source.sqlite) !== journal.sourceFingerprint) throw new Error('New local edits arrived while copying. Keep this repair pending and prepare an updated review.');
  writeImmutableRoot(journal.destinationFolder, marker, Buffer.from(journal.certificate, 'base64'));
  // Publish identity last, after every retained export is available. Restarting
  // during copying keeps the original transport paused by the local journal.
  writeImmutableRoot(journal.destinationFolder, '.fidra-sync', manifest);
  source.sqlite.transaction(() => {
    if (journal.legacyTeam) source.sqlite.prepare("INSERT INTO settings(key,value,scope) VALUES ('localSync.groupId',?,'org')").run(journal.groupId);
    bindExistingSyncFolder(source.sqlite, journal.destinationFolder, secret);
    source.sqlite.prepare("UPDATE settings SET value=? WHERE key='localSync.syncFolder'").run(journal.destinationFolder);
    setMeta(source, `folder.repair.applied.${journal.id}`, 'committed');
    source.sqlite.prepare("DELETE FROM sync_meta WHERE key='folder.repair.pending'").run();
  }).immediate();
  journal.phase = 'complete'; save(source, journal, secret);
  return preview(journal);
}
