import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { z } from 'zod';

export const providerEvidenceSchema = z
  .object({
    kind: z.enum(['registered', 'unknown', 'unregistered']),
    identity: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    name: z.string().max(512).optional(),
    status: z.string().max(100).optional(),
    detail: z.string().max(2000),
  })
  .strict()
  .refine(
    (value) => value.kind !== 'registered' || !!value.identity,
    'Registered provider evidence requires an identity',
  );
export const locationReferenceSchema = z
  .object({
    platform: z.string().max(30),
    opaque: z.string().min(1).max(131072),
  })
  .strict();
export type ProviderEvidence = z.infer<typeof providerEvidenceSchema>;
export type LocationReference = z.infer<typeof locationReferenceSchema>;
export interface LocationInspection {
  path: string;
  reference?: LocationReference;
  provider: ProviderEvidence;
  error?: string;
}
const nativeSchema = z
  .object({
    path: z.string().optional(),
    reference: z.string().optional(),
    provider: providerEvidenceSchema.optional(),
    error: z.string().optional(),
  })
  .strict();
const unknown = (detail: string): ProviderEvidence => ({
  kind: 'unknown',
  detail,
});
const cache = new Map<string, { at: number; value: LocationInspection }>();

function helperPath(): string {
  const name =
    process.platform === 'win32' ? 'fidra-location.exe' : 'fidra-location';
  const resources =
    typeof process.resourcesPath === 'string'
      ? path.join(process.resourcesPath, 'sync-native', name)
      : '';
  return resources && fs.existsSync(resources)
    ? resources
    : path.join(process.cwd(), 'out/sync-native', name);
}
function native(
  command: 'inspect' | 'resolve',
  value: string,
): LocationInspection {
  if (
    !['darwin', 'win32'].includes(process.platform) ||
    !fs.existsSync(helperPath())
  )
    return {
      path: command === 'inspect' ? value : '',
      provider: unknown(
        'Native folder recovery is unavailable on this build. Select the mailbox manually; cloud delivery remains unverified.',
      ),
    };
  try {
    const response = nativeSchema.parse(
      JSON.parse(
        execFileSync(helperPath(), [command, value], {
          encoding: 'utf8',
          timeout: 3000,
          maxBuffer: 262144,
          windowsHide: true,
        }),
      ),
    );
    return {
      path: response.path ?? '',
      reference: response.reference
        ? { platform: process.platform, opaque: response.reference }
        : undefined,
      provider:
        response.provider ??
        unknown('The folder registration could not be verified.'),
      error: response.error,
    };
  } catch {
    return {
      path: command === 'inspect' ? value : '',
      provider: unknown(
        'The native folder query failed. Cloud delivery remains unverified.',
      ),
    };
  }
}
export function inspectLocation(
  folder: string,
  fresh = false,
): LocationInspection {
  const key = path.resolve(folder);
  const old = cache.get(key);
  if (!fresh && old && Date.now() - old.at < 5000) return old.value;
  const value = native('inspect', key);
  cache.set(key, { at: Date.now(), value });
  return value;
}
export function resolveLocation(
  reference: LocationReference,
): LocationInspection {
  const checked = locationReferenceSchema.parse(reference);
  if (checked.platform !== process.platform)
    return {
      path: '',
      provider: unknown(
        'This folder reference belongs to another operating system. Select this computer’s local mailbox folder.',
      ),
    };
  return native('resolve', checked.opaque);
}

/** Provider registration is distinct from physical folder identity and upload.
 * Once a registered Windows domain was pinned, loss/change pauses transport.
 * Unsupported APIs remain explicitly unknown; path names are never evidence.
 */
export function assertProviderContinuity(
  expected: ProviderEvidence | undefined,
  actual: ProviderEvidence,
): void {
  if (
    expected?.kind === 'registered' &&
    (actual.kind !== 'registered' || actual.identity !== expected.identity)
  )
    throw new Error(
      'The registered cloud-provider domain changed or cannot be verified. Sync is paused; reconnect this computer to the verified mailbox.',
    );
}
