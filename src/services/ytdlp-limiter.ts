/**
 * Every yt-dlp run (info lookups, searches, mix downloads) goes through one
 * limiter, so however many songs a mix has and however many people use the
 * site, only a few yt-dlp processes run at once.
 *
 * Why: on 2026-12-11 a 110-song mix started a lookup per song with no limit.
 * 268 yt-dlp processes (plus their deno helpers) ran the server out of memory
 * and froze it twice.
 *
 * - At most `max` processes at once. Lookups and downloads may each use at most
 *   max − 1, so neither can lock the other out: a flood of lookups can't stop
 *   mixes from being made, and busy mixes can't stop songs from loading.
 * - Lookups wait in a bounded queue for a bounded time; past either, they get a
 *   QueueFullError (the routes answer 503 + Retry-After). Downloads always wait:
 *   each mix downloads one song at a time, so they are few.
 * - `shared()` merges requests for the same thing (a video ID, a search) into
 *   one run, and cancels it only when everyone waiting on it has gone.
 *
 * The self-update in ytdlp-updater.ts doesn't go through here: it runs once
 * every 12 hours.
 */

export type Kind = 'lookup' | 'download';

/** No free slot soon enough; try again later. */
export class QueueFullError extends Error {
  constructor(message: string, public retryAfterSeconds: number) {
    super(message);
    this.name = 'QueueFullError';
  }
}

/** The caller went away (browser disconnected) before the work finished. */
export class AbortedError extends Error {
  constructor(message = 'Nobody is waiting for this any more') {
    super(message);
    this.name = 'AbortError';
  }
}

export interface LimiterOptions {
  /** yt-dlp processes at once, all kinds together. */
  max: number;
  /** Lookups allowed to wait; one more gets QueueFullError. */
  maxQueuedLookups: number;
  /** A lookup waiting longer than this gets QueueFullError. */
  maxLookupWaitMs: number;
  /** Told about every busy rejection, e.g. for the watchdog. */
  onBusy?: () => void;
}

export interface LimiterStats {
  running: number;
  runningLookups: number;
  runningDownloads: number;
  queuedLookups: number;
  queuedDownloads: number;
}

interface Waiting {
  start: () => void;
}

export function createLimiter(opts: LimiterOptions) {
  const max = Math.max(1, Math.floor(opts.max));
  const perKind = Math.max(1, max - 1);
  const running: Record<Kind, number> = { lookup: 0, download: 0 };
  const queues: Record<Kind, Waiting[]> = { lookup: [], download: [] };
  const retryAfter = Math.max(1, Math.ceil(opts.maxLookupWaitMs / 1000));

  const total = () => running.lookup + running.download;
  const canStart = (kind: Kind) => total() < max && running[kind] < perKind;

  function stats(): LimiterStats {
    return {
      running: total(),
      runningLookups: running.lookup,
      runningDownloads: running.download,
      queuedLookups: queues.lookup.length,
      queuedDownloads: queues.download.length,
    };
  }

  const describe = () => {
    const s = stats();
    return `running ${s.running} (${s.runningLookups} lookups, ${s.runningDownloads} downloads), queued ${s.queuedLookups} lookups, ${s.queuedDownloads} downloads`;
  };

  /** Start whatever can start now. Downloads first: mixes are the core feature. */
  function pump(): void {
    for (;;) {
      const kind: Kind | null =
        queues.download.length && canStart('download') ? 'download'
          : queues.lookup.length && canStart('lookup') ? 'lookup'
            : null;
      if (!kind) return;
      queues[kind].shift()!.start();
    }
  }

  // A flood would log a line per request; one line per 10 s is enough.
  let lastBusyLog = 0;
  let unlogged = 0;
  function busy(why: string): QueueFullError {
    const t = Date.now();
    if (t - lastBusyLog >= 10_000) {
      const more = unlogged ? ` (+${unlogged} more refused since the last line)` : '';
      console.warn(`⛔ yt-dlp lookup refused (${why})${more}; answering 503. ${describe()}`);
      lastBusyLog = t;
      unlogged = 0;
    } else {
      unlogged++;
    }
    opts.onBusy?.();
    return new QueueFullError('The server is busy. Try again in a few seconds.', retryAfter);
  }

  /**
   * Run `task` when a slot is free. The task gets a signal that fires if the
   * caller's signal fires while it runs; its slot is freed only when the
   * task's promise settles, so a task must not settle before its process has
   * really exited.
   */
  function run<T>(kind: Kind, task: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(new AbortedError());
    if (kind === 'lookup' && !canStart('lookup') && queues.lookup.length >= opts.maxQueuedLookups) {
      return Promise.reject(busy(`queue full, ${queues.lookup.length} waiting`));
    }

    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      const entry: Waiting = {
        start: () => {
          clearTimeout(timer);
          if (onAbort) signal!.removeEventListener('abort', onAbort);
          running[kind]++;
          const ac = new AbortController();
          const forward = () => ac.abort();
          signal?.addEventListener('abort', forward, { once: true });
          Promise.resolve()
            .then(() => task(ac.signal))
            .then(resolve, reject)
            .finally(() => {
              signal?.removeEventListener('abort', forward);
              running[kind]--;
              pump();
            });
        },
      };
      const leaveQueue = () => {
        const q = queues[kind];
        const i = q.indexOf(entry);
        if (i === -1) return false;
        q.splice(i, 1);
        return true;
      };

      if (canStart(kind) && queues[kind].length === 0) {
        entry.start();
        return;
      }
      queues[kind].push(entry);
      if (kind === 'lookup') {
        timer = setTimeout(() => {
          if (!leaveQueue()) return;
          if (onAbort) signal!.removeEventListener('abort', onAbort);
          reject(busy(`waited ${opts.maxLookupWaitMs / 1000}s for a slot`));
        }, opts.maxLookupWaitMs);
      }
      if (signal) {
        onAbort = () => {
          if (!leaveQueue()) return;
          clearTimeout(timer);
          console.log(`🔌 Client left; dropped a queued yt-dlp ${kind}. ${describe()}`);
          reject(new AbortedError());
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  const inflight = new Map<string, { promise: Promise<unknown>; waiters: number; ac: AbortController }>();

  /**
   * Like run(), but callers asking for the same `key` at the same time share
   * one run. A caller whose signal fires gets AbortedError at once; the run
   * itself is cancelled (dropped from the queue, or its process killed) only
   * when no caller is left.
   */
  function shared<T>(key: string, kind: Kind, task: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(new AbortedError());
    let entry = inflight.get(key) as { promise: Promise<T>; waiters: number; ac: AbortController } | undefined;
    if (!entry) {
      const ac = new AbortController();
      const created = { promise: run(kind, task, ac.signal), waiters: 0, ac };
      inflight.set(key, created);
      created.promise
        .catch(() => {})
        .finally(() => {
          if (inflight.get(key) === created) inflight.delete(key);
        });
      entry = created;
    }
    const e = entry;
    e.waiters++;
    if (!signal) return e.promise;

    return new Promise<T>((resolve, reject) => {
      let done = false;
      const onAbort = () => {
        if (done) return;
        done = true;
        e.waiters--;
        if (e.waiters === 0) {
          // Gone from the map first, so nobody new joins a cancelled run.
          if (inflight.get(key) === e) inflight.delete(key);
          e.ac.abort();
        }
        reject(new AbortedError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      e.promise.then(
        (value) => {
          if (done) return;
          done = true;
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (error) => {
          if (done) return;
          done = true;
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  }

  return { run, shared, stats, describe };
}

export type Limiter = ReturnType<typeof createLimiter>;

const envInt = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
};

/**
 * Bun closes a request after 60 s (idleTimeout in src/index.ts), so a lookup's
 * queue wait plus its run time has to stay under that: 15 s + 30 s.
 */
export const LOOKUP_TIMEOUT_MS = envInt('YTDLP_LOOKUP_TIMEOUT_MS', 30_000);

let onBusy: (() => void) | undefined;
/** Hook for the watchdog (kept out of here so this module has no imports). */
export function onLookupBusy(fn: () => void): void {
  onBusy = fn;
}

export const ytdlpLimiter = createLimiter({
  max: envInt('YTDLP_MAX_CONCURRENT', 3),
  maxQueuedLookups: envInt('YTDLP_MAX_QUEUE', 50),
  maxLookupWaitMs: envInt('YTDLP_MAX_QUEUE_WAIT_MS', 15_000),
  onBusy: () => onBusy?.(),
});
