import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { defaultPublicFigureThreshold, editLimits, editPricing, estimateEdit, keyframeTimeIssue } from '../shared/video-edit.ts';
import type { EditConfig, EditJobDetail, EditJobSummary, PublicFigureThreshold } from '../shared/video-edit.ts';
import { availableJob } from './job-files.ts';
import type { openJobFiles } from './job-files.ts';
import { jobIdPattern, outputFile } from './jobs.ts';
import type { EditJob, JobStore, StoredAsset } from './jobs.ts';
import { fileName, InputError, inspectEditVideo, inspectReference, writeBounded } from './media.ts';
import type { createEditWorker } from './video-edit-worker.ts';

const jobs = '/api/video-edit/jobs';
const missingCredential = 'Set RUNWAYML_API_SECRET on the server and restart the studio.';

function parseTimes(raw: string | undefined, count: number, duration: number): number[] {
  const invalid = 'Enter one timestamp in seconds for each keyframe.';
  let times: unknown;
  try { times = JSON.parse(raw ?? '[]'); } catch { throw new InputError(invalid); }
  if (!Array.isArray(times) || times.length !== count || !times.every(time => typeof time === 'number')) {
    throw new InputError(invalid);
  }
  const issue = keyframeTimeIssue(times, duration);
  if (issue) throw new InputError(issue);
  return times;
}

async function ingest(request: FastifyRequest, directory: string) {
  let source: StoredAsset | undefined;
  let prompt: string | undefined;
  let rawTimes: string | undefined;
  let publicFigureThreshold: PublicFigureThreshold | undefined;
  const frames: StoredAsset[] = [];
  for await (const part of request.parts({
    limits: {
      files: editLimits.maxKeyframes + 2, fields: 4, parts: editLimits.maxKeyframes + 5,
      fileSize: editLimits.sourceBytes + 1, fieldSize: editLimits.promptCharacters * 4 + 1,
    },
  })) {
    if (part.type === 'field') {
      if (part.valueTruncated || typeof part.value !== 'string') throw new InputError('A form field is too large or invalid.');
      if (part.fieldname === 'prompt' && prompt === undefined) prompt = part.value.replace(/\r\n?/g, '\n').trim();
      else if (part.fieldname === 'keyframeTimes' && rawTimes === undefined) rawTimes = part.value;
      else if (part.fieldname === 'publicFigureThreshold' && publicFigureThreshold === undefined) {
        if (part.value !== 'low' && part.value !== 'auto') throw new InputError('Choose Low or Auto for public figure moderation.');
        publicFigureThreshold = part.value;
      } else throw new InputError('The edit request contains an unexpected field.');
      continue;
    }

    if (part.fieldname === 'source' && !source) {
      const file = 'source.mp4';
      const bytes = await writeBounded(part.file, join(directory, file), editLimits.sourceBytes, 'Source video');
      if (part.file.truncated) throw new InputError('Source video exceeds 200 MB.', 413);
      if (bytes < editLimits.minAssetBytes) throw new InputError('Source video must be at least 512 bytes.');
      source = { name: fileName(part.filename, file), file, contentType: 'video/mp4' };
      continue;
    }
    if (part.fieldname !== 'keyframes' || frames.length >= editLimits.maxKeyframes) {
      part.file.resume();
      throw new InputError('Choose one source video and at most five keyframes.');
    }

    const prefix = 'keyframe-' + (frames.length + 1);
    const temporary = join(directory, prefix + '.part');
    const bytes = await writeBounded(part.file, temporary, editLimits.keyframeBytes, 'Keyframe');
    if (part.file.truncated) throw new InputError('Keyframes can use up to 10 MiB each.', 413);
    if (bytes < editLimits.minAssetBytes) throw new InputError('Keyframes must be at least 512 bytes each.');
    const { extension, contentType } = await inspectReference(temporary);
    const file = prefix + '.' + extension;
    await rename(temporary, join(directory, file));
    frames.push({ name: fileName(part.filename, file), file, contentType });
  }

  if (!source) throw new InputError('Choose a source video.');
  if (!prompt || prompt.length > editLimits.promptCharacters) throw new InputError('Enter an edit prompt of at most 1,000 characters.');
  const sourceInfo = await inspectEditVideo(join(directory, source.file), true);
  const times = parseTimes(rawTimes, frames.length, sourceInfo.seconds);
  const keyframes = frames.map((frame, index) => ({ ...frame, seconds: times[index] })).sort((a, b) => a.seconds - b.seconds);
  return {
    source, sourceInfo, keyframes, prompt, estimateCents: estimateEdit(sourceInfo.seconds),
    publicFigureThreshold: publicFigureThreshold ?? defaultPublicFigureThreshold,
  };
}

function summarize(job: EditJob): EditJobSummary {
  const { id, createdAt, sourceInfo, status, estimateCents, estimatedCredits, chargedCredits } = job;
  return { id, createdAt, sourceInfo, status, estimateCents, estimatedCredits, chargedCredits, sourceName: job.source.name };
}

function resultName(id: string) {
  return 'edit-' + id.slice(0, 8) + '.mp4';
}

function describe(job: EditJob): EditJobDetail {
  const base = jobs + '/' + job.id + '/media/';
  return {
    ...summarize(job), prompt: job.prompt, issue: job.issue, taskId: job.taskId,
    publicFigureThreshold: job.publicFigureThreshold ?? 'auto',
    source: { name: job.source.name, url: base + 'source' },
    keyframes: job.keyframes.map(({ name, seconds }, index) => ({ name, seconds, url: base + 'keyframe-' + (index + 1) })),
    output: job.status === 'ready' && job.outputInfo
      ? { name: resultName(job.id), info: job.outputInfo, url: base + 'result', downloadUrl: base + 'result?download=1' }
      : undefined,
  };
}

export function registerEditRoutes(
  app: FastifyInstance,
  store: JobStore['edits'],
  files: Awaited<ReturnType<typeof openJobFiles<EditJob>>>,
  worker: ReturnType<typeof createEditWorker> | undefined,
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
    if (!request.isMultipart()) throw new InputError('Select a local video to edit.', 415);
    const job = await files.create(id, async directory => ({
      ...await ingest(request, directory), id, createdAt: new Date().toISOString(), status: 'pending',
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
      file = { name: resultName(job.id), file: outputFile, contentType: 'video/mp4' };
      if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="' + file.name + '"');
    } else if (/^keyframe-[1-5]$/.test(asset)) file = job.keyframes[Number(asset.slice(-1)) - 1];

    if (!file) throw new InputError('Media not found.', 404);
    return reply.type(file.contentType).sendFile(file.file, files.directory(job.id));
  });
}
