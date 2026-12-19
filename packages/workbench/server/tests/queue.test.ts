import { describe, expect, it } from 'vitest';
import { JobQueue } from '../queue.ts';

describe('JobQueue', () => {
  it('enforces maxConcurrency and supports cancelling queued/active jobs', async () => {
    const queue = new JobQueue(2);
    const resolvers: Array<() => void> = [];
    const started: string[] = [];
    const aborted: string[] = [];

    const makeTask = (jobId: string) => ({
      jobId,
      run: (signal: AbortSignal) =>
        new Promise<void>((resolve) => {
          started.push(jobId);
          signal.addEventListener('abort', () => {
            aborted.push(jobId);
            resolve();
          });
          resolvers.push(resolve);
        }),
    });

    expect(queue.enqueue(makeTask('j1'))).toEqual({ accepted: true, position: 0 });
    expect(queue.enqueue(makeTask('j2'))).toEqual({ accepted: true, position: 0 });
    expect(queue.enqueue(makeTask('j3'))).toEqual({ accepted: true, position: 1 });
    expect(queue.enqueue(makeTask('j1')).accepted).toBe(false);
    expect(started).toEqual(['j1', 'j2']);
    expect(queue.stats()).toEqual({ active: 2, queued: 1, maxConcurrency: 2 });

    // Cancel queued j3 before it starts
    expect(queue.cancel('j3')).toBe(true);
    expect(queue.stats().queued).toBe(0);

    // Cancel active j1
    expect(queue.cancel('j1')).toBe(true);
    expect(aborted).toEqual(['j1']);

    resolvers.forEach((r) => r());
    await new Promise((r) => setTimeout(r, 10));
    expect(queue.stats().active).toBe(0);
  });

  it('guards non-finite maxConcurrency against NaN deadlock and supports cancelAndWait', async () => {
    const queue = new JobQueue(Number('not-a-number'));
    expect(queue.stats().maxConcurrency).toBe(2);

    let cleanupFinished = false;
    queue.enqueue({
      jobId: 'slow-job',
      run: (signal) =>
        new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => {
            setTimeout(() => {
              cleanupFinished = true;
              resolve();
            }, 40);
          });
        }),
    });

    const cancelled = await queue.cancelAndWait('slow-job', 2000);
    expect(cancelled).toBe(true);
    expect(cleanupFinished).toBe(true);
    expect(queue.stats().active).toBe(0);

    // Bounded wait when a task refuses to resolve after abort returns false on timeout
    queue.enqueue({
      jobId: 'stuck-job',
      run: () => new Promise<void>(() => {}),
    });
    const t0 = Date.now();
    const cancelledStuck = await queue.cancelAndWait('stuck-job', 80);
    expect(cancelledStuck).toBe(false);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(await queue.cancelAndWait('nonexistent')).toBe(false);

    // active entry is already registered when task runs synchronously
    let busyInsideRun = false;
    queue.enqueue({
      jobId: 'sync-check',
      run: () => {
        busyInsideRun = queue.isBusy('sync-check');
        return Promise.resolve();
      },
    });
    expect(busyInsideRun).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
  });

  it('cancels all active and pending tasks in cancelAllAndWait', async () => {
    const queue = new JobQueue(1);
    const events: string[] = [];
    queue.enqueue({
      jobId: 'active-1',
      run: (signal) =>
        new Promise<void>((resolve) => {
          events.push('active-1:start');
          signal.addEventListener('abort', () => {
            events.push('active-1:abort');
            setTimeout(() => {
              events.push('active-1:done');
              resolve();
            }, 30);
          });
        }),
    });
    queue.enqueue({
      jobId: 'pending-1',
      run: () => {
        events.push('pending-1:start');
        return Promise.resolve();
      },
    });
    await queue.cancelAllAndWait(2000);
    expect(events).toEqual(['active-1:start', 'active-1:abort', 'active-1:done']);
    expect(queue.stats()).toEqual({ active: 0, queued: 0, maxConcurrency: 1 });
  });
});
