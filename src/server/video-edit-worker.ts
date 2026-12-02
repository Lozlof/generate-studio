import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createJobRunner, realTiming } from './job-runner.ts';
import type { SaveArtifact } from './content-library.ts';
import { outputFile, outputPart, videoOutputAsset } from './jobs.ts';
import type { EditJob, JobStore, StoredAsset } from './jobs.ts';
import { InputError, inspectEditVideo, saveOutput } from './media.ts';
import { RunwayError } from './runway.ts';
import type { Runway } from './runway.ts';

const pollInterval = 5000;
const pollWindow = 15 * 60_000;
const unconfirmed = 'Runway may have received this edit. Check Runway Dev before submitting it again.';
const inspectResult = (path: string) => inspectEditVideo(path, false);

function retryWait(attempts: number, error?: unknown) {
  const delay = Math.min(pollInterval * 2 ** attempts, 30_000);
  const backoff = delay + Math.floor(Math.random() * delay / 2);
  return Math.max(backoff, error instanceof RunwayError ? error.retryAfter ?? 0 : 0);
}

function issueFor(error: unknown, fallback: string) {
  return error instanceof RunwayError ? error.message : fallback;
}

export function createEditWorker(
  store: JobStore['edits'], directoryFor: (id: string) => string, provider: Runway,
  report: (message: string) => void, timing = realTiming, saveArtifact: SaveArtifact,
) {
  const runner = createJobRunner(store.next, processJob, report);
  const { signal } = runner;

  async function upload(directory: string, asset: StoredAsset) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await provider.upload(join(directory, asset.file), asset.file, asset.contentType, signal);
      } catch (error) {
        signal.throwIfAborted();
        if (attempt >= 2 || !(error instanceof RunwayError && error.transient)) throw error;
        const delay = retryWait(attempt, error);
        if (delay > 60_000) throw error;
        await timing.wait(delay, signal);
      }
    }
  }

  async function track(job: EditJob, directory: string, taskId: string) {
    const destination = join(directory, outputFile);
    const publish = (outputInfo: Awaited<ReturnType<typeof inspectResult>>) => saveArtifact(directory, videoOutputAsset('edit', job.id),
      () => store.update(job, 'ready', { outputInfo, issue: undefined }),
      issue => store.update(job, 'paused', { issue }));
    if (job.providerComplete && await stat(destination).then(info => info.isFile(), () => false)) {
      const outputInfo = await inspectResult(destination).catch(() => undefined);
      if (outputInfo) {
        await publish(outputInfo);
        return;
      }
    }

    const deadline = timing.now() + pollWindow;
    let delay = retryWait(0);
    let statusFailures = 0;
    let downloadFailures = 0;
    while (timing.now() + delay < deadline) {
      await timing.wait(delay, signal);
      signal.throwIfAborted();
      let task: Awaited<ReturnType<Runway['status']>>;
      try {
        task = await provider.status(taskId, signal);
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof RunwayError && error.transient && ++statusFailures < 5) {
          delay = retryWait(statusFailures, error);
          continue;
        }
        const status = error instanceof RunwayError && error.status === 404 ? 'failed' : 'paused';
        store.update(job, status, { issue: issueFor(error, 'Could not check the Runway task.') });
        return;
      }
      statusFailures = 0;

      if (task.status === 'queued' || task.status === 'processing') {
        const estimatedCredits = task.estimatedCredits ?? job.estimatedCredits;
        if (job.status !== task.status || job.estimatedCredits !== estimatedCredits) {
          job = store.update(job, task.status, { estimatedCredits });
        }
        delay = retryWait(0);
        continue;
      }
      if (task.status === 'succeeded') {
        job = store.update(job, 'saving', { providerComplete: true, chargedCredits: task.chargedCredits ?? job.chargedCredits });
        if (!task.downloadUrl) {
          store.update(job, 'paused', { issue: 'Runway completed the edit without a valid download URL. Select Resume to check again.' });
          return;
        }
        let outputInfo;
        try {
          const body = await provider.download(task.downloadUrl, signal);
          outputInfo = await saveOutput(body, join(directory, outputPart), destination, signal, inspectResult);
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof InputError) {
            store.update(job, 'failed', { issue: 'The Runway result could not be saved as a valid H.264 MP4 within the 200 MiB limit.' });
            return;
          }
          if (++downloadFailures < 3) {
            // A fresh task read can replace an expired signed download URL.
            delay = retryWait(downloadFailures - 1, error);
            continue;
          }
          const unavailable = error instanceof RunwayError && (error.status === 403 || error.status === 404);
          store.update(job, 'paused', { issue: unavailable
            ? 'Runway storage could not provide the video. Select Resume to request a fresh download URL.'
            : 'Could not save the edited video. Check available storage and select Resume.' });
          return;
        }
        await publish(outputInfo);
        return;
      }
      store.update(job, task.status, { issue: task.issue, chargedCredits: task.chargedCredits });
      return;
    }
    store.update(job, 'paused', { issue: 'Automatic monitoring timed out. Select Resume to check the same Runway task.' });
  }

  async function processJob(job: EditJob) {
    const directory = directoryFor(job.id);
    if (job.taskId) {
      await track(job, directory, job.taskId);
      return;
    }
    if (job.status === 'submitting') {
      store.update(job, 'unconfirmed', { issue: unconfirmed });
      return;
    }

    job = store.update(job, 'uploading');
    let videoUri: string;
    const keyframes: { uri: string; seconds: number }[] = [];
    try {
      videoUri = await upload(directory, job.source);
      for (const keyframe of job.keyframes) {
        const uri = await upload(directory, keyframe);
        keyframes.push({ uri, seconds: keyframe.seconds });
      }
    } catch (error) {
      signal.throwIfAborted();
      store.update(job, 'failed', { issue: issueFor(error, 'Could not read or upload the saved media. No edit was submitted.') });
      return;
    }

    signal.throwIfAborted();
    job = store.update(job, 'submitting');
    let receipt: Awaited<ReturnType<Runway['submit']>>;
    try {
      receipt = await provider.submit({
        videoUri, promptText: job.prompt, keyframes: keyframes.length ? keyframes : undefined,
        contentModeration: { publicFigureThreshold: job.publicFigureThreshold ?? 'auto' },
      }, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof RunwayError && error.status && error.status >= 400 && error.status < 500 && error.status !== 408) {
        store.update(job, 'failed', { issue: error.message });
      } else {
        store.update(job, 'unconfirmed', { issue: unconfirmed });
      }
      return;
    }
    job = store.update(job, 'queued', { taskId: receipt.id, estimatedCredits: receipt.estimatedCredits });
    await track(job, directory, receipt.id);
  }

  return runner;
}
