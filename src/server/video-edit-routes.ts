import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { defaultPublicFigureThreshold, editLimits, editPricing, estimateEdit, keyframeTimeIssue } from '../shared/video-edit.ts';
import type { EditConfig, EditJobDetail, EditJobSummary, PublicFigureThreshold } from '../shared/video-edit.ts';
import { availableJob } from './job-files.ts';
import type { openJobFiles } from './job-files.ts';
import { jobIdPattern, videoOutputAsset } from './jobs.ts';
import type { EditJob, JobStore, StoredAsset } from './jobs.ts';
import { fileName, InputError, inspectEditVideo, inspectReference } from './media.ts';
import { uploadRef } from './uploads.ts';
import type { Uploads } from './uploads.ts';
import type { createEditWorker } from './video-edit-worker.ts';

const jobs = '/api/video-edit/jobs';
const missingCredential = 'Set RUNWAYML_API_SECRET on the server and restart the studio.';

async function ingest(body: unknown, directory: string, uploads: Uploads) {
  const input = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
  if (Object.keys(input).some(key => !['prompt', 'publicFigureThreshold', 'source', 'keyframes'].includes(key))) {
    throw new InputError('The edit request contains an unexpected field.');
  }
  const { source, keyframes = [], publicFigureThreshold = defaultPublicFigureThreshold } = input;
  if (source === undefined) throw new InputError('Choose a source video.');
  const prompt = typeof input.prompt === 'string' ? input.prompt.replace(/\r\n?/g, '\n').trim() : '';
  if (!prompt || prompt.length > editLimits.promptCharacters) throw new InputError('Enter an edit prompt of at most 1,000 characters.');
  if (publicFigureThreshold !== 'low' && publicFigureThreshold !== 'auto') throw new InputError('Choose Low or Auto for public figure moderation.');
  const choice = 'Choose one source video and at most five keyframes.';
  if (!Array.isArray(keyframes) || keyframes.length > editLimits.maxKeyframes) throw new InputError(choice);
  const sourceRef = uploadRef(source, choice);
  const frameRefs = keyframes.map(frame => uploadRef(frame, choice));
  const times = keyframes.map(frame => (frame as { seconds?: unknown }).seconds);
  if (!times.every(time => typeof time === 'number')) throw new InputError('Enter one timestamp in seconds for each keyframe.');

  const file = 'source.mp4';
  await uploads.claim(sourceRef, join(directory, file), {
    maxBytes: editLimits.sourceBytes, tooLarge: 'Source video exceeds 200 MB.',
    minBytes: editLimits.minAssetBytes, tooSmall: 'Source video must be at least 512 bytes.',
  });
  const sourceInfo = await inspectEditVideo(join(directory, file), true);
  const issue = keyframeTimeIssue(times as number[], sourceInfo.seconds);
  if (issue) throw new InputError(issue);

  const frames: (StoredAsset & { seconds: number })[] = [];
  for (const [index, ref] of frameRefs.entries()) {
    const prefix = 'keyframe-' + (index + 1);
    const temporary = join(directory, prefix + '.part');
    await uploads.claim(ref, temporary, {
      maxBytes: editLimits.keyframeBytes, tooLarge: 'Keyframes can use up to 10 MiB each.',
      minBytes: editLimits.minAssetBytes, tooSmall: 'Keyframes must be at least 512 bytes each.',
    });
    const { extension, contentType } = await inspectReference(temporary);
    const name = prefix + '.' + extension;
    await rename(temporary, join(directory, name));
    frames.push({ name: fileName(ref.name, name), file: name, contentType, seconds: times[index] as number });
  }
  return {
    source: { name: fileName(sourceRef.name, file), file, contentType: 'video/mp4' }, sourceInfo,
    keyframes: frames.sort((a, b) => a.seconds - b.seconds), prompt, estimateCents: estimateEdit(sourceInfo.seconds),
    publicFigureThreshold: publicFigureThreshold as PublicFigureThreshold,
  };
}

function summarize(job: EditJob): EditJobSummary {
  const { id, createdAt, sourceInfo, status, estimateCents, estimatedCredits, chargedCredits } = job;
  return { id, createdAt, sourceInfo, status, estimateCents, estimatedCredits, chargedCredits, sourceName: job.source.name };
}

function describe(job: EditJob): EditJobDetail {
  const base = jobs + '/' + job.id + '/media/';
  return {
    ...summarize(job), prompt: job.prompt, issue: job.issue, taskId: job.taskId,
    publicFigureThreshold: job.publicFigureThreshold ?? 'auto',
    source: { name: job.source.name, url: base + 'source' },
    keyframes: job.keyframes.map(({ name, seconds }, index) => ({ name, seconds, url: base + 'keyframe-' + (index + 1) })),
    output: job.status === 'ready' && job.outputInfo
      ? { name: videoOutputAsset('edit', job.id).name, info: job.outputInfo, url: base + 'result', downloadUrl: base + 'result?download=1' }
      : undefined,
  };
}

export function registerEditRoutes(
  app: FastifyInstance,
  store: JobStore['edits'],
  files: Awaited<ReturnType<typeof openJobFiles<EditJob>>>,
  worker: ReturnType<typeof createEditWorker> | undefined,
  uploads: Uploads,
) {
  type JobParams = { Params: { id: string } };
  function getJob(id: string) {
    if (!jobIdPattern.test(id)) throw new InputError('Invalid job ID.');
    const job = store.get(id.toLowerCase());
    if (!job) throw new InputError('Job not found.', 404);
    return availableJob(job);
  }

  app.get('/api/video-edit/config', (): EditConfig => ({ configured: Boolean(worker), limits: editLimits, pricing: editPricing }));
  app.get(jobs, () => store.list().map(summarize));
  app.get<JobParams>(jobs + '/:id', request => describe(getJob(request.params.id)));
  app.delete<JobParams>(jobs + '/:id', request => files.remove(request.params.id));

  app.put<JobParams>(jobs + '/:id', async (request, reply) => {
    const id = request.params.id.toLowerCase();
    if (!jobIdPattern.test(id)) throw new InputError('Invalid job ID.');
    const existing = store.get(id);
    if (existing) return reply.code(202).send(describe(availableJob(existing)));
    if (!worker) throw new InputError(missingCredential, 503);
    if (request.isMultipart() || !request.body || typeof request.body !== 'object') {
      throw new InputError('Reload the studio and try again.', 415);
    }
    const job = await files.create(id, async directory => ({
      ...await ingest(request.body, directory, uploads), id, createdAt: new Date().toISOString(), status: 'pending',
    }));
    void worker.kick();
    return reply.code(202).send(describe(job));
  });

  app.post<JobParams>(jobs + '/:id/resume', (request, reply) => {
    const job = getJob(request.params.id);
    if (!worker) throw new InputError(missingCredential, 503);
    if (job.status !== 'paused' || !job.taskId) throw new InputError('This edit cannot be resumed.', 409);
    const resumed = store.update(job, job.providerComplete ? 'saving' : 'queued', { issue: undefined });
    void worker.kick();
    return reply.code(202).send(describe(resumed));
  });

  app.get<{ Params: { id: string; asset: string }; Querystring: { download?: string } }>(jobs + '/:id/media/:asset', (request, reply) => {
    const job = getJob(request.params.id);
    const asset = request.params.asset;
    let file: StoredAsset | undefined;
    if (asset === 'source') file = job.source;
    else if (asset === 'result' && job.status === 'ready') {
      file = videoOutputAsset('edit', job.id);
      if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="' + file.name + '"');
    } else if (/^keyframe-[1-5]$/.test(asset)) file = job.keyframes[Number(asset.slice(-1)) - 1];

    if (!file) throw new InputError('Media not found.', 404);
    return reply.type(file.contentType).sendFile(file.file, files.directory(job.id));
  });
}
