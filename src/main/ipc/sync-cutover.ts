import path from 'node:path';
import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { resolveContext } from './context-resolver';
import { exclusiveSyncTask, syncTaskSource } from './sync-task-context';
import { startLocalSyncAfterAuth } from './local-auth';
import {
  activeCutoverId,
  prepareRelocation,
  publishRelocation,
  refreshRelocation,
  followRelocation,
  relocationStatus,
  collectLateHistory,
  completeRelocation,
} from '../sync/mailbox-relocation';
import {
  recoveredCutoverStatus,
  completeRecoveredCutover,
  linkClosedPredecessor,
} from '../sync/recovery-cutover';
import { assertFolderBinding } from '../sync/folder-binding';
import { requestCutoverCheck } from '../sync/cutover-checks';
import type { RecoverySource } from '../sync/recovery-database';
import type { CutoverStatus } from '../../shared/sync-cutover-types';
const uuid = z.string().uuid();
const device = z.string().min(1).max(200);
const file = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => path.isAbsolute(value) && !value.includes('\0'));
function currentStatus(
  source: RecoverySource,
  secret: string,
  id?: string,
): CutoverStatus | null {
  const active = id ?? activeCutoverId(source);
  return active
    ? relocationStatus(source, active, secret)
    : recoveredCutoverStatus(source, secret);
}
function folder(source: RecoverySource): string {
  return source.sqlite
    .prepare("SELECT value FROM settings WHERE key='localSync.syncFolder'")
    .pluck()
    .get() as string;
}
function restart(event: IpcMainInvokeEvent): void {
  const ctx = resolveContext(event);
  ctx.localSyncOrchestrator?.stop();
  ctx.localSyncOrchestrator = null;
  startLocalSyncAfterAuth(ctx);
}
export function registerCutoverHandlers(): void {
  const handle = <T>(
    channel: string,
    action: (event: IpcMainInvokeEvent, input: unknown) => T | Promise<T>,
  ) =>
    ipcMain.handle(channel, async (event, input: unknown) => {
      try {
        return {
          success: true,
          value: await exclusiveSyncTask(event, () => action(event, input)),
        };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    });
  handle('localSync:cutoverStatus', (event, raw) => {
    const id = raw === undefined ? undefined : uuid.parse(raw);
    const { source, passphrase } = syncTaskSource(event, false);
    resolveContext(event).localSyncOrchestrator?.importAll();
    resolveContext(event).localSyncOrchestrator?.exportNow();
    return currentStatus(source, passphrase, id);
  });
  handle('localSync:replacementAccount', (event) => {
    const { source } = syncTaskSource(event, false);
    for (const key of [
      'recovery.published',
      'recovery.rejoined',
      'recovery.rejoinPending',
    ]) {
      const raw = source.sqlite
        .prepare('SELECT value FROM sync_meta WHERE key=?')
        .pluck()
        .get(key) as string | undefined;
      if (raw) {
        const record = JSON.parse(raw) as {
          newDbPath?: string;
          newPath?: string;
        };
        return record.newDbPath ?? record.newPath ?? null;
      }
    }
    return null;
  });
  handle('localSync:relocationPrepare', (event, raw) => {
    const input = z.object({ destinationFolder: file }).strict().parse(raw);
    const { source, passphrase } = syncTaskSource(event, true);
    resolveContext(event).localSyncOrchestrator?.exportNow();
    return prepareRelocation(source, input.destinationFolder, passphrase);
  });
  handle('localSync:relocationRefresh', (event, raw) => {
    const id = uuid.parse(raw);
    const { source, passphrase } = syncTaskSource(event, true);
    return refreshRelocation(source, id, passphrase);
  });
  handle('localSync:relocationPublish', async (event, raw) => {
    const input = z
      .object({
        id: uuid,
        reviewDigest: z.string().regex(/^[a-f0-9]{64}$/),
        retiredDevices: z.array(device).max(200),
        confirmOldClientsPaused: z.boolean(),
      })
      .strict()
      .parse(raw);
    const { source, passphrase } = syncTaskSource(event, true, true);
    const result = await publishRelocation(source, input, passphrase);
    restart(event);
    return result;
  });
  handle('localSync:relocationFollow', (event, raw) => {
    const destination = file.parse(raw);
    const { source, passphrase } = syncTaskSource(event, false, true);
    resolveContext(event).localSyncOrchestrator?.exportNow();
    const result = followRelocation(source, destination, passphrase);
    restart(event);
    return result;
  });
  handle('localSync:cutoverCheck', async (event, raw) => {
    const id = uuid.parse(raw);
    const { source, passphrase } = syncTaskSource(event, true, true);
    const status = currentStatus(source, passphrase);
    if (
      !status ||
      status.id !== id ||
      !['published', 'complete'].includes(status.phase)
    )
      throw new Error(
        'Publish or follow the reviewed mailbox before requesting peer checks.',
      );
    if (status.kind === 'relocation')
      await collectLateHistory(source, id, passphrase);
    const ctx = resolveContext(event);
    ctx.localSyncOrchestrator?.importAll();
    requestCutoverCheck(
      source.sqlite,
      folder(source),
      passphrase,
      assertFolderBinding(source.sqlite, folder(source)),
      id,
    );
    ctx.localSyncOrchestrator?.exportNow();
    return currentStatus(source, passphrase);
  });
  handle('localSync:cutoverComplete', async (event, raw) => {
    const input = z
      .object({
        id: uuid,
        retiredDevices: z.array(device).max(200),
        confirmOldClientsStopped: z.boolean(),
      })
      .strict()
      .parse(raw);
    const { source, passphrase } = syncTaskSource(event, true, true);
    const status = currentStatus(source, passphrase);
    if (!status || status.id !== input.id)
      throw new Error('The active mailbox cutover changed.');
    if (status.kind === 'relocation')
      await collectLateHistory(source, input.id, passphrase);
    const ctx = resolveContext(event);
    ctx.localSyncOrchestrator?.importAll();
    ctx.localSyncOrchestrator?.exportNow();
    return status.kind === 'relocation'
      ? completeRelocation(
          source,
          input.id,
          passphrase,
          input.retiredDevices,
          input.confirmOldClientsStopped,
        )
      : completeRecoveredCutover(
          source,
          passphrase,
          input.retiredDevices,
          input.confirmOldClientsStopped,
        );
  });
  handle('localSync:linkPredecessor', (event, raw) => {
    const selected = file.parse(raw);
    const { source, passphrase } = syncTaskSource(event, false, true);
    linkClosedPredecessor(source, selected, passphrase);
    resolveContext(event).localSyncOrchestrator?.exportNow();
    return currentStatus(source, passphrase);
  });
}
