import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { setImmediate as yieldToRunner } from 'node:timers/promises';
import { beforeEach, afterEach, describe, test, expect, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { openDatabase, getAttachmentStoragePath } from '../../database/connection';
import { initializeCrr, CRR_SCHEMA_VERSION } from '../crr-schema';
import { prepareFolderRepair, applyFolderRepair, latestFolderRepair } from '../folder-repair';
import { copyChanges, type RecoverySource } from '../recovery-database';
import { currentChanges, readLedgerState, sha256 } from '../recovery-state';
import { isOrgChangeset } from '../settings-filter';
import { packBundle, unpackBundle, bundleFileName } from '../bundle-format';
import { encryptAndSign, verifyAndDecrypt } from '../bundle-crypto';
import { bindExistingSyncFolder, getFolderBinding, readFolderManifest, assertFolderBinding } from '../folder-binding';
import { AppliedBundles } from '../applied-bundles';
import { SyncOrchestrator } from '../sync-orchestrator';
import { isReviewedLegacyObject } from '../folder-repair-history';
import { createSnapshot } from '../compaction';
import { joinLocalSync } from '../migration';
import type { FolderRepairPreview } from '../../../shared/sync-folder-repair-types';
import { hashPassword, wrapPassphrase, verifyPassword } from '../key-wrap';

let root: string; let source: RecoverySource; let db: Database.Database; let peer: Database.Database;
let old: string; let shared: string; let ownId: string; let peerId: string; let group: string;
let closed: Database.Database[];
let preserveNativeFixture = false;
const secret = 'synthetic-folder-repair-secret';
const set = (database: Database.Database, key: string, value: string) => database.prepare('INSERT INTO sync_meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
const setting = (database: Database.Database, key: string, value: string, scope = 'device') => database.prepare('INSERT INTO settings(key,value,scope) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,scope=excluded.scope').run(key, value, scope);
function legacy(database: Database.Database, device: string, sequence: number, rows = currentChanges(database).filter(isOrgChangeset)): Buffer {
  const modern = packBundle({ deviceId: device, siteId: database.prepare('SELECT crsql_site_id()').pluck().get() as Buffer,
    sequenceNumber: sequence, schemaVersion: CRR_SCHEMA_VERSION, changesets: rows, passphrase: secret });
  const wire = JSON.parse(zlib.gunzipSync(verifyAndDecrypt(modern, secret)).toString('utf8'));
  wire.version = 1;
  for (const row of wire.changesets) delete row.pkHex;
  wire.checksum = sha256(JSON.stringify(wire.changesets));
  return encryptAndSign(zlib.gzipSync(Buffer.from(JSON.stringify(wire))), secret);
}
function put(folder: string, device: string, sequence: number, bytes: Buffer): string {
  fs.mkdirSync(path.join(folder, 'sync'), { recursive: true }); const file = path.join(folder, 'sync', bundleFileName(device, sequence));
  fs.writeFileSync(file, bytes); return file;
}
function add(database: Database.Database, id: string, amount = '25.00'): void {
  database.prepare("INSERT INTO transactions(id,date,description,amount,sheet,type,status) VALUES (?,'2026-12-06',?,?,'General','income','approved')").run(id, `Test ${id}`, amount);
}
const apply = (value: FolderRepairPreview) => applyFolderRepair(source, { id: value.id, reviewDigest: value.reviewDigest, confirmSharedFolder: true }, secret);
function reopen(): void {
  db.close(); const next = openDatabase(source.dbPath); db = next.db; closed.push(db); source = { ...source, sqlite: db };
}
beforeEach(({ task }) => {
  preserveNativeFixture = false;
  const legacyTeam = task.name.startsWith('legacy team without');
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fidra-folder-repair-')));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  old = path.join(root, 'wrong-local-folder'); shared = path.join(root, 'actual-shared-folder'); fs.mkdirSync(old); fs.mkdirSync(shared);
  ownId = crypto.randomUUID(); peerId = crypto.randomUUID(); group = crypto.randomUUID(); closed = [];
  const file = path.join(root, 'owner.fdra'); const opened = openDatabase(file); db = opened.db; closed.push(db); initializeCrr(db);
  set(db, 'device.id', ownId); if (!legacyTeam) setting(db, 'localSync.groupId', group, 'org'); setting(db, 'localSync.syncFolder', old);
  db.prepare("INSERT INTO personnel(id,name,email,role,password_hash,device_id) VALUES ('owner','Owner','owner@example.test','admin','hash',?),('partner','Partner','partner@example.test','member','hash',?)").run(ownId, peerId);
  if (task.name.includes('native acceptance fixture')) {
    const wrapped = wrapPassphrase(secret, 'admin-password');
    db.prepare('UPDATE personnel SET password_hash=?,encrypted_passphrase=?,passphrase_salt=?').run(hashPassword('admin-password'), wrapped.encrypted, wrapped.salt);
  }
  db.prepare("INSERT INTO sheets(id,name) VALUES ('general','General')").run(); add(db, 'existing');
  peer = openDatabase(path.join(root, 'partner.fdra')).db; closed.push(peer); initializeCrr(peer);
  copyChanges(peer, currentChanges(db).filter(isOrgChangeset)); set(peer, 'device.id', peerId); setting(peer, 'localSync.syncFolder', shared);
  const initial = legacy(db, ownId, 1); put(old, ownId, 1, initial); put(shared, ownId, 1, initial);
  new AppliedBundles(peer).insert(unpackBundle(initial, secret).bundleId, ownId, 1, initial);
  add(db, 'missed'); put(old, ownId, 2, legacy(db, ownId, 2)); set(db, 'sync.sequenceNumber', '2');
  set(db, 'sync.lastExportedVersion', String(db.prepare('SELECT crsql_db_version()').pluck().get()));
  source = { sqlite: db, dbPath: file, databaseId: opened.databaseId, actorId: 'owner', actorName: 'Owner' };
// Creating two real CRR databases and encrypted history is fixture preparation,
// separate from the functional test's unchanged 30-second deadline.
}, 30_000);
afterEach(async () => {
  vi.restoreAllMocks(); for (const handle of closed) if (handle.open) handle.close();
  if (!preserveNativeFixture) fs.rmSync(root, { recursive: true, force: true }); await yieldToRunner();
});

describe('repair an existing team folder without replacing accounts', { timeout: 30_000 }, () => {
  test('legacy team without a group ID repairs and reconnects the stale member in place with future two-way sync', async () => {
    const before = readLedgerState(db); const peerSite = peer.prepare('SELECT hex(crsql_site_id())').pluck().get();
    const first = await prepareFolderRepair(source, shared, secret);
    expect(db.prepare("SELECT value FROM settings WHERE key='localSync.groupId'").get()).toBeUndefined();
    const review = await prepareFolderRepair(source, shared, secret); expect(review.groupId).toBe(first.groupId);
    await apply(review);
    expect(readLedgerState(db).transactions).toEqual(before.transactions); expect(readLedgerState(db).personnel).toEqual(before.personnel);
    expect(() => bindExistingSyncFolder(peer, shared, secret)).toThrow(/does not match/);
    bindExistingSyncFolder(peer, shared, secret, { allowLegacyIdentityUpgrade: true });
    expect(peer.prepare("SELECT value FROM settings WHERE key='localSync.groupId'").pluck().get()).toBe(review.groupId);
    expect(peer.prepare('SELECT hex(crsql_site_id())').pluck().get()).toBe(peerSite);
    const remote = new SyncOrchestrator({ db: peer, syncFolder: shared, deviceId: peerId, passphrase: secret });
    expect(remote.importAll().conflictsQueued).toBe(0); expect(peer.prepare("SELECT amount FROM transactions WHERE id='missed'").pluck().get()).toBe('25.00');
    add(peer, 'after-legacy-upgrade'); remote.exportNow();
    const local = new SyncOrchestrator({ db, syncFolder: shared, deviceId: ownId, passphrase: secret });
    expect(local.importAll().conflictsQueued).toBe(0); expect(db.prepare("SELECT 1 FROM transactions WHERE id='after-legacy-upgrade'").get()).toBeDefined();
    expect(peer.prepare("SELECT value FROM sync_meta WHERE key='device.id'").pluck().get()).toBe(peerId);
  });
  test('legacy team without a group ID refuses unrelated history encrypted with the same passphrase', async () => {
    fs.rmSync(shared, { recursive: true }); fs.mkdirSync(shared);
    const foreign = openDatabase(path.join(root, 'foreign.fdra')).db; closed.push(foreign); initializeCrr(foreign);
    const foreignId = crypto.randomUUID(); put(shared, foreignId, 1, legacy(foreign, foreignId, 1));
    await expect(prepareFolderRepair(source, shared, secret)).rejects.toThrow(/does not establish/);
    expect(fs.existsSync(path.join(shared, '.fidra-sync'))).toBe(false);
  });
  test('legacy team without a group ID cannot adopt a changed reviewed export', async () => {
    const review = await prepareFolderRepair(source, shared, secret); await apply(review);
    fs.writeFileSync(path.join(shared, 'sync', bundleFileName(ownId, 1)), legacy(db, ownId, 1));
    expect(() => bindExistingSyncFolder(peer, shared, secret, { allowLegacyIdentityUpgrade: true })).toThrow(/export changed/);
    expect(peer.prepare("SELECT value FROM settings WHERE key='localSync.groupId'").get()).toBeUndefined();
  });
  test('legacy team without a group ID rejects an upgrade certificate forged with only the shared secret', async () => {
    const review = await prepareFolderRepair(source, shared, secret); await apply(review);
    const file = path.join(shared, fs.readdirSync(shared).find((name) => name.startsWith('.fidra-folder-repair-'))!);
    const envelope = JSON.parse(verifyAndDecrypt(fs.readFileSync(file), secret).toString('utf8'));
    envelope.signature = crypto.randomBytes(64).toString('base64');
    fs.writeFileSync(file, encryptAndSign(Buffer.from(JSON.stringify(envelope)), secret));
    expect(() => bindExistingSyncFolder(peer, shared, secret, { allowLegacyIdentityUpgrade: true })).toThrow(/not signed/);
    expect(peer.prepare("SELECT value FROM settings WHERE key='localSync.groupId'").get()).toBeUndefined();
  });
  test('legacy team without a group ID can prove its own original site and cannot rewind its counter', async () => {
    peer.prepare('DELETE FROM applied_bundles').run();
    put(shared, peerId, 1, legacy(peer, peerId, 1)); set(peer, 'sync.sequenceNumber', '1');
    const review = await prepareFolderRepair(source, shared, secret); await apply(review);
    bindExistingSyncFolder(peer, shared, secret, { allowLegacyIdentityUpgrade: true });
    expect(getFolderBinding(peer)?.groupId).toBe(review.groupId);
  });
  test('legacy team without a group ID refuses a copy behind its own certified exports', async () => {
    put(shared, peerId, 2, legacy(peer, peerId, 2)); set(peer, 'sync.sequenceNumber', '1');
    const review = await prepareFolderRepair(source, shared, secret); await apply(review);
    expect(() => bindExistingSyncFolder(peer, shared, secret, { allowLegacyIdentityUpgrade: true })).toThrow(/behind its own/);
    expect(peer.prepare("SELECT value FROM settings WHERE key='localSync.groupId'").get()).toBeUndefined();
  });
  test('legacy team without a group ID does not replace another saved team identity', async () => {
    const review = await prepareFolderRepair(source, shared, secret); await apply(review);
    const other = crypto.randomUUID(); setting(peer, 'localSync.groupId', other, 'org');
    expect(() => bindExistingSyncFolder(peer, shared, secret, { allowLegacyIdentityUpgrade: true })).toThrow(/does not match/);
    expect(peer.prepare("SELECT value FROM settings WHERE key='localSync.groupId'").pluck().get()).toBe(other);
  });
  test('legacy team without a group ID accepts original receipt metadata without payload hashes', async () => {
    peer.exec('ALTER TABLE applied_bundles DROP COLUMN payload_hash');
    const review = await prepareFolderRepair(source, shared, secret); await apply(review);
    bindExistingSyncFolder(peer, shared, secret, { allowLegacyIdentityUpgrade: true });
    expect(getFolderBinding(peer)?.groupId).toBe(review.groupId);
  });
  test('legacy team without a group ID retains native sign-in in the native acceptance fixture', () => {
    expect(db.prepare("SELECT value FROM settings WHERE key='localSync.groupId'").get()).toBeUndefined();
    expect(verifyPassword('admin-password', db.prepare("SELECT password_hash FROM personnel WHERE id='owner'").pluck().get() as string)).toBe(true);
    if (process.env.CI) {
      const output = path.join(process.cwd(), 'out', 'legacy-team-e2e'); fs.mkdirSync(output, { recursive: true });
      fs.writeFileSync(path.join(output, 'fixture.json'), JSON.stringify({ dbPath: source.dbPath, peerDbPath: path.join(root, 'partner.fdra'), old, shared, ownId, peerId }));
      preserveNativeFixture = true;
    }
  });
  test('replays already-exported legacy changes to a stale peer, preserving identities and future two-way sync', async () => {
    const before = readLedgerState(db); const oldBytes = fs.readFileSync(path.join(old, 'sync', bundleFileName(ownId, 2)));
    const review = await prepareFolderRepair(source, shared, secret);
    expect(review.upgradeIdentity).toBe(true); expect(review.filesToCopy).toBeGreaterThan(0);
    expect(getFolderBinding(db)).toBeNull(); expect(fs.existsSync(path.join(shared, '.fidra-sync'))).toBe(false);
    expect((await apply(review)).phase).toBe('complete');
    expect(readLedgerState(db)).toEqual(before);
    expect(readFolderManifest(shared, secret).groupId).toBe(group);
    expect(db.prepare("SELECT value FROM sync_meta WHERE key='device.id'").pluck().get()).toBe(ownId);
    expect(fs.readFileSync(path.join(shared, 'sync', bundleFileName(ownId, 2)))).toEqual(oldBytes);
    expect(fs.readFileSync(path.join(old, 'sync', bundleFileName(ownId, 2)))).toEqual(oldBytes);
    expect(db.prepare("SELECT value FROM sync_meta WHERE key='sync.sequenceNumber'").pluck().get()).toBe('3');
    bindExistingSyncFolder(peer, shared, secret);
    const remote = new SyncOrchestrator({ db: peer, syncFolder: shared, deviceId: peerId, passphrase: secret });
    const imported = remote.importAll(); expect(imported.bundlesSkipped).toBe(0); expect(imported.conflictsQueued).toBe(0);
    expect(peer.prepare("SELECT amount FROM transactions WHERE id='missed'").pluck().get()).toBe('25.00');
    expect(peer.prepare("SELECT value FROM sync_meta WHERE key='device.id'").pluck().get()).toBe(peerId);
    add(peer, 'partner-after-repair'); remote.exportNow();
    const local = new SyncOrchestrator({ db, syncFolder: shared, deviceId: ownId, passphrase: secret });
    expect(local.importAll().conflictsQueued).toBe(0);
    expect(db.prepare("SELECT 1 FROM transactions WHERE id='partner-after-repair'").get()).toBeDefined();
    local.importAll(); expect(db.prepare('SELECT count(*) FROM transactions').pluck().get()).toBe(3);
    expect(metaCount(db, 'recovery.published')).toBe(0);
  });
  test('does not overwrite a genuinely divergent financial edit during catch-up', async () => {
    peer.prepare("UPDATE transactions SET amount='99.00' WHERE id='existing'").run();
    const review = await prepareFolderRepair(source, shared, secret); await apply(review); bindExistingSyncFolder(peer, shared, secret);
    const sync = new SyncOrchestrator({ db: peer, syncFolder: shared, deviceId: peerId, passphrase: secret });
    expect(sync.importAll().conflictsQueued).toBeGreaterThan(0);
    expect(peer.prepare("SELECT amount FROM transactions WHERE id='existing'").pluck().get()).toBe('99.00');
  });
  test('keeps missing receipts as a separate warning while preserving their entries and reconnecting', async () => {
    db.prepare("INSERT INTO attachments(id,transaction_id,filename,stored_name,file_size) VALUES ('receipt','missed','Missing.pdf','missing.pdf',100)").run();
    const review = await prepareFolderRepair(source, shared, secret);
    expect(review.missingAttachments).toEqual(['Missing.pdf']); await apply(review);
    expect(db.prepare("SELECT 1 FROM attachments WHERE id='receipt'").get()).toBeDefined(); expect(assertFolderBinding(db, shared).groupId).toBe(group);
  });
  test('encrypts known old receipts under opaque names without copying plaintext to the destination', async () => {
    const content = Buffer.from('synthetic receipt'); const local = getAttachmentStoragePath(source.databaseId); fs.mkdirSync(local, { recursive: true }); fs.writeFileSync(path.join(local, 'receipt.pdf'), content);
    db.prepare("INSERT INTO attachments(id,transaction_id,filename,stored_name,file_size) VALUES ('receipt','missed','Receipt.pdf','receipt.pdf',?)").run(content.length);
    const review = await prepareFolderRepair(source, shared, secret); await apply(review);
    const files = fs.readdirSync(path.join(shared, 'attachments')); expect(files).toHaveLength(1); expect(files[0]).toMatch(/^[a-f0-9]{64}\.attachment$/);
    expect(fs.readFileSync(path.join(shared, 'attachments', files[0])).includes(content)).toBe(false);
    expect(fs.readFileSync(path.join(local, 'receipt.pdf'))).toEqual(content);
  });
  test('rejects a different team even with the same transport secret', async () => {
    setting(peer, 'localSync.groupId', crypto.randomUUID(), 'org'); put(shared, peerId, 1, legacy(peer, peerId, 1));
    await expect(prepareFolderRepair(source, shared, secret)).rejects.toThrow(/different team/);
    expect(fs.existsSync(path.join(shared, '.fidra-sync'))).toBe(false);
  });
  test('preserves both sides of a same-name ciphertext collision', async () => {
    const file = put(shared, ownId, 2, legacy(db, ownId, 2)); const before = fs.readFileSync(file);
    await expect(prepareFolderRepair(source, shared, secret)).rejects.toThrow(/different ciphertext|Different history/);
    expect(fs.readFileSync(file)).toEqual(before); expect(getFolderBinding(db)).toBeNull();
  });
  test('rejects stale account review before writing anything to the selected folder', async () => {
    const review = await prepareFolderRepair(source, shared, secret); add(db, 'late-local');
    await expect(apply(review)).rejects.toThrow(/account changed/);
    expect(fs.existsSync(path.join(shared, '.fidra-sync'))).toBe(false);
    expect(db.prepare("SELECT value FROM sync_meta WHERE key='sync.sequenceNumber'").pluck().get()).toBe('2');
  });
  test('refuses late mailbox arrivals and a replaced provider root', async () => {
    const review = await prepareFolderRepair(source, shared, secret);
    put(shared, peerId, 1, legacy(peer, peerId, 1)); await expect(apply(review)).rejects.toThrow(/New or missing/);
    fs.renameSync(shared, `${shared}-parked`); fs.mkdirSync(shared);
    await expect(apply(review)).rejects.toThrow(/moved or was replaced/); expect(fs.readdirSync(shared)).toEqual([]);
  });
  test('never recreates a missing selected cloud root', async () => {
    const review = await prepareFolderRepair(source, shared, secret); fs.rmSync(shared, { recursive: true });
    await expect(apply(review)).rejects.toThrow(); expect(fs.existsSync(shared)).toBe(false);
  });
  test('rejects modified receipt evidence before publication', async () => {
    const local = getAttachmentStoragePath(source.databaseId); fs.mkdirSync(local, { recursive: true }); fs.writeFileSync(path.join(local, 'receipt.pdf'), 'original');
    db.prepare("INSERT INTO attachments(id,transaction_id,filename,stored_name) VALUES ('receipt','missed','Receipt.pdf','receipt.pdf')").run();
    const review = await prepareFolderRepair(source, shared, secret); fs.writeFileSync(path.join(local, 'receipt.pdf'), 'changed');
    await expect(apply(review)).rejects.toThrow(/receipt changed/); expect(fs.existsSync(path.join(shared, '.fidra-sync'))).toBe(false);
  });
  test('resumes interrupted immutable copies after restart, using the same ciphertext and one reserved sequence', async () => {
    const review = await prepareFolderRepair(source, shared, secret);
    const link = fs.linkSync; let fail = true;
    const interrupted = vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      if (fail && String(to).startsWith(path.join(shared, 'sync'))) { fail = false; throw new Error('synthetic provider interruption'); }
      return link(from, to);
    });
    await expect(apply(review)).rejects.toThrow(/provider interruption/); interrupted.mockRestore();
    expect(() => assertFolderBinding(db, old)).toThrow(/repair is pending/);
    reopen(); expect(latestFolderRepair(source, secret)?.phase).toBe('copying');
    await apply(review); expect((await apply(review)).phase).toBe('complete');
    expect(db.prepare("SELECT value FROM sync_meta WHERE key='sync.sequenceNumber'").pluck().get()).toBe('3');
    expect(metaCount(db, 'folder.repair.pending')).toBe(0);
  });
  test('accepts only the exact signed legacy bytes and preserves the snapshot bootstrap guard', async () => {
    // Old snapshots remain immutable evidence; only a new verified v2 snapshot may bootstrap.
    fs.mkdirSync(path.join(old, 'snapshots')); const oldSnapshot = legacy(db, ownId, 2);
    fs.writeFileSync(path.join(old, 'snapshots', `snap_${ownId}_0000000002.snapshot`), oldSnapshot);
    const review = await prepareFolderRepair(source, shared, secret); await apply(review);
    const binding = getFolderBinding(db)!; const relative = `sync/${bundleFileName(ownId, 2)}`;
    expect(isReviewedLegacyObject(shared, secret, binding, relative, fs.readFileSync(path.join(old, relative)))).toBe(true);
    expect(isReviewedLegacyObject(shared, secret, binding, relative, legacy(db, ownId, 2))).toBe(false);
    createSnapshot(db, shared, ownId, db.prepare('SELECT crsql_site_id()').pluck().get() as Buffer, 3, secret);
    const joined = joinLocalSync({ syncFolder: shared, passphrase: secret, newDbPath: path.join(root, 'fresh-join.fdra') });
    expect(joined.success).toBe(true);
  });
  test('rechecks native access before copying', async () => {
    source.verifyAccess = vi.fn(); const review = await prepareFolderRepair(source, shared, secret);
    source.verifyAccess = () => { throw new Error('administrator signed out'); };
    await expect(apply(review)).rejects.toThrow(/signed out/); expect(fs.existsSync(path.join(shared, '.fidra-sync'))).toBe(false);
  });
  test('repairs the completion journal after a crash following the binding commit', async () => {
    const review = await prepareFolderRepair(source, shared, secret);
    const rename = fs.renameSync; let fail = true;
    const crash = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (fail && String(to).endsWith('repair.journal') && metaCount(db, `folder.repair.applied.${review.id}`)) {
        fail = false; throw new Error('synthetic final journal interruption');
      }
      return rename(from, to);
    });
    await expect(apply(review)).rejects.toThrow(/final journal interruption/); crash.mockRestore(); reopen();
    expect((await apply(review)).phase).toBe('complete');
    expect(assertFolderBinding(db, shared).groupId).toBe(group);
    expect(db.prepare("SELECT value FROM sync_meta WHERE key='sync.sequenceNumber'").pluck().get()).toBe('3');
  });
  test('retains local edits arriving during copying and refreshes the pending repair in the same folder', async () => {
    const review = await prepareFolderRepair(source, shared, secret);
    const link = fs.linkSync; let edit = true;
    const duringCopy = vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      const result = link(from, to);
      if (edit && String(to).startsWith(path.join(shared, 'sync'))) { edit = false; add(db, 'edited-during-copy'); }
      return result;
    });
    await expect(apply(review)).rejects.toThrow(/New local edits/); duringCopy.mockRestore();
    expect(db.prepare("SELECT 1 FROM transactions WHERE id='edited-during-copy'").get()).toBeDefined();
    const refreshed = await prepareFolderRepair(source, shared, secret); await apply(refreshed);
    expect(metaCount(db, 'folder.repair.pending')).toBe(0);
    expect(db.prepare("SELECT value FROM sync_meta WHERE key='sync.sequenceNumber'").pluck().get()).toBe('4');
    await expect(apply(review)).rejects.toThrow(/newer folder review/);
  });
  test('does not trust a repaired-history record forged with only the shared transport secret', async () => {
    const review = await prepareFolderRepair(source, shared, secret); await apply(review);
    const file = fs.readdirSync(shared).find((name) => name.startsWith('.fidra-folder-repair-'));
    expect(file).toBeDefined();
    const marker = path.join(shared, String(file));
    const envelope = JSON.parse(verifyAndDecrypt(fs.readFileSync(marker), secret).toString('utf8'));
    envelope.decision.objects[0].hash = 'a'.repeat(64);
    fs.writeFileSync(marker, encryptAndSign(Buffer.from(JSON.stringify(envelope)), secret));
    expect(() => isReviewedLegacyObject(shared, secret, getFolderBinding(db)!, `sync/${bundleFileName(ownId, 2)}`,
      fs.readFileSync(path.join(old, 'sync', bundleFileName(ownId, 2))))).toThrow(/pinned authority/);
  });
  test('requires a fresh explicit review of the selected folder', async () => {
    const first = await prepareFolderRepair(source, shared, secret);
    const second = await prepareFolderRepair(source, shared, secret);
    await expect(apply(first)).rejects.toThrow(/newer folder review/);
    await expect(applyFolderRepair(source, { id: second.id, reviewDigest: '0'.repeat(64), confirmSharedFolder: true }, secret)).rejects.toThrow(/Review and confirm/);
    await expect(applyFolderRepair(source, { id: second.id, reviewDigest: second.reviewDigest, confirmSharedFolder: false }, secret)).rejects.toThrow(/Review and confirm/);
    expect(fs.existsSync(path.join(shared, '.fidra-sync'))).toBe(false);
  });
});
function metaCount(database: Database.Database, key: string): number { return database.prepare('SELECT count(*) FROM sync_meta WHERE key=?').pluck().get(key) as number; }
