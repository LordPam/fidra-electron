import { prepareRecovery, resolveRecoveryChoice } from '../recovery-session';
import { applyRecoveryContribution } from '../recovery-contribution';
import { reviewedPredecessors } from '../reviewed-predecessors';
import {
  setImmediate as yieldToRunner,
  setTimeout as yieldReporter,
} from 'node:timers/promises';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { openDatabase } from '../../database/connection';
import { initializeCrr } from '../crr-schema';
import {
  initializeOrBindSyncFolder,
  assertFolderBinding,
  getFolderBinding,
} from '../folder-binding';
import { SyncOrchestrator } from '../sync-orchestrator';
import { joinLocalSync } from '../migration';
import type { RecoverySource } from '../recovery-database';
import {
  prepareRelocation,
  publishRelocation,
  followRelocation,
  relocationStatus,
  completeRelocation,
  refreshRelocation,
} from '../mailbox-relocation';
import { encryptAndSign } from '../bundle-crypto';
import { sha256 } from '../recovery-state';
import { requestCutoverCheck } from '../cutover-checks';
import { StateReports, currentLedgerProof } from '../state-reports';
const secret = 'relocation-test-transport-key';
let root: string;
let old: string;
let target: string;
let source: RecoverySource;
let sync: SyncOrchestrator;
const databases: Database.Database[] = [];
function context(file: string): RecoverySource {
  const opened = openDatabase(file);
  databases.push(opened.db);
  return {
    sqlite: opened.db,
    databaseId: opened.databaseId,
    dbPath: file,
    actorId: 'owner',
    actorName: 'Owner',
  };
}
function device(source: RecoverySource): string {
  return source.sqlite
    .prepare("SELECT value FROM sync_meta WHERE key='device.id'")
    .pluck()
    .get() as string;
}
function row(source: RecoverySource, id: string, amount = '10.00'): void {
  source.sqlite
    .prepare(
      "INSERT INTO transactions(id,date,description,amount,type,status,sheet,created_at) VALUES (?,'2026-11-28','Synthetic relocation',?,'income','approved','General','2026-11-28T00:00:00Z')",
    )
    .run(id, amount);
}
beforeEach(() => {
  root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'fidra-relocation-')),
  );
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  old = path.join(root, 'old');
  target = path.join(root, 'target');
  fs.mkdirSync(old);
  fs.mkdirSync(target);
  source = context(path.join(root, 'source.fdra'));
  initializeCrr(source.sqlite);
  source.sqlite
    .prepare("INSERT INTO sync_meta(key,value) VALUES ('device.id',?)")
    .run(crypto.randomUUID());
  source.sqlite
    .prepare(
      "INSERT INTO personnel(id,name,email,role,password_hash,device_id) VALUES ('owner','Owner','owner@example.test','admin','test-hash',?)",
    )
    .run(device(source));
  source.sqlite
    .prepare(
      "INSERT INTO sheets(id,name,created_at) VALUES ('general','General','2026-11-28T00:00:00Z')",
    )
    .run();
  row(source, 'base');
  initializeOrBindSyncFolder(source.sqlite, old, secret);
  source.sqlite
    .prepare(
      "INSERT INTO settings(key,value,scope) VALUES ('localSync.syncFolder',?,'device')",
    )
    .run(old);
  sync = new SyncOrchestrator({
    db: source.sqlite,
    syncFolder: old,
    deviceId: device(source),
    passphrase: secret,
  });
  sync.exportNow();
});
afterEach(async () => {
  for (const db of databases.splice(0)) if (db.open) db.close();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
  await yieldToRunner();
  // Windows IPC and Vitest's batched reporter need a timer turn between
  // synchronous real-crypto cases, not just a queued immediate.
  await yieldReporter(25);
});
function joinedPeer(): RecoverySource {
  sync.createSnapshot();
  const file = path.join(root, 'peer.fdra');
  const result = joinLocalSync({
    syncFolder: old,
    passphrase: secret,
    newDbPath: file,
  });
  expect(result.success, result.error).toBe(true);
  const peer = context(file);
  new SyncOrchestrator({
    db: peer.sqlite,
    syncFolder: old,
    deviceId: device(peer),
    passphrase: secret,
  }).exportNow();
  sync.importAll();
  return peer;
}
describe('authorised mailbox relocation', { timeout: 30_000 }, () => {
  it('reuses own exact state evidence but reauthenticates after deletion, key change or changed bytes', () => {
    const reports = new StateReports(source.sqlite, device(source));
    const binding = getFolderBinding(source.sqlite)!;
    reports.publish(old, secret, binding, 'synthetic-client');
    const derive = vi.spyOn(crypto, 'pbkdf2Sync');
    reports.publish(old, secret, binding, 'synthetic-client');
    expect(derive).not.toHaveBeenCalled();
    source.sqlite.prepare('DELETE FROM sync_state_reports WHERE device_id=?').run(device(source));
    reports.publish(old, secret, binding, 'synthetic-client');
    expect(derive).toHaveBeenCalledOnce();
    derive.mockClear();
    expect(() => reports.publish(old, 'incorrect-secret', binding, 'synthetic-client')).toThrow();
    expect(derive).toHaveBeenCalledOnce();
    const row = source.sqlite.prepare('SELECT sequence,payload FROM sync_state_outbox ORDER BY sequence DESC LIMIT 1').get() as { sequence: number; payload: Buffer };
    row.payload[row.payload.length - 1] ^= 1;
    source.sqlite.prepare('UPDATE sync_state_outbox SET payload=? WHERE sequence=?').run(row.payload, row.sequence);
    expect(() => reports.publish(old, secret, binding, 'synthetic-client')).toThrow();
  });
  it('moves the same team, keeps device/site/counters, and requires matching reports from every peer', async () => {
    const peer = joinedPeer();
    const beforeSite = source.sqlite
      .prepare('SELECT hex(crsql_site_id())')
      .pluck()
      .get();
    const beforeDevice = device(source);
    const group = getFolderBinding(source.sqlite)!.groupId;
    const staged = await prepareRelocation(source, target, secret);
    expect(staged.peers).toHaveLength(2);
    expect(fs.readdirSync(target)).toEqual([]);
    const published = await publishRelocation(
      source,
      {
        id: staged.id,
        reviewDigest: staged.reviewDigest,
        retiredDevices: [],
        confirmOldClientsPaused: true,
      },
      secret,
    );
    expect(published.phase).toBe('published');
    expect(getFolderBinding(source.sqlite)!.groupId).toBe(group);
    expect(device(source)).toBe(beforeDevice);
    expect(
      source.sqlite.prepare('SELECT hex(crsql_site_id())').pluck().get(),
    ).toBe(beforeSite);
    expect(() => assertFolderBinding(peer.sqlite, old)).toThrow(
      'cutover is pending',
    );
    const active = new SyncOrchestrator({
      db: source.sqlite,
      syncFolder: target,
      deviceId: device(source),
      passphrase: secret,
    });
    active.exportNow();
    expect(relocationStatus(source, staged.id, secret).canComplete).toBe(false);
    followRelocation(peer, target, secret);
    const nextPeer = new SyncOrchestrator({
      db: peer.sqlite,
      syncFolder: target,
      deviceId: device(peer),
      passphrase: secret,
    });
    nextPeer.exportNow();
    active.importAll();
    nextPeer.importAll();
    expect(currentLedgerProof(peer.sqlite).ledgerDigest).toBe(
      currentLedgerProof(source.sqlite).ledgerDigest,
    );
    expect(relocationStatus(source, staged.id, secret).canComplete).toBe(false);
    requestCutoverCheck(
      source.sqlite,
      target,
      secret,
      getFolderBinding(source.sqlite)!,
      staged.id,
    );
    active.exportNow();
    expect(relocationStatus(source, staged.id, secret).canComplete).toBe(false);
    nextPeer.exportNow();
    active.importAll();
    expect(
      relocationStatus(source, staged.id, secret).peers.every(
        (item) => item.status === 'matched',
      ),
    ).toBe(true);
    const done = completeRelocation(source, staged.id, secret, [], true);
    expect(done.phase).toBe('complete');
    expect(done.completedAt).toBeTruthy();
    expect(fs.existsSync(path.join(old, '.fidra-sync'))).toBe(true);
  });
  it('retains an offline peer’s unexported edits and imports them after the verified follow', async () => {
    const peer = joinedPeer();
    const staged = await prepareRelocation(source, target, secret);
    await publishRelocation(
      source,
      {
        id: staged.id,
        reviewDigest: staged.reviewDigest,
        retiredDevices: [],
        confirmOldClientsPaused: true,
      },
      secret,
    );
    row(peer, 'offline-late', '4.25');
    const blocked = new SyncOrchestrator({
      db: peer.sqlite,
      syncFolder: old,
      deviceId: device(peer),
      passphrase: secret,
    });
    blocked.exportNow();
    expect(blocked.getStatus().lastError).toBeTruthy();
    followRelocation(peer, target, secret);
    const peerSync = new SyncOrchestrator({
      db: peer.sqlite,
      syncFolder: target,
      deviceId: device(peer),
      passphrase: secret,
    });
    peerSync.exportNow();
    const active = new SyncOrchestrator({
      db: source.sqlite,
      syncFolder: target,
      deviceId: device(source),
      passphrase: secret,
    });
    active.importAll();
    peerSync.importAll();
    expect(
      source.sqlite
        .prepare("SELECT amount FROM transactions WHERE id='offline-late'")
        .pluck()
        .get(),
    ).toBe('4.25');
    expect(currentLedgerProof(source.sqlite).ledgerDigest).toBe(
      currentLedgerProof(peer.sqlite).ledgerDigest,
    );
  });
  it('does not let another member holding the transport secret authorise a move', async () => {
    const peer = joinedPeer();
    const foreign = path.join(root, 'foreign');
    fs.mkdirSync(foreign);
    await expect(prepareRelocation(peer, foreign, secret)).rejects.toThrow(
      'authorising administrator',
    );
    expect(fs.readdirSync(foreign)).toEqual([]);
  });
  it('rejects replaced destinations and stale source reviews without publishing a manifest', async () => {
    const staged = await prepareRelocation(source, target, secret);
    row(source, 'new-local');
    await expect(
      publishRelocation(
        source,
        {
          id: staged.id,
          reviewDigest: staged.reviewDigest,
          retiredDevices: [],
          confirmOldClientsPaused: true,
        },
        secret,
      ),
    ).rejects.toThrow('Local work changed');
    sync.exportNow();
    const refreshed = await refreshRelocation(source, staged.id, secret);
    expect(refreshed.reviewDigest).not.toBe(staged.reviewDigest);
    fs.renameSync(target, path.join(root, 'parked'));
    fs.mkdirSync(target);
    await expect(
      publishRelocation(
        source,
        {
          id: staged.id,
          reviewDigest: refreshed.reviewDigest,
          retiredDevices: [],
          confirmOldClientsPaused: true,
        },
        secret,
      ),
    ).rejects.toThrow('destination was replaced');
    expect(fs.existsSync(path.join(target, '.fidra-sync'))).toBe(false);
  });
  it('does not infer attachment convergence or resolved conflicts from aggregate balances', () => {
    const binding = getFolderBinding(source.sqlite)!;
    const reports = new StateReports(source.sqlite, device(source));
    reports.publish(old, secret, binding, '0.1.31');
    const own = reports.latest(binding)[0];
    expect(own.report.ledgerDigest).toBe(
      currentLedgerProof(source.sqlite).ledgerDigest,
    );
    source.sqlite
      .prepare(
        "UPDATE transactions SET party='Different reference' WHERE id='base'",
      )
      .run();
    reports.publish(old, secret, binding, '0.1.31');
    expect(reports.latest(binding)[0].report.ledgerDigest).not.toBe(
      own.report.ledgerDigest,
    );
  });
  it('resumes an interrupted move after capturing new local work, without abandoning the old pause', async () => {
    const staged = await prepareRelocation(source, target, secret);
    const input = {
      id: staged.id,
      reviewDigest: staged.reviewDigest,
      retiredDevices: [],
      confirmOldClientsPaused: true,
    };
    const original = fs.copyFileSync;
    const copy = vi
      .spyOn(fs, 'copyFileSync')
      .mockImplementation((from, to, flags) => {
        if (String(to).startsWith(path.join(target, 'snapshots')))
          throw new Error('synthetic interrupted copy');
        return original(from, to, flags);
      });
    await expect(publishRelocation(source, input, secret)).rejects.toThrow(
      'synthetic interrupted copy',
    );
    copy.mockRestore();
    expect(fs.existsSync(path.join(target, '.fidra-sync'))).toBe(false);
    expect(() => assertFolderBinding(source.sqlite, old)).toThrow(
      'cutover is pending',
    );
    row(source, 'after-interruption', '7.00');
    const refreshed = await refreshRelocation(source, staged.id, secret);
    const moved = await publishRelocation(
      source,
      { ...input, reviewDigest: refreshed.reviewDigest },
      secret,
    );
    expect(moved.phase).toBe('published');
    const joined = joinLocalSync({
      syncFolder: target,
      passphrase: secret,
      newDbPath: path.join(root, 'after-move.fdra'),
    });
    expect(joined.success, joined.error).toBe(true);
    const next = context(joined.newDbPath!);
    const freshSync = new SyncOrchestrator({
      db: next.sqlite,
      syncFolder: target,
      deviceId: device(next),
      passphrase: secret,
    });
    freshSync.exportNow();
    expect(freshSync.getStatus().lastError).toBeNull();
    expect(
      next.sqlite
        .prepare(
          "SELECT amount FROM transactions WHERE id='after-interruption'",
        )
        .pluck()
        .get(),
    ).toBe('7.00');
  });
  it('holds conflicting state-report identities for review rather than counting one matching report', () => {
    const binding = getFolderBinding(source.sqlite)!;
    const reports = new StateReports(source.sqlite, device(source));
    reports.publish(old, secret, binding, '0.1.31');
    const report = reports.latest(binding)[0].report;
    const bytes = encryptAndSign(
      Buffer.from(JSON.stringify({ ...report, ledgerDigest: 'f'.repeat(64) })),
      secret,
    );
    fs.writeFileSync(
      path.join(
        old,
        'states',
        `${report.deviceId}_${String(report.sequence).padStart(10, '0')}_${sha256(bytes)}.state`,
      ),
      bytes,
    );
    expect(reports.scan(old, secret, binding)).toBe(1);
    expect(reports.latest(binding)[0].collision).toBe(true);
  });
  it('persists final retirements and scopes reviewed reinstatement to the known cutover', async () => {
    const peer = joinedPeer();
    const staged = await prepareRelocation(source, target, secret);
    await publishRelocation(
      source,
      {
        id: staged.id,
        reviewDigest: staged.reviewDigest,
        retiredDevices: [],
        confirmOldClientsPaused: true,
      },
      secret,
    );
    const active = new SyncOrchestrator({
      db: source.sqlite,
      syncFolder: target,
      deviceId: device(source),
      passphrase: secret,
    });
    requestCutoverCheck(
      source.sqlite,
      target,
      secret,
      getFolderBinding(source.sqlite)!,
      staged.id,
    );
    active.exportNow();
    completeRelocation(source, staged.id, secret, [device(peer)], true);
    expect(
      relocationStatus(source, staged.id, secret).peers.find(
        (row) => row.deviceId === device(peer),
      )?.retired,
    ).toBe(true);
    expect(() => followRelocation(peer, target, secret)).toThrow('retired');
    expect(() =>
      completeRelocation(source, staged.id, secret, [], true),
    ).toThrow('reviewed contribution');
    let review = await prepareRecovery(
      source,
      { purpose: 'contribution', mailboxes: [], peerLedgers: [peer.dbPath] },
      secret,
    );
    for (let count = 0; review.conflicts.length && count < 20; count++)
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
        allowPredecessorRejoin: true,
      },
      secret,
    );
    expect(
      reviewedPredecessors(target, secret, staged.id).reinstatedDevices,
    ).toContain(device(peer));
    expect(
      reviewedPredecessors(target, secret, crypto.randomUUID())
        .reinstatedDevices,
    ).toEqual([]);
    expect(() => followRelocation(peer, target, secret)).not.toThrow();
  });
});
