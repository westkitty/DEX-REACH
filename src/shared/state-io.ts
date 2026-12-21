import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export async function atomicWriteFile(file: string, data: string | Buffer, mode = 0o600): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, data, { mode });
    const fileHandle = await fs.open(temp, 'r');
    try {
      await fileHandle.sync();
    } finally {
      await fileHandle.close();
    }
    await fs.rename(temp, file);
    // The rename is the commit point. Sync the containing directory where the platform supports
    // it so a power loss cannot acknowledge a committed state while losing the directory entry.
    try {
      const directoryHandle = await fs.open(path.dirname(file), 'r');
      try {
        await directoryHandle.sync();
      } finally {
        await directoryHandle.close();
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!['EINVAL', 'ENOTSUP', 'EBADF'].includes(code || '')) throw error;
    }
  } finally {
    await fs.rm(temp, { force: true }).catch(() => undefined);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

type CapacityBootOwner = { host: string; boot: string };
const nativeUUID = /^(?!00000000-0000-0000-0000-000000000000$)[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const privateIdentityHash = /^[a-f\d]{64}$/;
const execFileAsync = promisify(execFile);
let cachedCapacityBootOwner: Promise<CapacityBootOwner | undefined> | undefined;

async function readCapacityBootOwner(): Promise<CapacityBootOwner | undefined> {
  const options = { encoding: 'utf8' as const, timeout: 1500, maxBuffer: 64 * 1024 };
  try {
    const [{ stdout: hardware }, { stdout: session }] = await Promise.all([
      execFileAsync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], options),
      execFileAsync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], options)
    ]);
    const uuid = /^\s*"IOPlatformUUID"\s*=\s*"([^"]+)"\s*$/m.exec(hardware)?.[1];
    const boot = session.trim();
    if (!uuid || !nativeUUID.test(uuid) || !nativeUUID.test(boot)) return undefined;
    const digest = (kind: string, id: string) =>
      crypto.createHash('sha256').update(`dex-reach.capacity-lock:${kind}:${id.toLowerCase()}`).digest('hex');
    return { host: digest('host', uuid), boot: digest('boot', boot) };
  } catch {
    return undefined;
  }
}
function capacityBootOwner(file: string): Promise<CapacityBootOwner | undefined> | undefined {
  if (process.platform !== 'darwin') return undefined;
  try {
    if (path.resolve(file) !== path.join(os.userInfo().homedir, '.dex-reach', 'coordinator', 'capacity-profile.lock')) return undefined;
  } catch {
    return undefined;
  }
  return cachedCapacityBootOwner ??= readCapacityBootOwner();
}
/** Only same-host, valid prior-boot evidence permits recovery despite a reused live PID. */
export function capacityBootRelation(record: unknown, current: CapacityBootOwner | undefined): 'same' | 'different' | 'unknown' {
  if (!current || !record || typeof record !== 'object') return 'unknown';
  const { host, boot } = record as Partial<CapacityBootOwner>;
  if (typeof host !== 'string' || typeof boot !== 'string' || !privateIdentityHash.test(host) || !privateIdentityHash.test(boot) || host !== current.host) return 'unknown';
  return boot === current.boot ? 'same' : 'different';
}
type LockOwner = { pid: number; createdAt: number; token: string; capacityBoot?: CapacityBootOwner };
type HeldLock = { handle: fs.FileHandle; token: string; dev: number; ino: number };

async function exists(file: string): Promise<boolean> {
  try { await fs.access(file); return true; } catch { return false; }
}

async function openOwnedLock(file: string, capacityBoot?: CapacityBootOwner): Promise<HeldLock> {
  const token = crypto.randomUUID();
  const handle = await fs.open(file, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now(), token, ...(capacityBoot ? { capacityBoot } : {}) } satisfies LockOwner) + '\n');
    const stat = await handle.stat();
    return { handle, token, dev: stat.dev, ino: stat.ino };
  } catch (error) {
    await handle.close().catch(() => undefined);
    await fs.rm(file, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function releaseOwnedLock(file: string, held: HeldLock): Promise<void> {
  await held.handle.close().catch(() => undefined);
  try {
    const stat = await fs.stat(file);
    // Never unlink a replacement lock created after this owner lost its path.
    if (stat.dev === held.dev && stat.ino === held.ino) await fs.unlink(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function lockCanBeRecovered(file: string, staleMs: number, capacityBoot?: CapacityBootOwner): Promise<boolean> {
  try {
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as Partial<LockOwner>;
    if (raw.capacityBoot !== undefined) {
      const relation = capacityBootRelation(raw.capacityBoot, capacityBoot);
      if (relation === 'unknown') return false;
      if (relation === 'different' && typeof raw.pid === 'number' && Number.isInteger(raw.pid) && raw.pid > 0 && typeof raw.token === 'string' && nativeUUID.test(raw.token)) return true;
    }
    if (typeof raw.pid === 'number' && Number.isInteger(raw.pid) && raw.pid > 0) {
      try {
        process.kill(raw.pid, 0);
        return false;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EPERM') return false;
        if (code === 'ESRCH') return true;
      }
    }
    const createdAt = typeof raw.createdAt === 'number' ? raw.createdAt : 0;
    return createdAt > 0 && Date.now() - createdAt > staleMs;
  } catch (error) {
    // A disappearing lock is normal handoff, not evidence of staleness. Returning true here was a
    // TOCTOU bug: a waiter could observe the old lock vanish, then unlink a newer owner's lock.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    try {
      const stat = await fs.stat(file);
      return Date.now() - stat.mtimeMs > staleMs;
    } catch (statError) {
      if ((statError as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw statError;
    }
  }
}

async function guardAbandoned(recoveryFile: string, staleMs: number): Promise<boolean> {
  try { return Date.now() - (await fs.stat(recoveryFile)).mtimeMs > staleMs; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

async function acquireRecoveryGuard(file: string): Promise<fs.FileHandle | null> {
  try {
    return await fs.open(`${file}.recovery`, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null;
    throw error;
  }
}

async function recoverAndAcquire(file: string, staleMs: number, capacityBoot?: CapacityBootOwner): Promise<HeldLock | null> {
  const recoveryFile = `${file}.recovery`;
  const recovery = await acquireRecoveryGuard(file);
  if (!recovery) return null;
  try {
    // While the recovery guard exists, normal acquirers that race through an earlier check must
    // relinquish any primary lock they obtain. Re-check after taking the guard; another recovery
    // attempt may already have replaced the stale owner.
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (await exists(file)) {
        if (!(await lockCanBeRecovered(file, staleMs, capacityBoot))) return null;
        await fs.unlink(file).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        });
      }
      try {
        return await openOwnedLock(file, capacityBoot);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        // A normal acquirer may have crossed the recovery-guard check immediately before we
        // created the guard. It will see the guard after acquiring and release; give it a moment.
        await sleep(5);
      }
    }
    return null;
  } finally {
    await recovery.close().catch(() => undefined);
    await fs.rm(recoveryFile, { force: true }).catch(() => undefined);
  }
}

/**
 * A scoped default lock wait for work that is decisive but not latency-sensitive (node boot reconciliation).
 * Under fsync contention a 5 s wait killed the node at boot, and launchd then crash-looped it. Only calls that
 * pass no explicit timeoutMs, inside this async context, are affected.
 */
const lockPatience = new AsyncLocalStorage<number>();
export function withLockPatience<T>(timeoutMs: number, fn: () => Promise<T>): Promise<T> {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) throw new Error('lock patience must be 1..300000 ms');
  return lockPatience.run(timeoutMs, fn);
}

/**
 * Cross-process lock for short DEX state mutations. A crashed owner is recoverable; a live owner is
 * never evicted merely for being slow. Recovery is serialized and normal acquirers re-check the
 * recovery guard after creation, preventing a stale-lock waiter from deleting a replacement lock.
 */
export async function withFileLock<T>(
  file: string,
  fn: () => Promise<T>,
  options: { timeoutMs?: number; staleMs?: number } = {}
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? lockPatience.getStore() ?? 5000;
  const staleMs = options.staleMs ?? 60_000;
  const capacityBoot = await capacityBootOwner(file);
  const started = Date.now();
  const recoveryFile = `${file}.recovery`;
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });

  while (true) {
    let held: HeldLock | null = null;
    try {
      if (await exists(recoveryFile)) {
        // A guard is held for milliseconds. One older than staleMs was abandoned by a recoverer that
        // died mid-recovery; without removing it every acquirer would wait forever.
        if (await guardAbandoned(recoveryFile, staleMs)) { await fs.rm(recoveryFile, { force: true }).catch(() => undefined); continue; }
        if (Date.now() - started >= timeoutMs) throw new Error(`timed out waiting for DEX state lock: ${path.basename(file)}`);
        await sleep(10);
        continue;
      }
      held = await openOwnedLock(file, capacityBoot);
      if (await exists(recoveryFile)) {
        await releaseOwnedLock(file, held);
        held = null;
        await sleep(10);
        continue;
      }
      try {
        return await fn();
      } finally {
        await releaseOwnedLock(file, held);
        held = null;
      }
    } catch (error) {
      if (held) await releaseOwnedLock(file, held).catch(() => undefined);
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw error;

      if (await lockCanBeRecovered(file, staleMs, capacityBoot)) {
        const recovered = await recoverAndAcquire(file, staleMs, capacityBoot);
        if (recovered) {
          try {
            return await fn();
          } finally {
            await releaseOwnedLock(file, recovered);
          }
        }
      }

      if (Date.now() - started >= timeoutMs) throw new Error(`timed out waiting for DEX state lock: ${path.basename(file)}`);
      await sleep(15 + Math.floor(Math.random() * 20));
    }
  }
}
