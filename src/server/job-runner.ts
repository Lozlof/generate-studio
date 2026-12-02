import { setTimeout as sleep } from 'node:timers/promises';

export const realTiming = {
  now: Date.now,
  wait: (ms: number, signal: AbortSignal): Promise<unknown> => sleep(ms, undefined, { signal }),
};
export type Timing = typeof realTiming;

export function createJobRunner<Job>(
  next: () => Job | undefined, process: (job: Job) => Promise<void>, report: (message: string) => void,
) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setInterval> | undefined;
  let task: Promise<void> | undefined;

  function kick() {
    if (task || signal.aborted) return task;
    task = (async () => {
      while (!signal.aborted) {
        const job = next();
        if (!job) return;
        await process(job);
      }
    })().catch(() => {
      if (!signal.aborted) report('The jobs worker encountered a local storage or processing error and will try again.');
    }).finally(() => { task = undefined; });
    return task;
  }

  return {
    signal,
    kick,
    start() {
      if (!timer) timer = setInterval(kick, 2000).unref();
      void kick();
    },
    async stop() {
      clearInterval(timer);
      controller.abort();
      await task;
    },
  };
}
