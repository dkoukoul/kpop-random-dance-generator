import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import api from '../src/routes/api';
import { getVideoInfo } from '../src/services/youtube';
import { AbortedError, QueueFullError, createLimiter, ytdlpLimiter } from '../src/services/ytdlp-limiter';
import { runProcess } from '../src/services/ytdlp-process';
import { fakeYtdlpChildren, fakeYtdlpOutput, fakeYtdlpSlowLookups, isAlive, resetFakeYtdlp, ytdlpCalls } from './helpers';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tick = () => sleep(5);

/** A task that runs until `release()`, recording how many run at once. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  let now = 0;
  let peak = 0;
  let started = 0;
  const signals: AbortSignal[] = [];
  const task = async (signal: AbortSignal) => {
    signals.push(signal);
    started++;
    peak = Math.max(peak, ++now);
    await Promise.race([opened, new Promise((r) => signal.addEventListener('abort', r))]);
    now--;
    if (signal.aborted) throw new AbortedError();
    return 'done';
  };
  return { task, release: () => open(), get peak() { return peak; }, get started() { return started; }, signals };
}

const bigQueue = { max: 3, maxQueuedLookups: 1000, maxLookupWaitMs: 60_000 };

describe('limiter', () => {
  test('never runs more than the limit at once, under 100 simultaneous lookups', async () => {
    const limiter = createLimiter(bigQueue);
    const g = gate();
    const all = Array.from({ length: 100 }, () => limiter.run('lookup', g.task));
    await tick();
    // Lookups may use all but the one slot kept for downloads.
    expect(limiter.stats()).toMatchObject({ running: 2, queuedLookups: 98 });
    g.release();
    expect(await Promise.all(all)).toHaveLength(100);
    expect(g.peak).toBe(2);
    expect(limiter.stats()).toMatchObject({ running: 0, queuedLookups: 0 });
  });

  test('a mix download starts at once while lookups fill every other slot', async () => {
    const limiter = createLimiter(bigQueue);
    const lookups = gate();
    const pending = Array.from({ length: 50 }, () => limiter.run('lookup', lookups.task));
    let started = false;
    const download = limiter.run('download', async () => { started = true; return 'mp3'; });
    await tick();
    expect(started).toBe(true);
    expect(await download).toBe('mp3');
    lookups.release();
    await Promise.all(pending);
  });

  test('lookups still get a slot while mixes download', async () => {
    const limiter = createLimiter(bigQueue);
    const downloads = gate();
    const pending = Array.from({ length: 5 }, () => limiter.run('download', downloads.task));
    await tick();
    expect(limiter.stats()).toMatchObject({ runningDownloads: 2, queuedDownloads: 3 });
    expect(await limiter.run('lookup', async () => 'info')).toBe('info');
    downloads.release();
    await Promise.all(pending);
  });

  test('a full queue answers busy at once', async () => {
    let busy = 0;
    const limiter = createLimiter({ max: 3, maxQueuedLookups: 2, maxLookupWaitMs: 60_000, onBusy: () => busy++ });
    const g = gate();
    const pending = Array.from({ length: 4 }, () => limiter.run('lookup', g.task));
    const error = await limiter.run('lookup', g.task).catch((e) => e);
    expect(error).toBeInstanceOf(QueueFullError);
    expect(error.retryAfterSeconds).toBe(60);
    expect(busy).toBe(1);
    g.release();
    await Promise.all(pending);
  });

  test('a lookup that waits too long for a slot answers busy', async () => {
    const limiter = createLimiter({ max: 3, maxQueuedLookups: 10, maxLookupWaitMs: 50 });
    const g = gate();
    const pending = [limiter.run('lookup', g.task), limiter.run('lookup', g.task)];
    await expect(limiter.run('lookup', g.task)).rejects.toBeInstanceOf(QueueFullError);
    expect(limiter.stats().queuedLookups).toBe(0);
    g.release();
    await Promise.all(pending);
  });

  test('a caller leaving while queued takes its job out of the queue', async () => {
    const limiter = createLimiter(bigQueue);
    const g = gate();
    const pending = [limiter.run('lookup', g.task), limiter.run('lookup', g.task)];
    const ac = new AbortController();
    const queued = limiter.run('lookup', g.task, ac.signal);
    expect(limiter.stats().queuedLookups).toBe(1);
    ac.abort();
    await expect(queued).rejects.toBeInstanceOf(AbortedError);
    expect(limiter.stats().queuedLookups).toBe(0);
    g.release();
    await Promise.all(pending);
    expect(g.started).toBe(2);
  });

  test('a caller leaving while its job runs stops the job', async () => {
    const limiter = createLimiter(bigQueue);
    const g = gate();
    const ac = new AbortController();
    const running = limiter.run('lookup', g.task, ac.signal);
    await tick();
    ac.abort();
    await expect(running).rejects.toBeInstanceOf(AbortedError);
    expect(g.signals[0]!.aborted).toBe(true);
    expect(limiter.stats().running).toBe(0);
  });

  test('the same key asked twice at once runs once', async () => {
    const limiter = createLimiter(bigQueue);
    let runs = 0;
    const task = async () => { runs++; await sleep(20); return 'info'; };
    expect(await Promise.all([limiter.shared('a', 'lookup', task), limiter.shared('a', 'lookup', task)])).toEqual(['info', 'info']);
    expect(runs).toBe(1);
  });

  test('a shared job keeps running while anyone still waits for it, and stops when nobody does', async () => {
    const limiter = createLimiter(bigQueue);
    const g = gate();
    const a = new AbortController();
    const b = new AbortController();
    const first = limiter.shared('v', 'lookup', g.task, a.signal);
    const second = limiter.shared('v', 'lookup', g.task, b.signal);
    await tick();
    a.abort();
    await expect(first).rejects.toBeInstanceOf(AbortedError);
    expect(g.signals[0]!.aborted).toBe(false);
    b.abort();
    await expect(second).rejects.toBeInstanceOf(AbortedError);
    expect(g.signals[0]!.aborted).toBe(true);
    // A new caller starts a fresh run instead of joining the cancelled one.
    g.release();
    expect(await limiter.shared('v', 'lookup', g.task)).toBe('done');
    expect(g.started).toBe(2);
  });
});

describe('runProcess', () => {
  test('a timeout kills the process and the child it started', async () => {
    const pidFile = `${process.env.FAKE_YTDLP_STATE}/grandchild.pid`;
    const run = runProcess('bash', ['-c', 'sleep 30 & echo $! > "$0"; wait', pidFile], { timeoutMs: 300 });
    await expect(run).rejects.toThrow(/timed out/);
    const grandchild = Number(await Bun.file(pidFile).text());
    await sleep(50);
    expect(isAlive(grandchild)).toBe(false);
  });

  test('returns output and exit code', async () => {
    expect(await runProcess('bash', ['-c', 'echo hi; echo oops >&2; exit 3'])).toEqual({ stdout: 'hi\n', stderr: 'oops\n', code: 3 });
  });

  test('a missing binary fails instead of hanging', async () => {
    await expect(runProcess('/nonexistent/yt-dlp', [])).rejects.toThrow(/Failed to run/);
  });
});

// The real getVideoInfo and routes, with the fake yt-dlp and the small limits
// from tests/setup.ts (3 at once, 4 queued, 1 s queue wait, 2 s timeout).
describe('video lookups through the limiter', () => {
  const id = () => Math.random().toString(36).slice(2, 13).padEnd(11, 'x');
  const watch = (v: string) => `https://www.youtube.com/watch?v=${v}`;
  const waitIdle = async () => {
    for (let i = 0; i < 200 && (ytdlpLimiter.stats().running || ytdlpLimiter.stats().queuedLookups); i++) await sleep(20);
  };
  const allGone = async () => {
    await sleep(100);
    for (const [ytdlp, child] of fakeYtdlpChildren()) {
      expect(isAlive(ytdlp)).toBe(false);
      expect(isAlive(child)).toBe(false);
    }
  };

  beforeEach(resetFakeYtdlp);
  afterEach(waitIdle);

  test('a lookup that runs too long is killed with its child process', async () => {
    fakeYtdlpSlowLookups(30);
    await expect(getVideoInfo(watch(id()))).rejects.toThrow(/timed out after 2s/);
    expect(fakeYtdlpChildren()).toHaveLength(1);
    await allGone();
  });

  test('the same video asked for twice at once starts one yt-dlp', async () => {
    const v = id();
    fakeYtdlpOutput(JSON.stringify({ id: v, title: 'Once', duration: 60 }));
    fakeYtdlpSlowLookups(0.2);
    const [a, b] = await Promise.all([getVideoInfo(watch(v)), getVideoInfo(watch(v))]);
    expect(a.title).toBe('Once');
    expect(b).toEqual(a);
    expect(ytdlpCalls()).toHaveLength(1);
  });

  test('a browser leaving kills its lookup, unless someone else still waits for it', async () => {
    fakeYtdlpOutput(JSON.stringify({ title: 'Still wanted', duration: 60 }));
    fakeYtdlpSlowLookups(0.6);
    const v = id();
    const leaving = new AbortController();
    const left = getVideoInfo(watch(v), leaving.signal);
    const staying = getVideoInfo(watch(v), new AbortController().signal);
    await sleep(200);
    leaving.abort();
    await expect(left).rejects.toBeInstanceOf(AbortedError);
    expect((await staying).title).toBe('Still wanted');

    fakeYtdlpSlowLookups(30);
    const alone = new AbortController();
    const lookup = getVideoInfo(watch(id()), alone.signal);
    await sleep(200);
    alone.abort();
    await expect(lookup).rejects.toBeInstanceOf(AbortedError);
    expect(fakeYtdlpChildren()).toHaveLength(2);
    await allGone();
  });

  test('GET /youtube/info answers 503 with Retry-After when the queue is full, and drops disconnected requests', async () => {
    fakeYtdlpSlowLookups(30);
    const browsers = Array.from({ length: 6 }, () => new AbortController());
    // 2 run (one slot stays free for mixes) and 4 wait.
    const pending = browsers.map((b) => api.request(`/youtube/info?url=${encodeURIComponent(watch(id()))}`, { signal: b.signal }));
    await sleep(100);
    expect(ytdlpLimiter.stats()).toMatchObject({ runningLookups: 2, queuedLookups: 4 });

    const res = await api.request(`/youtube/info?url=${encodeURIComponent(watch(id()))}`);
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('1');
    expect((await res.json()) as object).toMatchObject({ busy: true });

    // Browsers giving up: queued ones leave the queue, running ones are killed.
    for (const b of browsers) b.abort();
    await Promise.allSettled(pending);
    await sleep(50);
    expect(ytdlpLimiter.stats()).toMatchObject({ running: 0, queuedLookups: 0 });
    expect(fakeYtdlpChildren()).toHaveLength(2);
    await allGone();
  });

  test('100 simultaneous lookups never run more than the limit at once', async () => {
    fakeYtdlpOutput(JSON.stringify({ title: 'x', duration: 60 }));
    fakeYtdlpSlowLookups(0.05);
    let peak = 0;
    const watcher = setInterval(() => (peak = Math.max(peak, ytdlpLimiter.stats().running)), 2);
    const results = await Promise.all(
      Array.from({ length: 100 }, async () => (await api.request(`/youtube/info?url=${encodeURIComponent(watch(id()))}`)).status),
    );
    clearInterval(watcher);
    expect(peak).toBeLessThanOrEqual(2);
    // The queue holds 4, so most are told to come back later: none hang.
    expect(results.filter((s) => s === 200).length).toBeGreaterThan(0);
    expect(results.every((s) => s === 200 || s === 503)).toBe(true);
  });
});
