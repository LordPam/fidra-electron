import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { unpackBundle, type UnpackedBundle } from './bundle-format';
import { parseBundleFilename } from './bundle-io';
import { verifiedRepairHistories } from './folder-repair-history';
import type { FolderBinding } from './folder-binding';

/** Legacy teams had no organisation UUID. Recognise actual shared history,
 * never just a reused passphrase, folder name or overlapping display names. */
export function isKnownLegacyHistory(db: Database.Database, bundle: UnpackedBundle, hash: string): boolean {
  if (bundle.groupId || bundle.version !== 1) return false;
  const device = db.prepare("SELECT value FROM sync_meta WHERE key='device.id'").pluck().get();
  const site = (db.prepare('SELECT crsql_site_id()').pluck().get() as Buffer).toString('hex');
  if (bundle.deviceId === device && bundle.siteId === site) return true;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='applied_bundles'").get()) return false;
  const columns = db.prepare('PRAGMA table_info(applied_bundles)').all() as { name: string }[];
  const payloadHash = columns.some((column) => column.name === 'payload_hash') ? 'payload_hash' : 'NULL AS payload_hash';
  const received = db.prepare(`SELECT ${payloadHash} FROM applied_bundles WHERE bundle_id=? AND device_id=? AND sequence_number=?`)
    .get(bundle.bundleId, bundle.deviceId, bundle.sequenceNumber) as { payload_hash: string | null } | undefined;
  return !!received && (!received.payload_hash || received.payload_hash === hash);
}

/** Explicit reconnect of an existing legacy account only. A signed repair
 * must preserve history this account already knows. It cannot enrol a fresh
 * ledger or replace an existing group/binding, device, site or membership. */
export function verifyLegacyTeamUpgrade(
  db: Database.Database, folder: string, secret: string,
  binding: Pick<FolderBinding, 'groupId' | 'manifestHash' | 'authorityPublicKey'>,
): void {
  const records = [...verifiedRepairHistories(folder, secret, binding)].filter((record) => record.legacyTeam);
  if (db.prepare("SELECT 1 FROM sync_meta WHERE key IN ('folder.repair.pending','recovery.pending','recovery.published','recovery.rejoined','recovery.rejoinPending','relocation.pending') LIMIT 1").get()) {
    throw new Error('Finish the saved sync review before reconnecting this account.');
  }
  const device = db.prepare("SELECT value FROM sync_meta WHERE key='device.id'").pluck().get();
  const sequence = Number(db.prepare("SELECT value FROM sync_meta WHERE key='sync.sequenceNumber'").pluck().get() ?? 0);
  const site = (db.prepare('SELECT crsql_site_id()').pluck().get() as Buffer).toString('hex');
  if (!device || !Number.isSafeInteger(sequence) || sequence < 0) throw new Error('This account lacks its original device history. Use its existing account file.');
  const directory = path.join(folder, 'sync'); const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid legacy history directory.');
  let known = false;
  for (const record of records) {
    const legacyTeam = record.legacyTeam;
    if (!legacyTeam) continue;
    const administrator = db.prepare('SELECT role FROM personnel WHERE id=?').pluck().get(legacyTeam.administratorId);
    if (administrator !== 'admin') continue;
    for (const item of record.objects.filter((entry) => entry.relative.startsWith('sync/'))) {
      const filename = path.basename(item.relative);
      const identity = parseBundleFilename(filename);
      if (!identity) throw new Error('Invalid reviewed legacy filename.');
      const own = identity.deviceId === device;
      if (own && identity.sequenceNumber > sequence) throw new Error('This account is behind its own exported history. Open its latest existing account before reconnecting.');
      if (known && !own) continue;
      const file = path.join(directory, filename); const fileStat = fs.lstatSync(file);
      if (!fileStat.isFile() || fileStat.isSymbolicLink() || fileStat.size > 150 * 1024 * 1024) throw new Error('Invalid reviewed legacy export.');
      const bytes = fs.readFileSync(file); const hash = crypto.createHash('sha256').update(bytes).digest('hex');
      if (hash !== item.hash) throw new Error('The reviewed legacy export changed. Keep the original account and review the shared folder.');
      const bundle = unpackBundle(bytes, secret);
      if (bundle.deviceId !== identity.deviceId || bundle.sequenceNumber !== identity.sequenceNumber) throw new Error('Reviewed legacy export identity changed.');
      if (own && bundle.siteId !== site) throw new Error('This device has different original history. Keep the account and review its existing exports.');
      known ||= isKnownLegacyHistory(db, bundle, hash);
    }
  }
  if (!known) throw new Error('This folder has no reviewed history belonging to this existing account. Choose the original team folder.');
}
