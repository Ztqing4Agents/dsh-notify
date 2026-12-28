/**
 * In-process write lock (serial per key) plus the temp-file + rename atomic
 * writer the settings store uses.
 *
 * The lock is a FIFO queue per key: a second write for the same key waits for
 * the first to finish instead of being rejected, so concurrent settings
 * updates from several windows are all applied in arrival order.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

/** Monotonic counter making temp file names unique within this process. */
let tempCounter = 0;

/**
 * Build one in-process write lock table.
 * @returns {{withLock: <T>(key: string, run: () => Promise<T> | T) => Promise<T>, isLocked: (key: string) => boolean, activeKeys: () => string[]}} the lock table.
 */
export function createWriteLock() {
  /** @type {Map<string, Promise<void>>} */
  const tails = new Map();

  /**
   * Run `run` while holding the lock for `key`, waiting for earlier holders.
   * @template T
   * @param {string} key - non-empty lock identity.
   * @param {() => Promise<T> | T} run - the work to run under the lock.
   * @returns {Promise<T>} whatever `run` returns.
   */
  async function withLock(key, run) {
    if (typeof key !== 'string' || key === '') throw new TypeError('write lock key must be a non-empty string');
    if (typeof run !== 'function') throw new TypeError('write lock task must be a function');
    const previous = tails.get(key) ?? Promise.resolve();
    /** @type {() => void} */
    let release = () => {};
    /** @type {Promise<void>} */
    const gate = new Promise((resolve) => {
      release = () => resolve();
    });
    const tail = previous.then(() => gate);
    tails.set(key, tail);
    await previous.catch(() => undefined);
    try {
      return await run();
    } finally {
      release();
      if (tails.get(key) === tail) tails.delete(key);
    }
  }

  return {
    withLock,
    isLocked: (key) => tails.has(key),
    activeKeys: () => [...tails.keys()],
  };
}

/**
 * Write one file atomically: a uniquely named temp file in the same directory
 * is written and flushed, then renamed over the target. On any failure the
 * temp file is removed and the previous target stays untouched.
 *
 * @param {string} targetPath - absolute destination path.
 * @param {string} data - UTF-8 text to write.
 * @param {{ops?: {write?: (tmpPath: string, data: string) => Promise<void>, rename?: (from: string, to: string) => Promise<void>, unlink?: (path: string) => Promise<void>}}} [options] - injectable fs operations for tests.
 * @returns {Promise<void>} resolves after the rename committed.
 */
export async function writeFileAtomic(targetPath, data, options = {}) {
  const dir = dirname(targetPath);
  const base = basename(targetPath);
  tempCounter += 1;
  const tmpPath = join(dir, `.${base}.${String(process.pid)}.${String(tempCounter)}.${randomBytes(4).toString('hex')}.tmp`);
  const ops = options.ops ?? {};
  const renameImpl = ops.rename ?? rename;
  const unlinkImpl = ops.unlink ?? unlink;
  await mkdir(dir, { recursive: true });
  let handle = null;
  try {
    if (typeof ops.write === 'function') {
      await ops.write(tmpPath, data);
    } else {
      handle = await open(tmpPath, 'wx', 0o600);
      await handle.writeFile(data, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
    }
    await renameImpl(tmpPath, targetPath);
  } catch (error) {
    if (handle !== null) {
      try {
        await handle.close();
      } catch {
        // Closing an already-broken handle must not mask the original failure.
      }
    }
    try {
      await unlinkImpl(tmpPath);
    } catch {
      // Best-effort cleanup: the temp file may never have been created.
    }
    throw error;
  }
}
