import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';

async function goToPlanned(window: Page): Promise<void> {
  await window.locator('a[href="#/planned"]').click();
  await expect(window.getByRole('heading', { name: 'Planned' })).toBeVisible({ timeout: 20_000 });
}

async function addPlanned(
  window: Page,
  description: string,
  activity: string,
  frequency: 'Once' | 'Monthly' = 'Once',
): Promise<void> {
  await window.getByRole('button', { name: 'Add Planned', exact: true }).click();
  const dialog = window.getByRole('dialog', { name: 'Add Planned Transaction' });
  await dialog.getByPlaceholder('0.00').fill('25.00');
  await dialog.getByPlaceholder('Description').fill(description);
  await dialog.getByPlaceholder('Activity').fill(activity);

  if (frequency !== 'Once') {
    await dialog.getByRole('combobox').last().click();
    await window.getByRole('option', { name: frequency }).click();
  }

  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(window.getByRole('dialog', { name: 'Add Planned Transaction' })).toHaveCount(0);
  await expect(window.getByText(description)).toBeVisible({ timeout: 20_000 });
}

test('groups planned transactions by activity and bulk edits selected groups', async ({ window }) => {
  await goToPlanned(window);
  await addPlanned(window, 'Coach hire', 'Winter trip');
  await addPlanned(window, 'Hotel deposit', 'Winter trip');
  await addPlanned(window, 'Dinner venue', 'Annual dinner');

  await expect(window.locator('tr[data-activity-group="Annual dinner"]')).toBeVisible();
  await expect(window.locator('tr[data-activity-group="Winter trip"]')).toBeVisible();

  const coachRow = window.locator('tr').filter({ hasText: 'Coach hire' });
  const hotelRow = window.locator('tr').filter({ hasText: 'Hotel deposit' });
  await expect(coachRow.getByRole('cell', { name: '−£25.00', exact: true })).toBeVisible();
  await coachRow.click();
  // Control-click is the native context-menu gesture on macOS; use the platform
  // multi-select modifier here. Ctrl keyboard shortcuts are covered below.
  await hotelRow.click({ modifiers: ['Meta'] });
  await expect(window.getByRole('button', { name: 'Edit 2 Groups' })).toBeVisible();

  await window.keyboard.press('e');
  const bulkDialog = window.getByRole('dialog', { name: /Bulk Edit \(2 planned groups\)/ });
  await expect(bulkDialog).toBeVisible();
  await bulkDialog.getByLabel('Change description').click();
  await bulkDialog.getByLabel('New description').fill('Winter trip booking');
  await bulkDialog.getByLabel('Change amount').click();
  await bulkDialog.getByLabel('New amount').fill('30.50');
  await bulkDialog.getByLabel('Change notes').click();
  await bulkDialog.getByLabel('New notes').fill('Updated together');
  await bulkDialog.getByRole('button', { name: 'Apply Changes' }).click();

  const updatedRows = window.locator('tr').filter({ hasText: 'Winter trip booking' });
  await expect(updatedRows).toHaveCount(2);
  await expect(updatedRows.nth(0)).toContainText('30.50');
  await expect(updatedRows.nth(1)).toContainText('30.50');
});

test('modifier shortcuts duplicate and delete planned groups', async ({ window }) => {
  await goToPlanned(window);
  await addPlanned(window, 'Single booking', 'Training');

  await window.locator('tr').filter({ hasText: 'Single booking' }).click();
  await window.keyboard.press('Control+d');
  const bookingRows = window.locator('tr').filter({ hasText: 'Single booking' });
  await expect(bookingRows).toHaveCount(2);

  await window.keyboard.press('Control+Delete');
  await expect(bookingRows).toHaveCount(1);
});

test('instance shortcuts warn before acting on the linked recurring group', async ({ window }) => {
  await goToPlanned(window);
  await addPlanned(window, 'Monthly storage', 'Equipment', 'Monthly');

  const groupRow = window.locator('tr').filter({ hasText: 'Monthly storage' }).first();
  await groupRow.locator('td').first().click();
  const instance = window.locator('tr[data-planned-instance]').first();
  await expect(instance).toBeVisible();
  await instance.click();

  await window.keyboard.press('Control+d');
  const duplicateWarning = window.getByTestId('planned-group-warning');
  await expect(duplicateWarning).toContainText('Duplicate the whole planned group?');
  await expect(duplicateWarning).toContainText('all its linked occurrences');
  await duplicateWarning.getByRole('button', { name: 'Cancel' }).click();

  await window.keyboard.press('Control+Delete');
  const deleteWarning = window.getByTestId('planned-group-warning');
  await expect(deleteWarning).toContainText('Delete the whole planned group?');
  await deleteWarning.getByRole('button', { name: 'Cancel' }).click();

  await groupRow.dblclick();
  await expect(window.getByRole('alert')).toContainText('propagate to every occurrence');
});

test('planned transfer dialogs describe their actions and save the selected destination', async ({ window }) => {
  await window.evaluate(async () => {
    await window.api.createSheet('transfer-savings', 'Savings');
    await window.api.createSheet('transfer-reserve', 'Reserve');
  });
  await goToPlanned(window);

  await window.getByRole('button', { name: 'Add Planned', exact: true }).click();
  const add = window.getByRole('dialog', { name: 'Add Planned Transaction' });
  await expect(add).toHaveAccessibleDescription(/transfer between accounts/);
  await add.getByRole('button', { name: 'Transfer', exact: true }).click();
  await add.getByPlaceholder('Description').fill('Planned reserve transfer');
  await add.getByPlaceholder('0.00').fill('25.00');
  await add.getByRole('combobox').first().click();
  await window.getByRole('option', { name: 'General', exact: true }).click();
  await add.getByRole('combobox').nth(1).click();
  await window.getByRole('option', { name: 'Savings', exact: true }).click();
  await add.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(add).toBeHidden();

  const row = window.getByRole('row').filter({ hasText: 'Planned reserve transfer' }).first();
  await row.dblclick();
  const edit = window.getByRole('dialog', { name: 'Edit Planned Transaction' });
  await expect(edit).toHaveAccessibleDescription(/Change the details or schedule/);
  const destination = edit.getByRole('combobox').nth(1);
  await expect(destination).toHaveText('Savings');
  await destination.click();
  await window.getByRole('option', { name: 'Reserve', exact: true }).click();
  await edit.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(edit).toBeHidden();
  await expect.poll(() => window.evaluate(async () =>
    (await window.api.getPlannedTemplates()).find((plan) => plan.description === 'Planned reserve transfer')?.transfer_target_sheet
  )).toBe('Reserve');

  await row.click({ button: 'right' });
  await window.getByRole('menuitem', { name: 'Convert to Transaction' }).click();
  const convert = window.getByRole('dialog', { name: 'Convert Planned to Transaction' });
  await expect(convert).toHaveAccessibleDescription(/before recording it in the ledger/);
  await convert.getByRole('button', { name: 'Add Transaction', exact: true }).click();
  await expect.poll(() => window.evaluate(async () =>
    (await window.api.getTransactions())
      .filter((entry) => entry.description === 'Planned reserve transfer')
      .map(({ sheet, type, linked_id }) => ({ sheet, type, linked_id }))
      .sort((first, second) => first.type.localeCompare(second.type))
  )).toEqual([
    { sheet: 'General', type: 'expense', linked_id: expect.any(String) },
    { sheet: 'Reserve', type: 'income', linked_id: expect.any(String) },
  ]);
});

test('a planned transfer appears on both accounts and once in All Sheets', async ({ window }) => {
  await window.evaluate(async () => {
    await window.api.createSheet('visibility-savings', 'Savings');
    await window.api.createSheet('visibility-reserve', 'Reserve');
  });
  await goToPlanned(window);

  const selector = window.getByTestId('sidebar-sheet-selector');
  const selectAccount = async (name: string) => {
    await selector.click();
    await window.getByRole('option', { name, exact: true }).click();
  };

  await selectAccount('Savings');
  await window.getByRole('button', { name: 'Add Planned', exact: true }).click();
  const dialog = window.getByRole('dialog', { name: 'Add Planned Transaction' });
  await dialog.getByRole('button', { name: 'Transfer', exact: true }).click();
  await dialog.getByPlaceholder('Description').fill('Move money to savings');
  await dialog.getByPlaceholder('0.00').fill('25.00');
  await dialog.getByRole('combobox').first().click();
  await window.getByRole('option', { name: 'General', exact: true }).click();
  await dialog.getByRole('combobox').nth(1).click();
  await window.getByRole('option', { name: 'Savings', exact: true }).click();
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();

  const transfer = window.getByRole('row').filter({ hasText: 'Move money to savings' });
  const net = window.getByText('Net Planned', { exact: true }).locator('..');
  await expect(transfer.getByRole('cell').nth(1)).toHaveText('Move money to savings');
  await expect(transfer.getByRole('cell').nth(2)).toHaveText('General');
  await expect(transfer.getByRole('cell').nth(3)).toHaveText('+£25.00');
  await expect(net).toContainText('+£25.00');

  await selectAccount('General');
  await expect(transfer.getByRole('cell').nth(2)).toHaveText('Savings');
  await expect(transfer.getByRole('cell').nth(3)).toHaveText('−£25.00');
  await expect(net).toContainText('-£25.00');

  await selectAccount('All Sheets');
  await expect(transfer).toHaveCount(1);
  await expect(transfer.getByRole('cell').nth(2)).toHaveText('General → Savings');
  await expect(transfer.getByRole('cell').nth(3)).toHaveText('£25.00');
  await expect(net).toContainText('£0.00');

  await selectAccount('Reserve');
  await expect(transfer).toHaveCount(0);
});

test('a planned transfer in Transactions projects both sides and records one linked pair', async ({ window }) => {
  await window.evaluate(async () => {
    const now = new Date().toISOString();
    const date = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    await window.api.createSheet('savings', 'Savings');
    await window.api.createSheet('reserve', 'Reserve');
    await window.api.savePlannedTemplate({
      id: 'planned-move',
      description: 'Savings top-up',
      amount: '25.00',
      start_date: date,
      type: 'expense',
      frequency: 'once',
      target_sheet: 'General',
      transfer_target_sheet: 'Savings',
      category: null,
      party: null,
      activity: null,
      notes: null,
      end_date: null,
      occurrence_count: null,
      skipped_dates: '[]',
      fulfilled_dates: '[]',
      version: 1,
      created_at: now,
    });
    await window.api.saveTransaction({
      id: 'unpaired-receipt',
      description: 'Unpaired transfer receipt',
      amount: '5.00',
      date,
      type: 'income',
      status: '--',
      sheet: 'Reserve',
      category: null,
      party: null,
      reference: null,
      activity: null,
      notes: null,
      linked_id: 'missing-pair',
      version: 1,
      created_at: now,
      modified_at: null,
      modified_by: null,
    });
  });

  await window.locator('a[href="#/transactions"]').click();
  await window.getByTitle('Show planned transactions').click();
  const selector = window.getByTestId('sidebar-sheet-selector');
  const selectAccount = async (name: string) => {
    await selector.click();
    await window.getByRole('option', { name, exact: true }).click();
  };
  const transfer = window.getByRole('row').filter({ hasText: 'Savings top-up' });
  const projected = window.getByText('Projected', { exact: true }).locator('..');
  await selectAccount('All Sheets');
  await expect(transfer).toHaveCount(2);
  await expect(projected).toContainText('£5.00');

  await selectAccount('General');
  await expect(transfer).toHaveCount(1);
  await expect(transfer.getByRole('cell', { name: 'Internal transfer out', exact: true })).toBeVisible();
  await expect(transfer.getByRole('cell', { name: 'Savings', exact: true })).toBeVisible();
  await expect(transfer.getByRole('cell', { name: '−£25.00', exact: true })).toBeVisible();

  await selectAccount('Reserve');
  await expect(transfer).toHaveCount(0);
  const unpaired = window.getByRole('row').filter({ hasText: 'Unpaired transfer receipt' });
  await expect(unpaired.getByRole('cell', { name: 'Internal transfer in', exact: true })).toBeVisible();
  await expect(unpaired.getByRole('cell', { name: 'Account unavailable', exact: true })).toBeVisible();

  await selectAccount('Savings');
  await expect(transfer).toHaveCount(1);
  await expect(transfer.getByRole('cell', { name: 'Internal transfer in', exact: true })).toBeVisible();
  await expect(transfer.getByRole('cell', { name: 'General', exact: true })).toBeVisible();
  await expect(projected).toContainText('£25.00');

  await transfer.dblclick();
  const convert = window.getByRole('dialog', { name: 'Convert Planned to Transaction' });
  await expect(convert).toContainText('Transfer from General');
  await convert.getByRole('button', { name: 'Add Transaction', exact: true }).click();
  await expect(convert).toBeHidden();
  await expect(transfer.getByRole('cell', { name: 'Auto', exact: true })).toBeVisible();

  const posted = await window.evaluate(async () => (await window.api.getTransactions())
    .filter((row) => row.description === 'Savings top-up'));
  expect(posted).toHaveLength(2);
  expect(posted[0].linked_id).toBeTruthy();
  expect(posted[1].linked_id).toBe(posted[0].linked_id);
  await expect(transfer.getByRole('cell', { name: 'General', exact: true })).toBeVisible();

  await window.getByTitle(/^Undo: Record planned transfer/).click();
  await expect(transfer.getByRole('cell', { name: 'Planned', exact: true })).toBeVisible();
  await expect.poll(() => window.evaluate(async () => (await window.api.getTransactions())
    .filter((row) => row.description === 'Savings top-up').length)).toBe(0);
  await window.getByTitle(/^Redo: Record planned transfer/).click();
  await expect(transfer.getByRole('cell', { name: 'Auto', exact: true })).toBeVisible();
});
