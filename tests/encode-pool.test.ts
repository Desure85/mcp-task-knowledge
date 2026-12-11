import os from 'node:os';
import { describe, it, expect, afterEach } from 'vitest';
import { SessionPool, cpuBudget, embeddingChannels, embeddingThreads, encodeMany, memoryChannelCap, physicalCores } from '../src/search/encode-pool.js';

const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

afterEach(() => {
  delete process.env.EMBEDDINGS_CHANNELS;
  delete process.env.EMBEDDINGS_THREADS;
  delete process.env.EMBEDDINGS_CPU_PERCENT;
  delete process.env.EMBEDDINGS_MEM_PERCENT;
  delete process.env.EMBEDDINGS_CHANNEL_MB;
});

describe('encodeMany', () => {
  it('returns vectors in input order and batches texts of similar length together', async () => {
    const batches: string[][] = [];
    const texts = ['ccc', 'a', 'bbbbbb', 'dd'];
    const out = await encodeMany(texts, async (batch) => {
      batches.push(batch);
      return batch.map((t) => t.length);
    }, { batchSize: 2, concurrency: 1 });
    expect(out).toEqual([3, 1, 6, 2]);
    expect(batches).toEqual([['a', 'dd'], ['ccc', 'bbbbbb']]);
  });

  it('runs up to `concurrency` batches at once', async () => {
    let active = 0;
    let peak = 0;
    await encodeMany(Array.from({ length: 12 }, (_, i) => `t${i}`), async (batch) => {
      active += 1;
      peak = Math.max(peak, active);
      await tick();
      active -= 1;
      return batch.map(() => 0);
    }, { batchSize: 2, concurrency: 3 });
    expect(peak).toBe(3);
  });

  it('stops starting batches after the deadline and reports each finished batch', async () => {
    let clock = 0;
    const seen: number[] = [];
    const out = await encodeMany(['a', 'b', 'c', 'd'], async (batch) => {
      clock += 10;
      return batch.map(() => 1);
    }, { batchSize: 1, concurrency: 1, deadline: 15, now: () => clock, onBatch: (indices) => { seen.push(...indices); } });
    expect(out.filter((v) => v !== undefined)).toHaveLength(2);
    expect(seen).toHaveLength(2);
  });
});

describe('SessionPool', () => {
  it('never hands one session to two callers at once', async () => {
    const pool = new SessionPool(['s1', 's2']);
    const busy = new Set<string>();
    let clash = false;
    await Promise.all(Array.from({ length: 8 }, () => pool.use(async (s) => {
      if (busy.has(s)) clash = true;
      busy.add(s);
      await tick();
      busy.delete(s);
    })));
    expect(clash).toBe(false);
  });
});

describe('channel settings', () => {
  it('defaults to one channel and the runtime thread count', () => {
    expect(embeddingChannels()).toBe(1);
    expect(embeddingThreads()).toBeUndefined();
  });

  it('reads and clamps the env', () => {
    process.env.EMBEDDINGS_CHANNELS = '8';
    process.env.EMBEDDINGS_THREADS = '9';
    expect(embeddingChannels()).toBe(8);
    expect(embeddingThreads()).toBe(9);
    process.env.EMBEDDINGS_CHANNELS = '0';
    expect(embeddingChannels()).toBe(1);
  });
});

describe('CPU budget', () => {
  it('is off unless EMBEDDINGS_CPU_PERCENT is set', () => {
    expect(cpuBudget()).toBeUndefined();
  });

  it('splits the share of physical cores into channels and threads within the budget', () => {
    process.env.EMBEDDINGS_CPU_PERCENT = '100';
    const plan = cpuBudget()!;
    expect(plan.channels).toBeGreaterThanOrEqual(1);
    expect(plan.channels * plan.threads).toBeLessThanOrEqual(physicalCores());
    expect(embeddingChannels()).toBe(plan.channels);
    expect(embeddingThreads()).toBe(plan.threads);
  });

  it('lets explicit channels and threads override the budget', () => {
    process.env.EMBEDDINGS_CPU_PERCENT = '100';
    process.env.EMBEDDINGS_CHANNELS = '3';
    process.env.EMBEDDINGS_THREADS = '2';
    expect(embeddingChannels()).toBe(3);
    expect(embeddingThreads()).toBe(2);
  });
});

describe('memory cap', () => {
  it('limits channels to what fits into the RAM share', () => {
    process.env.EMBEDDINGS_CPU_PERCENT = '100';
    process.env.EMBEDDINGS_MEM_PERCENT = '1';
    process.env.EMBEDDINGS_CHANNEL_MB = String(Math.ceil(os.totalmem() / 1048576));
    expect(memoryChannelCap()).toBe(1);
    expect(cpuBudget()!.channels).toBe(1);
  });

  it('keeps the thread budget when memory caps the channels', () => {
    process.env.EMBEDDINGS_CPU_PERCENT = '100';
    process.env.EMBEDDINGS_MEM_PERCENT = '1';
    process.env.EMBEDDINGS_CHANNEL_MB = '999999999';
    const plan = cpuBudget()!;
    expect(plan.channels).toBe(1);
    expect(plan.threads).toBe(physicalCores());
  });
});
