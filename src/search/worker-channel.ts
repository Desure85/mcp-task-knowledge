import { Worker } from 'node:worker_threads';

type Feed = { type: string; data: ArrayBufferView; dims: readonly number[] };
type Output = Record<string, { data: Float32Array; dims: readonly number[] }>;

/**
 * `EMBEDDINGS_CHANNELS` or `EMBEDDINGS_CPU_PERCENT` moves inference to worker threads; with
 * neither set it stays in-process as before.
 */
export function workerChannelsEnabled(): boolean {
  return Boolean(process.env.EMBEDDINGS_CHANNELS) || Boolean(process.env.EMBEDDINGS_CPU_PERCENT);
}

/** One onnxruntime session on its own thread (see ort-worker.ts). */
export class WorkerChannel {
  private seq = 0;
  private readonly pending = new Map<number, { resolve: (out: Output) => void; reject: (err: Error) => void }>();

  private constructor(private readonly worker: Worker) {
    worker.on('message', (msg: { id?: number; result?: Output; error?: string }) => {
      if (msg.id === undefined) return;
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      if (this.pending.size === 0) this.worker.unref();
      if (msg.error) waiter.reject(new Error(msg.error));
      else waiter.resolve(msg.result!);
    });
    worker.on('error', (err) => {
      for (const waiter of this.pending.values()) waiter.reject(err);
      this.pending.clear();
    });
    worker.unref();
  }

  static start(modelPath: string, intraOpNumThreads?: number): Promise<WorkerChannel> {
    const worker = new Worker(new URL('./ort-worker.js', import.meta.url), { workerData: { modelPath, intraOpNumThreads, allowSpinning: process.env.EMBEDDINGS_SPIN === '1' } });
    return new Promise((resolve, reject) => {
      const onReady = (msg: { ready?: boolean }) => {
        if (!msg.ready) return;
        worker.off('message', onReady);
        resolve(new WorkerChannel(worker));
      };
      worker.on('message', onReady);
      worker.once('error', reject);
    });
  }

  /** Same shape as `InferenceSession.run` output: name → { data, dims }. */
  run(feeds: Record<string, unknown>): Promise<Output> {
    const id = ++this.seq;
    const plain: Record<string, Feed> = {};
    for (const [name, tensor] of Object.entries(feeds)) {
      const t = tensor as Feed;
      plain[name] = { type: t.type, data: t.data, dims: [...t.dims] };
    }
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      // Idle channels must not keep the process alive; busy ones must.
      this.worker.ref();
      this.worker.postMessage({ id, feeds: plain });
    });
  }

  terminate(): Promise<number> {
    return this.worker.terminate();
  }
}
