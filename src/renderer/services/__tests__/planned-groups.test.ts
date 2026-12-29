import { describe, expect, it, vi } from 'vitest';
import { projectBalance } from '../../../shared/forecast';
import type { PlannedTemplateRow } from '../../../shared/ipc-types';
import {
  groupPlannedByActivity,
  plannedFlowOnSheet,
  projectPlannedRows,
  plannedGroupHasMultipleInstances,
  UNASSIGNED_ACTIVITY,
} from '../planned-groups';

function template(overrides: Partial<PlannedTemplateRow>): PlannedTemplateRow {
  return {
    id: crypto.randomUUID(),
    start_date: '2026-10-01',
    description: 'Planned item',
    amount: '10.00',
    type: 'expense',
    frequency: 'once',
    target_sheet: 'General',
    category: null,
    party: null,
    activity: null,
    notes: null,
    transfer_target_sheet: null,
    end_date: null,
    occurrence_count: null,
    skipped_dates: '[]',
    fulfilled_dates: '[]',
    version: 1,
    created_at: '2026-10-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('planned activity grouping', () => {
  it('groups named activities alphabetically and leaves unassigned last', () => {
    const items = [
      template({ activity: null, description: 'Loose' }),
      template({ activity: 'Winter trip', description: 'Coach' }),
      template({ activity: 'Annual dinner', description: 'Venue' }),
      template({ activity: 'Winter trip', description: 'Hotel' }),
    ];

    const groups = groupPlannedByActivity(items, (item) => item);

    expect(groups.map((group) => group.activity)).toEqual([
      'Annual dinner',
      'Winter trip',
      UNASSIGNED_ACTIVITY,
    ]);
    expect(groups[1].items.map((item) => item.description)).toEqual(['Coach', 'Hotel']);
  });
});

describe('planned account visibility', () => {
  it('shows one transfer in each involved scope with the appropriate cash-flow direction', () => {
    const transfer = template({ transfer_target_sheet: 'Savings' });

    expect(plannedFlowOnSheet(transfer, 'General')).toBe('expense');
    expect(plannedFlowOnSheet(transfer, 'Savings')).toBe('income');
    expect(plannedFlowOnSheet(transfer, 'All Sheets')).toBe('transfer');
    expect(plannedFlowOnSheet(transfer, 'Reserve')).toBeNull();
  });

  it('keeps ordinary plans scoped to their own account', () => {
    const income = template({ type: 'income' });

    expect(plannedFlowOnSheet(income, 'General')).toBe('income');
    expect(plannedFlowOnSheet(income, 'All Sheets')).toBe('income');
    expect(plannedFlowOnSheet(income, 'Savings')).toBeNull();
  });
});

describe('planned multi-instance warnings', () => {
  it('warns for recurring groups unless explicitly limited to one occurrence', () => {
    expect(plannedGroupHasMultipleInstances(template({ frequency: 'monthly' }), 1)).toBe(true);
    expect(plannedGroupHasMultipleInstances(template({ frequency: 'monthly', occurrence_count: 1 }), 1)).toBe(false);
    expect(plannedGroupHasMultipleInstances(template({ frequency: 'once' }), 2)).toBe(true);
  });
});

it('projects a single outgoing and incoming occurrence with stable IDs and zero combined impact', () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-28T12:00:00Z'));
  try {
    const transfer = template({ transfer_target_sheet: 'Savings' });
    const horizon = '2026-10-05';

    const combined = projectPlannedRows([transfer], 'All Sheets', horizon);
    const outgoing = projectPlannedRows([transfer], 'General', horizon);
    const incoming = projectPlannedRows([transfer], 'Savings', horizon);

    expect(combined).toEqual([...outgoing, ...incoming]);
    expect(combined).toHaveLength(2);
    expect(combined.map(({ counterpartSheet }) => counterpartSheet)).toEqual(['Savings', 'General']);
    expect(new Set(combined.map(({ transaction }) => transaction.id)).size).toBe(2);
    expect(projectBalance(0, outgoing, horizon)).toBe(-10);
    expect(projectBalance(0, incoming, horizon)).toBe(10);
    expect(projectBalance(0, combined, horizon)).toBe(0);
    expect(projectPlannedRows([transfer], 'Reserve', horizon)).toEqual([]);
    expect(projectPlannedRows([transfer], 'All Sheets', '2026-09-30')).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});
