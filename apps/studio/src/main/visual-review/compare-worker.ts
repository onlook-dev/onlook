import { parentPort } from 'node:worker_threads';
import { comparePngs } from './compare.js';
import type { CompareReply, CompareRequest } from './compare-protocol.js';

parentPort?.on('message', (request: CompareRequest) => {
  const outcome = comparePngs(request.baseline, request.current);
  const reply: CompareReply = outcome.ok
    ? { id: request.id, ok: true, diffPng: outcome.diffPng, metrics: outcome.metrics }
    : { id: request.id, ok: false, reason: outcome.reason };
  parentPort?.postMessage(reply);
});
