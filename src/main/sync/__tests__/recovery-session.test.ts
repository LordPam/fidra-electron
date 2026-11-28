import {
  setImmediate as yieldToRunner,
  setTimeout as yieldReporter,
} from 'node:timers/promises';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { loadCrSqlite } from '../../database/crsqlite-lifecycle';
import {
  openDatabase,
  getAttachmentStoragePath,
} from '../../database/connection';
import { initializeCrr } from '../crr-schema';
import { copyChanges, type RecoverySource } from '../recovery-database';
import { currentChanges, sourceFingerprint } from '../recovery-state';
import {
  prepareRecovery,
  recoveryDirectory,
  recoveryPreview,
  resolveRecoveryChoice,
  chooseRecoveryAttachment,
} from '../recovery-session';
import { ConflictQueue } from '../conflict-queue';
import { packBundle, serializeChangesetRow } from '../bundle-format';
import { publishRecovery } from '../recovery-publication';
import { joinLocalSync } from '../migration';
import {
  getFolderBinding,
  initializeOrBindSyncFolder,
  bindExistingSyncFolder,
  readFolderManifest,
  assertFolderBinding,
} from '../folder-binding';
import {
  preparePredecessorJoin,
  attachPredecessorJoin,
  finishPredecessorJoin,
} from '../recovery-rejoin';
import { applyRecoveryContribution } from '../recovery-contribution';
import {
  predecessorForJoin,
  recoveredCutoverStatus,
  completeRecoveredCutover,
} from '../recovery-cutover';
import { requestCutoverCheck } from '../cutover-checks';
import { cutoverMarkerName, readCutover } from '../cutover-protocol';
import { StateReports } from '../state-reports';
import { verifyAndDecrypt } from '../bundle-crypto';

const secret = 'recovery-session-test-secret';
let root: string;
let db: Database.Database;
let source: RecoverySource;
const opened: Database.Database[] = [];
beforeEach(() => {
  root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'fidra-recovery-session-')),
  );
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  const dbPath = path.join(root, 'source.fdra');
  const base = openDatabase(dbPath);
  db = base.db;
  opened.push(db);
  initializeCrr(db);
  db.prepare("INSERT INTO sync_meta(key,value) VALUES ('device.id',?)").run(
    crypto.randomUUID(),
  );
  db.prepare(
    "INSERT INTO personnel (id,name,email,role,password_hash) VALUES ('owner','Owner','owner@example.test','admin','hash')",
  ).run();
  db.prepare(
    "INSERT INTO sheets (id,name) VALUES ('general','General'),('second','Second')",
  ).run();
  db.prepare(
    "INSERT INTO transactions(id,date,amount,sheet,type,status) VALUES ('tx','2026-11-28','10.00','General','income','approved')",
  ).run();
  db.exec(
    "UPDATE transactions SET created_at='2026-11-28T00:00:00.000Z'; UPDATE sheets SET created_at='2026-11-28T00:00:00.000Z'",
  );
  source = {
    sqlite: db,
    databaseId: base.databaseId,
    dbPath,
    actorId: 'owner',
    actorName: 'Owner',
  };
});
afterEach(async () => {
  for (const handle of opened.splice(0)) if (handle.open) handle.close();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
  await yieldToRunner();
  // Windows IPC and Vitest's batched reporter need a timer turn between
  // synchronous real-crypto cases, not just a queued immediate.
  await yieldReporter(25);
});
function peer(): { db: Database.Database; file: string } {
  const file = path.join(root, `${crypto.randomUUID()}.fdra`);
  const handle = openDatabase(file).db;
  opened.push(handle);
  initializeCrr(handle);
  copyChanges(handle, currentChanges(db));
  handle
    .prepare("INSERT INTO sync_meta(key,value) VALUES ('device.id',?)")
    .run(crypto.randomUUID());
  return { db: handle, file };
}

describe('persistent reviewed recovery', { timeout: 30_000 }, () => {
  it('keeps both ledgers untouched and resolves a divergent amount only in the private stage', async () => {
    const other = peer();
    other.db
      .prepare("UPDATE transactions SET amount='99.00' WHERE id='tx'")
      .run();
    const before = sourceFingerprint(db);
    const otherBefore = sourceFingerprint(other.db);
    let preview = await prepareRecovery(
      source,
      { mailboxes: [], peerLedgers: [other.file] },
      secret,
    );
    expect(preview.issues).toEqual([]);
    const conflict = preview.conflicts.find((item) => item.field === 'amount');
    expect(conflict).toBeDefined();
    expect(
      preview.accounts.find((item) => item.sheet === 'General')?.afterPence,
    ).toBe(1000);
    preview = resolveRecoveryChoice(
      source,
      preview.id,
      conflict!.id,
      'accept-remote',
      preview.reviewDigest,
      secret,
    );
    expect(preview.conflicts).toHaveLength(0);
    expect(
      preview.accounts.find((item) => item.sheet === 'General')?.afterPence,
    ).toBe(9900);
    expect(sourceFingerprint(db)).toBe(before);
    expect(sourceFingerprint(other.db)).toBe(otherBefore);
    expect(recoveryPreview(source, preview.id, secret).reviewDigest).toBe(
      preview.reviewDigest,
    );
  });
  it('rejects a stale review click and any choice after an operational edit', async () => {
    const other = peer();
    other.db
      .prepare("UPDATE transactions SET amount='99.00' WHERE id='tx'")
      .run();
    const preview = await prepareRecovery(
      source,
      { mailboxes: [], peerLedgers: [other.file] },
      secret,
    );
    const id = preview.conflicts.find((item) => item.field === 'amount')!.id;
    expect(() =>
      resolveRecoveryChoice(
        source,
        preview.id,
        id,
        'accept-remote',
        'stale',
        secret,
      ),
    ).toThrow('changed');
    db.prepare("UPDATE transactions SET amount='11.00' WHERE id='tx'").run();
    expect(() =>
      resolveRecoveryChoice(
        source,
        preview.id,
        id,
        'accept-remote',
        preview.reviewDigest,
        secret,
      ),
    ).toThrow('changed');
    expect(
      recoveryPreview(source, preview.id, secret).issues.join(' '),
    ).toContain('operational ledger changed');
  });
  it('preserves the source held conflict queue instead of treating its bundle as accepted data', async () => {
    const row = currentChanges(db).find(
      (item) => item.table === 'transactions' && item.cid === 'amount',
    )!;
    const remote = { ...row, val: '42.00', site_id: crypto.randomBytes(16) };
    new ConflictQueue(db).insert({
      entity_type: 'transactions',
      entity_id: 'tx',
      field_name: 'amount',
      local_value: '10.00',
      remote_value: '42.00',
      local_site_id: row.site_id.toString('hex'),
      remote_site_id: remote.site_id.toString('hex'),
      local_version: row.col_version,
      remote_version: remote.col_version,
      bundle_id: crypto.randomUUID(),
      changeset_json: JSON.stringify(serializeChangesetRow(remote)),
      local_changeset_json: JSON.stringify([serializeChangesetRow(row)]),
    });
    const preview = await prepareRecovery(
      source,
      { mailboxes: [], peerLedgers: [] },
      secret,
    );
    expect(preview.conflicts).toHaveLength(1);
    expect(preview.conflicts[0].remote).toBe('42.00');
    const chosen = resolveRecoveryChoice(
      source,
      preview.id,
      preview.conflicts[0].id,
      'accept-remote',
      preview.reviewDigest,
      secret,
    );
    expect(chosen.accounts[0].afterPence).toBe(4200);
    expect(new ConflictQueue(db).count()).toBe(1);
  });
  it('changes both sides of a transfer atomically and records one joint review', async () => {
    db.prepare(
      "UPDATE transactions SET linked_id='partner' WHERE id='tx'",
    ).run();
    db.prepare(
      "INSERT INTO transactions(id,date,amount,sheet,type,status,linked_id) VALUES ('partner','2026-11-28','10.00','Second','expense','approved','tx')",
    ).run();
    db.prepare(
      "UPDATE transactions SET created_at='2026-11-28T00:00:00.000Z' WHERE id='partner'",
    ).run();
    const other = peer();
    other.db
      .prepare(
        "UPDATE transactions SET amount='25.00' WHERE id IN ('tx','partner')",
      )
      .run();
    let preview = await prepareRecovery(
      source,
      { mailboxes: [], peerLedgers: [other.file] },
      secret,
    );
    expect(preview.conflicts).toHaveLength(2);
    expect(preview.conflicts.every((item) => item.jointTransfer)).toBe(true);
    expect(preview.conflicts[0].transfer?.remoteError).toBeUndefined();
    preview = resolveRecoveryChoice(
      source,
      preview.id,
      preview.conflicts[0].id,
      'accept-remote',
      preview.reviewDigest,
      secret,
    );
    expect(preview.conflicts).toEqual([]);
    expect(preview.issues).toEqual([]);
    expect(preview.accounts.map((item) => item.afterPence)).toEqual([
      2500, -2500,
    ]);
  });
  it('seals differing attachment alternatives and requires an explicit content choice', async () => {
    db.prepare(
      "INSERT INTO attachments(id,transaction_id,filename,stored_name,mime_type,file_size) VALUES ('att','tx','Receipt.pdf','receipt.pdf','application/pdf',3)",
    ).run();
    const local = getAttachmentStoragePath(source.databaseId);
    fs.mkdirSync(local, { recursive: true });
    fs.writeFileSync(path.join(local, 'receipt.pdf'), 'one');
    const mailbox = path.join(root, 'mailbox');
    fs.mkdirSync(path.join(mailbox, 'attachments'), { recursive: true });
    fs.writeFileSync(path.join(mailbox, 'attachments', 'receipt.pdf'), 'two');
    let preview = await prepareRecovery(
      source,
      { mailboxes: [mailbox], peerLedgers: [] },
      secret,
    );
    expect(preview.attachments[0].alternatives).toHaveLength(2);
    expect(preview.attachments[0].selectedHash).toBeNull();
    const hash = preview.attachments[0].alternatives[1].hash;
    preview = chooseRecoveryAttachment(
      source,
      preview.id,
      'att',
      hash,
      preview.reviewDigest,
      secret,
    );
    expect(preview.attachments[0].selectedHash).toBe(hash);
    const evidence = path.join(
      recoveryDirectory(source, preview.id),
      'attachment-evidence',
      `${hash}.sealed`,
    );
    expect(fs.readFileSync(evidence).includes(Buffer.from('two'))).toBe(false);
    expect(verifyAndDecrypt(fs.readFileSync(evidence), secret).toString()).toBe(
      'two',
    );
    expect(fs.readdirSync(path.join(mailbox, 'attachments'))).toEqual([
      'receipt.pdf',
    ]);
  });
  it('publishes an independently joinable new mailbox and preserves the original ledger history', async () => {
    const preview = await prepareRecovery(
      source,
      { mailboxes: [], peerLedgers: [] },
      secret,
    );
    const destination = path.join(root, 'destination');
    fs.mkdirSync(destination);
    const input = {
      id: preview.id,
      destinationFolder: destination,
      retiredDevices: [],
      confirmPausedClients: true,
      confirmReviewedChanges: true,
      reviewDigest: preview.reviewDigest,
    };
    const completed = await publishRecovery(source, input, secret);
    expect(completed.phase).toBe('published');
    expect(completed.issues).toEqual([]);
    expect(completed.publishedDbPath).not.toBe(source.dbPath);
    expect(
      db.prepare("SELECT amount FROM transactions WHERE id='tx'").pluck().get(),
    ).toBe('10.00');
    expect(() => assertFolderBinding(db, destination)).toThrow(
      'replaced by reviewed recovery',
    );
    const joined = joinLocalSync({
      syncFolder: destination,
      passphrase: secret,
      newDbPath: path.join(root, 'joined.fdra'),
    });
    expect(joined.success).toBe(true);
    if (joined.success) {
      const handle = openDatabase(joined.newDbPath!).db;
      opened.push(handle);
      expect(
        handle
          .prepare("SELECT amount FROM transactions WHERE id='tx'")
          .pluck()
          .get(),
      ).toBe('10.00');
      expect(readFolderManifest(destination, secret).version).toBe(2);
    }
    expect((await publishRecovery(source, input, secret)).publishedDbPath).toBe(
      completed.publishedDbPath,
    );
  });
  it('blocks publication for unresolved conflicts, missing device baselines and changed mailbox histories', async () => {
    db.prepare(
      "UPDATE personnel SET device_id='absent-device' WHERE id='owner'",
    ).run();
    const old = path.join(root, 'old');
    fs.mkdirSync(old);
    const preview = await prepareRecovery(
      source,
      { mailboxes: [old], peerLedgers: [] },
      secret,
    );
    const destination = path.join(root, 'destination');
    fs.mkdirSync(destination);
    const input = {
      id: preview.id,
      destinationFolder: destination,
      retiredDevices: [],
      confirmPausedClients: true,
      confirmReviewedChanges: true,
      reviewDigest: preview.reviewDigest,
    };
    await expect(publishRecovery(source, input, secret)).rejects.toThrow(
      'retire each known old device',
    );
    expect(fs.readdirSync(destination)).toEqual([]);
    fs.mkdirSync(path.join(old, 'sync'));
    fs.writeFileSync(path.join(old, 'sync', 'late.bundle'), 'late');
    await expect(
      publishRecovery(
        source,
        { ...input, retiredDevices: ['absent-device'] },
        secret,
      ),
    ).rejects.toThrow('refreshed recovery review');
    expect(fs.readdirSync(destination)).toEqual([]);
  });

  it('requires review even for different values carrying a copied SQLite site identity', async () => {
    const other = peer();
    const local = currentChanges(db).find(
      (row) => row.table === 'transactions' && row.cid === 'amount',
    )!;
    copyChanges(other.db, [
      {
        ...local,
        val: '88.00',
        col_version: local.col_version + 2,
        db_version: local.db_version + 2,
      },
    ]);
    const preview = await prepareRecovery(
      source,
      { mailboxes: [], peerLedgers: [other.file] },
      secret,
    );
    expect(
      preview.conflicts.find((item) => item.field === 'amount')?.remote,
    ).toBe('88.00');
    expect(preview.accounts[0].afterPence).toBe(1000);
  });
  it('retries an interrupted publication with pinned bytes and publishes the manifest last', async () => {
    const preview = await prepareRecovery(
      source,
      { mailboxes: [], peerLedgers: [] },
      secret,
    );
    const destination = path.join(root, 'destination');
    fs.mkdirSync(destination);
    const input = {
      id: preview.id,
      destinationFolder: destination,
      retiredDevices: [],
      confirmPausedClients: true,
      confirmReviewedChanges: true,
      reviewDigest: preview.reviewDigest,
    };
    const originalCopy = fs.copyFileSync;
    const copy = vi
      .spyOn(fs, 'copyFileSync')
      .mockImplementation((from, to, flags) => {
        if (String(to).startsWith(path.join(destination, 'snapshots')))
          throw new Error('synthetic disk interruption');
        return originalCopy(from, to, flags);
      });
    await expect(publishRecovery(source, input, secret)).rejects.toThrow(
      'synthetic disk interruption',
    );
    expect(fs.existsSync(path.join(destination, '.fidra-sync'))).toBe(false);
    expect(recoveryPreview(source, preview.id, secret).phase).toBe(
      'publishing',
    );
    copy.mockRestore();
    const completed = await publishRecovery(source, input, secret);
    expect(completed.phase).toBe('published');
    expect(fs.existsSync(path.join(destination, '.fidra-sync'))).toBe(true);
  });
  it('rolls back both transfer rows and their reviews if audit persistence fails', async () => {
    db.prepare(
      "UPDATE transactions SET linked_id='partner' WHERE id='tx'",
    ).run();
    db.prepare(
      "INSERT INTO transactions(id,date,amount,sheet,type,status,linked_id,created_at) VALUES ('partner','2026-11-28','10.00','Second','expense','approved','tx','2026-11-28T00:00:00.000Z')",
    ).run();
    const other = peer();
    other.db
      .prepare(
        "UPDATE transactions SET amount='25.00' WHERE id IN ('tx','partner')",
      )
      .run();
    const preview = await prepareRecovery(
      source,
      { mailboxes: [], peerLedgers: [other.file] },
      secret,
    );
    const stage = openDatabase(
      path.join(recoveryDirectory(source, preview.id), 'stage.fdra'),
    ).db;
    stage.exec(
      "CREATE TRIGGER reject_review BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'synthetic audit failure'); END",
    );
    stage.close();
    expect(() =>
      resolveRecoveryChoice(
        source,
        preview.id,
        preview.conflicts[0].id,
        'accept-remote',
        preview.reviewDigest,
        secret,
      ),
    ).toThrow('synthetic audit failure');
    const after = recoveryPreview(source, preview.id, secret);
    expect(after.conflicts).toHaveLength(2);
    expect(after.accounts.map((item) => item.afterPence)).toEqual([
      1000, -1000,
    ]);
  });

  it('keeps old transport durably paused when final retirement fails after publication, then repairs on retry', async () => {
    const preview = await prepareRecovery(
      source,
      { mailboxes: [], peerLedgers: [] },
      secret,
    );
    const destination = path.join(root, 'destination');
    fs.mkdirSync(destination);
    const input = {
      id: preview.id,
      destinationFolder: destination,
      retiredDevices: [],
      confirmPausedClients: true,
      confirmReviewedChanges: true,
      reviewDigest: preview.reviewDigest,
    };
    db.exec(
      "CREATE TRIGGER reject_final_marker BEFORE INSERT ON sync_meta WHEN NEW.key='recovery.published' BEGIN SELECT RAISE(ABORT, 'synthetic retirement failure'); END",
    );
    await expect(publishRecovery(source, input, secret)).rejects.toThrow(
      'synthetic retirement failure',
    );
    expect(fs.existsSync(path.join(destination, '.fidra-sync'))).toBe(true);
    expect(() => assertFolderBinding(db, destination)).toThrow(
      'Old transport is paused',
    );
    expect(recoveryPreview(source, preview.id, secret).phase).toBe('published');
    db.exec('DROP TRIGGER reject_final_marker');
    expect((await publishRecovery(source, input, secret)).phase).toBe(
      'published',
    );
    expect(
      db
        .prepare("SELECT value FROM sync_meta WHERE key='recovery.pending'")
        .get(),
    ).toBeUndefined();
    expect(() => assertFolderBinding(db, destination)).toThrow(
      'replaced by reviewed recovery',
    );
  });

  it('holds the original SQLite write lock while publishing the final mailbox marker', async () => {
    const preview = await prepareRecovery(
      source,
      { mailboxes: [], peerLedgers: [] },
      secret,
    );
    const destination = path.join(root, 'destination');
    fs.mkdirSync(destination);
    const writer = new Database(source.dbPath);
    loadCrSqlite(writer);
    writer.pragma('busy_timeout=0');
    opened.push(writer);
    let attempted = false;
    const originalLink = fs.linkSync;
    const link = vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      if (String(to) === path.join(destination, '.fidra-sync')) {
        attempted = true;
        expect(() =>
          writer
            .prepare("UPDATE transactions SET amount='999.00' WHERE id='tx'")
            .run(),
        ).toThrow('locked');
      }
      return originalLink(from, to);
    });
    try {
      const result = await publishRecovery(
        source,
        {
          id: preview.id,
          destinationFolder: destination,
          retiredDevices: [],
          confirmPausedClients: true,
          confirmReviewedChanges: true,
          reviewDigest: preview.reviewDigest,
        },
        secret,
      );
      expect(result.phase).toBe('published');
      expect(attempted).toBe(true);
      expect(
        db
          .prepare("SELECT amount FROM transactions WHERE id='tx'")
          .pluck()
          .get(),
      ).toBe('10.00');
    } finally {
      link.mockRestore();
    }
  });

  it('requires a baseline or retirement for authenticated devices hidden behind provider conflict-copy names', async () => {
    const old = path.join(root, 'old');
    fs.mkdirSync(path.join(old, 'sync'), { recursive: true });
    fs.writeFileSync(
      path.join(old, 'sync', 'provider conflicted copy.bundle'),
      packBundle({
        deviceId: 'hidden-peer',
        siteId: crypto.randomBytes(16),
        sequenceNumber: 1,
        schemaVersion: 1,
        changesets: [],
        passphrase: secret,
      }),
    );
    const preview = await prepareRecovery(
      source,
      { mailboxes: [old], peerLedgers: [] },
      secret,
    );
    expect(
      preview.peers.find((peer) => peer.deviceId === 'hidden-peer'),
    ).toMatchObject({ hasLedger: false, retired: false });
    const destination = path.join(root, 'destination');
    fs.mkdirSync(destination);
    await expect(
      publishRecovery(
        source,
        {
          id: preview.id,
          destinationFolder: destination,
          retiredDevices: [],
          confirmPausedClients: true,
          confirmReviewedChanges: true,
          reviewDigest: preview.reviewDigest,
        },
        secret,
      ),
    ).rejects.toThrow('retire each known old device');
    expect(fs.readdirSync(destination)).toEqual([]);
  });
  it('reviews a late predecessor contribution into the current team without swapping its identity', async () => {
    const initial = await prepareRecovery(
      source,
      { mailboxes: [], peerLedgers: [] },
      secret,
    );
    const destination = path.join(root, 'recovered');
    fs.mkdirSync(destination);
    const published = await publishRecovery(
      source,
      {
        id: initial.id,
        destinationFolder: destination,
        retiredDevices: [],
        confirmPausedClients: true,
        confirmReviewedChanges: true,
        reviewDigest: initial.reviewDigest,
      },
      secret,
    );
    const next = openDatabase(published.publishedDbPath!);
    opened.push(next.db);
    const current = {
      ...source,
      sqlite: next.db,
      databaseId: next.databaseId,
      dbPath: published.publishedDbPath!,
    };
    const group = getFolderBinding(next.db)!.groupId;
    const site = next.db.prepare('SELECT hex(crsql_site_id())').pluck().get();
    const oldId = db
      .prepare("SELECT value FROM sync_meta WHERE key='device.id'")
      .pluck()
      .get();
    expect(predecessorForJoin(db, destination, secret)?.deviceId).toBe(oldId);
    db.prepare(
      "UPDATE transactions SET amount='42.00',reference='late-bank-reference' WHERE id='tx'",
    ).run();
    const originalFingerprint = sourceFingerprint(db);
    expect(() => predecessorForJoin(db, destination, secret)).toThrow(
      'after its recovery backup',
    );
    let review = await prepareRecovery(
      current,
      { purpose: 'contribution', mailboxes: [], peerLedgers: [source.dbPath] },
      secret,
    );
    for (let count = 0; review.conflicts.length && count < 20; count++)
      review = resolveRecoveryChoice(
        current,
        review.id,
        review.conflicts[0].id,
        'accept-remote',
        review.reviewDigest,
        secret,
      );
    expect(review.issues).toEqual([]);
    expect(review.accounts[0].afterPence).toBe(4200);
    const applied = await applyRecoveryContribution(
      current,
      {
        id: review.id,
        reviewDigest: review.reviewDigest,
        confirmReviewedChanges: true,
        allowPredecessorRejoin: true,
      },
      secret,
    );
    expect(applied.phase).toBe('applied');
    expect(
      next.db
        .prepare("SELECT amount FROM transactions WHERE id='tx'")
        .pluck()
        .get(),
    ).toBe('42.00');
    expect(
      next.db
        .prepare("SELECT reference FROM transactions WHERE id='tx'")
        .pluck()
        .get(),
    ).toBe('late-bank-reference');
    expect(getFolderBinding(next.db)!.groupId).toBe(group);
    expect(next.db.prepare('SELECT hex(crsql_site_id())').pluck().get()).toBe(
      site,
    );
    expect(sourceFingerprint(db)).toBe(originalFingerprint);
    expect(predecessorForJoin(db, destination, secret)?.deviceId).toBe(oldId);
    requestCutoverCheck(
      next.db,
      destination,
      secret,
      getFolderBinding(next.db)!,
      initial.id,
    );
    const freshReports = new StateReports(
      next.db,
      next.db
        .prepare("SELECT value FROM sync_meta WHERE key='device.id'")
        .pluck()
        .get() as string,
    );
    freshReports.publish(
      destination,
      secret,
      getFolderBinding(next.db)!,
      '0.1.31',
    );
    expect(recoveredCutoverStatus(current, secret)!.canComplete).toBe(true);

    expect(
      (
        await applyRecoveryContribution(
          current,
          {
            id: review.id,
            reviewDigest: review.reviewDigest,
            confirmReviewedChanges: true,
            allowPredecessorRejoin: true,
          },
          secret,
        )
      ).phase,
    ).toBe('applied');
    expect(
      next.db
        .prepare(
          "SELECT COUNT(*) FROM audit_log WHERE entity_type='recovery' AND summary='Applied reviewed late-account contribution'",
        )
        .pluck()
        .get(),
    ).toBe(1);
  });
  it('blocks fresh cutover acceptance when retained originals acquire unreviewed edits', async () => {
    const initial = await prepareRecovery(
      source,
      { mailboxes: [], peerLedgers: [] },
      secret,
    );
    const destination = path.join(root, 'recovered');
    fs.mkdirSync(destination);
    const published = await publishRecovery(
      source,
      {
        id: initial.id,
        destinationFolder: destination,
        retiredDevices: [],
        confirmPausedClients: true,
        confirmReviewedChanges: true,
        reviewDigest: initial.reviewDigest,
      },
      secret,
    );
    const next = openDatabase(published.publishedDbPath!);
    opened.push(next.db);
    const current = {
      ...source,
      sqlite: next.db,
      databaseId: next.databaseId,
      dbPath: published.publishedDbPath!,
    };
    const binding = getFolderBinding(next.db)!;
    const device = next.db
      .prepare("SELECT value FROM sync_meta WHERE key='device.id'")
      .pluck()
      .get() as string;
    const reports = new StateReports(next.db, device);
    reports.publish(destination, secret, binding, '0.1.31');
    expect(recoveredCutoverStatus(current, secret)!.canComplete).toBe(false);
    requestCutoverCheck(next.db, destination, secret, binding, initial.id);
    reports.publish(destination, secret, binding, '0.1.31');
    expect(recoveredCutoverStatus(current, secret)!.canComplete).toBe(true);
    db.prepare(
      "UPDATE transactions SET notes='not yet captured' WHERE id='tx'",
    ).run();
    requestCutoverCheck(next.db, destination, secret, binding, initial.id);
    reports.publish(destination, secret, binding, '0.1.31');
    const blocked = recoveredCutoverStatus(current, secret)!;
    expect(blocked.canComplete).toBe(false);
    expect(blocked.peers[0].status).toBe('review-required');
    expect(() => completeRecoveredCutover(current, secret, [], true)).toThrow(
      'predecessor',
    );
  });
  it('writes an old-location signed pause before committing a fresh recovered group', async () => {
    const old = path.join(root, 'old-modern');
    fs.mkdirSync(old);
    initializeOrBindSyncFolder(db, old, secret);
    db.prepare(
      "INSERT INTO settings(key,value,scope) VALUES ('localSync.syncFolder',?,'device')",
    ).run(old);
    const original = getFolderBinding(db)!;
    const other = peer();
    bindExistingSyncFolder(other.db, old, secret);
    const initial = await prepareRecovery(
      source,
      { mailboxes: [], peerLedgers: [other.file] },
      secret,
    );
    let review = initial;
    for (let count = 0; review.conflicts.length && count < 20; count++)
      review = resolveRecoveryChoice(
        source,
        review.id,
        review.conflicts[0].id,
        'keep-local',
        review.reviewDigest,
        secret,
      );
    const destination = path.join(root, 'recovered');
    fs.mkdirSync(destination);
    await publishRecovery(
      source,
      {
        id: review.id,
        destinationFolder: destination,
        retiredDevices: [],
        confirmPausedClients: true,
        confirmReviewedChanges: true,
        reviewDigest: review.reviewDigest,
      },
      secret,
    );
    const notice = fs.readFileSync(
      path.join(old, cutoverMarkerName(original.locationId)),
    );
    expect(
      readCutover(notice, secret, {
        ...original,
        authorityPublicKey: original.authorityPublicKey!,
        generation: original.generation!,
      }).kind,
    ).toBe('recovery');
    expect(() => assertFolderBinding(other.db, old)).toThrow(
      'cutover is pending',
    );
  });

  it('pins native rejoining to the reviewed original and leaves the original durably paused', async () => {
    const initial = await prepareRecovery(
      source,
      { mailboxes: [], peerLedgers: [] },
      secret,
    );
    const destination = path.join(root, 'recovered');
    fs.mkdirSync(destination);
    await publishRecovery(
      source,
      {
        id: initial.id,
        destinationFolder: destination,
        retiredDevices: [],
        confirmPausedClients: true,
        confirmReviewedChanges: true,
        reviewDigest: initial.reviewDigest,
      },
      secret,
    );
    const joinedPath = path.join(root, 'rejoined.fdra');
    const plan = preparePredecessorJoin(
      db,
      source.dbPath,
      destination,
      joinedPath,
      secret,
    )!;
    expect(plan.deviceId).toBeTruthy();
    expect(() => assertFolderBinding(db, destination)).toThrow();
    const joined = joinLocalSync({
      syncFolder: destination,
      passphrase: secret,
      newDbPath: joinedPath,
      afterImport: (next) => attachPredecessorJoin(db, next, plan),
    });
    expect(joined.success, joined.error).toBe(true);
    finishPredecessorJoin(db, plan, true);
    const next = openDatabase(joinedPath);
    opened.push(next.db);
    expect(
      next.db
        .prepare(
          "SELECT value FROM sync_meta WHERE key='cutover.predecessorPath'",
        )
        .pluck()
        .get(),
    ).toBe(source.dbPath);
    expect(
      JSON.parse(
        db
          .prepare("SELECT value FROM sync_meta WHERE key='recovery.rejoined'")
          .pluck()
          .get() as string,
      ).newDbPath,
    ).toBe(joinedPath);
    expect(
      db.prepare("SELECT amount FROM transactions WHERE id='tx'").pluck().get(),
    ).toBe('10.00');
  });
  it('rolls a contribution back atomically when its required audit cannot be retained', async () => {
    const folder = path.join(root, 'modern');
    fs.mkdirSync(folder);
    initializeOrBindSyncFolder(db, folder, secret);
    db.prepare(
      "INSERT INTO settings(key,value,scope) VALUES ('localSync.syncFolder',?,'device')",
    ).run(folder);
    const other = peer();
    other.db
      .prepare("UPDATE transactions SET amount='25.00' WHERE id='tx'")
      .run();
    let review = await prepareRecovery(
      source,
      { purpose: 'contribution', mailboxes: [], peerLedgers: [other.file] },
      secret,
    );
    for (let count = 0; review.conflicts.length && count < 20; count++)
      review = resolveRecoveryChoice(
        source,
        review.id,
        review.conflicts[0].id,
        'accept-remote',
        review.reviewDigest,
        secret,
      );
    expect(review.conflicts).toEqual([]);
    db.exec(
      "CREATE TRIGGER reject_contribution BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT,'synthetic contribution audit failure'); END",
    );
    await expect(
      applyRecoveryContribution(
        source,
        {
          id: review.id,
          reviewDigest: review.reviewDigest,
          confirmReviewedChanges: true,
          allowPredecessorRejoin: false,
        },
        secret,
      ),
    ).rejects.toThrow('synthetic contribution audit failure');
    expect(
      db.prepare("SELECT amount FROM transactions WHERE id='tx'").pluck().get(),
    ).toBe('10.00');
    expect(
      db
        .prepare('SELECT COUNT(*) FROM sync_contribution_receipts')
        .pluck()
        .get(),
    ).toBe(0);
  });
  it('publishes a fresh keep-current contribution and clears the captured operational review atomically', async () => {
    const folder = path.join(root, 'modern');
    fs.mkdirSync(folder);
    initializeOrBindSyncFolder(db, folder, secret);
    db.prepare(
      "INSERT INTO settings(key,value,scope) VALUES ('localSync.syncFolder',?,'device')",
    ).run(folder);
    const local = currentChanges(db).find(
      (row) => row.table === 'transactions' && row.cid === 'amount',
    )!;
    const remote = { ...local, val: '42.00', site_id: crypto.randomBytes(16) };
    new ConflictQueue(db).insert({
      entity_type: 'transactions',
      entity_id: 'tx',
      field_name: 'amount',
      local_value: '10.00',
      remote_value: '42.00',
      local_site_id: local.site_id.toString('hex'),
      remote_site_id: remote.site_id.toString('hex'),
      local_version: local.col_version,
      remote_version: remote.col_version,
      bundle_id: crypto.randomUUID(),
      changeset_json: JSON.stringify(serializeChangesetRow(remote)),
      local_changeset_json: JSON.stringify([serializeChangesetRow(local)]),
    });
    let review = await prepareRecovery(
      source,
      { purpose: 'contribution', mailboxes: [], peerLedgers: [] },
      secret,
    );
    expect(review.conflicts).toHaveLength(1);
    review = resolveRecoveryChoice(
      source,
      review.id,
      review.conflicts[0].id,
      'keep-local',
      review.reviewDigest,
      secret,
    );
    expect(review.conflicts).toEqual([]);
    await applyRecoveryContribution(
      source,
      {
        id: review.id,
        reviewDigest: review.reviewDigest,
        confirmReviewedChanges: true,
        allowPredecessorRejoin: false,
      },
      secret,
    );
    expect(
      db.prepare("SELECT amount FROM transactions WHERE id='tx'").pluck().get(),
    ).toBe('10.00');
    expect(new ConflictQueue(db).count()).toBe(0);
    expect(
      currentChanges(db).find(
        (row) => row.table === 'transactions' && row.cid === 'amount',
      )!.col_version,
    ).toBeGreaterThan(local.col_version);
  });
  it('retains signed final predecessor retirement after local acceptance metadata is lost', async () => {
    const other = peer();
    const oldId = other.db
      .prepare("SELECT value FROM sync_meta WHERE key='device.id'")
      .pluck()
      .get() as string;
    const review = await prepareRecovery(
      source,
      { mailboxes: [], peerLedgers: [other.file] },
      secret,
    );
    const destination = path.join(root, 'recovered');
    fs.mkdirSync(destination);
    const published = await publishRecovery(
      source,
      {
        id: review.id,
        destinationFolder: destination,
        retiredDevices: [],
        confirmPausedClients: true,
        confirmReviewedChanges: true,
        reviewDigest: review.reviewDigest,
      },
      secret,
    );
    const next = openDatabase(published.publishedDbPath!);
    opened.push(next.db);
    const current = {
      ...source,
      sqlite: next.db,
      databaseId: next.databaseId,
      dbPath: published.publishedDbPath!,
    };
    const binding = getFolderBinding(next.db)!;
    requestCutoverCheck(next.db, destination, secret, binding, review.id);
    new StateReports(
      next.db,
      next.db
        .prepare("SELECT value FROM sync_meta WHERE key='device.id'")
        .pluck()
        .get() as string,
    ).publish(destination, secret, binding, '0.1.31');
    completeRecoveredCutover(current, secret, [oldId], true);
    next.db
      .prepare("DELETE FROM sync_meta WHERE key LIKE 'cutover.completed.%'")
      .run();
    const status = recoveredCutoverStatus(current, secret)!;
    expect(status.phase).toBe('complete');
    expect(status.peers.find((row) => row.deviceId === oldId)?.retired).toBe(
      true,
    );
    expect(() => predecessorForJoin(other.db, destination, secret)).toThrow(
      'retired',
    );
    expect(() => completeRecoveredCutover(current, secret, [], true)).toThrow(
      'reviewed contribution',
    );
  });
});
