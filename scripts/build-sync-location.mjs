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
} else if (process.platform === 'win32') {
  const windows = process.env.SystemRoot ?? 'C:\\Windows';
  const framework = path.join(windows, 'Microsoft.NET/Framework64/v4.0.30319');
  const gac = path.join(
    windows,
    'Microsoft.NET/assembly/GAC_MSIL/System.Web.Extensions',
  );
  const reference = [
    path.join(framework, 'System.Web.Extensions.dll'),
    ...(fs.existsSync(gac)
      ? fs
          .readdirSync(gac)
          .map((name) => path.join(gac, name, 'System.Web.Extensions.dll'))
      : []),
  ].find((file) => fs.existsSync(file));
  if (!reference)
    throw new Error(
      'The Windows build requires the .NET Framework System.Web.Extensions reference.',
    );
  execFileSync(
    path.join(framework, 'csc.exe'),
    [
      '/nologo',
      '/target:exe',
      '/platform:x64',
      `/reference:${reference}`,
      `/out:${path.join(output, 'fidra-location.exe')}`,
      path.join(root, 'native', 'sync-location', 'location.cs'),
    ],
    { stdio: 'inherit' },
  );
} else
  fs.writeFileSync(
    path.join(output, 'unsupported.json'),
    JSON.stringify({ platform: process.platform }),
  );
