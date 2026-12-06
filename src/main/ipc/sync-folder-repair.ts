import path from 'node:path';
import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { resolveContext } from './context-resolver';
import { exclusiveSyncTask, syncTaskSource } from './sync-task-context';
import { prepareFolderRepair, applyFolderRepair, latestFolderRepair } from '../sync/folder-repair';
import { getFolderBinding } from '../sync/folder-binding';

export function registerFolderRepairHandlers(reconnect: (event: IpcMainInvokeEvent, folder: string) => void): void {
  const handle = (channel: string, action: (event: IpcMainInvokeEvent, raw: unknown) => unknown) => {
    ipcMain.handle(channel, async (event, raw: unknown) => {
      try { return { success: true, value: await exclusiveSyncTask(event, () => action(event, raw)) }; }
      catch (error) { return { success: false, error: error instanceof Error ? error.message : String(error) }; }
    });
  };
  handle('localSync:folderRepairLatest', (event) => {
    const { source, passphrase } = syncTaskSource(event, true);
    return latestFolderRepair(source, passphrase);
  });
  handle('localSync:folderRepairPrepare', async (event, raw) => {
    const folder = z.string().min(1).max(4096).refine((value) => path.isAbsolute(value) && !value.includes('\0')).parse(raw);
    const { source, passphrase } = syncTaskSource(event, true, true);
    const ctx = resolveContext(event); const orchestrator = ctx.localSyncOrchestrator;
    if (getFolderBinding(source.sqlite)) orchestrator?.exportNow();
    const wasRunning = orchestrator?.isRunning();
    orchestrator?.stop();
    try { return await prepareFolderRepair(source, folder, passphrase); }
    catch (error) { if (wasRunning) orchestrator?.start(); throw error; }
  });
  handle('localSync:folderRepairApply', async (event, raw) => {
    const input = z.object({ id: z.string().uuid(), reviewDigest: z.string().regex(/^[a-f0-9]{64}$/), confirmSharedFolder: z.boolean() }).strict().parse(raw);
    const { source, passphrase } = syncTaskSource(event, true, true);
    resolveContext(event).localSyncOrchestrator?.stop();
    const result = await applyFolderRepair(source, input, passphrase);
    reconnect(event, result.destinationFolder);
    return result;
  });
  handle('localSync:folderRepairClose', (event) => {
    const { source } = syncTaskSource(event, true);
    if (!source.sqlite.prepare("SELECT 1 FROM sync_meta WHERE key='folder.repair.pending'").get()) {
      resolveContext(event).localSyncOrchestrator?.start();
    }
    return null;
  });
}
