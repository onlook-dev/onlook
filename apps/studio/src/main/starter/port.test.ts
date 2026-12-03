import { describe, expect, test } from 'bun:test';
import { createServer, type Server } from 'node:net';
import { holdPort, isPortFree, pickStarterPort, releasePorts } from './port.js';

function listen(host: string): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, host, () => resolve({ server, port: (server.address() as { port: number }).port }));
  });
}

const hasIpv6Loopback = await listen('::1').then(({ server }) => { server.close(); return true; }, () => false);

describe('a starter port', () => {
  test.skipIf(!hasIpv6Loopback)('is taken when another server listens on it over IPv6 only (skipped where ::1 cannot be bound)', async () => {
    const { server, port } = await listen('::1');
    try {
      expect(await isPortFree(port)).toBe(false);
    } finally {
      server.close();
    }
  });

  test('is taken when another server listens on it over IPv4', async () => {
    const { server, port } = await listen('127.0.0.1');
    try {
      expect(await isPortFree(port)).toBe(false);
    } finally {
      server.close();
    }
  });

  test('is taken while Onlook holds it for another server, and free once released', async () => {
    const { server, port } = await listen('127.0.0.1');
    await new Promise((resolve) => server.close(resolve));
    const owner = {};
    holdPort(port, owner);
    expect(await isPortFree(port)).toBe(false);
    releasePorts(owner);
    expect(await isPortFree(port)).toBe(true);
  });

  test('held for a project setup is never the one picked', async () => {
    const setup = {};
    holdPort(4750, setup);
    try {
      expect(await pickStarterPort(4750)).not.toBe(4750);
      expect(holdPort(4750, {})).toBe(false);
    } finally {
      releasePorts(setup);
    }
  });
});
