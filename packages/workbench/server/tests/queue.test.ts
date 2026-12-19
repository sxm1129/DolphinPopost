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
});
