import { readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { BflError } from './bfl.ts';
import type { Bfl } from './bfl.ts';
import { createJobRunner, realTiming } from './job-runner.ts';
import type { SaveArtifact } from './content-library.ts';
import type { ImageJob, JobStore } from './jobs.ts';
import { inspectReference, writeBounded } from './media.ts';

const unconfirmed = 'Check your Black Forest Labs project for this request before generating again.';
const outputLimit = 100 * 1024 ** 2;

export function createImageWorker(
  store: JobStore['images'], directoryFor: (id: string) => string, provider: Bfl,
  report: (message: string) => void, timing = realTiming, saveArtifact: SaveArtifact,
) {
  const runner = createJobRunner(store.next, processJob, report);
  const { signal } = runner;

  async function describeOutput(path: string, job: ImageJob) {
    const { extension, contentType, width, height } = await inspectReference(path);
    return {
      name: 'flux-' + job.id.slice(0, 8) + '.' + extension,
      file: 'result.' + extension,
      contentType,
      info: { width, height },
    };
  }

  async function saveResult(sample: string, directory: string, job: ImageJob) {
    const partial = join(directory, 'result.part');
    try {
      await rm(partial, { force: true });
      const body = await provider.download(sample, signal);
      await writeBounded(body, partial, outputLimit, 'Generated image', signal);
      const output = await describeOutput(partial, job);
      signal.throwIfAborted();
      await rename(partial, join(directory, output.file));
      return output;
    } catch (error) {
      await rm(partial, { force: true }).catch(() => {});
      throw error;
    }
  }

  async function poll(job: ImageJob, directory: string) {
    const publish = (output: NonNullable<ImageJob['output']>) => saveArtifact(directory, output,
      () => store.update(job, 'ready', { output, issue: undefined }),
      issue => store.update(job, 'paused', { issue }));
    if (job.status === 'saving') {
      // The final file may already be present after an interrupted database update.
      for (const extension of ['jpg', 'png', 'webp']) {
        const file = 'result.' + extension;
        const path = join(directory, file);
        if (!await stat(path).then(info => info.isFile(), () => false)) continue;
        const output = await describeOutput(path, job).catch(() => undefined);
        if (output?.file !== file) continue;
        await rm(join(directory, 'result.part'), { force: true }).catch(() => {});
        await publish(output);
        return;
      }
    }

    const deadline = timing.now() + 15 * 60_000;
    let interval = 1500;
    let statusFailures = 0;
    let downloadFailures = 0;
    while (timing.now() < deadline) {
      signal.throwIfAborted();
      let result: Awaited<ReturnType<Bfl['status']>>;
      try {
        result = await provider.status(job.pollingUrl!, job.requestId!, signal);
      } catch (error) {
        signal.throwIfAborted();
        statusFailures++;
        const delay = Math.max(interval, error instanceof BflError ? error.retryAfter ?? 0 : 0);
        if (error instanceof BflError && error.transient && statusFailures < 5 && timing.now() + delay < deadline) {
          await timing.wait(delay, signal);
          interval = Math.min(interval * 2, 10_000);
          continue;
        }
        store.update(job, 'paused', {
          issue: error instanceof BflError ? error.message : 'Could not check Black Forest Labs. Select Resume to check again.',
        });
        return;
      }
      statusFailures = 0;
      const settledCredits = result.settledCredits ?? job.settledCredits;

      if (result.status === 'Ready') {
        job = store.update(job, 'saving', { settledCredits });
        let output: ImageJob['output'];
        try {
          output = await saveResult(result.sample!, directory, job);
        } catch (error) {
          signal.throwIfAborted();
          downloadFailures++;
          const delay = Math.max(interval, error instanceof BflError ? error.retryAfter ?? 0 : 0);
          if (downloadFailures < 3 && timing.now() + delay < deadline) {
            await timing.wait(delay, signal);
            continue;
          }
          const expired = error instanceof BflError && (error.status === 403 || error.status === 404);
          store.update(job, expired ? 'failed' : 'paused', {
            issue: expired
              ? 'Black Forest Labs no longer serves the image download.'
              : 'The image could not be saved. Check available disk space and select Resume.',
          });
          return;
        }
        await publish(output);
        return;
      }

      if (result.status === 'Pending' || result.status === 'Reasoning' || result.status === 'Generating') {
        const status = { Pending: 'queued', Reasoning: 'reasoning', Generating: 'processing' } as const;
        if (job.status !== status[result.status]) job = store.update(job, status[result.status]);
        await timing.wait(interval, signal);
        interval = Math.min(interval * 1.5, 10_000);
        continue;
      }

      const moderation = result.status === 'Request Moderated' || result.status === 'Content Moderated';
      const issues = {
        'Request Moderated': 'Black Forest Labs rejected the prompt or a reference during moderation.',
        'Content Moderated': 'Black Forest Labs rejected the generated image during moderation.',
        'Task not found': 'Black Forest Labs could not find the image request. It may have expired.',
        'No Card Generated': 'Black Forest Labs finished the request without an image.',
        Error: 'Black Forest Labs could not finish this image. Check the request in your BFL project.',
        Failed: 'Black Forest Labs could not finish this image. Check the request in your BFL project.',
      };
      store.update(job, moderation ? 'moderated' : 'failed', { issue: issues[result.status], settledCredits });
      return;
    }
    store.update(job, 'paused', { issue: 'Automatic monitoring timed out. Select Resume to check the same image request.' });
  }

  async function processJob(job: ImageJob) {
    const directory = directoryFor(job.id);
    if (job.requestId && job.pollingUrl) {
      await poll(job, directory);
      return;
    }
    if (job.status === 'submitting') {
      store.update(job, 'unconfirmed', { issue: unconfirmed });
      return;
    }

    let images: string[];
    try {
      images = [];
      for (const reference of job.references) {
        signal.throwIfAborted();
        images.push(await readFile(join(directory, reference.file), { encoding: 'base64', signal }));
      }
    } catch {
      signal.throwIfAborted();
      store.update(job, 'failed', { issue: 'The studio could not read the saved reference images.' });
      return;
    }

    signal.throwIfAborted();
    job = store.update(job, 'submitting');
    let receipt: Awaited<ReturnType<Bfl['submit']>>;
    try {
      receipt = await provider.submit(job.prompt, job.settings, images, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof BflError && error.status && error.status >= 400 && error.status < 500 && error.status !== 408) {
        store.update(job, 'failed', { issue: error.message });
      } else {
        store.update(job, 'unconfirmed', { issue: unconfirmed });
      }
      return;
    }
    job = store.update(job, 'queued', { requestId: receipt.id, pollingUrl: receipt.url });
    await poll(job, directory);
  }

  return runner;
}
