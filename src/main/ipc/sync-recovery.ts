import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ipcMain } from 'electron';
import { z } from 'zod';
import { resolveContext } from './context-resolver';
import { exclusiveSyncTask, syncTaskSource } from './sync-task-context';
import {
  prepareRecovery,
  recoveryPreview,
  resolveRecoveryChoice,
  chooseRecoveryAttachment,
  readRecoveryJournal,
} from '../sync/recovery-session';
import { applyRecoveryContribution } from '../sync/recovery-contribution';
import { SYNCED_TABLES } from '../sync/crr-schema';
import { publishRecovery } from '../sync/recovery-publication';
import type { IpcMainInvokeEvent } from 'electron';

const uuid = z.string().uuid();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const file = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => path.isAbsolute(value) && !value.includes('\0'));
const sourceFor = (event: IpcMainInvokeEvent, publishing = false) =>
  syncTaskSource(event, true, publishing);
export function registerRecoveryHandlers(): void {
  const handle = <T>(
    channel: string,
    action: (event: IpcMainInvokeEvent, input: unknown) => T | Promise<T>,
  ) => {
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
  };
  handle('localSync:recoveryList', (event) => {
    const { source, passphrase } = sourceFor(event);
    const parent = path.join(
      os.homedir(),
      '.fidra',
      'recovery',
      source.databaseId,
    );
    if (!fs.existsSync(parent)) return [];
    return fs
      .readdirSync(parent)
      .filter((id) => uuid.safeParse(id).success)
      .flatMap((id) => {
        try {
          const journal = readRecoveryJournal(source, id, passphrase);
          return [{ id, createdAt: journal.createdAt, phase: journal.phase }];
        } catch {
          return [];
        } // Interrupted preparation without a valid journal has no review to resume.
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  });
  handle('localSync:recoveryPrepare', (event, raw) => {
    const input = z
      .object({
        mailboxes: z.array(file).max(20),
        peerLedgers: z.array(file).max(50),
        purpose: z.enum(['recovery', 'contribution']).optional(),
      })
      .strict()
      .parse(raw);
    const { source, passphrase } = sourceFor(event);
    // Drain this device's pending debounce before inventorying its mailbox.
    // Failed exports remain in the durable outbox and do not prevent recovery.
    resolveContext(event).localSyncOrchestrator?.exportNow();
    return prepareRecovery(source, input, passphrase);
  });
  handle('localSync:recoveryPreview', (event, raw) => {
    const id = uuid.parse(raw);
    const { source, passphrase } = sourceFor(event);
    return recoveryPreview(source, id, passphrase);
  });
  handle('localSync:recoveryResolve', (event, raw) => {
    const input = z
      .object({
        id: uuid,
        conflictId: uuid,
        choice: z.enum(['keep-local', 'accept-remote', 'delete-both']),
        reviewDigest: digest,
      })
      .strict()
      .parse(raw);
    const { source, passphrase } = sourceFor(event);
    return resolveRecoveryChoice(
      source,
      input.id,
      input.conflictId,
      input.choice,
      input.reviewDigest,
      passphrase,
    );
  });
  handle('localSync:recoveryAttachment', (event, raw) => {
    const input = z
      .object({
        id: uuid,
        attachmentId: z.string().min(1).max(200),
        hash: digest,
        reviewDigest: digest,
      })
      .strict()
      .parse(raw);
    const { source, passphrase } = sourceFor(event);
    return chooseRecoveryAttachment(
      source,
      input.id,
      input.attachmentId,
      input.hash,
      input.reviewDigest,
      passphrase,
    );
  });
  handle('localSync:recoveryPublish', (event, raw) => {
    const input = z
      .object({
        id: uuid,
        destinationFolder: file,
        retiredDevices: z.array(z.string().min(1).max(200)).max(200),
        confirmPausedClients: z.boolean(),
        confirmReviewedChanges: z.boolean(),
        reviewDigest: digest,
      })
      .strict()
      .parse(raw);
    const { source, passphrase } = sourceFor(event, true);
    return publishRecovery(source, input, passphrase);
  });
  handle('localSync:contributionApply', async (event, raw) => {
    const input = z
      .object({
        id: uuid,
        reviewDigest: digest,
        confirmReviewedChanges: z.boolean(),
        allowPredecessorRejoin: z.boolean(),
      })
      .strict()
      .parse(raw);
    const { source, passphrase } = sourceFor(event, true);
    const result = await applyRecoveryContribution(source, input, passphrase);
    const ctx = resolveContext(event);
    ctx.checkPersonnelSurvival([...SYNCED_TABLES]);
    ctx.sendToRenderer('localSync:dataChanged', { tables: [...SYNCED_TABLES] });
    ctx.localSyncOrchestrator?.exportNow();
    return result;
  });
}
