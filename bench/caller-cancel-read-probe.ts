import { Agent, get } from 'node:http';
import { performance } from 'node:perf_hooks';
import { parentPort, workerData } from 'node:worker_threads';

export type ReadProbeSample = { at: number; ms: number; ok: boolean };
export type ReadProbeReport = { samples: ReadProbeSample[]; missedStarts: number[] };

// A worker issues requests on its own clock, including when the gateway cannot service them yet.
const { url, token } = workerData as { url: string; token: string };
const port = parentPort!;
const agent = new Agent({ keepAlive: true, maxSockets: 96 });
const samples: ReadProbeSample[] = [];
const missedStarts: number[] = [];
let inflight = 0,
  stopping = false,
  warmed = 0;
const finish = () => {
  if (!stopping || inflight) return;
  agent.destroy();
  port.postMessage({ samples, missedStarts } satisfies ReadProbeReport);
  port.close();
};
const send = () => {
  const at = Date.now();
  if (inflight >= 96) {
    missedStarts.push(at);
    return;
  }
  inflight++;
  const start = performance.now();
  let finished = false;
  const record = (ok: boolean) => {
    if (finished) return;
    finished = true;
    samples.push({ at, ms: performance.now() - start, ok });
    inflight--;
    if (ok && ++warmed === 5) port.postMessage('ready');
    finish();
  };
  const request = get(url, { agent, headers: { authorization: `Bearer ${token}` } }, (res) => {
    res.on('error', () => record(false));
    res.on('end', () => record(res.statusCode === 200));
    res.resume();
  });
  request.setTimeout(5000, () => request.destroy(new Error('Read probe timed out')));
  request.on('error', () => record(false));
  request.on('close', () => record(false));
};
const timer = setInterval(send, 5);
port.once('message', () => {
  stopping = true;
  clearInterval(timer);
  finish();
});
