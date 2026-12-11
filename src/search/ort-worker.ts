/**
 * Inference channel on a worker thread.
 *
 * onnxruntime-node runs `session.run` synchronously on the calling thread even though it returns
 * a Promise, so sessions on the main thread encode one batch at a time and freeze the server's
 * event loop while they do. Each worker owns one session; the main thread only tokenizes.
 */
import { parentPort, workerData } from 'node:worker_threads';

interface WorkerInit {
  modelPath: string;
  intraOpNumThreads?: number;
  allowSpinning?: boolean;
}

interface RunRequest {
  id: number;
  feeds: Record<string, { type: string; data: ArrayBufferView; dims: number[] }>;
}

const init = workerData as WorkerInit;

void (async () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ort: any = await import('onnxruntime-node');
  const session = await ort.InferenceSession.create(init.modelPath, {
    executionProviders: ['cpu'],
    ...(init.intraOpNumThreads ? { intraOpNumThreads: init.intraOpNumThreads } : {}),
    // Idle ORT threads spin by default and steal cores from the other channels.
    ...(init.allowSpinning ? {} : { extra: { session: { intra_op: { allow_spinning: '0' }, inter_op: { allow_spinning: '0' } } } }),
  });
  parentPort!.postMessage({ ready: true, inputNames: session.inputNames, outputNames: session.outputNames });

  parentPort!.on('message', async ({ id, feeds }: RunRequest) => {
    try {
      const tensors: Record<string, unknown> = {};
      for (const [name, feed] of Object.entries(feeds)) {
        tensors[name] = new ort.Tensor(feed.type as 'int64', feed.data as BigInt64Array, feed.dims);
      }
      const out = await session.run(tensors);
      const result: Record<string, { data: Float32Array; dims: readonly number[] }> = {};
      const transfer: ArrayBuffer[] = [];
      for (const [name, tensor] of Object.entries(out as Record<string, { data: Float32Array; dims: readonly number[] }>)) {
        const data = tensor.data as Float32Array;
        result[name] = { data, dims: tensor.dims };
        transfer.push(data.buffer as ArrayBuffer);
      }
      parentPort!.postMessage({ id, result }, transfer);
    } catch (e) {
      parentPort!.postMessage({ id, error: e instanceof Error ? e.message : String(e) });
    }
  });
})();
