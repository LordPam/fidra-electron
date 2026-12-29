import type { PlannedTemplateRow } from '../../shared/ipc-types';
import { expandTemplate, type PlannedInstance } from '../../shared/forecast';
import type { PlannedFlow } from '../domain/models';

export const UNASSIGNED_ACTIVITY = 'No activity';

export function plannedFlowOnSheet(template: PlannedTemplateRow, sheet: string): PlannedFlow | null {
  const destination = template.transfer_target_sheet;
  if (sheet === 'All Sheets') return destination ? 'transfer' : template.type;
  if (sheet === template.target_sheet) return destination ? 'expense' : template.type;
  if (sheet === destination) return 'income';
  return null;
}

export interface ProjectedPlannedInstance extends PlannedInstance {
  counterpartSheet: string | null;
}

export function projectPlannedRows(
  templates: PlannedTemplateRow[],
  currentSheet: string,
  horizonDate: string,
): ProjectedPlannedInstance[] {
  const allSheets = currentSheet === 'All Sheets';
  const rows: ProjectedPlannedInstance[] = [];
  for (const template of templates) {
    const flow = plannedFlowOnSheet(template, currentSheet);
    if (!flow) continue;
    const destination = template.transfer_target_sheet;
    for (const instance of expandTemplate(template, horizonDate)) {
      if (!destination || allSheets || currentSheet === template.target_sheet) {
        rows.push({
          ...instance,
          counterpartSheet: destination,
          transaction: destination ? { ...instance.transaction, type: 'expense' } : instance.transaction,
        });
      }
      if (destination && (allSheets || currentSheet === destination)) {
        rows.push({
          ...instance,
          counterpartSheet: template.target_sheet,
          transaction: {
            ...instance.transaction,
            id: `${instance.transaction.id}-in`,
            type: 'income',
            sheet: destination,
          },
        });
      }
    }
  }
  return rows;
}

export interface PlannedActivityGroup<T> {
  activity: string;
  items: T[];
}

/**
 * Planned templates are presented as activity-led groups. Named activities are
 * sorted alphabetically and the unassigned bucket stays at the end.
 */
export function groupPlannedByActivity<T>(
  items: T[],
  getTemplate: (item: T) => PlannedTemplateRow,
): PlannedActivityGroup<T>[] {
  const groups = new Map<string, T[]>();

  for (const item of items) {
    const activity = getTemplate(item).activity?.trim() || UNASSIGNED_ACTIVITY;
    const group = groups.get(activity);
    if (group) group.push(item);
    else groups.set(activity, [item]);
  }

  return Array.from(groups, ([activity, groupItems]) => ({ activity, items: groupItems }))
    .sort((a, b) => {
      if (a.activity === UNASSIGNED_ACTIVITY) return 1;
      if (b.activity === UNASSIGNED_ACTIVITY) return -1;
      return a.activity.localeCompare(b.activity, undefined, { sensitivity: 'base' });
    });
}

/** True when an edit applies to more than one linked planned occurrence. */
export function plannedGroupHasMultipleInstances(
  template: PlannedTemplateRow,
  visibleInstanceCount: number,
): boolean {
  if (visibleInstanceCount > 1) return true;
  if (template.frequency === 'once') return false;
  return template.occurrence_count !== 1;
}
