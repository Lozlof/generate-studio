import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { imageEstimate, imageLimits, imageRatios, imageReferenceIssue, imageSizeIssue, imageTiers, moderationLevels } from '../shared/images.ts';
import type { ImageConfig, ImageDimensions, ImageJobDetail, ImageJobSummary, ImageSettings } from '../shared/images.ts';
import type { createImageWorker } from './image-worker.ts';
import { availableJob } from './job-files.ts';
import type { openJobFiles } from './job-files.ts';
import { jobIdPattern } from './jobs.ts';
import type { ImageJob, JobStore, StoredAsset } from './jobs.ts';
import { fileName, InputError, inspectReference, writeBounded } from './media.ts';

function parseSettings(raw: string | undefined): ImageSettings {
  let settings: unknown;
  try { settings = JSON.parse(raw ?? ''); } catch { /* Report the invalid settings below. */ }
  if (!settings || typeof settings !== 'object') throw new InputError('Choose valid image settings.');
  const { size, grounding, safetyTolerance } = settings as Record<string, unknown>;
  const level = moderationLevels.find(value => value === safetyTolerance);
  if (typeof grounding !== 'boolean' || level === undefined || !size || typeof size !== 'object') {
    throw new InputError('Choose valid image settings.');
  }
  const spec = size as Record<string, unknown>;
  if (Object.hasOwn(spec, 'width') || Object.hasOwn(spec, 'height')) {
    if (typeof spec.width !== 'number' || typeof spec.height !== 'number') {
      throw new InputError('Enter a width and height in pixels.');
    }
    return { size: { width: spec.width, height: spec.height }, grounding, safetyTolerance: level };
  }

  const aspectRatio = imageRatios.find(value => value === spec.aspectRatio);
  const resolution = spec.resolution === 'match_input'
    ? 'match_input' : imageTiers.find(value => value.id === spec.resolution)?.id;
  if (!aspectRatio || !resolution) throw new InputError('Select a supported aspect ratio and resolution.');
  return { size: { resolution, aspectRatio }, grounding, safetyTolerance: level };
}

async function ingest(request: FastifyRequest, directory: string) {
  const references: StoredAsset[] = [];
  let referenceBytes = 0;
  let firstReference: ImageDimensions | undefined;
  let prompt: string | undefined;
  let rawSettings: string | undefined;
  for await (const part of request.parts({
    limits: {
      files: imageLimits.maxReferences + 1, fields: 3, parts: imageLimits.maxReferences + 3,
      fieldSize: imageLimits.maxPromptBytes * 2 + 1, fileSize: imageLimits.bytesPerReference + 1,
    },
  })) {
    if (part.type === 'field') {
      if (part.valueTruncated || typeof part.value !== 'string') throw new InputError('A form field is too large or invalid.');
      if (part.fieldname === 'prompt' && prompt === undefined) prompt = part.value.replace(/\r\n?/g, '\n');
      else if (part.fieldname === 'settings' && rawSettings === undefined) rawSettings = part.value;
      else throw new InputError('The image request contains an unexpected field.');
      continue;
    }

    if (part.fieldname !== 'references' || references.length >= imageLimits.maxReferences) {
      part.file.resume();
      throw new InputError('Choose up to ten reference images.', 413);
    }
    const prefix = 'reference-' + (references.length + 1);
    const temporary = join(directory, prefix + '.part');
    const remaining = imageLimits.referenceBytesTotal - referenceBytes;
    referenceBytes += await writeBounded(
      part.file, temporary, Math.min(imageLimits.bytesPerReference, remaining),
      remaining < imageLimits.bytesPerReference ? 'Combined reference uploads' : 'Reference image',
    );
    if (part.file.truncated) throw new InputError('Reference images can use up to 10 MiB each.', 413);
    const image = await inspectReference(temporary);
    const issue = imageReferenceIssue(image);
    if (issue) throw new InputError(issue);
    firstReference ??= { width: image.width, height: image.height };
    const file = prefix + '.' + image.extension;
    await rename(temporary, join(directory, file));
    references.push({ name: fileName(part.filename, file), file, contentType: image.contentType });
  }

  if (!prompt?.trim() || Buffer.byteLength(prompt) > imageLimits.maxPromptBytes) {
    throw new InputError('Enter an image prompt of at most 64 KiB.');
  }
  const settings = parseSettings(rawSettings);
  const issue = imageSizeIssue(settings.size, references.length);
  if (issue) throw new InputError(issue);
  return { prompt, settings, references, estimate: imageEstimate(settings.size, firstReference) };
}

function summarize(job: ImageJob): ImageJobSummary {
  const { id, createdAt, status, prompt, settings, estimate, settledCredits } = job;
  return { id, createdAt, status, prompt, settings, estimate, settledCredits };
}

function describe(job: ImageJob): ImageJobDetail {
  const base = '/api/images/jobs/' + job.id + '/media/';
  return {
    ...summarize(job),
    references: job.references.map((item, index) => ({ name: item.name, url: base + 'reference-' + (index + 1) })),
    output: job.status === 'ready' && job.output
      ? { name: job.output.name, url: base + 'result', downloadUrl: base + 'result?download=1', info: job.output.info }
      : undefined,
    issue: job.issue,
    requestId: job.requestId,
  };
}

export function registerImageRoutes(
  app: FastifyInstance, store: JobStore['images'], files: Awaited<ReturnType<typeof openJobFiles<ImageJob>>>,
  worker: ReturnType<typeof createImageWorker> | undefined,
) {
  const jobs = '/api/images/jobs';
  const missingKey = 'Set BFL_API_KEY on the server and restart the studio.';
  type JobParams = { Params: { id: string } };

  function getJob(id: string) {
    if (!jobIdPattern.test(id)) throw new InputError('Invalid job ID.');
    const job = store.get(id.toLowerCase());
    if (!job) throw new InputError('Image job not found.', 404);
    return availableJob(job);
  }

  app.get('/api/images/config', (): ImageConfig => ({ configured: Boolean(worker) }));
  app.get(jobs, () => store.list().map(summarize));
  app.get<JobParams>(jobs + '/:id', request => describe(getJob(request.params.id)));
  app.delete<JobParams>(jobs + '/:id', request => files.remove(request.params.id));

  app.put<JobParams>(jobs + '/:id', async (request, reply) => {
    const id = request.params.id.toLowerCase();
    if (!jobIdPattern.test(id)) throw new InputError('Invalid job ID.');
    const existing = store.get(id);
    if (existing) return reply.code(202).send(describe(availableJob(existing)));
    if (!worker) throw new InputError(missingKey, 503);
    if (!request.isMultipart()) throw new InputError('Send image settings and local reference files as a form.', 415);

    const job = await files.create(id, async directory => ({
      ...await ingest(request, directory), id, createdAt: new Date().toISOString(), status: 'pending',
    }));
    void worker.kick();
    return reply.code(202).send(describe(job));
  });

  app.post<JobParams>(jobs + '/:id/resume', async (request, reply) => {
    const job = getJob(request.params.id);
    if (!worker) throw new InputError(missingKey, 503);
    if (job.status !== 'paused' || !job.requestId || !job.pollingUrl) throw new InputError('This image job cannot be resumed.', 409);
    const resumed = store.update(job, 'saving', { issue: undefined });
    void worker.kick();
    return reply.code(202).send(describe(resumed));
  });

  app.get<{ Params: { id: string; asset: string }; Querystring: { download?: string } }>(
    jobs + '/:id/media/:asset',
    (request, reply) => {
      const { id, asset } = request.params;
      const job = getJob(id);
      let file: StoredAsset | undefined;
      if (asset === 'result' && job.status === 'ready') {
        file = job.output;
        if (file && request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="' + file.name + '"');
      } else if (/^reference-([1-9]|10)$/.test(asset)) {
        file = job.references[Number(asset.slice('reference-'.length)) - 1];
      }
      if (!file) throw new InputError('Image not found.', 404);
      return reply.type(file.contentType).sendFile(file.file, files.directory(job.id));
    },
  );
}
