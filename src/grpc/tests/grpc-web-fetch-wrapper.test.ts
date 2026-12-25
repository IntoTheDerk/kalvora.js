import { describe, expect, it } from 'vitest';

import { MinimalReader } from '../utils/grpc-web-fetch-wrapper.js';

describe('MinimalReader', () => {
  it('returns chunks and then clean EOF on genuine end-of-stream', async () => {
    const payload = new Uint8Array([10, 20, 30]);
    let pulled = false;

    const reader = new MinimalReader({
      pull(controller: { enqueue: (chunk: Uint8Array) => void; close: () => void }) {
        if (!pulled) {
          pulled = true;
          controller.enqueue(payload);
          return;
        }
        controller.close();
      }
    });

    await expect(reader.read()).resolves.toEqual({ done: false, value: payload });
    await expect(reader.read()).resolves.toEqual({ done: true, value: undefined });
  });

  it('rejects when pull() rejects asynchronously instead of returning EOF', async () => {
    const boom = new Error('network reset during pull');
    const reader = new MinimalReader({
      async pull() {
        throw boom;
      }
    });

    await expect(reader.read()).rejects.toBe(boom);
    await expect(reader.read()).rejects.toBe(boom);
  });

  it('rejects when pull() throws synchronously instead of returning EOF', async () => {
    const boom = new Error('sync pull failure');
    const reader = new MinimalReader({
      pull() {
        throw boom;
      }
    });

    await expect(reader.read()).rejects.toBe(boom);
    await expect(reader.read()).rejects.toBe(boom);
  });

  it('rejects when pull() signals controller.error() instead of returning EOF', async () => {
    const boom = new Error('controller stream error');
    const reader = new MinimalReader({
      pull(controller: { error: (err: Error) => void }) {
        controller.error(boom);
      }
    });

    await expect(reader.read()).rejects.toBe(boom);
    await expect(reader.read()).rejects.toBe(boom);
  });

  it('returns clean EOF for a direct empty Uint8Array', async () => {
    const reader = new MinimalReader(new Uint8Array(0));
    await expect(reader.read()).resolves.toEqual({ done: false, value: new Uint8Array(0) });
    await expect(reader.read()).resolves.toEqual({ done: true, value: undefined });
  });
});
