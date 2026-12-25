import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEditTransferCommand } from '../../../src/renderer/services/undo';
import { useUndoStore } from '../../../src/renderer/stores/undo-store';
import type { TransactionRow } from '../../../src/shared/ipc-types';

afterEach(() => {
  useUndoStore.getState().clear();
  vi.unstubAllGlobals();
});

describe('createEditTransferCommand', () => {
  it.each(['expense', 'income'] as const)('saves, undoes, and redoes an edit from the %s side', async (side) => {
    const expense: TransactionRow = {
      id: 'out', type: 'expense', sheet: 'Current', status: 'approved',
      linked_id: 'transfer', amount: '10.00', date: '2026-12-19', description: 'Move funds',
      category: null, party: null, reference: null, activity: null, notes: null,
      version: 1, created_at: '2026-12-19T10:00:00Z', modified_at: null, modified_by: null,
    };
    const income: TransactionRow = { ...expense, id: 'in', type: 'income', sheet: 'Savings', status: '--' };
    const updatedExpense = { ...expense, amount: '12.00', version: 2 };
    const updatedIncome = { ...income, amount: '12.00', version: 2 };
    const saveTransfer = vi.fn(async (first: TransactionRow, second: TransactionRow) => {
      if (first.type !== 'expense' || second.type !== 'income') {
        throw new Error('Transfer must have one expense and one income');
      }
    });
    vi.stubGlobal('window', { api: { saveTransfer, getTransactions: async () => [] } });
    const command = side === 'expense'
      ? createEditTransferCommand(expense, updatedExpense, income, updatedIncome)
      : createEditTransferCommand(income, updatedIncome, expense, updatedExpense);

    const history = useUndoStore.getState();
    await history.execute(command);
    await history.undo();
    await history.redo();

    expect(saveTransfer.mock.calls).toEqual([
      [updatedExpense, updatedIncome],
      [expense, income],
      [updatedExpense, updatedIncome],
    ]);
  });
});
