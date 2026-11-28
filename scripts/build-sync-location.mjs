import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const root = process.cwd();
const output = path.join(root, 'out/sync-native');
fs.mkdirSync(output, { recursive: true });
if (process.platform === 'darwin') {
  execFileSync(
    '/usr/bin/xcrun',
    [
      'clang',
      '-fobjc-arc',
      '-framework',
      'Foundation',
      '-arch',
      process.arch === 'arm64' ? 'arm64' : 'x86_64',
      'native/sync-location/location.m',
      '-o',
      path.join(output, 'fidra-location'),
    ],
    { stdio: 'inherit' },
  );
  execFileSync(
    '/usr/bin/codesign',
    ['--force', '--sign', '-', path.join(output, 'fidra-location')],
    { stdio: 'inherit' },
  );
} else if (process.platform === 'win32')
  execFileSync(
    path.join(
      process.env.SystemRoot ?? 'C:\\Windows',
      'Microsoft.NET/Framework64/v4.0.30319/csc.exe',
    ),
    [
      '/nologo',
      '/target:exe',
      '/platform:x64',
      '/reference:System.Web.Extensions.dll',
      `/out:${path.join(output, 'fidra-location.exe')}`,
      'native/sync-location/location.cs',
    ],
    { stdio: 'inherit' },
  );
else
  fs.writeFileSync(
    path.join(output, 'unsupported.json'),
    JSON.stringify({ platform: process.platform }),
  );
