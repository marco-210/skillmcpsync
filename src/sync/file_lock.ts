import fs from 'node:fs';
import path from 'node:path';

export interface LockMetadata {
  pid: number;
  owner: string;
  acquiredAt: number;
  targetFile: string;
}

export interface LockOptions {
  owner?: string;
  timeoutMs?: number;        // Max time to wait for lock (default: 5000ms)
  staleAfterMs?: number;     // Lock considered stale after (default: 15000ms)
  retryIntervalMs?: number;  // Interval between retries (default: 100ms)
}

/**
 * FileLock provides non-blocking and advisory file locking to prevent
 * concurrent agent race conditions when writing skills, tools, or vault files.
 */
export class FileLock {
  private lockPath: string;
  private targetPath: string;
  private owner: string;
  private fd: number | null = null;
  private acquired = false;

  constructor(targetPath: string, owner = 'skillmcpsync-sync-manager') {
    this.targetPath = path.resolve(targetPath);
    this.lockPath = `${this.targetPath}.lock`;
    this.owner = owner;
  }

  /**
   * Try to acquire the lock immediately without blocking.
   * Returns true if acquired, false if held by another agent.
   */
  tryAcquire(staleAfterMs = 15000): boolean {
    const parentDir = path.dirname(this.lockPath);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }

    this.cleanStaleLock(staleAfterMs);

    try {
      // 'wx' flag ensures atomic creation; fails with EEXIST if already locked
      const fd = fs.openSync(this.lockPath, 'wx');
      const meta: LockMetadata = {
        pid: process.pid,
        owner: this.owner,
        acquiredAt: Date.now(),
        targetFile: this.targetPath,
      };
      fs.writeSync(fd, JSON.stringify(meta, null, 2), 0, 'utf8');
      this.fd = fd;
      this.acquired = true;
      return true;
    } catch (err: any) {
      if (err.code === 'EEXIST') {
        return false;
      }
      throw err;
    }
  }

  /**
   * Acquire lock with a timeout and retry intervals.
   */
  async acquire(options: LockOptions = {}): Promise<void> {
    const timeoutMs = options.timeoutMs ?? 5000;
    const staleAfterMs = options.staleAfterMs ?? 15000;
    const retryIntervalMs = options.retryIntervalMs ?? 100;
    const startTime = Date.now();

    while (true) {
      if (this.tryAcquire(staleAfterMs)) {
        return;
      }

      if (Date.now() - startTime > timeoutMs) {
        let holderInfo = 'unknown agent';
        try {
          const raw = fs.readFileSync(this.lockPath, 'utf8');
          const data = JSON.parse(raw);
          holderInfo = `${data.owner} (PID ${data.pid})`;
        } catch {
          // ignore
        }
        throw new Error(
          `[FileLock Timeout] Could not acquire lock for '${this.targetPath}' after ${timeoutMs}ms. Currently locked by: ${holderInfo}`
        );
      }

      await new Promise((resolve) => setTimeout(resolve, retryIntervalMs));
    }
  }

  /**
   * Release the held lock. Only removes the lock file if this instance actually
   * acquired it and the on-disk metadata still belongs to this process/owner,
   * so a stale-lock takeover by another agent is never clobbered.
   */
  release(): void {
    const wasAcquired = this.acquired;
    if (this.fd !== null) {
      try {
        fs.closeSync(this.fd);
      } catch {
        // ignore
      }
      this.fd = null;
    }
    this.acquired = false;

    if (!wasAcquired) return;

    try {
      if (!fs.existsSync(this.lockPath)) return;
      const raw = fs.readFileSync(this.lockPath, 'utf8');
      const meta = JSON.parse(raw) as LockMetadata;
      if (meta.pid !== process.pid || meta.owner !== this.owner) {
        return;
      }
      fs.unlinkSync(this.lockPath);
    } catch {
      // ignore
    }
  }

  /**
   * Check if a held lock is stale. A lock is only considered stale when its
   * owning PID is no longer alive; age alone never expires a live lock.
   * Unreadable/corrupt metadata falls back to a generous age threshold.
   */
  private cleanStaleLock(staleAfterMs = 15000): void {
    if (!fs.existsSync(this.lockPath)) return;

    let meta: LockMetadata | null = null;
    try {
      meta = JSON.parse(fs.readFileSync(this.lockPath, 'utf8')) as LockMetadata;
    } catch {
      meta = null;
    }

    if (meta && typeof meta.pid === 'number' && Number.isFinite(meta.pid)) {
      let isAlive = false;
      try {
        // Sending signal 0 checks for process existence without killing it
        process.kill(meta.pid, 0);
        isAlive = true;
      } catch (err: any) {
        // EPERM means the process exists but belongs to another user
        isAlive = err?.code === 'EPERM';
      }

      if (!isAlive) {
        try {
          fs.unlinkSync(this.lockPath);
        } catch {
          // ignore
        }
      }
      return;
    }

    // Invalid/unreadable lock metadata: only clean up after a generous age.
    try {
      const stat = fs.statSync(this.lockPath);
      const generousAgeMs = Math.max(staleAfterMs, 60000);
      if (Date.now() - stat.mtimeMs > generousAgeMs) {
        fs.unlinkSync(this.lockPath);
      }
    } catch {
      // ignore
    }
  }

  /**
   * Helper to execute an async critical section wrapped in a file lock.
   */
  static async withLock<T>(
    filePath: string,
    action: () => Promise<T> | T,
    options: LockOptions = {}
  ): Promise<T> {
    const lock = new FileLock(filePath, options.owner);
    await lock.acquire(options);
    try {
      return await action();
    } finally {
      lock.release();
    }
  }
}
