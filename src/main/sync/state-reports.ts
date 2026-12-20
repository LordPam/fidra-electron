import { priorMailboxManifest } from './prior-mailbox';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type Database from 'better-sqlite3';
import { capturePeerLedger } from './recovery-database';
import { latestCutoverCheck } from './cutover-checks';
import { getAttachmentStoragePath } from '../database/connection';
import { readLedgerState, ledgerDigest, sha256 } from './recovery-state';
import { encryptAndSign, verifyAndDecrypt } from './bundle-crypto';
import { writeSyncFileExclusively, ensureSyncSubdirectory } from './bundle-io';
import type { FolderBinding } from './folder-binding';
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const device = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => !value.includes('..') && !/[\\/\0]/.test(value));
export const stateReportSchema = z
  .object({
    version: z.literal(1),
    groupId: z.string().uuid(),
    locationId: z.string().uuid(),
    manifestHash: digest,
    deviceId: device,
    sequence: z.number().int().positive().max(9_999_999_999),
    createdAt: z.iso.datetime(),
    protocol: z.literal(2),
    clientVersion: z.string().max(40),
    capabilities: z.array(z.enum(['cutover-v1', 'contribution-v1'])),
    ledgerDigest: digest,
    attachmentHashes: z.record(z.string().max(200), digest.nullable()),
    pendingConflicts: z.number().int().nonnegative(),
    followedFromLocationId: z.string().uuid().optional(),
    checkRound: z.string().uuid().optional(),
    blockedPredecessorDeviceId: device.optional(),
    predecessor: z
      .object({ deviceId: device, fingerprint: digest })
      .strict()
      .optional(),
  })
  .strict();
export type StateReport = z.infer<typeof stateReportSchema>;
export function decodeStateReport(
  bytes: Buffer,
  passphrase: string,
): StateReport {
  if (bytes.length > 10 * 1024 * 1024)
    throw new Error('State report exceeds the safety limit.');
  return stateReportSchema.parse(
    JSON.parse(verifyAndDecrypt(bytes, passphrase).toString('utf8')),
  );
}
const attachmentHashCache = new Map<string, { stamp: string; hash: string }>();
export function currentLedgerProof(db: Database.Database): {
  ledgerDigest: string;
  attachmentHashes: Record<string, string | null>;
  pendingConflicts: number;
} {
  return db.transaction(() => {
    const state = readLedgerState(db);
    const attachmentHashes: Record<string, string | null> = {};
    const databaseId = db
      .prepare("SELECT value FROM sync_meta WHERE key='database.id'")
      .pluck()
      .get() as string | undefined;
    for (const row of state.attachments) {
      const name = String(row.stored_name);
      let hash: string | null = null;
      if (databaseId && name && !name.includes('..') && !/[\\/\0]/.test(name)) {
        const file = path.join(getAttachmentStoragePath(databaseId), name);
        try {
          const stat = fs.lstatSync(file);
          if (
            stat.isFile() &&
            !stat.isSymbolicLink() &&
            stat.size <= 100 * 1024 * 1024
          ) {
            const stamp = JSON.stringify([
              stat.dev,
              stat.ino,
              stat.size,
              stat.mtimeMs,
              stat.ctimeMs,
            ]);
            const cached = attachmentHashCache.get(file);
            hash =
              cached?.stamp === stamp
                ? cached.hash
                : sha256(fs.readFileSync(file));
            attachmentHashCache.set(file, { stamp, hash });
          }
        } catch {
          /* A missing file is explicitly not converged. */
        }
      }
      attachmentHashes[String(row.id)] = hash;
    }
    const queued = db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='sync_conflicts'",
      )
      .get();
    const pendingConflicts = queued
      ? (db
          .prepare(
            'SELECT COUNT(*) FROM sync_conflicts WHERE resolved_at IS NULL',
          )
          .pluck()
          .get() as number)
      : 0;
    return {
      ledgerDigest: ledgerDigest(
        state,
        Object.fromEntries(
          Object.entries(attachmentHashes).map(([id, hash]) => [
            id,
            hash ?? 'missing',
          ]),
        ),
      ),
      attachmentHashes,
      pendingConflicts,
    };
  })();
}

const predecessorCache = new Map<
  string,
  { stamp: string; fingerprint: string; fullFingerprint: string }
>();
function predecessorProof(
  db: Database.Database,
  force: boolean,
): {
  predecessor?: { deviceId: string; fingerprint: string };
  blockedPredecessorDeviceId?: string;
} {
  const raw = db
    .prepare("SELECT value FROM sync_meta WHERE key='cutover.predecessor'")
    .pluck()
    .get() as string | undefined;
  if (!raw) return {};
  const expected = JSON.parse(raw) as { deviceId: string; fingerprint: string };
  const file = db
    .prepare("SELECT value FROM sync_meta WHERE key='cutover.predecessorPath'")
    .pluck()
    .get() as string | undefined;
  if (!file) return { blockedPredecessorDeviceId: expected.deviceId };
  try {
    const stat = fs.lstatSync(file);
    const wal = fs.existsSync(`${file}-wal`)
      ? fs.statSync(`${file}-wal`)
      : null;
    const stamp = JSON.stringify([
      stat.dev,
      stat.ino,
      stat.size,
      stat.mtimeMs,
      wal?.size,
      wal?.mtimeMs,
    ]);
    let cached = predecessorCache.get(file);
    if (force || !cached || cached.stamp !== stamp) {
      const capture = capturePeerLedger(file);
      cached = {
        stamp,
        fingerprint: capture.rejoinFingerprint,
        fullFingerprint: capture.fingerprint,
      };
      predecessorCache.set(file, cached);
    }
    const kind = db
      .prepare(
        "SELECT value FROM sync_meta WHERE key='cutover.predecessorKind'",
      )
      .pluck()
      .get() as string | undefined;
    if (
      (kind === 'full-v1' ? cached.fullFingerprint : cached.fingerprint) !==
      expected.fingerprint
    )
      return { blockedPredecessorDeviceId: expected.deviceId };
    return { predecessor: expected };
  } catch {
    return { blockedPredecessorDeviceId: expected.deviceId };
  }
}

/** Group-key authenticated historical state reports. They are not independently
 * signed device identities or proof that a currently offline peer is online. */
export class StateReports {
  private ownPublication: { secret: string; binding: string; hash: string } | null = null;
  constructor(
    private db: Database.Database,
    private deviceId: string,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS sync_state_outbox (sequence INTEGER PRIMARY KEY,payload BLOB NOT NULL,content_hash TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sync_state_reports(device_id TEXT NOT NULL,sequence INTEGER NOT NULL,payload_hash TEXT NOT NULL,report_json TEXT NOT NULL,observed_at TEXT NOT NULL,PRIMARY KEY(device_id,sequence));
    CREATE TABLE IF NOT EXISTS sync_state_collisions(device_id TEXT NOT NULL,sequence INTEGER NOT NULL,PRIMARY KEY(device_id,sequence));CREATE INDEX IF NOT EXISTS sync_state_payload_idx ON sync_state_reports(payload_hash);`);
  }
  publish(
    folder: string,
    passphrase: string,
    binding: FolderBinding,
    clientVersion: string,
  ): void {
    const proof = currentLedgerProof(this.db);

    const activeRaw = this.db
      .prepare("SELECT value FROM sync_meta WHERE key='cutover.active'")
      .pluck()
      .get() as string | undefined;
    const active = activeRaw
      ? (JSON.parse(activeRaw) as {
          decision: {
            kind: string;
            from: { locationId: string };
            to: { locationId: string };
          };
        })
      : null;
    const followedFromLocationId =
      active?.decision.kind === 'relocation' &&
      active.decision.to.locationId === binding.locationId
        ? active.decision.from.locationId
        : undefined;
    const check = latestCutoverCheck(
      folder,
      passphrase,
      binding,
      binding.migrationId,
    );
    const lastRound = this.db
      .prepare("SELECT value FROM sync_meta WHERE key='cutover.reportedRound'")
      .pluck()
      .get() as string | undefined;
    const predecessor = predecessorProof(
      this.db,
      !!check && check.round !== lastRound,
    );
    const basis = {
      version: 1 as const,
      groupId: binding.groupId,
      locationId: binding.locationId,
      manifestHash: binding.manifestHash,
      deviceId: this.deviceId,
      protocol: 2 as const,
      clientVersion,
      capabilities: ['cutover-v1', 'contribution-v1'],
      ...proof,
      followedFromLocationId,
      checkRound: check?.round,
      ...predecessor,
    };
    const contentHash = sha256(JSON.stringify(basis));
    const record = this.db
      .transaction(() => {
        const last = this.db
          .prepare(
            'SELECT sequence,payload,content_hash,created_at FROM sync_state_outbox ORDER BY sequence DESC LIMIT 1',
          )
          .get() as
          | {
              sequence: number;
              payload: Buffer;
              content_hash: string;
              created_at: string;
            }
          | undefined;
        if (last && last.content_hash === contentHash) return last;
        const report = stateReportSchema.parse({
          ...basis,
          sequence: (last?.sequence ?? 0) + 1,
          createdAt: new Date().toISOString(),
        });
        const payload = encryptAndSign(
          Buffer.from(JSON.stringify(report)),
          passphrase,
        );
        if (check)
          this.db
            .prepare(
              "INSERT INTO sync_meta(key,value) VALUES ('cutover.reportedRound',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            )
            .run(check.round);
        this.db
          .prepare(
            'INSERT INTO sync_state_outbox(sequence,payload,content_hash,created_at) VALUES (?,?,?,?)',
          )
          .run(report.sequence, payload, contentHash, report.createdAt);
        return {
          sequence: report.sequence,
          payload,
          content_hash: contentHash,
          created_at: report.createdAt,
        };
      })
      .immediate();
    writeSyncFileExclusively(
      folder,
      'states',
      `${this.deviceId}_${String(record.sequence).padStart(10, '0')}_${sha256(record.payload)}.state`,
      record.payload,
    );
    const hash = sha256(record.payload);
    const identity = JSON.stringify([binding.groupId, binding.locationId, binding.manifestHash]);
    const prior = this.ownPublication;
    // A cache hit requires identical authenticated bytes, secret, pinned mailbox,
    // and the persisted observation. Reopening or changing any of them rechecks.
    if (prior?.secret !== passphrase || prior.binding !== identity || prior.hash !== hash ||
        !this.db.prepare('SELECT 1 FROM sync_state_reports WHERE device_id=? AND sequence=? AND payload_hash=?')
          .get(this.deviceId, record.sequence, hash)) {
      this.receive(record.payload, passphrase, binding);
      this.ownPublication = { secret: passphrase, binding: identity, hash };
    }
  }
  private receive(
    bytes: Buffer,
    passphrase: string,
    binding: FolderBinding,
  ): void {
    const report = decodeStateReport(bytes, passphrase);
    if (
      report.groupId !== binding.groupId ||
      report.locationId !== binding.locationId ||
      report.manifestHash !== binding.manifestHash
    )
      throw new Error('State report belongs to another mailbox.');
    const hash = sha256(bytes);
    const old = this.db
      .prepare(
        'SELECT payload_hash FROM sync_state_reports WHERE device_id=? AND sequence=?',
      )
      .pluck()
      .get(report.deviceId, report.sequence) as string | undefined;
    if (old && old !== hash) {
      this.db
        .prepare('INSERT OR IGNORE INTO sync_state_collisions VALUES (?,?)')
        .run(report.deviceId, report.sequence);
      throw new Error('Same state-report identity has different ciphertext.');
    }
    this.db
      .prepare('INSERT OR IGNORE INTO sync_state_reports VALUES (?,?,?,?,?)')
      .run(
        report.deviceId,
        report.sequence,
        hash,
        JSON.stringify(report),
        new Date().toISOString(),
      );
  }
  scan(folder: string, passphrase: string, binding: FolderBinding): number {
    const directory = ensureSyncSubdirectory(folder, 'states');
    let rejected = 0;
    for (const name of fs.readdirSync(directory)) {
      if (!name.endsWith('.state')) continue;
      try {
        const match = /^(.*)_(\d{10})_([a-f0-9]{64})\.state$/.exec(name);
        if (!match) throw new Error('Invalid state report filename.');
        if (
          this.db
            .prepare('SELECT 1 FROM sync_state_reports WHERE payload_hash=?')
            .get(match[3])
        )
          continue;
        const file = path.join(directory, name);
        const stat = fs.lstatSync(file);
        if (
          !stat.isFile() ||
          stat.isSymbolicLink() ||
          stat.size > 10 * 1024 * 1024
        )
          throw new Error('Invalid state report file.');
        const bytes = fs.readFileSync(file);
        const report = decodeStateReport(bytes, passphrase);
        if (
          name !==
          `${report.deviceId}_${String(report.sequence).padStart(10, '0')}_${sha256(bytes)}.state`
        )
          throw new Error('State report identity differs from its filename.');
        if (report.locationId !== binding.locationId) {
          const previous = priorMailboxManifest(
            folder,
            passphrase,
            binding,
            report.locationId,
          );
          if (
            !previous ||
            report.groupId !== binding.groupId ||
            report.manifestHash !== previous
          )
            throw new Error('Unrecognised historical state report.');
          this.receive(bytes, passphrase, {
            ...binding,
            locationId: report.locationId,
            manifestHash: previous,
          });
        } else this.receive(bytes, passphrase, binding);
      } catch {
        rejected++;
      }
    }
    return rejected;
  }
  latest(binding: FolderBinding): {
    report: StateReport;
    payloadHash: string;
    observedAt: string;
    collision: boolean;
  }[] {
    const rows = this.db
      .prepare(
        `SELECT r.*,EXISTS(SELECT 1 FROM sync_state_collisions c WHERE c.device_id=r.device_id) AS collision FROM sync_state_reports r ORDER BY sequence DESC`,
      )
      .all() as {
      device_id: string;
      report_json: string;
      payload_hash: string;
      observed_at: string;
      collision: number;
    }[];
    const seen = new Set<string>();
    return rows.flatMap((row) => {
      const report = stateReportSchema.parse(JSON.parse(row.report_json));
      if (
        seen.has(row.device_id) ||
        report.groupId !== binding.groupId ||
        report.locationId !== binding.locationId ||
        report.manifestHash !== binding.manifestHash
      )
        return [];
      seen.add(row.device_id);
      return [
        {
          report,
          payloadHash: row.payload_hash,
          observedAt: row.observed_at,
          collision: !!row.collision,
        },
      ];
    });
  }
}
