import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { TwakeAiError } from './errors.js';

/**
 * On Windows, a file cannot be replaced while another process reads it, nor read at the moment it is replaced: tried
 * again, for a second. The servers of an agent start together, and all read the same cached token.
 */
async function onceFree<T>(work: () => Promise<T>): Promise<T> {
  for (let left = 20; ; left--) {
    try {
      return await work();
    } catch (error) {
      const busy = process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '');
      if (!busy || left === 0) throw error;
      await delay(50);
    }
  }
}

/** Writes `data` to `path` atomically (temporary file, then rename), readable by the owner only. */
export async function writePrivateFile(path: string, data: string): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.${basename(path)}.${randomBytes(6).toString('hex')}.tmp`);
  const handle = await open(tmp, 'w', 0o600);
  try {
    await handle.writeFile(data, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await onceFree(() => rename(tmp, path));
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

/** Refuses a file that other users can read or write. POSIX only: Windows protects files with ACLs. */
export async function assertPrivateFile(path: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (platform === 'win32') return;
  const { mode } = await stat(path);
  if ((mode & 0o077) !== 0) {
    throw new TwakeAiError('insecure_file', `${path} must not be readable by other users: run chmod 600 "${path}"`);
  }
}

/** Reads a private JSON file; `undefined` when it does not exist. */
export async function readPrivateJson(path: string): Promise<unknown> {
  try {
    await assertPrivateFile(path);
    return JSON.parse(await onceFree(() => readFile(path, 'utf8'))) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
