import { afterEach, describe, expect, test } from 'bun:test';
import { createPool, requestPatiently } from '../../public/app/studio/api.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('createPool', () => {
  test('runs at most `size` jobs at once and the next only when one finishes', async () => {
    const pool = createPool(2);
    let now = 0;
    let peak = 0;
    const job = async () => {
      peak = Math.max(peak, ++now);
      await sleep(5);
      now--;
      return 'ok';
    };
    const all = Array.from({ length: 20 }, (_, i) => pool.add(i, job));
    expect(pool.waiting).toBe(18);
    expect(await Promise.all(all)).toHaveLength(20);
    expect(peak).toBe(2);
  });

  test('a job can jump the queue when it is added, or later', async () => {
    const pool = createPool(1);
    const order: string[] = [];
    const job = (k: string) => async () => { order.push(k); await sleep(1); };
    const all = ['a', 'b', 'c', 'd'].map((k) => pool.add(k, job(k)));
    pool.prioritize('d');
    all.push(pool.add('open', job('open'), { first: true }));
    await Promise.all(all);
    expect(order).toEqual(['a', 'open', 'd', 'b', 'c']);
  });

  test('a failing job does not stop the queue', async () => {
    const pool = createPool(1);
    const failed = pool.add('x', async () => { throw new Error('nope'); });
    const next = pool.add('y', async () => 'fine');
    await expect(failed).rejects.toThrow('nope');
    expect(await next).toBe('fine');
  });
});

describe('requestPatiently', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });

  const respond = (answers: Array<[number, object, Record<string, string>?]>) => {
    let calls = 0;
    globalThis.fetch = (async () => {
      const [status, body, headers] = answers[Math.min(calls++, answers.length - 1)]!;
      return new Response(JSON.stringify(body), { status, headers });
    }) as unknown as typeof fetch;
    return () => calls;
  };

  test('waits out "server busy" answers as Retry-After asks, then returns the answer', async () => {
    const calls = respond([[503, { busy: true }, { 'Retry-After': '0.01' }], [503, { busy: true }, { 'Retry-After': '0.01' }], [200, { title: 'ok' }]]);
    let busy = 0;
    // Jitter adds up to 1 s per wait.
    expect(await requestPatiently('/x', {}, { onBusy: () => { busy++; } })).toEqual({ title: 'ok' });
    expect(calls()).toBe(3);
    expect(busy).toBe(2);
  }, 5000);

  test('gives up after maxWaitMs with the busy error', async () => {
    respond([[503, { error: 'busy' }, { 'Retry-After': '10' }]]);
    await expect(requestPatiently('/x', {}, { maxWaitMs: 5000 })).rejects.toMatchObject({ status: 503 });
  });

  test('stops when onBusy says nobody wants the answer any more', async () => {
    const calls = respond([[503, { error: 'busy' }, { 'Retry-After': '1' }]]);
    await expect(requestPatiently('/x', {}, { onBusy: () => false })).rejects.toMatchObject({ status: 503 });
    expect(calls()).toBe(1);
  });

  test('other errors are not retried', async () => {
    const calls = respond([[500, { error: 'broken' }]]);
    await expect(requestPatiently('/x')).rejects.toThrow('broken');
    expect(calls()).toBe(1);
  });
});
