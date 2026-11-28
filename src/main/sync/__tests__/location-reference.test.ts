import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { beforeAll, afterEach, describe, expect, it } from 'vitest';
import {
  inspectLocation,
  resolveLocation,
  assertProviderContinuity,
} from '../location-reference';
const directories: string[] = [];
beforeAll(() => {
  if (
    ['darwin', 'win32'].includes(process.platform) &&
    process.env.FIDRA_NATIVE_LOCATION_BUILT !== '1'
  )
    execFileSync(process.execPath, ['scripts/build-sync-location.mjs'], {
      cwd: process.cwd(),
      stdio: 'pipe',
    });
}, 30_000);
afterEach(() => {
  for (const folder of directories.splice(0))
    fs.rmSync(folder, { recursive: true, force: true });
});
describe('native mailbox location references', () => {
  it('pins provider registration independently of local path names', () => {
    const expected = {
      kind: 'registered' as const,
      identity: '1'.repeat(64),
      detail: 'test registration',
    };
    expect(() =>
      assertProviderContinuity(expected, {
        ...expected,
        name: 'Different display name',
        status: 'busy',
      }),
    ).not.toThrow();
    expect(() =>
      assertProviderContinuity(expected, {
        ...expected,
        identity: '2'.repeat(64),
      }),
    ).toThrow('domain changed');
    expect(() =>
      assertProviderContinuity(expected, {
        kind: 'unknown',
        detail: 'not observable',
      }),
    ).toThrow('cannot be verified');
    expect(() =>
      assertProviderContinuity(undefined, {
        kind: 'unknown',
        detail: 'unsupported API',
      }),
    ).not.toThrow();
  });
  it.skipIf(!['darwin', 'win32'].includes(process.platform))(
    'resolves the same moved directory while an unrelated directory occupies its previous path',
    () => {
      const root = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), 'fidra-location-')),
      );
      directories.push(root);
      const folder = path.join(root, "Mailbox 日本 user's folder");
      fs.mkdirSync(folder);
      const inspected = inspectLocation(folder, true);
      expect(inspected.error).toBeUndefined();
      expect(inspected.reference).toBeDefined();
      const moved = path.join(root, 'Moved mailbox');
      fs.renameSync(folder, moved);
      fs.mkdirSync(folder);
      const found = resolveLocation(inspected.reference!);
      expect(found.error).toBeUndefined();
      const actual = fs.statSync(found.path, { bigint: true });
      const expected = fs.statSync(moved, { bigint: true });
      const replacement = fs.statSync(folder, { bigint: true });
      expect([actual.dev, actual.ino]).toEqual([expected.dev, expected.ino]);
      expect(actual.ino).not.toBe(replacement.ino);
      expect(found.provider.detail).toMatch(/unverified|does not prove/);
    },
  );
  it('never treats another platform’s reference as a filesystem path', () => {
    expect(
      resolveLocation({ platform: 'other-platform', opaque: 'not-a-path' })
        .path,
    ).toBe('');
  });
});
