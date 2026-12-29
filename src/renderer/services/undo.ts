import type { ActivityChange } from '../../shared/activity-change-types';
import type { TransactionRow, PlannedTemplateRow, AttachmentRow, SheetRow, InvoiceRow } from '../../shared/ipc-types';
import { useTransactionStore } from '../stores/transaction-store';
import { usePlannedStore } from '../stores/planned-store';
import { useSheetStore } from '../stores/sheet-store';
import { useCategoryStore } from '../stores/category-store';
import { useInvoiceStore } from '../stores/invoice-store';
import { useAttachmentSignal } from '../stores/attachment-signal';
import { useLedgerCleanupStore } from '../stores/ledger-cleanup-store';

export interface UndoCommand {
  id?: string;
  execute: () => Promise<void>;
  undo: () => Promise<void>;
  description: string;
}

export function createLedgerCleanupCommand(receipt: import('../../shared/ledger-cleanup-types').LedgerCleanupReceipt): UndoCommand {
  return { id: `ledger-cleanup:${receipt.id}`, description: receipt.label,
    execute: () => useLedgerCleanupStore.getState().changeHistory(receipt.id, 'redo'),
    undo: () => useLedgerCleanupStore.getState().changeHistory(receipt.id, 'undo') };
}

export function createAddTransferCommand(first: TransactionRow, second: TransactionRow): UndoCommand {
  const [expense, income] = first.type === 'expense' ? [first, second] : [second, first];
  return {
    description: `Add transfer: ${expense.description}`,
    execute: async () => {
      const result = await window.api.saveTransfer(expense, income);
      // Add both sides directly to the store (IPC already saved them)
      useTransactionStore.setState((state) => ({
        transactions: [result.expense, result.income, ...state.transactions],
        _generation: state._generation + 1,
      }));
    },
    undo: async () => {
      // Delete expense side — cascade will delete income side too
      await useTransactionStore.getState().removeTransaction(expense.id);
    },
  };
}

export function createAddTransactionCommand(transaction: TransactionRow): UndoCommand {
  return {
    description: `Add transaction: ${transaction.description}`,
    execute: async () => {
      await useTransactionStore.getState().addTransaction(transaction);
    },
    undo: async () => {
      await useTransactionStore.getState().removeTransaction(transaction.id);
    },
  };
}

export function createBulkAddTransactionsCommand(transactions: TransactionRow[]): UndoCommand {
  return {
    description: `Duplicate ${transactions.length} transaction${transactions.length !== 1 ? 's' : ''}`,
    execute: async () => {
      await useTransactionStore.getState().bulkRestore(transactions);
    },
    undo: async () => {
      await useTransactionStore.getState().bulkRemove(transactions.map((transaction) => transaction.id));
    },
  };
}

export function createEditTransferCommand(
  original: TransactionRow,
  updated: TransactionRow,
  counterpart: TransactionRow,
  updatedCounterpart: TransactionRow,
): UndoCommand {
  // The dialog can open either side, while IPC expects the expense first.
  const [oldExpense, oldIncome] = original.type === 'expense'
    ? [original, counterpart]
    : [counterpart, original];
  const [newExpense, newIncome] = original.type === 'expense'
    ? [updated, updatedCounterpart]
    : [updatedCounterpart, updated];
  return {
    description: `Edit transfer: ${updated.description}`,
    execute: async () => {
      await window.api.saveTransfer(newExpense, newIncome);
      await useTransactionStore.getState().silentRefresh();
    },
    undo: async () => {
      await window.api.saveTransfer(oldExpense, oldIncome);
      await useTransactionStore.getState().silentRefresh();
    },
  };
}

export function createEditTransactionCommand(
  oldTransaction: TransactionRow,
  newTransaction: TransactionRow,
): UndoCommand {
  return {
    description: `Edit transaction: ${newTransaction.description}`,
    execute: async () => {
      await useTransactionStore.getState().updateTransaction(newTransaction);
    },
    undo: async () => {
      await useTransactionStore.getState().restoreTransaction(oldTransaction);
    },
  };
}

export function createDeleteTransactionCommand(transaction: TransactionRow): UndoCommand {
  let capturedAttachments: AttachmentRow[] = [];
  let capturedCounterpart: TransactionRow | null = null;
  let capturedCounterpartAttachments: AttachmentRow[] = [];
  return {
    description: `Delete transaction: ${transaction.description}`,
    execute: async () => {
      const result = await useTransactionStore.getState().removeTransaction(transaction.id);
      capturedAttachments = result.deletedAttachments;
      capturedCounterpart = result.deletedCounterpart;
      capturedCounterpartAttachments = result.counterpartAttachments;
    },
    undo: async () => {
      await useTransactionStore.getState().restoreTransaction(transaction);
      if (capturedAttachments.length > 0) {
        await window.api.restoreAttachmentsForTransaction(capturedAttachments);
      }
      // Restore the transfer counterpart if one was cascade-deleted
      if (capturedCounterpart) {
        await useTransactionStore.getState().restoreTransaction(capturedCounterpart);
        if (capturedCounterpartAttachments.length > 0) {
          await window.api.restoreAttachmentsForTransaction(capturedCounterpartAttachments);
        }
      }
    },
  };
}

export function createBulkDeleteCommand(transactions: TransactionRow[]): UndoCommand {
  let capturedAttachments: Record<string, AttachmentRow[]> = {};
  return {
    description: `Delete ${transactions.length} transaction${transactions.length !== 1 ? 's' : ''}`,
    execute: async () => {
      const result = await useTransactionStore.getState().bulkRemove(transactions.map((t) => t.id));
      capturedAttachments = result.deletedAttachments;
    },
    undo: async () => {
      await useTransactionStore.getState().bulkRestore(transactions);
      const allAttachments = Object.values(capturedAttachments).flat();
      if (allAttachments.length > 0) {
        await window.api.restoreAttachmentsForTransaction(allAttachments);
      }
    },
  };
}

export function createBulkEditCommand(
  oldTransactions: TransactionRow[],
  newTransactions: TransactionRow[],
): UndoCommand {
  return {
    description: `Bulk edit: ${newTransactions.length} transaction${newTransactions.length !== 1 ? 's' : ''}`,
    execute: async () => {
      await useTransactionStore.getState().bulkUpdate(newTransactions);
    },
    undo: async () => {
      await useTransactionStore.getState().bulkUpdate(oldTransactions);
    },
  };
}

// Planned Template commands

export function createAddPlannedCommand(template: PlannedTemplateRow): UndoCommand {
  return {
    description: `Add planned: ${template.description}`,
    execute: async () => {
      await usePlannedStore.getState().addTemplate(template);
    },
    undo: async () => {
      await usePlannedStore.getState().removeTemplate(template.id);
    },
  };
}

export function createBulkAddPlannedCommand(templates: PlannedTemplateRow[]): UndoCommand {
  return {
    description: `Duplicate ${templates.length} planned group${templates.length !== 1 ? 's' : ''}`,
    execute: async () => {
      await usePlannedStore.getState().bulkUpdateTemplates(templates);
    },
    undo: async () => {
      await Promise.all(templates.map((template) => usePlannedStore.getState().removeTemplate(template.id)));
    },
  };
}

export function createEditPlannedCommand(
  oldTemplate: PlannedTemplateRow,
  newTemplate: PlannedTemplateRow,
): UndoCommand {
  return {
    description: `Edit planned: ${newTemplate.description}`,
    execute: async () => {
      await usePlannedStore.getState().updateTemplate(newTemplate);
    },
    undo: async () => {
      await usePlannedStore.getState().restoreTemplate(oldTemplate);
    },
  };
}

export function createBulkEditPlannedCommand(
  oldTemplates: PlannedTemplateRow[],
  newTemplates: PlannedTemplateRow[],
): UndoCommand {
  return {
    description: `Bulk edit: ${newTemplates.length} planned group${newTemplates.length !== 1 ? 's' : ''}`,
    execute: async () => {
      await usePlannedStore.getState().bulkUpdateTemplates(newTemplates);
    },
    undo: async () => {
      await usePlannedStore.getState().bulkUpdateTemplates(oldTemplates);
    },
  };
}

export function createDeletePlannedCommand(template: PlannedTemplateRow): UndoCommand {
  return {
    description: `Delete planned: ${template.description}`,
    execute: async () => {
      await usePlannedStore.getState().removeTemplate(template.id);
    },
    undo: async () => {
      await usePlannedStore.getState().restoreTemplate(template);
    },
  };
}

export function createBulkDeletePlannedCommand(templates: PlannedTemplateRow[]): UndoCommand {
  return {
    description: `Delete ${templates.length} planned group${templates.length !== 1 ? 's' : ''}`,
    execute: async () => {
      await Promise.all(templates.map((template) => usePlannedStore.getState().removeTemplate(template.id)));
    },
    undo: async () => {
      await usePlannedStore.getState().bulkUpdateTemplates(templates);
    },
  };
}

export function createConvertPlannedTransferCommand(
  template: PlannedTemplateRow,
  occurrenceDate: string,
  entry: TransactionRow,
): UndoCommand {
  const conversion = { template, occurrenceDate, entry, incomeId: crypto.randomUUID(), linkedId: crypto.randomUUID() };
  const apply = async (direction: 'record' | 'undo') => {
    const planned = usePlannedStore.getState();
    await planned.applyTransferConversion(conversion, direction);
    await Promise.all([useTransactionStore.getState().refreshAfterMutation(), planned.silentRefresh()]);
  };
  return {
    description: `Record planned transfer: ${template.description}`,
    execute: () => apply('record'),
    undo: () => apply('undo'),
  };
}

export function createConvertPlannedCommand(
  template: PlannedTemplateRow,
  updatedTemplate: PlannedTemplateRow | null,
  transaction: TransactionRow,
  linkedInvoice?: InvoiceRow,
): UndoCommand {
  return {
    description: `Convert planned: ${template.description}`,
    execute: async () => {
      await useTransactionStore.getState().addTransaction(transaction);
      if (updatedTemplate) {
        await usePlannedStore.getState().updateTemplate(updatedTemplate);
      } else {
        await usePlannedStore.getState().removeTemplate(template.id);
      }
      if (linkedInvoice) {
        await useInvoiceStore.getState().markPaid(linkedInvoice.id, transaction.id);
      }
    },
    undo: async () => {
      if (linkedInvoice) {
        await useInvoiceStore.getState().revertToDraft(linkedInvoice.id);
      }
      await useTransactionStore.getState().removeTransaction(transaction.id);
      await usePlannedStore.getState().restoreTemplate(template);
    },
  };
}

// Attachment commands

export function createAddAttachmentCommand(
  attachment: AttachmentRow,
  onRefresh: () => Promise<void>,
): UndoCommand {
  return {
    description: `Add attachment: ${attachment.filename}`,
    execute: async () => {
      await window.api.restoreAttachment(attachment);
      await onRefresh();
      useAttachmentSignal.getState().bump();
    },
    undo: async () => {
      await window.api.removeAttachment(attachment.id);
      await onRefresh();
      useAttachmentSignal.getState().bump();
    },
  };
}

export function createRemoveAttachmentCommand(
  attachment: AttachmentRow,
  onRefresh: () => Promise<void>,
): UndoCommand {
  return {
    description: `Remove attachment: ${attachment.filename}`,
    execute: async () => {
      await window.api.removeAttachment(attachment.id);
      await onRefresh();
      useAttachmentSignal.getState().bump();
    },
    undo: async () => {
      await window.api.restoreAttachment(attachment);
      await onRefresh();
      useAttachmentSignal.getState().bump();
    },
  };
}

// Sheet commands

/** A committed external operation is recorded on receipt; replay uses its guarded native history. */
export function createAiSheetCreationCommand(creation: import('../../shared/ai-sheet-types').AiSheetCreation): UndoCommand {
  return {
    id: `ai-sheet:${creation.receiptId}`,
    description: `Create sheet: ${creation.sheet.name}`,
    execute: () => useSheetStore.getState().changeAiSheetCreation(creation.receiptId, 'redo'),
    undo: () => useSheetStore.getState().changeAiSheetCreation(creation.receiptId, 'undo'),
  };
}

export function createAddSheetCommand(sheet: { id: string; name: string }): UndoCommand {
  return {
    description: `Add sheet: ${sheet.name}`,
    execute: async () => {
      await useSheetStore.getState().addSheet(sheet.id, sheet.name);
    },
    undo: async () => {
      await window.api.deleteSheetSimple(sheet.id);
      useSheetStore.setState((state) => ({
        sheets: state.sheets.filter((s) => s.id !== sheet.id),
      }));
    },
  };
}

export function createRenameSheetCommand(oldName: string, newName: string): UndoCommand {
  return {
    description: `Rename sheet: ${oldName} → ${newName}`,
    execute: async () => {
      await useSheetStore.getState().renameSheet(oldName, newName);
      await useTransactionStore.getState().loadAll();
    },
    undo: async () => {
      await useSheetStore.getState().renameSheet(newName, oldName);
      await useTransactionStore.getState().loadAll();
    },
  };
}

export function createReorderSheetsCommand(oldOrder: string[], newOrder: string[]): UndoCommand {
  return {
    description: 'Reorder sheets',
    execute: async () => {
      await useSheetStore.getState().reorderSheets(newOrder);
    },
    undo: async () => {
      await useSheetStore.getState().reorderSheets(oldOrder);
    },
  };
}

export function createMergeSheetCommand(
  sheet: SheetRow,
  mergeTarget: string,
  affectedTxs: TransactionRow[],
  affectedPlanned: PlannedTemplateRow[],
): UndoCommand {
  return {
    description: `Merge sheet: ${sheet.name} → ${mergeTarget}`,
    execute: async () => {
      await useSheetStore.getState().removeSheet(sheet.id, sheet.name, mergeTarget);
      await useTransactionStore.getState().loadAll();
    },
    undo: async () => {
      // Re-create the sheet
      await window.api.restoreSheetWithSort(sheet);
      // Reassign transactions back to original sheet
      if (affectedTxs.length > 0) {
        await window.api.bulkSaveTransactions(affectedTxs);
      }
      // Reassign planned templates back
      for (const p of affectedPlanned) {
        await window.api.savePlannedTemplate(p);
      }
      await useSheetStore.getState().loadAll();
      await useTransactionStore.getState().loadAll();
      await usePlannedStore.getState().loadAll();
    },
  };
}

export function createDeleteSheetWithDataCommand(
  sheet: SheetRow,
  deletedTxs: TransactionRow[],
  deletedPlanned: PlannedTemplateRow[],
  deletedAttachments: AttachmentRow[],
): UndoCommand {
  return {
    description: `Delete sheet: ${sheet.name}`,
    execute: async () => {
      await useSheetStore.getState().removeSheet(sheet.id, sheet.name);
      await useTransactionStore.getState().loadAll();
    },
    undo: async () => {
      // Re-create sheet
      await window.api.restoreSheetWithSort(sheet);
      // Restore transactions
      if (deletedTxs.length > 0) {
        await window.api.bulkSaveTransactions(deletedTxs);
      }
      // Restore planned templates
      for (const p of deletedPlanned) {
        await window.api.savePlannedTemplate(p);
      }
      // Restore attachments (files from .trash/)
      if (deletedAttachments.length > 0) {
        await window.api.restoreAttachmentsForTransaction(deletedAttachments);
      }
      await useSheetStore.getState().loadAll();
      await useTransactionStore.getState().loadAll();
      await usePlannedStore.getState().loadAll();
    },
  };
}

// CSV Import commands

export function createCsvImportCommand(importedTransactions: TransactionRow[]): UndoCommand {
  return {
    description: `Import ${importedTransactions.length} transaction${importedTransactions.length !== 1 ? 's' : ''} from CSV`,
    execute: async () => {
      await useTransactionStore.getState().bulkRestore(importedTransactions);
    },
    undo: async () => {
      await useTransactionStore.getState().bulkRemove(importedTransactions.map((t) => t.id));
    },
  };
}

// Category commands

export function createSetCategoriesCommand(
  type: 'income' | 'expense',
  oldNames: string[],
  newNames: string[],
): UndoCommand {
  return {
    description: `Update ${type} categories`,
    execute: async () => {
      await useCategoryStore.getState().setCategories(type, newNames);
    },
    undo: async () => {
      await useCategoryStore.getState().setCategories(type, oldNames);
    },
  };
}

// Activity commands

function createActivityChangeCommand(description: string, initial: ActivityChange, refreshNotes: () => Promise<void>): UndoCommand {
  let forward = initial;
  let inverse: ActivityChange | null = null;
  async function refresh() {
    const results = await Promise.allSettled([useTransactionStore.getState().silentRefresh(), usePlannedStore.getState().silentRefresh(), useInvoiceStore.getState().loadAll(), refreshNotes()]);
    if (results.some((result) => result.status === 'rejected')) console.warn('[activity] Change saved; a view needs refreshing.');
  }
  return {
    description,
    execute: async () => { inverse = await window.api.applyActivityChange(forward); await refresh(); },
    undo: async () => {
      if (!inverse) throw new Error('This activity change has not been applied.');
      forward = await window.api.applyActivityChange(inverse); await refresh();
    },
  };
}

export function createRenameActivityCommand(
  oldName: string, newName: string,
  oldTransactions: TransactionRow[], oldTemplates: PlannedTemplateRow[],
  oldNoteText: string | undefined, onRefreshNotes: () => Promise<void>,
): UndoCommand {
  return createActivityChangeCommand(`Rename activity: ${oldName} → ${newName}`, {
    transactions: oldTransactions.map((row) => ({ id: row.id, version: row.version, expectedActivity: oldName, activity: newName })),
    templates: oldTemplates.map((row) => ({ id: row.id, version: row.version, expectedActivity: oldName, activity: newName })),
    notes: oldNoteText === undefined || oldName === newName ? [] : [
      { name: oldName, expected: oldNoteText, text: null }, { name: newName, expected: null, text: oldNoteText },
    ],
  }, onRefreshNotes);
}

export function createDeleteActivityCommand(
  activityName: string, oldTransactions: TransactionRow[], oldTemplates: PlannedTemplateRow[],
  oldNoteText: string | undefined, onRefreshNotes: () => Promise<void>,
): UndoCommand {
  return createActivityChangeCommand(`Delete activity: ${activityName}`, {
    transactions: oldTransactions.map((row) => ({ id: row.id, version: row.version, expectedActivity: activityName, activity: null })),
    templates: oldTemplates.map((row) => ({ id: row.id, version: row.version, expectedActivity: activityName, activity: null })),
    notes: oldNoteText === undefined ? [] : [{ name: activityName, expected: oldNoteText, text: null }],
  }, onRefreshNotes);
}

export function createEditActivityNoteCommand(
  activityName: string,
  oldText: string,
  newText: string,
  onRefreshNotes: () => Promise<void>,
): UndoCommand {
  return {
    description: `Edit note: ${activityName}`,
    execute: async () => {
      if (newText) {
        await window.api.saveActivityNote(activityName, newText);
      } else {
        await window.api.deleteActivityNote(activityName);
      }
      await onRefreshNotes();
    },
    undo: async () => {
      if (oldText) {
        await window.api.saveActivityNote(activityName, oldText);
      } else {
        await window.api.deleteActivityNote(activityName);
      }
      await onRefreshNotes();
    },
  };
}

// Invoice commands

export function createDeleteInvoiceCommand(invoice: InvoiceRow): UndoCommand {
  return {
    description: `Delete invoice: ${invoice.invoice_number}`,
    execute: async () => {
      await useInvoiceStore.getState().remove(invoice.id);
    },
    undo: async () => {
      await useInvoiceStore.getState().save(invoice);
    },
  };
}

export interface MarkAsPaidContext {
  invoice: InvoiceRow;
  transaction: TransactionRow;
  /** For 'once' templates: the full template that was deleted. For recurring: the template before fulfilled_dates was modified. */
  templateBefore?: PlannedTemplateRow;
  /** For recurring templates: the template after fulfilled_dates was modified. */
  templateAfter?: PlannedTemplateRow;
  /** The invoice row after being marked paid (with snapshot set). */
  invoiceAfterPaid: InvoiceRow;
}

export function createMarkAsPaidCommand(ctx: MarkAsPaidContext): UndoCommand {
  return {
    description: `Mark paid: ${ctx.invoice.invoice_number}`,
    execute: async () => {
      await useTransactionStore.getState().addTransaction(ctx.transaction);
      await useInvoiceStore.getState().markPaid(ctx.invoice.id, ctx.transaction.id);

      if (ctx.templateBefore) {
        if (ctx.templateAfter) {
          // Recurring: update fulfilled_dates
          await usePlannedStore.getState().updateTemplate(ctx.templateAfter);
        } else {
          // Once: delete template
          await usePlannedStore.getState().removeTemplate(ctx.templateBefore.id);
        }
        // Save snapshot on invoice
        await useInvoiceStore.getState().save(ctx.invoiceAfterPaid);
      }
    },
    undo: async () => {
      // Revert invoice to draft (clears snapshot)
      await useInvoiceStore.getState().revertToDraft(ctx.invoice.id);

      // Delete the created transaction
      await useTransactionStore.getState().removeTransaction(ctx.transaction.id);

      // Restore planned template
      if (ctx.templateBefore) {
        if (ctx.templateAfter) {
          // Recurring: restore original fulfilled_dates
          await usePlannedStore.getState().restoreTemplate(ctx.templateBefore);
        } else {
          // Once: recreate deleted template
          await usePlannedStore.getState().restoreTemplate(ctx.templateBefore);
        }
      }
    },
  };
}

export function createRevertToDraftCommand(
  paidInvoice: InvoiceRow,
  linkedTransaction: TransactionRow | null,
  /** The template state before revert modified it (i.e. after mark-as-paid had changed it). */
  templateBeforeRevert?: PlannedTemplateRow,
  /** The template state after revert restored it. */
  templateAfterRevert?: PlannedTemplateRow,
): UndoCommand {
  return {
    description: `Revert to draft: ${paidInvoice.invoice_number}`,
    execute: async () => {
      await useInvoiceStore.getState().revertToDraft(paidInvoice.id);

      if (linkedTransaction) {
        await useTransactionStore.getState().removeTransaction(linkedTransaction.id);
      }

      // Restore template
      if (templateAfterRevert) {
        if (templateBeforeRevert) {
          await usePlannedStore.getState().updateTemplate(templateAfterRevert);
        } else {
          await usePlannedStore.getState().restoreTemplate(templateAfterRevert);
        }
      }
    },
    undo: async () => {
      // Re-mark as paid
      if (linkedTransaction) {
        await useTransactionStore.getState().addTransaction(linkedTransaction);
      }
      // Restore the paid invoice state (includes snapshot)
      await useInvoiceStore.getState().save(paidInvoice);

      // Restore template to its pre-revert state
      if (templateBeforeRevert) {
        await usePlannedStore.getState().updateTemplate(templateBeforeRevert);
      } else if (templateAfterRevert) {
        // Once template was recreated by revert, undo means re-delete it
        await usePlannedStore.getState().removeTemplate(templateAfterRevert.id);
      }
    },
  };
}

/** Applies the exact server-held draft. Undo is an atomic, version-checked batch. */
export function createReconciliationImportCommand(approval: import('../../shared/reconciliation-types').ReconciliationApproval): UndoCommand {
  const refresh = async () => {
    await Promise.all([useTransactionStore.getState().silentRefresh(), usePlannedStore.getState().silentRefresh()]);
  };
  return {
    id: `reconciliation:${approval.id}`,
    description: 'Import bank statement',
    execute: async () => { await window.api.approveAiProposal(approval); await refresh(); },
    undo: async () => { await window.api.undoAiImport(approval.id); await refresh(); },
  };
}
