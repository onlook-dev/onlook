import { afterEach, expect, test } from 'bun:test';
import { takeComplaints } from '../testing/dom.js';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ImageThumbnail, SubmittedAttachments } from '@studio/chat-ui';
import type { ImageRef } from '@studio/events';

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  container?.remove();
  expect(takeComplaints()).toEqual([]);
});

function resolver() {
  const answers: ((url: string | null) => void)[] = [];
  const listeners = new Set<() => void>();
  const owners = new Set<object>();
  let version = 0;
  const resolve = Object.assign(
    (_ref: ImageRef): Promise<string | null> => new Promise((finish) => { answers.push(finish); }),
    {
      retain: (_ref: ImageRef) => {
        const owner = {};
        owners.add(owner);
        return () => { owners.delete(owner); };
      },
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      version: () => version,
    },
  );
  return {
    resolve,
    answers,
    owners,
    clear: () => {
      version += 1;
      for (const listener of listeners) listener();
    },
  };
}

test('transcript thumbnails and submitted previews release their own image leases on unmount', async () => {
  const { resolve, owners } = resolver();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const image: ImageRef = { id: 'image', mediaType: 'image/png' };
  const thumbnail = <ImageThumbnail image={image} resolve={resolve} alt="Page preview" unavailableLabel="Image unavailable" />;
  await act(async () => root!.render(<>{thumbnail}<SubmittedAttachments attachments={[image]} resolveImage={resolve} imageLabel="Image" imageAlt="Page preview" imageUnavailable="Image unavailable" /></>));
  expect(owners.size).toBe(2);
  await act(async () => root!.render(<>{thumbnail}</>));
  expect(owners.size).toBe(1);
  await act(async () => root!.unmount());
  root = undefined;
  expect(owners.size).toBe(0);
});

test('cache invalidation reloads mounted consumers and rejects their previous generation callbacks', async () => {
  const { resolve, answers, clear, owners } = resolver();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root!.render(<ImageThumbnail image={{ id: 'image', mediaType: 'image/png' }} resolve={resolve} alt="Page preview" unavailableLabel="Image unavailable" />));
  await act(async () => clear());
  expect(answers).toHaveLength(2);
  expect(owners.size).toBe(1);
  await act(async () => { answers[0]!('blob:old'); });
  expect(container.querySelector('img')).toBeNull();
  expect(container.querySelector('[data-testid="chat-image-loading"]')).not.toBeNull();
  await act(async () => { answers[1]!('blob:new'); });
  expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:new');
  await act(async () => clear());
  expect(container.querySelector('img')).toBeNull();
  await act(async () => { answers[2]!('blob:returned'); });
  expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:returned');
});
