import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { attachmentFileName, decodeAttachmentEnvelope } from './attachment-transport';
import { encryptAndSignAsync, verifyAndDecryptAsync } from './bundle-crypto';
import { ensureSyncSubdirectory } from './bundle-io';

const hash = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
type Guard = () => void;

/** One instance per account/secret/team, discarded when transport stops.
 * Cached evidence is keyed by exact ciphertext bytes and attachment identity;
 * timestamps never stand in for authentication. No plaintext is cached. */
export class AsyncAttachmentTransport {
  private verified = new Map<string, string>();
  constructor(private readonly passphrase: string, private readonly groupId: string) {}

  private async read(file: string, guard: Guard, maximum = 150 * 1024 * 1024): Promise<Buffer | null> {
    guard();
    try {
      const stat = await fs.promises.lstat(file); guard();
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maximum) throw new Error('Invalid attachment file');
      const bytes = await fs.promises.readFile(file); guard();
      if (bytes.length > maximum) throw new Error('Attachment exceeds the transport limit');
      return bytes;
    } catch (error) { if (missing(error)) return null; throw error; }
  }

  private async decode(bytes: Buffer, name: string, guard: Guard): Promise<Buffer> {
    const plaintext = await verifyAndDecryptAsync(bytes, this.passphrase); guard();
    return decodeAttachmentEnvelope(plaintext, name, this.groupId);
  }

  private async matches(bytes: Buffer, name: string, content: Buffer, guard: Guard): Promise<boolean> {
    const key = JSON.stringify([name, hash(bytes)]);
    let digest = this.verified.get(key);
    if (!digest) {
      digest = hash(await this.decode(bytes, name, guard));
      this.verified.set(key, digest);
      if (this.verified.size > 4096) {
        const oldest = this.verified.keys().next().value;
        if (oldest !== undefined) this.verified.delete(oldest);
      }
    }
    return digest === hash(content);
  }

  private async writeExclusive(file: string, bytes: Buffer, guard: Guard, createParent = true): Promise<void> {
    const existing = await this.read(file, guard);
    if (existing) {
      if (!existing.equals(bytes)) throw new Error('Attachment collision: existing bytes were preserved');
      return;
    }
    guard();
    // Only private local journals may create parents. A vanished provider root
    // must never be reconstructed by an asynchronous shared-folder write.
    if (createParent) { await fs.promises.mkdir(path.dirname(file), { recursive: true }); guard(); }
    const temporary = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      await fs.promises.writeFile(temporary, bytes, { flag: 'wx', flush: true, mode: 0o600 }); guard();
      try { await fs.promises.copyFile(temporary, file, fs.constants.COPYFILE_EXCL); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !(await this.read(file, guard))?.equals(bytes)) throw error;
      }
      guard();
      if (!(await this.read(file, guard))?.equals(bytes)) throw new Error('Attachment write verification failed');
    } finally { await fs.promises.rm(temporary, { force: true }); }
  }

  async export(folder: string, name: string, localPath: string, guard: Guard): Promise<boolean> {
    const filename = attachmentFileName(this.groupId, name);
    const content = await this.read(localPath, guard, 100 * 1024 * 1024);
    if (!content) return false;
    if (content.length > 100 * 1024 * 1024) throw new Error('Attachment exceeds the encrypted transport limit');
    const journal = path.join(path.dirname(localPath), '.sync-export', filename);
    let sealed = await this.read(journal, guard);
    if (!sealed) {
      const created = await encryptAndSignAsync(Buffer.from(JSON.stringify({
        version: 1, groupId: this.groupId, storedName: name, sha256: hash(content), content: content.toString('base64'),
      })), this.passphrase); guard();
      try { await this.writeExclusive(journal, created, guard); }
      catch (error) {
        const competing = await this.read(journal, guard);
        if (!competing || !(await this.matches(competing, name, content, guard))) throw error;
      }
      sealed = await this.read(journal, guard);
    }
    if (!sealed || !(await this.matches(sealed, name, content, guard))) throw new Error('Attachment journal differs from the local file. Review is required.');
    guard(); const remote = path.join(ensureSyncSubdirectory(folder, 'attachments'), filename);
    const existing = await this.read(remote, guard);
    if (existing) {
      if (!(await this.matches(existing, name, content, guard))) throw new Error('Attachment collision: shared history was preserved');
      return false;
    }
    try { await this.writeExclusive(remote, sealed, guard, false); }
    catch (error) {
      const competing = await this.read(remote, guard);
      if (!competing || !(await this.matches(competing, name, content, guard))) throw error;
      return false;
    }
    return true;
  }

  async import(folder: string, name: string, localPath: string, guard: Guard): Promise<boolean> {
    const filename = attachmentFileName(this.groupId, name);
    guard(); const directory = ensureSyncSubdirectory(folder, 'attachments');
    let sealed = await this.read(path.join(directory, filename), guard);
    if (!sealed) {
      sealed = await this.read(path.join(path.dirname(localPath), '.sync-export', filename), guard);
      if (!sealed) {
        for (const legacy of [name, `${name}.enc`]) {
          guard();
          try {
            await fs.promises.lstat(path.join(directory, legacy)); guard();
            throw new Error('This attachment needs reviewed legacy migration. Original files were preserved.');
          } catch (error) { if (!missing(error)) throw error; }
        }
        return false;
      }
    }
    const content = await this.decode(sealed, name, guard);
    await this.writeExclusive(localPath, content, guard);
    return true;
  }
}
