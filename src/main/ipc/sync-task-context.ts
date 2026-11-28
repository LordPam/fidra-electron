import type { IpcMainInvokeEvent } from 'electron';
import { resolveContext } from './context-resolver';
import { getWindowManager } from '../window/window-manager';
import { assertApplicationPermission } from '../services/application-access';
import type { RecoverySource } from '../sync/recovery-database';
const pending = new Set<string>();
export async function exclusiveSyncTask<T>(
  event: IpcMainInvokeEvent,
  action: () => T | Promise<T>,
): Promise<T> {
  const key = resolveContext(event).databaseId;
  if (pending.has(key))
    throw new Error(
      'Another sync review operation is still running. Wait for it to finish.',
    );
  pending.add(key);
  try {
    return await action();
  } finally {
    pending.delete(key);
  }
}
export function syncTaskSource(
  event: IpcMainInvokeEvent,
  administrator: boolean,
  exclusiveWindow = false,
): { source: RecoverySource; passphrase: string } {
  const ctx = resolveContext(event);
  const permission = administrator ? 'teamAdministration' : 'ledgerUse';
  const actor = assertApplicationPermission(ctx, permission);
  if (actor.kind !== 'team' || !ctx.localSyncPassphrase)
    throw new Error('Sign in to this team account before continuing.');
  const verifyAccess = () => {
    const current = resolveContext(event);
    const signed = assertApplicationPermission(current, permission);
    if (
      current !== ctx ||
      signed.kind !== 'team' ||
      signed.id !== actor.id ||
      !current.localSyncPassphrase
    )
      throw new Error('The active account or signed-in person changed.');
    if (
      exclusiveWindow &&
      getWindowManager().otherWindowsWithFile(event.sender.id, ctx.dbPath)
        .length
    )
      throw new Error(
        'Close other windows using this ledger before committing the sync change.',
      );
  };
  verifyAccess();
  return {
    source: {
      sqlite: ctx.sqlite,
      databaseId: ctx.databaseId,
      dbPath: ctx.dbPath,
      actorId: actor.id,
      actorName: actor.name,
      verifyAccess,
    },
    passphrase: ctx.localSyncPassphrase,
  };
}
