import fs from 'node:fs';
import os from 'node:os';

/**
 * Embedding channels: several inference sessions encode batches in parallel.
 *
 * One session spread over every core scales poorly (threads wait on each other inside one op),
 * so N sessions with fewer threads each give more throughput on a many-core CPU. Texts are
 * sorted by length before batching: a batch is padded to its longest text, and mixing a long
 * method with short getters makes every row pay for the long one.
 */

/** Hands out free sessions; callers wait when all are busy. */
export class SessionPool<S> {
  private readonly free: S[];
  private readonly waiters: Array<(session: S) => void> = [];

  constructor(sessions: S[]) {
    if (sessions.length === 0) throw new Error('SessionPool needs at least one session');
    this.free = [...sessions];
  }

  async use<R>(work: (session: S) => Promise<R>): Promise<R> {
    const session = this.free.pop() ?? (await new Promise<S>((resolve) => this.waiters.push(resolve)));
    try {
      return await work(session);
    } finally {
      const next = this.waiters.shift();
      if (next) next(session);
      else this.free.push(session);
    }
  }
}

export interface EncodeManyOptions<V = unknown> {
  batchSize: number;
  concurrency: number;
  /** Stop starting new batches after this moment (epoch ms); unfinished texts stay undefined. */
  deadline?: number;
  now?: () => number;
  /** Called after each batch with input indices and their vectors — persist as you go. */
  onBatch?: (indices: number[], vectors: V[]) => Promise<void> | void;
}

/**
 * Encode `texts` in length-sorted batches, up to `concurrency` batches at once.
 * Returns vectors in input order; a slot is undefined only when the deadline cut it off.
 */
export async function encodeMany<V>(
  texts: string[],
  encodeBatch: (batch: string[]) => Promise<V[]>,
  options: EncodeManyOptions<V>,
): Promise<Array<V | undefined>> {
  const out: Array<V | undefined> = new Array(texts.length).fill(undefined);
  if (texts.length === 0) return out;
  const order = texts.map((_, index) => index).sort((a, b) => texts[a].length - texts[b].length);
  const batchSize = Math.max(1, options.batchSize);
  const batches: number[][] = [];
  for (let i = 0; i < order.length; i += batchSize) batches.push(order.slice(i, i + batchSize));

  const now = options.now ?? Date.now;
  let next = 0;
  const worker = async () => {
    while (next < batches.length) {
      if (options.deadline !== undefined && now() > options.deadline) return;
      const batch = batches[next++];
      const vectors = await encodeBatch(batch.map((index) => texts[index]));
      batch.forEach((index, j) => {
        out[index] = vectors[j];
      });
      await options.onBatch?.(batch, vectors);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, options.concurrency) }, worker));
  return out;
}

/** Physical cores: unique (package, core) pairs on Linux, half the logical CPUs elsewhere. */
export function physicalCores(): number {
  try {
    const base = '/sys/devices/system/cpu';
    const seen = new Set<string>();
    for (const entry of fs.readdirSync(base)) {
      if (!/^cpu\d+$/.test(entry)) continue;
      const dir = `${base}/${entry}/topology`;
      const pkg = fs.readFileSync(`${dir}/physical_package_id`, 'utf8').trim();
      const core = fs.readFileSync(`${dir}/core_id`, 'utf8').trim();
      seen.add(`${pkg}:${core}`);
    }
    if (seen.size > 0) return seen.size;
  } catch {
    // Not Linux or no sysfs: fall back below.
  }
  return Math.max(1, Math.floor(os.availableParallelism() / 2));
}

/** Threads per channel that measured best on a 36-core Haswell box (see embeddings-autotune). */
const DEFAULT_THREADS_PER_CHANNEL = 9;

/** Default memory estimate per channel: model weights plus activations for a 16 × 256 batch. */
const DEFAULT_CHANNEL_MB = 700;

/**
 * Channels that fit into `EMBEDDINGS_MEM_PERCENT` of RAM (default 25%), at `EMBEDDINGS_CHANNEL_MB`
 * per channel (default 700; `embeddings-autotune` measures it for the configured model).
 */
export function memoryChannelCap(): number {
  const pct = Number(process.env.EMBEDDINGS_MEM_PERCENT ?? 25);
  const perChannel = Number(process.env.EMBEDDINGS_CHANNEL_MB ?? DEFAULT_CHANNEL_MB);
  if (!Number.isFinite(pct) || pct <= 0 || !Number.isFinite(perChannel) || perChannel <= 0) return 64;
  const budgetMb = (os.totalmem() / 1048576) * (Math.min(100, pct) / 100);
  return Math.max(1, Math.floor(budgetMb / perChannel));
}

/**
 * `EMBEDDINGS_CPU_PERCENT` (1-100): share of the machine's physical cores for embeddings, split
 * into channels of ~DEFAULT_THREADS_PER_CHANNEL threads and capped by memory (memoryChannelCap).
 * Explicit CHANNELS/THREADS win.
 */
export function cpuBudget(): { channels: number; threads: number } | undefined {
  const pct = Number(process.env.EMBEDDINGS_CPU_PERCENT);
  if (!Number.isFinite(pct) || pct <= 0) return undefined;
  const budget = Math.max(1, Math.round((physicalCores() * Math.min(100, pct)) / 100));
  const byCpu = Math.max(1, Math.round(budget / DEFAULT_THREADS_PER_CHANNEL));
  const channels = Math.min(byCpu, memoryChannelCap());
  return { channels, threads: Math.max(1, Math.floor(budget / channels)) };
}

/** `EMBEDDINGS_CHANNELS`: parallel inference workers (default 1, or derived from the CPU budget). */
export function embeddingChannels(): number {
  const raw = Number(process.env.EMBEDDINGS_CHANNELS ?? cpuBudget()?.channels ?? 1);
  return Number.isFinite(raw) && raw >= 1 ? Math.min(64, Math.floor(raw)) : 1;
}

/** `EMBEDDINGS_THREADS`: intra-op threads per channel; unset keeps the budget or runtime default. */
export function embeddingThreads(): number | undefined {
  const raw = Number(process.env.EMBEDDINGS_THREADS ?? cpuBudget()?.threads);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : undefined;
}
