import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { idSchema, plannedTemplateBulkSaveSchema, plannedTemplateRowSchema, plannedTransferConversionSchema } from '../../shared/ipc-schemas';
import { expandTemplate } from '../../shared/forecast';
import { getPlannedTransferConversionRows } from '../../shared/planned-transfer';
import { transactionsDelete, transactionsSaveTransfer } from './transaction-operations';
import { assertSheetsExist } from './referential-integrity';
import { logPlannedCreated, logPlannedUpdated, logPlannedDeleted, logBulkPlannedSaved } from './audit-service';
import type { WindowContext } from '../window/window-context';
import { assertApplicationPermission } from './application-access';
import type { PlannedTemplateRow } from '../../shared/ipc-types';

function invoiceFieldsChanged(before: PlannedTemplateRow | null, after: PlannedTemplateRow) {
  return !before || before.start_date !== after.start_date || before.description !== after.description || before.amount !== after.amount;
}

/** Shared desktop/external application operations. Each entry validates before repository access. */
export function plannedGetAll(ctx: WindowContext) {
  assertApplicationPermission(ctx, 'ledgerUse');
  return ctx.repos.planned.getAll();
}

export function plannedSave(ctx: WindowContext, data: unknown) {
  assertApplicationPermission(ctx, 'ledgerUse');
  const validated = plannedTemplateRowSchema.parse(data);
  assertSheetsExist(ctx.sqlite, [
    { label: 'target sheet', sheet: validated.target_sheet },
    { label: 'transfer target sheet', sheet: validated.transfer_target_sheet },
  ]);
  const existing = ctx.plannedRepo.getById(validated.id);
  const result = ctx.sqlite.transaction(() => {
    const saved = ctx.repos.planned.save(validated);
    if (invoiceFieldsChanged(existing, saved)) ctx.repos.invoices.updateLinkedFromPlanned(
      saved.id, saved.start_date, saved.description, saved.amount,
    );
    return saved;
  })();
  if (existing) {
    logPlannedUpdated(ctx, existing, validated);
  } else {
    logPlannedCreated(ctx, validated);
  }
  return result;
}

export function plannedBulkSave(ctx: WindowContext, data: unknown) {
  assertApplicationPermission(ctx, 'ledgerUse');
  const validated = plannedTemplateBulkSaveSchema.parse(data);
  assertSheetsExist(ctx.sqlite, validated.flatMap((t) => [
    { label: 'target sheet', sheet: t.target_sheet },
    { label: 'transfer target sheet', sheet: t.transfer_target_sheet },
  ]));
  const existingMap = new Map(
    validated.map((tmpl) => [tmpl.id, ctx.plannedRepo.getById(tmpl.id)]),
  );
  const results = ctx.sqlite.transaction(() => {
    const saved = ctx.repos.planned.bulkSave(validated);
    for (const template of saved) {
      if (invoiceFieldsChanged(existingMap.get(template.id) ?? null, template)) ctx.repos.invoices.updateLinkedFromPlanned(
        template.id, template.start_date, template.description, template.amount,
      );
    }
    return saved;
  })();
  if (validated.length > 0) {
    let created = 0;
    let updated = 0;
    for (const tmpl of validated) {
      if (existingMap.get(tmpl.id)) updated++;
      else created++;
    }
    logBulkPlannedSaved(ctx, created, updated, validated.map((t) => t.id));
  }
  return results;
}

export function plannedDelete(ctx: WindowContext, id: unknown) {
  assertApplicationPermission(ctx, 'ledgerUse');
  const validId = idSchema.parse(id);
  const result = ctx.repos.planned.remove(validId);
  logPlannedDeleted(ctx, validId);
  return result;
}

export function plannedApplyTransferConversion(ctx: WindowContext, raw: unknown, action: unknown): void {
  assertApplicationPermission(ctx, 'ledgerUse');
  const conversion = plannedTransferConversionSchema.parse(raw);
  const direction = z.enum(['record', 'undo']).parse(action);
  const { template, occurrenceDate, linkedId } = conversion;
  const { expense, income, planAfter } = getPlannedTransferConversionRows(conversion);

  ctx.sqlite.transaction(() => {
    const plan = ctx.plannedRepo.getById(template.id);
    const pair = ctx.repos.transactions.getByLinkedId(linkedId);
    if (direction === 'record') {
      if (!isDeepStrictEqual(plan, template)) throw new Error('This plan changed. Reopen the occurrence to continue.');
      if (!expandTemplate(template, occurrenceDate, true).some((item) => item.instanceDate === occurrenceDate)) {
        throw new Error('This planned transfer occurrence is no longer available.');
      }
      if (pair.length || ctx.repos.transactions.getById(expense.id) || ctx.repos.transactions.getById(income.id)) {
        throw new Error('This transfer was already recorded.');
      }

      transactionsSaveTransfer(ctx, expense, income);
      if (planAfter) plannedSave(ctx, planAfter);
      else plannedDelete(ctx, template.id);
      return;
    }

    if (!isDeepStrictEqual(plan, planAfter) || pair.length !== 2 ||
      !isDeepStrictEqual(pair.find((entry) => entry.id === expense.id), expense) ||
      !isDeepStrictEqual(pair.find((entry) => entry.id === income.id), income)) {
      throw new Error('The plan or recorded transfer has changed and cannot be undone.');
    }
    // Attachments need their own Undo first so added files cannot be lost here.
    if (pair.some((entry) => ctx.repos.attachments.getForTransaction(entry.id).length > 0)) {
      throw new Error('Remove the transfer attachments before undoing the conversion.');
    }
    plannedSave(ctx, template);
    transactionsDelete(ctx, expense.id);
  })();
}
