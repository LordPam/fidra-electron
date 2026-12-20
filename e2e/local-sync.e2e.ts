import fs from 'node:fs';
import path from 'node:path';
import {
  _electron as electron,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import type { TransactionRow } from '../src/shared/ipc-types';
import { test, expect } from './fixtures';

const passphrase = 'synthetic-sync-acceptance-secret';

test('legacy accounts without team IDs repair through Settings and the stale member reconnects without replacement accounts', async ({ app, window }) => {
  test.setTimeout(180_000);
  const fixture = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../out/legacy-team-e2e/fixture.json'), 'utf8')) as {
    dbPath: string; peerDbPath: string; old: string; shared: string; ownId: string; peerId: string;
  };
  const openExisting = async (dbPath: string, email: string) => {
    const next = app.waitForEvent('window'); await window.evaluate((file) => window.api.createWindow(file), dbPath);
    const page = await next; await page.waitForLoadState('domcontentloaded');
    expect(await page.evaluate((email) => window.api.localAuthSignIn({ email, password: 'admin-password' }), email)).toMatchObject({ success: true });
    await page.reload(); await expect(page.getByRole('button', { name: 'Sign Out', exact: true }).first()).toBeVisible();
    return page;
  };
  const owner = await openExisting(fixture.dbPath, 'owner@example.test');
  await owner.locator('a[href="#/settings"]').click();
  await owner.getByRole('button', { name: 'Repair sync folder', exact: true }).click();
  const repair = owner.getByRole('dialog', { name: 'Repair sync folder', exact: true });
  await app.evaluate(({ dialog }, selected) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selected] }); }, fixture.shared);
  await repair.getByRole('button', { name: 'Choose shared folder', exact: true }).click();
  await repair.getByRole('button', { name: 'Check folder and missing exports', exact: true }).click();
  await expect(repair.getByText('Existing team verified', { exact: true })).toBeVisible();
  await repair.getByLabel('This is the same shared OneDrive folder used by my team.', { exact: true }).check();
  await repair.getByRole('button', { name: 'Copy missing exports and reconnect', exact: true }).click();
  await expect(repair.getByText('Folder repaired. This account is connected to the selected team folder.', { exact: true })).toBeVisible();
  expect(await owner.evaluate(() => window.api.getDbPath())).toBe(fixture.dbPath);
  expect(await owner.evaluate(() => window.api.localSyncGetConfig())).toMatchObject({ deviceId: fixture.ownId, syncFolder: fixture.shared });
  await repair.getByRole('button', { name: 'Close', exact: true }).first().click();
  const peer = await openExisting(fixture.peerDbPath, 'partner@example.test');
  await peer.locator('a[href="#/settings"]').click();
  await peer.getByRole('button', { name: 'Configure', exact: true }).click();
  await peer.getByRole('button', { name: 'Choose mailbox location', exact: true }).click();
  await peer.getByRole('button', { name: 'Reconnect this computer', exact: true }).click();
  await expect.poll(async () => (await peer.evaluate(() => window.api.localSyncGetStatus())).delivery.folderBound).toBe(true);
  await expect.poll(async () => (await peer.evaluate(() => window.api.getTransactions())).some((row) => row.id === 'missed')).toBe(true);
  expect(await peer.evaluate(() => window.api.getDbPath())).toBe(fixture.peerDbPath);
  expect(await peer.evaluate(() => window.api.localSyncGetConfig())).toMatchObject({ deviceId: fixture.peerId, syncFolder: fixture.shared });
  await saveEntry(peer, 'peer-after-legacy-upgrade'); await peer.evaluate(() => window.api.localSyncExportNow());
  await expect.poll(async () => {
    await owner.evaluate(() => window.api.localSyncImportNow());
    return (await owner.evaluate(() => window.api.getTransactions())).some((row) => row.id === 'peer-after-legacy-upgrade');
  }).toBe(true);
  await peer.close(); await owner.close();
});

test('administrator repairs a wrong folder through Settings while keeping the same account and device', async ({ app, window, userHome }) => {
  test.setTimeout(120_000);
  // Native folder choosers resolve provider paths. Match that behavior in the
  // synthetic dialog response instead of passing macOS /var or Windows DOS aliases.
  const sandbox = fs.realpathSync(userHome);
  const wrong = path.join(sandbox, 'unmanaged-old-folder');
  const shared = path.join(sandbox, 'real-shared-folder');
  fs.mkdirSync(wrong);
  expect(await window.evaluate((folder) => window.api.folderRepairPrepare(folder), wrong)).toMatchObject({ success: false });
  expect(await window.evaluate((syncFolder) => window.api.localSyncConfigure({ syncFolder, passphrase: 'synthetic-sync-acceptance-secret' }), wrong)).toMatchObject({ success: true });
  expect(await window.evaluate(() => window.api.localAuthCreateFirstAdmin({
    name: 'Repair Admin', email: 'repair@example.test', password: 'admin-password', syncPassphrase: 'synthetic-sync-acceptance-secret',
  }))).toMatchObject({ success: true });
  await saveEntry(window, 'before-folder-mismatch');
  await window.evaluate(() => window.api.localSyncExportNow());
  fs.cpSync(wrong, shared, { recursive: true });
  const originalManifest = fs.readFileSync(path.join(wrong, '.fidra-sync'));
  await saveEntry(window, 'sent-to-wrong-folder');
  await window.evaluate(() => window.api.localSyncExportNow());
  const oldExports = fs.readdirSync(path.join(wrong, 'sync')).filter((name) => name.endsWith('.bundle'));
  expect(oldExports.some((name) => !fs.existsSync(path.join(shared, 'sync', name)))).toBe(true);
  const originalPath = await window.evaluate(() => window.api.getDbPath());
  const originalDevice = (await window.evaluate(() => window.api.localSyncGetConfig()))?.deviceId;
  await window.reload();
  await window.locator('a[href="#/settings"]').click();
  await window.getByRole('button', { name: 'Repair sync folder', exact: true }).click();
  const dialog = window.getByRole('dialog', { name: 'Repair sync folder', exact: true });
  await expect(dialog).toBeVisible();
  await app.evaluate(({ dialog: nativeDialog }, selected) => {
    nativeDialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selected] });
  }, shared);
  await dialog.getByRole('button', { name: 'Choose shared folder', exact: true }).click();
  await dialog.getByRole('button', { name: 'Check folder and missing exports', exact: true }).click();
  await expect(dialog.getByText('Existing team verified', { exact: true })).toBeVisible();
  await expect(dialog.getByText(/retire/i)).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Copy missing exports and reconnect', exact: true })).toBeDisabled();
  await dialog.getByLabel('This is the same shared OneDrive folder used by my team.', { exact: true }).check();
  await dialog.getByRole('button', { name: 'Copy missing exports and reconnect', exact: true }).click();
  await expect(dialog.getByText('Folder repaired. This account is connected to the selected team folder.', { exact: true })).toBeVisible();
  expect(await window.evaluate(() => window.api.getDbPath())).toBe(originalPath);
  expect(await window.evaluate(() => window.api.localSyncGetConfig())).toMatchObject({ deviceId: originalDevice, syncFolder: shared });
  expect((await window.evaluate(() => window.api.getTransactions())).find((entry) => entry.id === 'sent-to-wrong-folder')?.amount).toBe('19.50');
  expect(fs.readFileSync(path.join(shared, '.fidra-sync'))).toEqual(originalManifest);
  for (const name of oldExports) expect(fs.readFileSync(path.join(shared, 'sync', name))).toEqual(fs.readFileSync(path.join(wrong, 'sync', name)));
  expect((await window.evaluate(() => window.api.localSyncGetStatus())).delivery.folderBound).toBe(true);
  await dialog.getByRole('button', { name: 'Close', exact: true }).first().click();
});

async function saveEntry(window: Page, id: string): Promise<void> {
  const row: TransactionRow = {
    id,
    sheet: 'General',
    date: '2026-11-26',
    description: `Sync acceptance ${id}`,
    amount: '19.50',
    type: 'expense',
    status: 'pending',
    category: null,
    party: null,
    reference: null,
    activity: null,
    notes: null,
    linked_id: null,
    version: 1,
    created_at: '2026-11-26T12:00:00Z',
    modified_at: null,
    modified_by: null,
  };
  await window.evaluate((entry) => window.api.saveTransaction(entry), row);
}

const missingMailboxScenario =
  process.platform === 'win32'
    ? 'startup with a missing mailbox preserves local work and retries retained exports'
    : 'a missing mailbox stays missing while local work is saved and retained exports retry';

test(missingMailboxScenario, async ({ app, window, userHome }) => {
  const folder = path.join(userHome, 'mailbox');
  const parked = path.join(userHome, 'parked-mailbox');
  fs.mkdirSync(folder);
  expect(
    await window.evaluate((config) => window.api.localSyncConfigure(config), {
      syncFolder: folder,
      passphrase,
    }),
  ).toMatchObject({ success: true });
  await saveEntry(window, 'before-disappearance');
  await window.evaluate(() => window.api.localSyncExportNow());
  const originalBundles = fs
    .readdirSync(path.join(folder, 'sync'))
    .filter((name) => name.endsWith('.bundle'));
  expect(originalBundles.length).toBeGreaterThan(0);
  let restarted: ElectronApplication | undefined;
  let page = window;
  try {
    if (process.platform === 'win32') {
      // Windows keeps the watched directory open. Exercise the original incident:
      // the saved mailbox vanishes between launches, before startup can recreate it.
      await app.close();
      fs.renameSync(folder, parked);
      restarted = await electron.launch({
        args: ['.', `--user-data-dir=${path.join(userHome, 'userData')}`],
        cwd: path.resolve(__dirname, '..'),
        env: {
          ...process.env,
          HOME: userHome,
          USERPROFILE: userHome,
          FIDRA_E2E: '1',
        },
      });
      page = await restarted.firstWindow();
      await page.getByRole('heading', { name: 'Dashboard' }).waitFor();
    } else {
      fs.renameSync(folder, parked);
    }
    await saveEntry(page, 'during-disappearance');
    await page.evaluate(() => window.api.localSyncExportNow());
    expect(fs.existsSync(folder)).toBe(false);
    expect(
      (await page.evaluate(() => window.api.getTransactions())).find(
        (entry) => entry.id === 'during-disappearance',
      )?.amount,
    ).toBe('19.50');
    expect(
      (await page.evaluate(() => window.api.localSyncGetStatus())).lastError,
    ).toBeTruthy();
    fs.renameSync(parked, folder);
    expect(
      await page.evaluate((config) => window.api.localSyncConfigure(config), {
        syncFolder: folder,
        passphrase,
      }),
    ).toMatchObject({ success: true });
    await page.evaluate(() => window.api.localSyncExportNow());
    const recovered = fs
      .readdirSync(path.join(folder, 'sync'))
      .filter((name) => name.endsWith('.bundle'));
    expect(recovered.length).toBeGreaterThan(originalBundles.length);
    for (const name of originalBundles) expect(recovered).toContain(name);
    expect(
      (await page.evaluate(() => window.api.localSyncGetStatus())).delivery
        ?.folderBound,
    ).toBe(true);
  } finally {
    await restarted?.close();
  }
});

test('delivery evidence is visible without claiming a peer received the data', async ({
  window,
  userHome,
}) => {
  const folder = path.join(userHome, 'mailbox');
  fs.mkdirSync(folder);
  expect(
    await window.evaluate((config) => window.api.localSyncConfigure(config), {
      syncFolder: folder,
      passphrase,
    }),
  ).toMatchObject({ success: true });
  await window.locator('a[href="#/settings"]').click();
  await expect(window.getByText('Configured', { exact: true })).toBeVisible();
  await expect(
    window.getByText('Delivery evidence', { exact: true }),
  ).toBeVisible();
  await expect(
    window.getByText(
      'No other device has been identified yet. Peer delivery is unverified.',
      { exact: true },
    ),
  ).toBeVisible();
});

test('snapshot onboarding publishes a separate complete ledger and preserves an existing target', async ({
  window,
  app,
  userHome,
}) => {
  const folder = path.join(userHome, 'mailbox');
  fs.mkdirSync(folder);
  expect(
    await window.evaluate((config) => window.api.localSyncConfigure(config), {
      syncFolder: folder,
      passphrase,
    }),
  ).toMatchObject({ success: true });
  await saveEntry(window, 'snapshot-entry');
  expect(
    await window.evaluate(() => window.api.localSyncCreateSnapshot()),
  ).toMatchObject({ success: true });
  const protectedPath = path.join(userHome, 'valuable.fdra');
  fs.writeFileSync(protectedPath, 'existing valuable file');
  expect(
    await window.evaluate((opts) => window.api.localSyncJoinGroup(opts), {
      syncFolder: folder,
      passphrase,
      newDbPath: protectedPath,
    }),
  ).toMatchObject({ success: false });
  expect(fs.readFileSync(protectedPath, 'utf8')).toBe('existing valuable file');
  const joinedPath = path.join(userHome, 'joined.fdra');
  expect(
    await window.evaluate((opts) => window.api.localSyncJoinGroup(opts), {
      syncFolder: folder,
      passphrase,
      newDbPath: joinedPath,
    }),
  ).toMatchObject({ success: true });
  const nextWindow = app.waitForEvent('window');
  await window.evaluate((file) => window.api.createWindow(file), joinedPath);
  const peer = await nextWindow;
  await peer.getByRole('heading', { name: 'Dashboard' }).waitFor();
  expect(
    (await peer.evaluate(() => window.api.getTransactions())).find(
      (entry) => entry.id === 'snapshot-entry',
    )?.amount,
  ).toBe('19.50');
});

test('administrator reviews and publishes recovery into a separate mailbox through the native dialog', async ({
  app,
  window,
  userHome,
}) => {
  const old = path.join(userHome, 'old-mailbox');
  const destination = path.join(userHome, 'recovered-mailbox');
  fs.mkdirSync(old);
  fs.mkdirSync(destination);
  expect(await window.evaluate(() => window.api.recoveryList())).toMatchObject({
    success: false,
  });
  expect(
    await window.evaluate(
      (syncFolder) =>
        window.api.localSyncConfigure({
          syncFolder,
          passphrase: 'synthetic-sync-acceptance-secret',
        }),
      old,
    ),
  ).toMatchObject({ success: true });
  expect(
    await window.evaluate(() =>
      window.api.localAuthCreateFirstAdmin({
        name: 'Recovery Admin',
        email: 'recovery@example.test',
        password: 'admin-password',
        syncPassphrase: 'synthetic-sync-acceptance-secret',
      }),
    ),
  ).toMatchObject({ success: true });
  await saveEntry(window, 'recovery-entry');
  const original = await window.evaluate(() => window.api.getDbPath());
  await window.reload();
  await window.locator('a[href="#/settings"]').click();
  await window
    .getByRole('button', { name: 'Review sync recovery', exact: true })
    .click();
  await window
    .getByRole('button', { name: 'Prepare private review', exact: true })
    .click();
  await expect(
    window.getByText(
      'Account totals include pending entries; rejected and planned entries are excluded.',
      { exact: true },
    ),
  ).toBeVisible();
  await expect(
    window.getByText('Ledger captured', { exact: false }),
  ).toBeVisible();
  expect(fs.readdirSync(destination)).toEqual([]);
  await app.evaluate(({ dialog }, selected) => {
    dialog.showOpenDialog = async () => ({
      canceled: false,
      filePaths: [selected],
    });
  }, destination);
  await window
    .getByRole('button', { name: 'Choose empty new mailbox', exact: true })
    .click();
  await window
    .getByLabel('Every old client is paused and will rejoin the new mailbox.', {
      exact: true,
    })
    .check();
  await window
    .getByLabel(
      'I have reviewed the account changes, file choices and missing-device decisions.',
      { exact: true },
    )
    .check();
  await window
    .getByRole('button', {
      name: 'Publish recovered account and mailbox',
      exact: true,
    })
    .click();
  await expect(
    window.getByRole('button', { name: 'Open recovered account', exact: true }),
  ).toBeVisible();
  expect(await window.evaluate(() => window.api.getDbPath())).toBe(original);
  expect(fs.existsSync(path.join(old, '.fidra-sync'))).toBe(true);
  expect(fs.existsSync(path.join(destination, '.fidra-sync'))).toBe(true);
  expect(
    (await window.evaluate(() => window.api.getTransactions())).find(
      (entry) => entry.id === 'recovery-entry',
    )?.amount,
  ).toBe('19.50');
  await window
    .getByRole('button', { name: 'Refresh review', exact: true })
    .click();
  await expect(
    window.getByRole('button', { name: 'Open recovered account', exact: true }),
  ).toBeVisible();
});

test('administrator moves the same mailbox and records a fresh device check through Settings', async ({
  app,
  window,
  userHome,
}) => {
  test.setTimeout(120_000);
  const old = path.join(userHome, 'old-mailbox');
  const destination = path.join(userHome, 'new-mailbox');
  fs.mkdirSync(old);
  fs.mkdirSync(destination);
  expect(
    await window.evaluate(
      (syncFolder) =>
        window.api.localSyncConfigure({
          syncFolder,
          passphrase: 'synthetic-sync-acceptance-secret',
        }),
      old,
    ),
  ).toMatchObject({ success: true });
  expect(
    await window.evaluate(() =>
      window.api.localAuthCreateFirstAdmin({
        name: 'Move Admin',
        email: 'move@example.test',
        password: 'admin-password',
        syncPassphrase: 'synthetic-sync-acceptance-secret',
      }),
    ),
  ).toMatchObject({ success: true });
  await saveEntry(window, 'move-entry');
  await window.reload();
  await window.locator('a[href="#/settings"]').click();
  await window.getByRole('button', { name: 'Configure', exact: true }).click();
  await window
    .getByText('Mailbox moves and device checks', { exact: true })
    .click();
  await app.evaluate(({ dialog }, selected) => {
    dialog.showOpenDialog = async () => ({
      canceled: false,
      filePaths: [selected],
    });
  }, destination);
  await window
    .getByRole('button', { name: 'Choose mailbox', exact: true })
    .click();
  await window
    .getByRole('button', { name: 'Prepare move to empty mailbox', exact: true })
    .click();
  await expect(
    window.getByText('Mailbox move · prepared', { exact: true }),
  ).toBeVisible();
  expect(fs.readdirSync(destination)).toEqual([]);
  await window
    .getByLabel(
      'All old clients are stopped; remaining devices will use the updated app and mailbox.',
      { exact: true },
    )
    .check();
  await window
    .getByRole('button', { name: 'Publish reviewed mailbox move', exact: true })
    .click();
  await expect(
    window.getByText('Mailbox move · published', { exact: true }),
  ).toBeVisible();
  await window
    .getByRole('button', { name: 'Request fresh peer checks', exact: true })
    .click();
  await expect(
    window.getByRole('cell', { name: /^Matching ledger and files/ }),
  ).toBeVisible();
  await window
    .getByRole('button', {
      name: 'Record reviewed device acceptance',
      exact: true,
    })
    .click();
  await expect(
    window.getByText('Mailbox move · complete', { exact: true }),
  ).toBeVisible();
  expect(
    (await window.evaluate(() => window.api.localSyncGetConfig()))?.syncFolder,
  ).toBe(destination);
  const found = await window.evaluate(() => window.api.localSyncFindFolder());
  expect(found.success).toBe(true);
  if (!found.success || !found.value.path)
    throw new Error('The saved mailbox was not found.');
  const actual = fs.statSync(found.value.path, { bigint: true });
  const expected = fs.statSync(destination, { bigint: true });
  expect([actual.dev, actual.ino]).toEqual([expected.dev, expected.ino]);
  expect(
    (await window.evaluate(() => window.api.getTransactions())).find(
      (entry) => entry.id === 'move-entry',
    )?.amount,
  ).toBe('19.50');
  expect(
    fs.readdirSync(old).some((name) => name.startsWith('.fidra-cutover-')),
  ).toBe(true);
});

test('late original edits are reviewed and applied to the recovered current account through native IPC', async ({
  app,
  window,
  userHome,
}) => {
  test.setTimeout(120_000);
  const old = path.join(userHome, 'old-mailbox');
  const destination = path.join(userHome, 'recovered-mailbox');
  fs.mkdirSync(old);
  fs.mkdirSync(destination);
  expect(
    await window.evaluate(
      (syncFolder) =>
        window.api.localSyncConfigure({
          syncFolder,
          passphrase: 'synthetic-sync-acceptance-secret',
        }),
      old,
    ),
  ).toMatchObject({ success: true });
  expect(
    await window.evaluate(() =>
      window.api.localAuthCreateFirstAdmin({
        name: 'Late Admin',
        email: 'late@example.test',
        password: 'admin-password',
        syncPassphrase: 'synthetic-sync-acceptance-secret',
      }),
    ),
  ).toMatchObject({ success: true });
  await saveEntry(window, 'before-recovery');
  const original = await window.evaluate(() => window.api.getDbPath());
  const review = await window.evaluate(() =>
    window.api.recoveryPrepare({ mailboxes: [], peerLedgers: [] }),
  );
  expect(review.success).toBe(true);
  if (!review.success) throw new Error(review.error);
  const published = await window.evaluate(
    (input) => window.api.recoveryPublish(input),
    {
      id: review.value.id,
      destinationFolder: destination,
      retiredDevices: [],
      confirmPausedClients: true,
      confirmReviewedChanges: true,
      reviewDigest: review.value.reviewDigest,
    },
  );
  expect(published.success).toBe(true);
  if (!published.success) throw new Error(published.error);
  await saveEntry(window, 'late-original');
  const nextWindow = app.waitForEvent('window');
  await window.evaluate(
    (file) => window.api.createWindow(file),
    published.value.publishedDbPath!,
  );
  const current = await nextWindow;
  await current.waitForLoadState('domcontentloaded');
  expect(
    await current.evaluate(() =>
      window.api.localAuthSignIn({
        email: 'late@example.test',
        password: 'admin-password',
      }),
    ),
  ).toMatchObject({ success: true });
  await current.reload();
  await current.locator('a[href="#/settings"]').click();
  await current
    .getByRole('button', { name: 'Review sync recovery', exact: true })
    .click();
  await current
    .getByText('Review purpose', { exact: false })
    .locator('select')
    .selectOption('contribution');
  await app.evaluate(({ dialog }, selected) => {
    dialog.showOpenDialog = async () => ({
      canceled: false,
      filePaths: [selected],
    });
  }, original);
  await current
    .getByRole('button', { name: 'Add peer ledger backups', exact: true })
    .click();
  await current
    .getByRole('button', { name: 'Prepare private review', exact: true })
    .click();
  await expect(
    current.getByText(
      'Account totals include pending entries; rejected and planned entries are excluded.',
      { exact: true },
    ),
  ).toBeVisible();
  await current
    .getByLabel('I have reviewed every account change and attachment choice.', {
      exact: true,
    })
    .check();
  await current
    .getByRole('button', {
      name: 'Apply reviewed contribution to current team',
      exact: true,
    })
    .click();
  await expect(
    current.getByText(
      'Reviewed contribution applied to this current team. Original accounts and files are retained.',
      { exact: true },
    ),
  ).toBeVisible();
  expect(
    (await current.evaluate(() => window.api.getTransactions())).find(
      (entry) => entry.id === 'late-original',
    )?.amount,
  ).toBe('19.50');
  expect(
    (await window.evaluate(() => window.api.getTransactions())).find(
      (entry) => entry.id === 'late-original',
    )?.amount,
  ).toBe('19.50');
  expect(await current.evaluate(() => window.api.getDbPath())).toBe(
    published.value.publishedDbPath,
  );
});


test('receipt catch-up keeps ledger IPC responsive and a settled retry preserves ciphertext', async ({ window, userHome }) => {
  test.setTimeout(120_000);
  const folder = path.join(fs.realpathSync(userHome), 'receipt-performance-mailbox');
  fs.mkdirSync(folder);
  expect(await window.evaluate((syncFolder) => window.api.localSyncConfigure({ syncFolder, passphrase: 'synthetic-sync-acceptance-secret' }), folder)).toMatchObject({ success: true });
  expect(await window.evaluate(() => window.api.localAuthCreateFirstAdmin({ name: 'Synthetic Admin', email: 'performance@example.test', password: 'admin-password', syncPassphrase: 'synthetic-sync-acceptance-secret' }))).toMatchObject({ success: true });
  await saveEntry(window, 'receipt-performance');
  for (let i = 0; i < 10; i++) {
    const file = path.join(userHome, `synthetic-receipt-${i}.txt`);
    fs.writeFileSync(file, `Synthetic acceptance receipt ${i}`);
    await window.evaluate(({ file, i }) => window.api.addAttachment('receipt-performance', file, `synthetic-${i}.txt`), { file, i });
  }
  const times = await window.evaluate(async () => {
    let finished = false;
    const transfer = window.api.localSyncExportNow().finally(() => { finished = true; });
    const latency: number[] = [];
    do {
      await new Promise((resolve) => setTimeout(resolve, 25));
      const start = performance.now();
      await window.api.getTransactions();
      latency.push(performance.now() - start);
    } while (!finished || latency.length < 8);
    await transfer;
    return latency;
  });
  expect(Math.max(...times)).toBeLessThan(1_000);
  const directory = path.join(folder, 'attachments');
  const before = Object.fromEntries(fs.readdirSync(directory).filter((name) => name.endsWith('.attachment')).map((name) => [name, fs.readFileSync(path.join(directory, name)).toString('base64')]));
  expect(Object.keys(before)).toHaveLength(10);
  await window.evaluate(() => window.api.localSyncExportNow());
  for (const [name, bytes] of Object.entries(before)) expect(fs.readFileSync(path.join(directory, name)).toString('base64')).toBe(bytes);
  expect((await window.evaluate(() => window.api.getTransactions())).some((row) => row.id === 'receipt-performance')).toBe(true);
});
