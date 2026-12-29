import type { PlannedTemplateRow, TransactionRow } from './ipc-types';

export interface PlannedTransferConversion {
  template: PlannedTemplateRow;
  occurrenceDate: string;
  entry: TransactionRow;
  incomeId: string;
  linkedId: string;
}

export function getPlannedTransferConversionRows(conversion: PlannedTransferConversion) {
  const { template, occurrenceDate, entry, incomeId, linkedId } = conversion;
  const destination = template.transfer_target_sheet;
  if (!destination) throw new Error('This plan is no longer an internal transfer.');

  const expense: TransactionRow = {
    ...entry,
    type: 'expense',
    status: 'approved',
    sheet: template.target_sheet,
    category: null,
    party: null,
    linked_id: linkedId,
  };
  const income: TransactionRow = {
    ...expense,
    id: incomeId,
    type: 'income',
    status: '--',
    sheet: destination,
  };
  const fulfilled: string[] = JSON.parse(template.fulfilled_dates);
  const planAfter = template.frequency === 'once' ? null : {
    ...template,
    fulfilled_dates: JSON.stringify([...fulfilled, occurrenceDate]),
    version: template.version + 1,
  };
  return { expense, income, planAfter };
}
