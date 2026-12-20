import type { WindowContext } from '../window/window-context';
import type { LocalSyncStatus } from '../../shared/ipc-types';
import { assertApplicationPermission } from './application-access';

export function syncGetStatus(ctx: WindowContext): LocalSyncStatus {
  assertApplicationPermission(ctx, 'ledgerUse');
  const syncFolder = ctx.settingsRepo.getSetting('localSync.syncFolder');
  const status = ctx.localSyncOrchestrator?.getStatus();
  return { enabled: !!syncFolder, state: status?.state ?? 'stopped', lastExportAt: status?.lastExportAt ?? null,
    lastImportAt: status?.lastImportAt ?? null, pendingConflicts: status?.pendingConflicts ?? 0,
    lastError: status?.lastError ?? null, syncFolder, staleReason: status?.staleReason ?? null, delivery: status?.delivery };
}

export async function syncExportNow(ctx: WindowContext) {
  assertApplicationPermission(ctx, 'ledgerUse');
  const orchestrator = ctx.localSyncOrchestrator;
  const result = orchestrator?.exportNow() ?? { bundleId: null, changesetCount: 0, attachmentCount: 0 };
  const files = await orchestrator?.syncAttachments();
  assertApplicationPermission(ctx, 'ledgerUse');
  return { ...result, attachmentCount: files?.exported ?? 0 };
}

export async function syncImportNow(ctx: WindowContext) {
  assertApplicationPermission(ctx, 'ledgerUse');
  const orchestrator = ctx.localSyncOrchestrator;
  const result = orchestrator?.importAll() ?? { bundlesProcessed: 0, changesetsApplied: 0, conflictsQueued: 0, bundlesSkipped: 0, attachmentsImported: 0 };
  const files = await orchestrator?.syncAttachments();
  assertApplicationPermission(ctx, 'ledgerUse');
  return { ...result, attachmentsImported: files?.imported ?? 0 };
}
