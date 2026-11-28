import { knownRelocationIds } from './cutover-acceptance';
import { readRecoveryCertificate } from './recovery-cutover';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { openDatabase, getAttachmentStoragePath } from '../database/connection';
import {
  recoveryDirectory,
  readRecoveryJournal,
  saveRecoveryJournal,
  recoveryPreview,
} from './recovery-session';
import {
  readLedgerState,
  ledgerChanges,
  sourceFingerprint,
  sha256,
  type DomainRow,
} from './recovery-state';
import {
  readRecoveryAttachment,
  verifyLocalAttachmentEvidence,
} from './recovery-attachments';
import { capturePeerLedger, type RecoverySource } from './recovery-database';
import { verifyInventory } from './recovery-inventory';
import { assertFolderBinding } from './folder-binding';
import {
  hasOrganisationAuthority,
  signOrganisationDecision,
} from './organisation-authority';
import { currentLedgerProof } from './state-reports';
import { validateRecoveryLedger } from './recovery-validation';
import { AppliedBundles } from './applied-bundles';
import { CausalHistory } from './causal-history';
import { ConflictQueue } from './conflict-queue';
import { entityChanges } from './merge-gate';
import { SYNCED_TABLES } from './crr-schema';
import { encryptAndSign } from './bundle-crypto';
import {
  ensureContributionReceipts,
  publishContributionReceipts,
} from './contribution-receipts';
import type {
  ContributionApplyInput,
  RecoveryPreview,
} from '../../shared/sync-recovery-types';

function equal(a: DomainRow | undefined, b: DomainRow | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}
function rowKey(row: DomainRow): string {
  return String(row.id ?? row.key ?? row.activity);
}
function reassert(
  db: Database.Database,
  stage: Database.Database,
  table: string,
  key: string,
  desired: DomainRow | null,
  version: number,
  site: Buffer,
  seq: { value: number },
): void {
  if (!(SYNCED_TABLES as readonly string[]).includes(table))
    throw new Error('Unknown reviewed table.');
  const columns = db.prepare(`PRAGMA table_info("${table}")`).all() as {
    name: string;
    pk: number;
  }[];
  const primary = columns.filter((column) => column.pk);
  if (primary.length !== 1)
    throw new Error('This row needs a supported single primary key.');
  const pk = db
    .prepare('SELECT crsql_pack_columns(?)')
    .pluck()
    .get(key) as Buffer;
  const alternatives = [
    ...entityChanges(db, table, pk),
    ...entityChanges(stage, table, pk),
  ];
  let length = Math.max(1, ...alternatives.map((row) => row.cl)) + 1;
  if ((length % 2 === 0) !== !desired) length++;
  const clock = Math.max(0, ...alternatives.map((row) => row.col_version)) + 1;
  const insert = db.prepare(
    'INSERT INTO crsql_changes ("table",pk,cid,val,col_version,db_version,site_id,cl,seq) VALUES (?,?,?,?,?,?,?,?,?)',
  );
  insert.run(table, pk, '-1', null, length, version, site, length, seq.value++);
  if (desired)
    for (const column of columns.filter((column) => !column.pk)) {
      if (!(column.name in desired))
        throw new Error('A reviewed restoration lacks a complete row.');
      insert.run(
        table,
        pk,
        column.name,
        desired[column.name],
        clock,
        version,
        site,
        length,
        seq.value++,
      );
    }
}

/** Commits explicit compensating revisions into the operational account. It
 * never swaps its database/site identity or adopts an old group identity. */
export async function applyRecoveryContribution(
  source: RecoverySource,
  input: ContributionApplyInput,
  secret: string,
): Promise<RecoveryPreview> {
  source.verifyAccess?.();
  const journal = readRecoveryJournal(source, input.id, secret);
  if (journal.purpose !== 'contribution')
    throw new Error(
      'This review is a new-team recovery, not a contribution to the current account.',
    );
  const folder = source.sqlite
    .prepare("SELECT value FROM settings WHERE key='localSync.syncFolder'")
    .pluck()
    .get() as string;
  const binding = assertFolderBinding(source.sqlite, folder);
  if (
    !binding.authorityPublicKey ||
    !hasOrganisationAuthority(source.sqlite, binding.authorityPublicKey)
  )
    throw new Error(
      'Apply predecessor contributions on the authorising administrator’s device.',
    );
  ensureContributionReceipts(source.sqlite);
  if (
    source.sqlite
      .prepare('SELECT 1 FROM sync_contribution_receipts WHERE id=?')
      .get(input.id)
  ) {
    journal.phase = 'applied';
    saveRecoveryJournal(recoveryDirectory(source, input.id), journal, secret);
    publishContributionReceipts(source.sqlite, folder);
    return recoveryPreview(source, input.id, secret);
  }
  if (!input.confirmReviewedChanges)
    throw new Error(
      'Review every financial and file choice before applying this contribution.',
    );
  const preview = recoveryPreview(source, input.id, secret);
  if (
    journal.phase !== 'review' ||
    preview.reviewDigest !== input.reviewDigest ||
    sourceFingerprint(source.sqlite) !== journal.sourceFingerprint
  )
    throw new Error(
      'The contribution review changed. Prepare a fresh review before applying it.',
    );
  if (
    preview.issues.length ||
    preview.conflicts.length ||
    preview.attachments.some((row) => !row.selectedHash)
  )
    throw new Error(
      'Resolve every conflict, missing attachment and validation issue before applying the contribution.',
    );
  await verifyInventory(journal.inventory);
  await verifyLocalAttachmentEvidence(journal.attachments);
  for (const capture of journal.captures.slice(1))
    if (
      capturePeerLedger(capture.originalPath).fingerprint !==
      capture.fingerprint
    )
      throw new Error(
        'A selected old account changed after capture. Review its latest backup.',
      );
  const opened = openDatabase(
    path.join(recoveryDirectory(source, input.id), 'stage.fdra'),
  );
  const stage = opened.db;
  try {
    const reviewed = new Set(
      (
        stage
          .prepare(
            'SELECT entity_type,entity_id FROM sync_conflicts WHERE resolved_at IS NOT NULL',
          )
          .all() as { entity_type: string; entity_id: string }[]
      ).map((row) => JSON.stringify([row.entity_type, row.entity_id])),
    );
    const before = readLedgerState(source.sqlite);
    const after = readLedgerState(stage);
    const files = new Map<string, { storedName: string; size: number }>();
    const storage = getAttachmentStoragePath(source.databaseId);
    fs.mkdirSync(storage, { recursive: true, mode: 0o700 });
    // Selected bytes receive a new opaque local name when an existing file differs.
    // No local original, old mailbox object or previous attachment is overwritten.
    for (const attachment of preview.attachments) {
      const desired = after.attachments.find(
        (row) => row.id === attachment.id,
      )!;
      const evidence = journal.attachments.find(
        (row) => row.storedName === desired.stored_name,
      )!;
      const bytes = readRecoveryAttachment(
        recoveryDirectory(source, input.id),
        evidence,
        attachment.selectedHash!,
        secret,
      );
      const current = before.attachments.find(
        (row) => row.id === attachment.id,
      );
      let name = current
        ? String(current.stored_name)
        : String(desired.stored_name);
      if (!name || name.includes('..') || /[\\/\0]/.test(name))
        throw new Error('Unsafe reviewed attachment name.');
      const existing = path.join(storage, name);
      if (fs.existsSync(existing)) {
        const stat = fs.lstatSync(existing);
        if (!stat.isFile() || stat.isSymbolicLink())
          throw new Error(
            'The current attachment destination is not a regular file.',
          );
        if (sha256(fs.readFileSync(existing)) !== attachment.selectedHash)
          name = `${crypto.randomUUID()}${path
            .extname(String(desired.filename))
            .replace(/[^.a-zA-Z0-9]/g, '')
            .slice(0, 20)}`;
      }
      const local = path.join(storage, name);
      if (!fs.existsSync(local))
        fs.writeFileSync(local, bytes, {
          flag: 'wx',
          flush: true,
          mode: 0o600,
        });
      if (sha256(fs.readFileSync(local)) !== attachment.selectedHash)
        throw new Error('The selected attachment bytes could not be retained.');
      files.set(attachment.id, { storedName: name, size: bytes.length });
    }
    source.sqlite
      .transaction(() => {
        source.verifyAccess?.();
        if (sourceFingerprint(source.sqlite) !== journal.sourceFingerprint)
          throw new Error(
            'Local work arrived after contribution review. Preserve it and start a fresh review.',
          );
        const site = source.sqlite
          .prepare('SELECT crsql_site_id()')
          .pluck()
          .get() as Buffer;
        const version = source.sqlite
          .prepare('SELECT crsql_next_db_version()')
          .pluck()
          .get() as number;
        const seq = { value: 0 };
        for (const table of SYNCED_TABLES) {
          if (table === 'audit_log') continue;
          const left = new Map(before[table].map((row) => [rowKey(row), row]));
          const right = new Map(
            after[table].map((row) => [rowKey(row), { ...row }]),
          );
          for (const key of new Set([...left.keys(), ...right.keys()])) {
            if (table === 'settings' && key === 'localSync.groupId') continue;
            const current = left.get(key);
            let desired = right.get(key);
            if (table === 'personnel' && desired) {
              // Existing passwords and key wrapping stay with this current team. Imported
              // new identities are inactive until a fresh native invitation activates them.
              const permitted = new Set(['id', 'name', 'email', 'role']);
              desired = Object.fromEntries(
                Object.entries(desired).map(([column, value]) => [
                  column,
                  permitted.has(column)
                    ? value
                    : (current?.[column] ??
                      (column === 'device_id'
                        ? null
                        : column.endsWith('_at')
                          ? value
                          : null)),
                ]),
              );
            }
            if (table === 'attachments' && desired) {
              const selected = files.get(String(desired.id));
              if (selected) {
                desired.stored_name = selected.storedName;
                desired.file_size = selected.size;
              }
            }
            if (
              equal(current, desired) &&
              !reviewed.has(JSON.stringify([table, key]))
            )
              continue;
            if (desired && 'version' in desired)
              desired.version =
                Math.max(
                  Number(current?.version ?? 0),
                  Number(desired.version ?? 0),
                ) + 1;
            if (desired && 'modified_at' in desired)
              desired.modified_at = new Date().toISOString();
            if (desired && 'modified_by' in desired)
              desired.modified_by = source.actorName;
            reassert(
              source.sqlite,
              stage,
              table,
              key,
              desired ?? null,
              version,
              site,
              seq,
            );
          }
        }
        const queue = new ConflictQueue(source.sqlite);
        const held = queue.getUnresolved();
        new AppliedBundles(source.sqlite);
        const history = new CausalHistory(source.sqlite);
        // All captured comparisons were resolved in the private stage, and the
        // source fingerprint was checked under this write lock. Keep-current
        // choices reassert a fresh full row too, so other peers can settle them.
        for (const conflict of held) {
          if (!queue.resolve(conflict.id, 'manual'))
            throw new Error('The source review changed during contribution.');
          history.promoteReviewedBundle(conflict.bundle_id);
        }
        const issues = validateRecoveryLedger(source.sqlite);
        if (issues.length) throw new Error(issues.join('\n'));
        const deltas = ledgerChanges(before, after);
        source.sqlite
          .prepare(
            `INSERT INTO audit_log(id,timestamp,action,entity_type,entity_id,user,summary,details) VALUES (?,?,'update','recovery',?,?,?,?)`,
          )
          .run(
            crypto.randomUUID(),
            new Date().toISOString(),
            journal.id,
            source.actorName,
            'Applied reviewed late-account contribution',
            JSON.stringify({
              reviewId: journal.id,
              resolvedSourceConflicts: held.map((row) => row.id),
              reviewedLedgerDigest: preview.ledgerDigest,
              inputHashes: journal.captures.map((row) => row.backupHash),
              rows: deltas.map((row) => ({ table: row.table, id: row.id })),
            }),
          );
        const ownRaw = source.sqlite
          .prepare(
            "SELECT value FROM sync_meta WHERE key='cutover.predecessor'",
          )
          .pluck()
          .get() as string | undefined;
        const ownPath = source.sqlite
          .prepare(
            "SELECT value FROM sync_meta WHERE key='cutover.predecessorPath'",
          )
          .pluck()
          .get() as string | undefined;
        if (ownRaw && ownPath) {
          const own = JSON.parse(ownRaw) as { deviceId: string };
          const reviewed = journal.captures
            .slice(1)
            .find(
              (row) =>
                row.deviceId === own.deviceId && row.originalPath === ownPath,
            );
          if (reviewed)
            source.sqlite
              .prepare(
                "UPDATE sync_meta SET value=? WHERE key='cutover.predecessor'",
              )
              .run(
                JSON.stringify({
                  deviceId: own.deviceId,
                  fingerprint: reviewed.rejoinFingerprint,
                }),
              );
        }
        const predecessors = journal.captures.slice(1).map((row) => ({
          deviceId: row.deviceId,
          fingerprint: row.rejoinFingerprint,
          groupId: row.groupId,
        }));
        const birth = readRecoveryCertificate(folder, secret);
        const cutoverIds = [
          ...new Set([
            ...(birth ? [birth.migrationId] : []),
            ...knownRelocationIds(folder, secret, binding),
          ]),
        ];
        const decision = {
          version: 1,
          kind: 'reviewed-contribution',
          id: journal.id,
          groupId: binding.groupId,
          locationId: binding.locationId,
          createdAt: new Date().toISOString(),
          reviewedLedgerDigest: preview.ledgerDigest,
          appliedLedgerDigest: currentLedgerProof(source.sqlite).ledgerDigest,
          predecessors,
          cutoverIds,
          reinstatedDevices: input.allowPredecessorRejoin
            ? predecessors.map((row) => row.deviceId)
            : [],
        };
        const payload = encryptAndSign(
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
        source.sqlite
          .prepare('INSERT INTO sync_contribution_receipts VALUES (?,?,?,?)')
          .run(
            journal.id,
            payload,
            binding.groupId,
            decision.appliedLedgerDigest,
          );
      })
      .immediate();
    journal.phase = 'applied';
    saveRecoveryJournal(recoveryDirectory(source, input.id), journal, secret);
    publishContributionReceipts(source.sqlite, folder);
  } finally {
    stage.close();
  }
  return recoveryPreview(source, input.id, secret);
}
