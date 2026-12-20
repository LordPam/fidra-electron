import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { AsyncAttachmentTransport } from '../async-attachment-transport';
import { attachmentFileName, readAttachmentFile, writeAttachmentFile } from '../attachment-transport';

const secret = 'synthetic-responsiveness-secret';
const group = crypto.randomUUID();
const name = 'synthetic-receipt.pdf';
let root: string;
let folder: string;
let local: string;
let target: string;
const guard = () => { if (!fs.existsSync(folder)) throw new Error('Provider root disappeared'); };
const remote = () => path.join(folder, 'attachments', attachmentFileName(group, name));
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'fidra-async-attachment-'));
  folder = path.join(root, 'mailbox'); fs.mkdirSync(folder);
  local = path.join(root, 'local', name); fs.mkdirSync(path.dirname(local));
  target = path.join(root, 'received', name);
  fs.writeFileSync(local, Buffer.from([0, 1, 2, 255, 128]));
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

describe('nonblocking attachment transport', { timeout: 30_000 }, () => {
  it('interoperates in both directions with existing installed clients', async () => {
    const transport = new AsyncAttachmentTransport(secret, group);
    expect(await transport.export(folder, name, local, guard)).toBe(true);
    expect(readAttachmentFile(folder, name, target, secret, group)).toBe(true);
    expect(fs.readFileSync(target)).toEqual(fs.readFileSync(local));
    fs.unlinkSync(target);
    writeAttachmentFile(folder, 'older-client', local, secret, group);
    expect(await transport.import(folder, 'older-client', target, guard)).toBe(true);
    expect(fs.readFileSync(target)).toEqual(fs.readFileSync(local));
  });

  it('keeps timers running during real key derivation and never uses synchronous PBKDF2', async () => {
    const synchronous = vi.spyOn(crypto, 'pbkdf2Sync');
    const transport = new AsyncAttachmentTransport(secret, group);
    let heartbeats = 0;
    const timer = setInterval(() => { heartbeats++; }, 10);
    try {
      for (let i = 0; i < 4; i++) await transport.export(folder, `synthetic-${i}`, local, guard);
      expect(heartbeats).toBeGreaterThan(10);
      expect(synchronous).not.toHaveBeenCalled();
    } finally { clearInterval(timer); }
  });

  it('reuses exact-byte authentication and rechecks changed bytes even with unchanged timestamps', async () => {
    const transport = new AsyncAttachmentTransport(secret, group);
    await transport.export(folder, name, local, guard);
    const derive = vi.spyOn(crypto, 'pbkdf2');
    expect(await transport.export(folder, name, local, guard)).toBe(false);
    expect(derive).not.toHaveBeenCalled();
    const stat = fs.statSync(remote()); const bytes = fs.readFileSync(remote());
    bytes[bytes.length - 1] ^= 1; fs.writeFileSync(remote(), bytes);
    fs.utimesSync(remote(), stat.atime, stat.mtime);
    await expect(transport.export(folder, name, local, guard)).rejects.toThrow();
    expect(derive).toHaveBeenCalledOnce();
    expect(fs.readFileSync(local)).toEqual(Buffer.from([0, 1, 2, 255, 128]));
  });

  it('does not reuse evidence under a different key, team or attachment identity', async () => {
    await new AsyncAttachmentTransport(secret, group).export(folder, name, local, guard);
    await expect(new AsyncAttachmentTransport('incorrect', group).import(folder, name, target, guard)).rejects.toThrow();
    fs.copyFileSync(remote(), path.join(folder, 'attachments', attachmentFileName(group, 'transplanted')));
    await expect(new AsyncAttachmentTransport(secret, group).import(folder, 'transplanted', target, guard)).rejects.toThrow('identity mismatch');
    const other = crypto.randomUUID();
    fs.copyFileSync(remote(), path.join(folder, 'attachments', attachmentFileName(other, name)));
    await expect(new AsyncAttachmentTransport(secret, other).import(folder, name, target, guard)).rejects.toThrow('identity mismatch');
    expect(fs.existsSync(target)).toBe(false);
  });

  it('retains ciphertext on provider failure and retries the identical bytes', async () => {
    const original = fs.promises.copyFile;
    const copy = vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to, mode) => {
      if (String(to).startsWith(folder)) throw new Error('Provider offline');
      return original(from, to, mode);
    });
    const transport = new AsyncAttachmentTransport(secret, group);
    await expect(transport.export(folder, name, local, guard)).rejects.toThrow('Provider offline');
    const journal = path.join(path.dirname(local), '.sync-export', attachmentFileName(group, name));
    const retained = fs.readFileSync(journal);
    copy.mockRestore();
    expect(await transport.export(folder, name, local, guard)).toBe(true);
    expect(fs.readFileSync(remote())).toEqual(retained);
    fs.unlinkSync(local); fs.unlinkSync(remote());
    expect(await transport.import(folder, name, local, guard)).toBe(true);
    expect(await transport.export(folder, name, local, guard)).toBe(true);
    expect(fs.readFileSync(remote())).toEqual(retained);
  });

  it('preserves differing local originals and journal collisions', async () => {
    const transport = new AsyncAttachmentTransport(secret, group);
    await transport.export(folder, name, local, guard);
    fs.mkdirSync(path.dirname(target)); fs.writeFileSync(target, 'retained-original');
    await expect(transport.import(folder, name, target, guard)).rejects.toThrow('collision');
    expect(fs.readFileSync(target, 'utf8')).toBe('retained-original');
    const sealed = fs.readFileSync(remote()); fs.writeFileSync(local, 'new-content');
    await expect(transport.export(folder, name, local, guard)).rejects.toThrow('journal differs');
    expect(fs.readFileSync(remote())).toEqual(sealed);
  });

  it('cancels after an await without creating a journal or recreating a missing root', async () => {
    const derive = vi.spyOn(crypto, 'pbkdf2');
    const transfer = new AsyncAttachmentTransport(secret, group).export(folder, name, local, guard);
    await vi.waitFor(() => expect(derive).toHaveBeenCalled());
    fs.rmSync(folder, { recursive: true });
    await expect(transfer).rejects.toThrow('Provider root disappeared');
    expect(fs.existsSync(folder)).toBe(false);
    expect(fs.existsSync(path.join(path.dirname(local), '.sync-export'))).toBe(false);
  });
});
