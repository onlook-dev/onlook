import type { Readable, Writable } from 'node:stream';

export const CLOSED_LINE: string;
export const CLOSED_INSTRUCTIONS: string;
export const TIMEOUT_LINE: string;
export const BATCH_LINE: string;
export const POLL_MS: number;
export const PROTOCOL_VERSIONS: string[];
export const REQUEST_TIMEOUT_MS: number;
export const TOOL_TIMEOUT_MS: number;
export const CHECK_TIMEOUT_MS: number;

export function runBridge(options: {
  input: Readable;
  output: Writable;
  connectionFile: string;
  pollMs?: number;
  requestTimeoutMs?: number;
  toolTimeoutMs?: number;
  checkTimeoutMs?: number;
}): {
  done: Promise<void>;
  close: () => Promise<void>;
};
