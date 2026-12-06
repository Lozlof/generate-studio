import { rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultRecastModel, recastModels, seedanceFinalizePath } from '../shared/recast.ts';
import { startProcess } from './executables.ts';
import { createJobRunner, realTiming } from './job-runner.ts';
import { ProviderError } from './higgsfield.ts';
import type { Higgsfield } from './higgsfield.ts';
import { outputFile, outputPart, videoOutputAsset } from './jobs.ts';
import type { SaveArtifact } from './content-library.ts';
import type { Job, JobStore } from './jobs.ts';
import { inspectVideo, saveOutput, videoCodec } from './media.ts';

const submissionWindow = 15 * 60_000;
const pollingWindow = 30 * 60_000;
const unconfirmed = 'Check the Higgsfield Requests page for this run before starting another generation.';
const audioPart = 'result.audio.part';

/** ffmpeg arguments that keep the result's video as is and replace its audio with the source's, if the source has any. */
export function sourceAudioArguments(result: string, source: string, output: string) {
  return [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', result, '-i', source,
    '-map', '0:v:0', '-map', '1:a:0?', '-c', 'copy', '-shortest', '-movflags', '+faststart', '-f', 'mp4', output,
  ];
}

function explain(error: unknown, fallback: string) {
  if (!(error instanceof ProviderError)) return fallback;
  return error.correlationId ? error.message + ' Support ID ' + error.correlationId + '.' : error.message;
}

export function createWorker(
  store: JobStore, root: string, provider: Higgsfield,
  report: (message: string) => void,
  timing = realTiming, saveArtifact: SaveArtifact, ffmpeg?: string,
) {
  const runner = createJobRunner(store.next, processJob, report);
  const { signal } = runner;

  async function upload(path: string, type: string) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await provider.upload(path, type, signal);
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof ProviderError) || !error.transient || attempt >= 2) throw error;
        const wait = Math.max(1000 * 2 ** attempt, error.retryAfter ?? 0);
        if (wait > 60_000) throw error;
        await timing.wait(wait, signal);
      }
    }
  }

  async function submit(job: Job) {
    const body = job.submitBody!;
    const started = job.submitStartedAt ?? timing.now();
    let delay = 1500;
    let uncertain = Boolean(job.submitAttempts);
    let rateLimitError: ProviderError | undefined;
    while (timing.now() < started + submissionWindow) {
      signal.throwIfAborted();
      const attempt = (job.submitAttempts ?? 0) + 1;
      job = store.update(job, 'submitting', { submitStartedAt: started, submitAttempts: attempt });
      let requestId: string;
      try {
        const path = 'draft_id' in body ? seedanceFinalizePath : recastModels[job.model ?? defaultRecastModel].path;
        requestId = await provider.submit(path, body, job.id, signal);
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof ProviderError) || !error.transient) {
          if (uncertain || !(error instanceof ProviderError) || !error.status) break;
          return store.update(job, 'failed', { issue: explain(error, 'Could not submit the generation.'), submitBody: undefined });
        }
        if (error.status === 429) rateLimitError = error;
        else uncertain = true;
        const wait = Math.max(delay, error.retryAfter ?? 0);
        if (timing.now() + wait >= started + submissionWindow) break;
        await timing.wait(wait, signal);
        delay = Math.min(delay * 2, 30_000);
        continue;
      }
      return store.update(job, 'queued', { requestId, submitBody: undefined });
    }
    if (!uncertain && rateLimitError) {
      return store.update(job, 'failed', { issue: rateLimitError.message, submitBody: undefined });
    }
    return store.update(job, 'unconfirmed', { issue: unconfirmed, submitBody: undefined });
  }

  /** Swaps the source's audio into the result. Running it again on a finished result gives the same file. */
  async function keepSourceAudio(job: Job, directory: string) {
    if (!ffmpeg) throw new Error('Install ffmpeg and restart the studio, then select Resume.');
    await rm(join(directory, audioPart), { force: true });
    let lastError = '';
    const remux = startProcess([ffmpeg, ...sourceAudioArguments(outputFile, job.source.file, audioPart)], {
      cwd: directory,
      onStderr(line) { if (line.trim()) lastError = line.trim(); },
    });
    const stop = () => remux.stop();
    signal.addEventListener('abort', stop, { once: true });
    const code = await remux.exited.finally(() => signal.removeEventListener('abort', stop));
    signal.throwIfAborted();
    if (code !== 0) {
      await rm(join(directory, audioPart), { force: true });
      throw new Error('The source audio could not be added' + (lastError ? ': ' + lastError.slice(0, 300) : '.') + ' Select Resume to try again.');
    }
    await inspectVideo(join(directory, audioPart), false);
    await rename(join(directory, audioPart), join(directory, outputFile));
  }

  async function track(job: Job, directory: string) {
    const destination = join(directory, outputFile);
    const publish = async (info: Awaited<ReturnType<typeof inspectVideo>>) => {
      let outputInfo = info;
      if (job.audio === 'source') {
        try {
          await keepSourceAudio(job, directory);
          outputInfo = await inspectVideo(destination, false);
        } catch (error) {
          signal.throwIfAborted();
          store.update(job, 'paused', { issue: error instanceof Error ? error.message : 'The source audio could not be added.' });
          return;
        }
      }
      const outputCodec = await videoCodec(destination);
      await saveArtifact(directory, videoOutputAsset('recast', job.id),
        () => store.update(job, 'ready', { outputInfo, outputCodec, issue: undefined }),
        issue => store.update(job, 'paused', { issue }));
    };
    if (job.providerComplete && await stat(destination).then(info => info.isFile(), () => false)) {
      const info = await inspectVideo(destination, false).catch(() => undefined);
      if (info) {
        await publish(info);
        return;
      }
    }

    const deadline = timing.now() + pollingWindow;
    let interval = 2000;
    let failures = 0;
    let downloadFailures = 0;
    while (timing.now() < deadline) {
      signal.throwIfAborted();
      if (job.expiresAt && Date.parse(job.expiresAt) <= timing.now()) {
        store.update(job, 'failed', { issue: 'The Higgsfield output expired before it was saved locally.' });
        return;
      }
      let result: Awaited<ReturnType<Higgsfield['status']>>;
      try {
        result = await provider.status(job.requestId!, signal);
      } catch (error) {
        signal.throwIfAborted();
        failures += 1;
        const wait = error instanceof ProviderError ? Math.max(interval, error.retryAfter ?? 0) : interval;
        if (error instanceof ProviderError && error.transient && failures < 5 && timing.now() + wait < deadline) {
          await timing.wait(wait, signal);
          interval = Math.min(interval * 1.5, 10_000);
          continue;
        }
        store.update(job, 'paused', { issue: explain(error, 'Could not check the Higgsfield request. Select Resume to check again.') });
        return;
      }
      failures = 0;

      if (result.status === 'completed') {
        if (result.expiresAt && Date.parse(result.expiresAt) <= timing.now()) {
          store.update(job, 'failed', { issue: 'The Higgsfield output expired before it was saved locally.', expiresAt: result.expiresAt });
          return;
        }
        job = store.update(job, 'saving', { providerComplete: true, expiresAt: result.expiresAt });
        let info;
        try {
          const body = await provider.download(result.outputUrl!, signal);
          info = await saveOutput(body, join(directory, outputPart), destination, signal);
        } catch (error) {
          signal.throwIfAborted();
          downloadFailures += 1;
          const wait = error instanceof ProviderError ? Math.max(interval, error.retryAfter ?? 0) : interval;
          if (downloadFailures < 3 && timing.now() + wait < deadline) {
            await timing.wait(wait, signal);
            continue;
          }
          store.update(job, 'paused', { issue: 'Higgsfield finished the run, but the video could not be saved. Check available disk space and select Resume.' });
          return;
        }
        await publish(info);
        return;
      }
      if (result.status === 'failed' || result.status === 'nsfw' || result.status === 'canceled') {
        const terminal = {
          failed: { status: 'failed', issue: 'Higgsfield could not finish this generation. Review the source and references, or check the request in the Higgsfield console.' },
          nsfw: { status: 'moderated', issue: 'Higgsfield rejected the input or result during content moderation.' },
          canceled: { status: 'canceled', issue: 'The generation was canceled at Higgsfield.' },
        } as const;
        const { status, issue } = terminal[result.status];
        store.update(job, status, { issue });
        return;
      }
      const status = result.status === 'queued' ? 'queued' : 'processing';
      if (job.status !== status) job = store.update(job, status);
      await timing.wait(interval, signal);
      interval = Math.min(interval * 1.5, 10_000);
    }
    store.update(job, 'paused', { issue: 'Automatic monitoring timed out. Select Resume to check this same request.' });
  }

  async function processJob(job: Job) {
    const directory = join(root, 'jobs', job.id);
    // A 1080p Seedance final arrives with its body; it refers to the draft, so nothing is uploaded.
    if (!job.requestId && !job.submitAttempts && !job.submitBody) {
      job = store.update(job, 'uploading');
      let videoUrl: string;
      const imageUrls: string[] = [];
      try {
        videoUrl = await upload(join(directory, job.source.file), job.source.contentType);
        for (const reference of job.references) {
          imageUrls.push(await upload(join(directory, reference.file), reference.contentType));
        }
      } catch (error) {
        signal.throwIfAborted();
        store.update(job, 'failed', { issue: explain(error, 'The studio could not upload the source and references. Check that the local files are available.') });
        return;
      }
      const swap = { video_url: videoUrl, image_urls: imageUrls, prompt: job.prompt, resolution: job.resolution };
      job = store.update(job, 'submitting', {
        submitBody: recastModels[job.model ?? defaultRecastModel].options
          ? { ...swap, generate_audio: job.audio === 'generate', ...(job.draft ? { draft: true } : {}) }
          : swap,
      });
    }
    if (!job.requestId) job = await submit(job);
    if (job.requestId) await track(job, directory);
  }

  return runner;
}
