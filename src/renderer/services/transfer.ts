import type { TransactionRow } from '../../shared/ipc-types';

export function transferCategory(type: TransactionRow['type']): string {
  return type === 'income' ? 'Internal transfer in' : 'Internal transfer out';
}

export function indexTransferCounterparts(transactions: TransactionRow[]): Map<string, TransactionRow> {
  const pairs = new Map<string, TransactionRow[]>();
  for (const row of transactions) {
    if (!row.linked_id) continue;
    const pair = pairs.get(row.linked_id);
    if (pair) pair.push(row);
    else pairs.set(row.linked_id, [row]);
  }

  const counterparts = new Map<string, TransactionRow>();
  for (const pair of pairs.values()) {
    if (pair.length !== 2 || pair[0].type === pair[1].type) continue;
    counterparts.set(pair[0].id, pair[1]);
    counterparts.set(pair[1].id, pair[0]);
  }
  return counterparts;
}
