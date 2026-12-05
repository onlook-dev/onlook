import { expect, test } from 'bun:test';
import { IPC_EMIT } from '@studio/events';
import { RailOrders } from './rail-orders.js';

function tab(id: number) {
  const sent: unknown[][] = [];
  return { sent, contents: { id, isDestroyed: () => false, send: (...args: unknown[]) => { sent.push(args); } } };
}

const LIVE = { tabId: 'project', slots: { rails: { left: false, right: false } }, phase: 'live' } as const;
const CLOSED = [
  [IPC_EMIT.chromeActionForwarded, { tabId: 'project', slot: 'rail', side: 'left', hidden: true }],
  [IPC_EMIT.chromeActionForwarded, { tabId: 'project', slot: 'rail', side: 'right', hidden: true }],
];

test('an order to a settled tab goes at once (ONL-3492)', async () => {
  const { sent, contents } = tab(7);
  expect(await new RailOrders().order('project', contents, { left: true, right: true }, { isSettled: true, limitMs: 1_000 })).toBe(true);
  expect(sent).toEqual(CLOSED);
});

test('an order to a tab still landing its Project waits for that renderer to publish a live band (ONL-3492)', async () => {
  const orders = new RailOrders();
  const { sent, contents } = tab(7);
  const sending = orders.order('project', contents, { left: true, right: true }, { isSettled: false, limitMs: 1_000 });
  orders.heard(7, { ...LIVE, phase: 'thawing' });
  orders.heard(8, LIVE);
  expect(sent).toEqual([]);
  orders.heard(7, LIVE);
  expect(await sending).toBe(true);
  expect(sent).toEqual(CLOSED);
});

test('an order whose tab never settles is dropped at its limit and reports so (ONL-3492)', async () => {
  const orders = new RailOrders();
  const { sent, contents } = tab(7);
  expect(await orders.order('project', contents, { left: true, right: true }, { isSettled: false, limitMs: 5 })).toBe(false);
  orders.heard(7, LIVE);
  expect(sent).toEqual([]);
});
