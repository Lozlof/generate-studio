import { rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { trimmedName } from '../shared/trim.ts';
import type { SaveArtifact } from './content-library.ts';
import { startProcess } from './executables.ts';
import { createJobRunner } from './job-runner.ts';
import { outputFile } from './jobs.ts';
import type { JobStore, StoredAsset, TrimJob } from './jobs.ts';
import { inspectTrimSource, inspectVideo } from './media.ts';

export const trimPart = 'result.part.mp4';
// Converts HDR video (HLG, as iPhones record, or PQ) to standard range, so the H.264 result is not washed out.
const toneMap = 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p';
// H.264 with 4:2:0 color needs an even width and height.
const evenSize = 'scale=trunc(iw/2)*2:trunc(ih/2)*2';

/** The ffmpeg arguments for a frame-accurate re-encode of start..end to an H.264/AAC MP4. */
export function ffmpegArguments(source: string, start: number, end: number, output: string, hdr: boolean) {
  return [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
    '-ss', start.toFixed(3), '-i', source, '-t', (end - start).toFixed(3),
    '-map', '0:v:0', '-map', '0:a:0?',
    '-vf', hdr ? toneMap + ',' + evenSize : evenSize,
    '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '192k',
    '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats',
    output,
  ];
}

export function createTrimWorker(
  store: JobStore['trims'], directoryFor: (id: string) => string, ffmpeg: string,
  report: (message: string) => void, saveArtifact: SaveArtifact,
) {
  const runner = createJobRunner(store.next, processJob, report);

  async function publish(job: TrimJob, directory: string) {
    const info = await inspectVideo(join(directory, outputFile), false);
    const asset: StoredAsset = { name: trimmedName(job.source.name, job.start, job.end), file: outputFile, contentType: 'video/mp4' };
    await saveArtifact(directory, asset,
      () => store.update(job, 'ready', { output: { ...asset, info }, progress: 1, issue: undefined }),
      issue => store.update(job, 'paused', { issue }));
  }

  async function processJob(job: TrimJob) {
    const directory = directoryFor(job.id);
    if (job.status === 'saving' && await stat(join(directory, outputFile)).then(info => info.isFile(), () => false)) {
      await publish(job, directory);
      return;
    }
    await rm(join(directory, trimPart), { force: true });
    job = store.update(job, 'trimming', { progress: 0, issue: undefined });
    const fail = async (issue: string) => {
      await rm(join(directory, trimPart), { force: true });
      store.update(job, 'failed', { issue });
    };

    let hdr: boolean;
    try {
      ({ hdr } = await inspectTrimSource(join(directory, job.source.file)));
    } catch {
      await fail('The source video could not be read.');
      return;
    }
    const seconds = job.end - job.start;
    let reported = Date.now();
    let lastError = '';
    const ffmpegProcess = startProcess([ffmpeg, ...ffmpegArguments(job.source.file, job.start, job.end, trimPart, hdr)], {
      cwd: directory,
      onStdout(line) {
        const match = /^out_time_us=(\d+)$/.exec(line);
        if (!match || Date.now() - reported < 1000) return;
        reported = Date.now();
        job = store.update(job, 'trimming', { progress: Math.min(Number(match[1]) / 1e6 / seconds, 1) });
      },
      onStderr(line) {
        if (line.trim()) lastError = line.trim();
      },
    });
    const stop = () => ffmpegProcess.stop();
    runner.signal.addEventListener('abort', stop, { once: true });
    const code = await ffmpegProcess.exited.finally(() => runner.signal.removeEventListener('abort', stop));
    // A shutdown leaves the job in trimming; the next start runs it again from the beginning.
    if (runner.signal.aborted) return;
    if (code !== 0) {
      await fail(lastError ? 'ffmpeg: ' + lastError.slice(0, 500) : 'ffmpeg could not trim this video.');
      return;
    }
    try {
      await inspectVideo(join(directory, trimPart), false);
    } catch {
      await fail('The trimmed video could not be read.');
      return;
    }
    await rename(join(directory, trimPart), join(directory, outputFile));
    job = store.update(job, 'saving', { progress: 1 });
    await publish(job, directory);
  }

  return runner;
}

export type TrimWorker = ReturnType<typeof createTrimWorker>;
