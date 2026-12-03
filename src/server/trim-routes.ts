import { constants } from 'node:fs';
import { copyFile, link, rename } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { roundTime, trimLimits, trimRangeIssue } from '../shared/trim.ts';
import type { TrimConfig, TrimJobDetail, TrimJobSummary } from '../shared/trim.ts';
import type { openContentLibrary } from './content-library.ts';
import { availableJob } from './job-files.ts';
import type { openJobFiles } from './job-files.ts';
import { jobIdPattern } from './jobs.ts';
import type { JobStore, StoredAsset, TrimJob } from './jobs.ts';
import { fileName, InputError, inspectTrimSource } from './media.ts';
import type { TrimWorker } from './trim-worker.ts';
import { uploadRef } from './uploads.ts';
import type { Uploads } from './uploads.ts';

const jobs = '/api/trim/jobs';
const missing = 'Install ffmpeg and restart the studio.';
const sourceChoice = 'Upload a video or choose one from Content.';

type Content = Awaited<ReturnType<typeof openContentLibrary>>;

function summarize(job: TrimJob): TrimJobSummary {
  const { id, createdAt, status, start, end, progress } = job;
  return { id, createdAt, status, start, end, progress, sourceName: job.source.name };
}

function describe(job: TrimJob): TrimJobDetail {
  const base = jobs + '/' + job.id + '/media/';
  return {
    ...summarize(job), issue: job.issue, sourceInfo: job.sourceInfo,
    source: { name: job.source.name, url: base + 'source' },
    output: job.status === 'ready' && job.output
      ? { name: job.output.name, url: base + 'result', downloadUrl: base + 'result?download=1', info: job.output.info }
      : undefined,
  };
}

function readTimes(body: Record<string, unknown>) {
  const { start, end } = body;
  if (typeof start !== 'number' || typeof end !== 'number') throw new InputError('Enter a start and end time in seconds.');
  const range = { start: roundTime(start), end: roundTime(end) };
  // The end is checked against the measured duration once the source is in place.
  const issue = trimRangeIssue(range.start, range.end, Number.MAX_VALUE);
  if (issue) throw new InputError(issue);
  return range;
}

/** Hard-links a Content file into the job: instant, no extra disk, and unaffected if the Content item is deleted later. */
async function linkOrCopy(from: string, to: string) {
  try {
    await link(from, to);
  } catch {
    await copyFile(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  }
}

export function registerTrimRoutes(
  app: FastifyInstance, store: JobStore['trims'], files: Awaited<ReturnType<typeof openJobFiles<TrimJob>>>,
  worker: TrimWorker | undefined, uploads: Uploads, content: Content,
) {
  type JobParams = { Params: { id: string } };
  function getJob(id: string) {
    if (!jobIdPattern.test(id)) throw new InputError('Invalid job ID.');
    const job = store.get(id.toLowerCase());
    if (!job) throw new InputError('Trim not found.', 404);
    return availableJob(job);
  }

  app.get('/api/trim/config', (): TrimConfig => ({ configured: Boolean(worker), limits: trimLimits }));
  app.get(jobs, () => store.list().map(summarize));
  app.get<JobParams>(jobs + '/:id', request => describe(getJob(request.params.id)));
  app.delete<JobParams>(jobs + '/:id', request => files.remove(request.params.id));

  app.put<JobParams>(jobs + '/:id', async (request, reply) => {
    const id = request.params.id.toLowerCase();
    if (!jobIdPattern.test(id)) throw new InputError('Invalid job ID.');
    const existing = store.get(id);
    if (existing) return reply.code(202).send(describe(availableJob(existing)));
    if (!worker) throw new InputError(missing, 503);
    const body = request.body as Record<string, unknown> | undefined;
    if (request.isMultipart() || !body || typeof body !== 'object' || Array.isArray(body)) throw new InputError('Reload the studio and try again.', 415);
    let { start, end } = readTimes(body);
    const source = body.source as Record<string, unknown> | undefined;
    if (!source || typeof source !== 'object') throw new InputError(sourceChoice);
    const fromContent = typeof source.content === 'string' ? content.contentFile(source.content) : undefined;
    if (typeof source.content === 'string' && !fromContent) throw new InputError('That Content item is no longer available. Choose another video.');
    if (fromContent && !fromContent.contentType.startsWith('video/')) throw new InputError('Choose a video from Content.');
    const upload = fromContent ? undefined : uploadRef(source, sourceChoice);

    const job = await files.create(id, async directory => {
      const temporary = join(directory, 'source.part');
      if (upload) {
        await uploads.claim(upload, temporary, { maxBytes: trimLimits.sourceBytes, tooLarge: 'Videos can be at most 2 GB.' });
      } else {
        await linkOrCopy(fromContent!.path, temporary);
      }
      const { info, contentType, extension } = await inspectTrimSource(temporary);
      // Browsers can measure a slightly longer duration; an end just past the last frame means "to the end".
      if (end > info.seconds && end <= info.seconds + 0.25) end = Math.max(roundTime(Math.floor(info.seconds * 1000) / 1000), start);
      const issue = trimRangeIssue(start, end, info.seconds);
      if (issue) throw new InputError(issue);
      const file = 'source.' + extension;
      await rename(temporary, join(directory, file));
      const stored: StoredAsset = { name: fileName(upload ? upload.name : fromContent!.name, file), file, contentType };
      return {
        id, createdAt: new Date().toISOString(), status: 'pending', source: stored, sourceInfo: info, start, end, uploaded: Boolean(upload),
      } satisfies TrimJob;
    });
    void worker.kick();
    return reply.code(202).send(describe(job));
  });

  app.post<JobParams>(jobs + '/:id/resume', (request, reply) => {
    const job = getJob(request.params.id);
    if (!worker) throw new InputError(missing, 503);
    if (job.status !== 'paused') throw new InputError('This trim cannot be resumed.', 409);
    const resumed = store.update(job, 'saving', { issue: undefined });
    void worker.kick();
    return reply.code(202).send(describe(resumed));
  });

  app.get<{ Params: { id: string; asset: string }; Querystring: { download?: string } }>(jobs + '/:id/media/:asset', (request, reply) => {
    const job = getJob(request.params.id);
    const { asset } = request.params;
    const file = asset === 'source' ? job.source : asset === 'result' && job.status === 'ready' ? job.output : undefined;
    if (!file) throw new InputError('Video not found.', 404);
    reply.type(file.contentType);
    // The same options shape as Content downloads; the root selects this job's folder.
    const options = { root: files.directory(job.id), cacheControl: false };
    return request.query.download === '1'
      ? reply.download(file.file, file.name, options)
      : reply.sendFile(file.file, options.root);
  });
}
