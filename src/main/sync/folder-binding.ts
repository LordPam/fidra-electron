import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { encryptAndSign, verifyAndDecrypt } from './bundle-crypto';
import { assertSyncRootExists } from './bundle-io';
import { cutoverMarkerName } from './cutover-protocol';
import { inspectLocation, resolveLocation, assertProviderContinuity, providerEvidenceSchema, locationReferenceSchema } from './location-reference';
import { ensureOrganisationAuthority } from './organisation-authority';
import { verifyLegacyTeamUpgrade } from './legacy-team-identity';

const MANIFEST = '.fidra-sync';
const BINDING_KEY = 'folder.binding.v1';
const BOOTSTRAP_KEY = 'folder.bootstrap.v1';
const manifestSchema = z.object({
  version: z.union([z.literal(1), z.literal(2)]), groupId: z.string().uuid(), locationId: z.string().uuid(),
  createdAt: z.iso.datetime(),
  authorityPublicKey: z.string().min(1).max(4096).optional(), generation: z.number().int().positive().optional(),
  previousLocationId: z.string().uuid().optional(), migrationId: z.string().uuid().optional(),
}).strict().refine((value) => value.version === 1 || (!!value.authorityPublicKey && !!value.generation), 'Modern mailbox identity requires a signing authority and generation');
const rootSchema = z.object({ realPath: z.string().min(1), dev: z.string(), ino: z.string() }).strict();
const bindingSchema = z.object({
  version: z.literal(1), groupId: z.string().uuid(), locationId: z.string().uuid(),
  reference: locationReferenceSchema.optional(), provider: providerEvidenceSchema.optional(),
  authorityPublicKey: z.string().max(4096).optional(), migrationId: z.string().uuid().optional(), generation: z.number().int().positive().optional(),
  root: rootSchema, manifestHash: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type FolderManifest = z.infer<typeof manifestSchema>;
export type FolderBinding = z.infer<typeof bindingSchema>;

function hash(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function rootIdentity(folder: string): FolderBinding['root'] {
  assertSyncRootExists(folder);
  const stat = fs.statSync(folder, { bigint: true });
  return { realPath: fs.realpathSync(folder), dev: String(stat.dev), ino: String(stat.ino) };
}

function readMeta(db: Database.Database, key: string): string | undefined {
  return (db.prepare('SELECT value FROM sync_meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;
}

function writeMeta(db: Database.Database, key: string, value: string): void {
  db.prepare('INSERT INTO sync_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

function groupId(db: Database.Database): string | undefined {
  return (db.prepare("SELECT value FROM settings WHERE key = 'localSync.groupId'").get() as { value: string } | undefined)?.value;
}

function readManifestData(folder: string, passphrase: string): { manifest: FolderManifest; digest: string } {
  assertSyncRootExists(folder);
  const file = path.join(folder, MANIFEST);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16_384) throw new Error('Invalid sync-folder identity file.');
  const bytes = fs.readFileSync(file);
  return { manifest: manifestSchema.parse(JSON.parse(verifyAndDecrypt(bytes, passphrase).toString('utf8'))), digest: hash(bytes) };
}

export function readFolderManifest(folder: string, passphrase: string): FolderManifest {
  return readManifestData(folder, passphrase).manifest;
}

export function getFolderBinding(db: Database.Database): FolderBinding | null {
  const raw = readMeta(db, BINDING_KEY);
  return raw ? bindingSchema.parse(JSON.parse(raw)) : null;
}

/** Fast transport guard: the authenticated manifest's exact bytes are pinned locally.
 * This proves continuity of a selected local folder, not provider/cloud delivery.
 */
export function assertFolderIdentity(db: Database.Database, folder: string): FolderBinding {
  if (readMeta(db, 'folder.repair.pending')) throw new Error('Sync folder repair is pending. Open Repair sync folder to resume copying; local work is retained.');
  if (readMeta(db, 'recovery.published')) throw new Error('This ledger was replaced by reviewed recovery. Its old sync transport is paused; open the recovered account. Local changes remain on this device.');
  if (readMeta(db, 'recovery.rejoined') || readMeta(db, 'recovery.rejoinPending')) throw new Error('This predecessor account is paused after joining a recovered team. Open the joined account; retain this original for any later contribution review.');
  if (readMeta(db, 'recovery.pending')) throw new Error('Reviewed recovery reached its final commit. Old transport is paused; resume the saved recovery review to finish. Local work remains available.');
  const binding = getFolderBinding(db);
  if (!binding) throw new Error('This sync folder needs an identity upgrade. Sync is paused; existing history has been preserved.');
  const current = rootIdentity(folder);
  if (binding.provider?.kind === 'registered') assertProviderContinuity(binding.provider, inspectLocation(folder).provider);
  if (JSON.stringify(current) !== JSON.stringify(binding.root)) {
    throw new Error('The sync folder was replaced or moved. Reconnect Local Sync to verify its location.');
  }
  if (groupId(db) !== binding.groupId) throw new Error('The ledger and sync folder have different team identities. Sync is paused.');
  const file = path.join(folder, MANIFEST);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16_384
    || hash(fs.readFileSync(file)) !== binding.manifestHash) {
    throw new Error('The sync-folder identity file changed. Sync is paused for review.');
  }
  return binding;
}

/** All ordinary transport checks the per-location cutover gate before writes or imports. */
export function assertFolderBinding(db: Database.Database, folder: string): FolderBinding {
  const binding = assertFolderIdentity(db, folder);
  const pending = readMeta(db, 'relocation.pending');
  if (pending || fs.existsSync(path.join(folder, cutoverMarkerName(binding.locationId)))) throw new Error('A mailbox cutover is pending. Old transport is paused; open Local Sync settings to review and follow the authorised move. Local work is retained.');
  return binding;
}

/** Explicit reconnect only. Neither a matching name nor knowledge of a key adopts a team. */
export function bindExistingSyncFolder(db: Database.Database, folder: string, passphrase: string, options: { allowLegacyIdentityUpgrade?: boolean } = {}): FolderBinding {
  const identity = rootIdentity(folder);
  const { manifest, digest } = readManifestData(folder, passphrase);
  const expectedGroup = groupId(db);
  const previous = getFolderBinding(db);
  if (!expectedGroup && !previous && options.allowLegacyIdentityUpgrade) {
    verifyLegacyTeamUpgrade(db, folder, passphrase, { groupId: manifest.groupId, manifestHash: digest, authorityPublicKey: manifest.authorityPublicKey });
  } else if (!expectedGroup || manifest.groupId !== expectedGroup) {
    throw new Error('This folder does not match this ledger’s team. Join through a verified team invitation.');
  }
  if (previous && (previous.groupId !== manifest.groupId || previous.locationId !== manifest.locationId)) {
    throw new Error('This is a different team mailbox. An organisation relocation requires reviewed recovery.');
  }
  if (previous && previous.manifestHash !== digest) {
    throw new Error('The pinned mailbox identity changed. Reconnect cannot replace its administrator authority; use reviewed recovery.');
  }
  const location = inspectLocation(folder, true);
  if (previous?.provider?.kind === 'registered' && location.provider.kind !== 'registered') throw new Error('The selected folder’s cloud-provider registration cannot be verified. Choose its registered local mailbox location before reconnecting.');
  const binding: FolderBinding = {
    version: 1, groupId: manifest.groupId, locationId: manifest.locationId,
    root: identity, manifestHash: digest, reference: location.reference, provider: location.provider,
    authorityPublicKey: manifest.authorityPublicKey, generation: manifest.generation, migrationId: manifest.migrationId,
  };
  db.transaction(() => {
    if (!expectedGroup) db.prepare("INSERT INTO settings(key,value,scope) VALUES ('localSync.groupId',?,'org')").run(manifest.groupId);
    writeMeta(db, BINDING_KEY, JSON.stringify(binding));
  }).immediate();
  return binding;
}

export function enrichBoundLocation(db: Database.Database, folder: string, passphrase: string): void {
  const binding = assertFolderIdentity(db, folder);
  if (!binding.reference || !binding.provider || !binding.authorityPublicKey) bindExistingSyncFolder(db, folder, passphrase);
}

/** First-peer setup is explicit and restricted to an empty dedicated folder.
 * The local bootstrap journal makes retries reuse the original encrypted identity.
 * Existing legacy histories need a staged upgrade, never automatic adoption.
 */
export function initializeOrBindSyncFolder(db: Database.Database, folder: string, passphrase: string, options: { migrationId?: string } = {}): FolderBinding {
  const identity = rootIdentity(folder);
  if (fs.existsSync(path.join(folder, MANIFEST))) return bindExistingSyncFolder(db, folder, passphrase);
  if (getFolderBinding(db)) throw new Error('The sync-folder identity file is missing. It will not be recreated automatically.');
  if (groupId(db) && !readMeta(db, BOOTSTRAP_KEY)) throw new Error('This existing team needs a reviewed folder identity upgrade. A new mailbox will not be created.');
  if (fs.readdirSync(folder).length > 0) throw new Error('This folder already contains files. Its history needs a reviewed identity upgrade; choose an empty folder for a new team.');

  const bootstrap = db.transaction(() => {
    const existing = readMeta(db, BOOTSTRAP_KEY);
    if (existing) {
      const parsed = z.object({ root: rootSchema, payload: z.string() }).strict().parse(JSON.parse(existing));
      if (JSON.stringify(parsed.root) !== JSON.stringify(identity)) throw new Error('A different folder setup is pending. Review it before choosing another mailbox.');
      return Buffer.from(parsed.payload, 'base64');
    }
    const manifest: FolderManifest = {
      version: 2, groupId: groupId(db) ?? crypto.randomUUID(), locationId: crypto.randomUUID(), createdAt: new Date().toISOString(),
      authorityPublicKey: ensureOrganisationAuthority(db, passphrase), generation: 1, migrationId: options.migrationId,
    };
    manifestSchema.parse(manifest);
    const payload = encryptAndSign(Buffer.from(JSON.stringify(manifest)), passphrase);
    db.prepare("INSERT INTO settings (key, value, scope) VALUES ('localSync.groupId', ?, 'org') ON CONFLICT(key) DO UPDATE SET value = excluded.value, scope = 'org'").run(manifest.groupId);
    writeMeta(db, BOOTSTRAP_KEY, JSON.stringify({ root: identity, payload: payload.toString('base64') }));
    return payload;
  }).immediate();

  // Exclusive creation preserves a competing/different mailbox manifest.
  fs.writeFileSync(path.join(folder, MANIFEST), bootstrap, { flag: 'wx', flush: true, mode: 0o600 });
  return bindExistingSyncFolder(db, folder, passphrase);
}

/** Resolves only the saved OS reference, never a name-based filesystem search.
 * The caller still explicitly selects/reconnects after exact manifest checks. */
export function locateBoundMailbox(db: Database.Database, passphrase: string): { path: string | null; detail: string } {
  const binding = getFolderBinding(db);
  if (!binding?.reference) return { path: null, detail: 'No supported persistent folder reference is saved. Select the mailbox manually.' };
  const location = resolveLocation(binding.reference);
  if (!location.path || location.error) return { path: null, detail: location.error ?? location.provider.detail };
  try {
    const data = readManifestData(location.path, passphrase);
    if (data.digest !== binding.manifestHash || data.manifest.groupId !== binding.groupId || data.manifest.locationId !== binding.locationId) throw new Error('The resolved folder does not match the pinned mailbox.');
    assertProviderContinuity(binding.provider, location.provider);
    return { path: location.path, detail: location.provider.detail };
  } catch (error) { return { path: null, detail: error instanceof Error ? error.message : String(error) }; }
}

/** Only native, signature-verified relocation code may change a location identity.
 * The decision is checked by that service against the old pinned authority. */
export function bindAuthorisedMailbox(db: Database.Database, folder: string, passphrase: string, expected: { groupId: string; locationId: string; manifestHash: string; authorityPublicKey: string; generation: number }): FolderBinding {
  const identity = rootIdentity(folder); const data = readManifestData(folder, passphrase);
  if (data.digest !== expected.manifestHash || data.manifest.groupId !== expected.groupId || data.manifest.locationId !== expected.locationId || data.manifest.authorityPublicKey !== expected.authorityPublicKey || data.manifest.generation !== expected.generation) throw new Error('The selected destination does not match the authorised mailbox.');
  const location = inspectLocation(folder, true);
  const binding: FolderBinding = { version: 1, ...expected, migrationId: data.manifest.migrationId, root: identity, provider: location.provider, reference: location.reference };
  writeMeta(db, BINDING_KEY, JSON.stringify(binding));
  db.prepare("DELETE FROM sync_meta WHERE key='relocation.pending'").run();
  return binding;
}

export function encodeFolderManifest(manifest: FolderManifest, passphrase: string): Buffer {
  return encryptAndSign(Buffer.from(JSON.stringify(manifestSchema.parse(manifest))), passphrase);
}
