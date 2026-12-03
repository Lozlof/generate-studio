import { spawn } from 'node:child_process';
import { readdir, rename, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { createJobRunner } from './job-runner.ts';
import type { SaveDownload } from './content-library.ts';
import { outputFile } from './jobs.ts';
import type { DownloadJob, JobStore, StoredAsset } from './jobs.ts';
import { fileName, inspectVideo } from './media.ts';

const downloadName = 'download.mp4';
const progressPrefix = 'studio-progress ';
const resultPrefix = 'studio-result ';
const killGrace = 5000;

/** The fixed yt-dlp arguments. The URL always comes last, after "--", so it can never be read as an option. */
export function ytDlpArguments(url: string, directory: string, maxBytes: number, node = process.execPath) {
  return [
    '--ignore-config',
    '-t', 'mp4',
    '--js-runtimes', 'node:' + node,
    '--no-playlist', '-I', '1',
    '--max-filesize', String(maxBytes),
    '--match-filters', '!is_live',
    '-P', directory,
    '-o', 'download.%(ext)s',
    '--newline', '--progress',
    '--progress-template', 'download:' + progressPrefix + '%(progress.downloaded_bytes)s %(progress.total_bytes,progress.total_bytes_estimate)s',
    '--print', 'after_move:' + resultPrefix + '%(.{filepath,title})j',
    '--', url,
  ];
}

/** A readable name for Content and downloads, from the video's title. */
export function downloadFileName(title: string | undefined) {
  const base = fileName((title ?? '').replace(/[/\\]/g, '-').trim(), 'download').replace(/\.mp4$/i, '').slice(0, 170);
  return base + '.mp4';
}

type Run = { cancel: () => void; finished: Promise<void> };

export function createDownloadWorker(
  store: JobStore['downloads'], directoryFor: (id: string) => string, command: string[],
  report: (message: string) => void, saveDownload: SaveDownload, maxBytes: number,
) {
  const runner = createJobRunner(store.next, processJob, report);
  let current: { id: string; run?: Run; canceled: boolean } | undefined;

  /** Runs yt-dlp in its own process group so stopping it also stops the ffmpeg processes it starts. */
  function runYtDlp(job: DownloadJob, directory: string, onProgress: (fraction: number) => void) {
    const child = spawn(command[0], [...command.slice(1), ...ytDlpArguments(job.url, directory, maxBytes)], {
      cwd: directory, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let result: { filepath?: unknown; title?: unknown } | undefined;
    let lastError = '';
    createInterface({ input: child.stdout }).on('line', line => {
      if (line.startsWith(progressPrefix)) {
        const [done, total] = line.slice(progressPrefix.length).split(' ').map(Number);
        if (done >= 0 && total > 0) onProgress(Math.min(done / total, 1));
      } else if (line.startsWith(resultPrefix)) {
        try { result = JSON.parse(line.slice(resultPrefix.length)); } catch { /* Reported as a missing result below. */ }
      }
    });
    createInterface({ input: child.stderr }).on('line', line => {
      if (line.startsWith('ERROR:')) lastError = line.slice('ERROR:'.length).trim();
    });

    let timer: ReturnType<typeof setTimeout> | undefined;
    const signalGroup = (signal: NodeJS.Signals) => {
      try { if (child.pid) process.kill(-child.pid, signal); } catch { /* Already exited. */ }
    };
    const exited = new Promise<number | null>(done => {
      child.on('error', () => done(null));
      child.on('close', code => {
        clearTimeout(timer);
        done(code);
      });
    });
    return {
      exited: exited.then(code => ({ code, result, lastError })),
      stop() {
        signalGroup('SIGTERM');
        timer = setTimeout(() => signalGroup('SIGKILL'), killGrace).unref();
      },
    };
  }

  async function clearPartials(directory: string) {
    for (const name of await readdir(directory).catch(() => [])) await rm(join(directory, name), { recursive: true, force: true });
  }

  async function save(job: DownloadJob, directory: string, title: string | undefined) {
    const destination = join(directory, outputFile);
    const info = await inspectVideo(destination, false);
    const bytes = (await stat(destination)).size;
    const asset: StoredAsset = { name: downloadFileName(title ?? job.title), file: outputFile, contentType: 'video/mp4' };
    await saveDownload(directory, asset,
      () => store.update(job, 'ready', { output: { ...asset, info }, bytes, progress: 1, issue: undefined }),
      issue => store.update(job, 'failed', { issue }));
  }

  async function processJob(job: DownloadJob) {
    const state: { id: string; run?: Run; canceled: boolean } = { id: job.id, canceled: false };
    current = state;
    const directory = directoryFor(job.id);
    try {
      if (job.status === 'saving' && await stat(join(directory, outputFile)).then(info => info.isFile(), () => false)) {
        await save(job, directory, job.title);
        return;
      }
      job = store.update(job, 'downloading', { progress: job.progress ?? 0, issue: undefined });
      let reported = Date.now();
      const download = runYtDlp(job, directory, fraction => {
        if (Date.now() - reported < 1000) return;
        reported = Date.now();
        job = store.update(job, 'downloading', { progress: fraction });
      });
      let finish!: () => void;
      state.run = { cancel: () => download.stop(), finished: new Promise<void>(done => { finish = done; }) };
      const stopOnShutdown = () => download.stop();
      runner.signal.addEventListener('abort', stopOnShutdown, { once: true });
      const { code, result, lastError } = await download.exited.finally(() => {
        runner.signal.removeEventListener('abort', stopOnShutdown);
      });
      try {
        // Leave partial files after a shutdown so the next start resumes the download.
        if (runner.signal.aborted && !state.canceled) return;
        if (state.canceled) {
          await clearPartials(directory);
          store.update(job, 'failed', { issue: 'Canceled.' });
          return;
        }
        const fail = async (issue: string) => {
          await clearPartials(directory);
          store.update(job, 'failed', { issue });
        };
        if (code !== 0) {
          await fail(lastError ? 'yt-dlp: ' + lastError.slice(0, 500) : 'yt-dlp could not download this video.');
          return;
        }
        const filepath = typeof result?.filepath === 'string' ? result.filepath : undefined;
        if (!filepath) {
          await fail('yt-dlp did not save a video. Live streams and videos over 2 GB are skipped.');
          return;
        }
        if (resolve(directory, filepath) !== join(directory, downloadName)) {
          await fail('yt-dlp did not produce an MP4 for this video.');
          return;
        }
        const size = (await stat(join(directory, downloadName))).size;
        if (size > maxBytes) {
          await fail('The video is larger than 2 GB.');
          return;
        }
        const title = typeof result?.title === 'string' ? result.title : undefined;
        await rename(join(directory, downloadName), join(directory, outputFile));
        for (const name of await readdir(directory)) if (name !== outputFile) await rm(join(directory, name), { recursive: true, force: true });
        job = store.update(job, 'saving', { title });
        try {
          await save(job, directory, title);
        } catch {
          await fail('The download is not a playable MP4 video.');
        }
      } finally {
        finish();
      }
    } finally {
      if (current === state) current = undefined;
    }
  }

  return {
    ...runner,
    /** Stops a pending or running download so the job can be deleted. Returns false while the final save runs. */
    async cancel(id: string) {
      const job = store.get(id);
      if (!job || !['pending', 'downloading', 'saving'].includes(job.status)) return true;
      if (current?.id === id) {
        if (job.status === 'saving' || !current.run) return false;
        current.canceled = true;
        current.run.cancel();
        await current.run.finished;
        return true;
      }
      store.update(job, 'failed', { issue: 'Canceled.' });
      return true;
    },
  };
}

export type DownloadWorker = ReturnType<typeof createDownloadWorker>;
