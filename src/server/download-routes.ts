import type { FastifyInstance } from 'fastify';
import { downloadLimits, downloadUrlIssue } from '../shared/downloads.ts';
import type { DownloadConfig, DownloadJobDetail, DownloadJobSummary } from '../shared/downloads.ts';
import type { DownloadWorker } from './download-worker.ts';
import { availableJob } from './job-files.ts';
import type { openJobFiles } from './job-files.ts';
import { jobIdPattern } from './jobs.ts';
import type { DownloadJob, JobStore } from './jobs.ts';
import { InputError } from './media.ts';

const jobs = '/api/downloads/jobs';
const missing = 'Install yt-dlp with npm run yt-dlp:install and restart the studio.';

function summarize(job: DownloadJob): DownloadJobSummary {
  const { id, createdAt, status, url, title, progress, bytes } = job;
  return { id, createdAt, status, url, title, progress, bytes };
}

function describe(job: DownloadJob): DownloadJobDetail {
  const base = jobs + '/' + job.id + '/media/result';
  return {
    ...summarize(job), issue: job.issue,
    output: job.status === 'ready' && job.output
      ? { name: job.output.name, url: base, downloadUrl: base + '?download=1', info: job.output.info }
      : undefined,
  };
}

export function registerDownloadRoutes(
  app: FastifyInstance, store: JobStore['downloads'], files: Awaited<ReturnType<typeof openJobFiles<DownloadJob>>>,
  worker: DownloadWorker | undefined, version: string | undefined,
) {
  type JobParams = { Params: { id: string } };
  function getJob(id: string) {
    if (!jobIdPattern.test(id)) throw new InputError('Invalid job ID.');
    const job = store.get(id.toLowerCase());
    if (!job) throw new InputError('Download not found.', 404);
    return availableJob(job);
  }

  app.get('/api/downloads/config', (): DownloadConfig => ({ configured: Boolean(worker), version, limits: downloadLimits }));
  app.get(jobs, () => store.list().map(summarize));
  app.get<JobParams>(jobs + '/:id', request => describe(getJob(request.params.id)));

  app.delete<JobParams>(jobs + '/:id', async request => {
    const id = request.params.id.toLowerCase();
    if (jobIdPattern.test(id)) {
      const job = store.get(id);
      if (worker && !await worker.cancel(id)) throw new InputError('Wait for the video to finish saving before deleting it.', 409);
      // Without yt-dlp, a download that never started can still be removed.
      if (!worker && (job?.status === 'pending' || job?.status === 'downloading')) store.update(job, 'failed', { issue: 'Canceled.' });
    }
    return files.remove(request.params.id);
  });

  app.put<JobParams>(jobs + '/:id', async (request, reply) => {
    const id = request.params.id.toLowerCase();
    if (!jobIdPattern.test(id)) throw new InputError('Invalid job ID.');
    const existing = store.get(id);
    if (existing) return reply.code(202).send(describe(availableJob(existing)));
    if (!worker) throw new InputError(missing, 503);
    const body = request.body as { url?: unknown } | undefined;
    if (request.isMultipart() || !body || typeof body !== 'object') throw new InputError('Reload the studio and try again.', 415);
    const issue = downloadUrlIssue(body.url);
    if (issue) throw new InputError(issue);
    const job = await files.create(id, async () => ({
      id, createdAt: new Date().toISOString(), status: 'pending', url: String(body.url).trim(),
    }));
    void worker.kick();
    return reply.code(202).send(describe(job));
  });

  app.get<{ Params: { id: string }; Querystring: { download?: string } }>(jobs + '/:id/media/result', (request, reply) => {
    const job = getJob(request.params.id);
    if (job.status !== 'ready' || !job.output) throw new InputError('Video not found.', 404);
    reply.type(job.output.contentType);
    // The same options shape as Content downloads; the root selects this job's folder.
    const options = { root: files.directory(job.id), cacheControl: false };
    return request.query.download === '1'
      ? reply.download(job.output.file, job.output.name, options)
      : reply.sendFile(job.output.file, options.root);
  });
}
