import { afterEach, describe, expect, test, vi } from 'vitest';
import { createOperationQueue } from './operation-queue.js';

describe('createOperationQueue', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('runs operations one at a time, in the order they arrive, even after one fails', async () => {
    const enqueue = createOperationQueue('Waiting');
    const order: string[] = [];
    let releaseFirst = () => {};
    const first = enqueue(
      () =>
        new Promise<string>((_resolve, reject) => {
          order.push('first started');
          releaseFirst = () => reject(new Error('first failed'));
        }),
      () => {},
    );
    const second = enqueue(
      async () => {
        order.push('second started');
        return 'second';
      },
      () => {},
    );

    await Promise.resolve();
    expect(order).toEqual(['first started']);
    releaseFirst();
    await expect(first).rejects.toThrow('first failed');
    await expect(second).resolves.toBe('second');
    expect(order).toEqual(['first started', 'second started']);
  });

  test('repeats the current stage while an operation runs, starting from the waiting status', async () => {
    vi.useFakeTimers();
    const enqueue = createOperationQueue('Waiting for the previous one');
    const reported: string[] = [];
    let finish = () => {};
    const running = enqueue(
      report =>
        new Promise<void>(resolve => {
          report('Searching');
          finish = resolve;
        }),
      status => reported.push(status),
    );
    await vi.advanceTimersByTimeAsync(10_000);
    finish();
    await running;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reported).toEqual(['Searching', 'Searching']);
  });
});
