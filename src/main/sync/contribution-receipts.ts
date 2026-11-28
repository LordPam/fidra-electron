import type Database from 'better-sqlite3';
import { assertFolderBinding } from './folder-binding';
import { writeSyncFileExclusively } from './bundle-io';
export function ensureContributionReceipts(db: Database.Database): void {
  db.exec(
    'CREATE TABLE IF NOT EXISTS sync_contribution_receipts(id TEXT PRIMARY KEY,payload BLOB NOT NULL,group_id TEXT NOT NULL,applied_digest TEXT NOT NULL)',
  );
}
export function publishContributionReceipts(
  db: Database.Database,
  folder: string,
): void {
  if (
    !db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='sync_contribution_receipts'",
      )
      .get()
  )
    return;
  const binding = assertFolderBinding(db, folder);
  for (const row of db
    .prepare('SELECT id,payload,group_id FROM sync_contribution_receipts')
    .all() as { id: string; payload: Buffer; group_id: string }[])
    if (row.group_id === binding.groupId)
      writeSyncFileExclusively(
        folder,
        'receipts',
        `${row.id}.contribution`,
        row.payload,
      );
}
