import { mkdir, readdir, rename, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import multipart from '@fastify/multipart';
import staticFiles from '@fastify/static';
import Fastify, { LogController } from 'fastify';
import type { FastifyRequest } from 'fastify';
import { estimateCost, isResolution, limits, listRates, resolutions } from '../shared/recast.ts';
import type { AppConfig, Resolution } from '../shared/recast.ts';
import { createHiggsfield } from './higgsfield.ts';
import { describe, jobIdPattern, openJobs, outputFile, summarize } from './jobs.ts';
import type { Job, StoredAsset } from './jobs.ts';
import { InputError, inspectReference, inspectVideo, writeBounded } from './media.ts';
import { createWorker } from './worker.ts';

type Options = {
  dataDirectory: string;
  origin: string;
  devOrigin?: string;
  webDirectory?: string;
  credential?: string;
  transport?: typeof fetch;
  timing?: Parameters<typeof createWorker>[4];
};

function fileName(value: string, fallback: string) {
  return basename(value.replaceAll('\\', '/')).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 180) || fallback;
}

async function ingest(request: FastifyRequest, directory: string) {
  let source: StoredAsset | undefined;
  const references: StoredAsset[] = [];
  let prompt: string | undefined;
  let resolution: Resolution | undefined;
  const parts = request.parts({
    limits: {
      files: limits.maxReferences + 2,
      fields: 3,
      parts: limits.maxReferences + 4,
      fileSize: limits.sourceBytes + 1,
      fieldSize: limits.promptCharacters * 4,
    },
  });

  for await (const part of parts) {
    if (part.type === 'field') {
      if (part.valueTruncated || typeof part.value !== 'string') throw new InputError('A form field is too large or invalid.');
      if (part.fieldname === 'prompt' && prompt === undefined && part.value.length <= limits.promptCharacters) {
        prompt = part.value.trim();
      } else if (part.fieldname === 'resolution' && resolution === undefined && isResolution(part.value)) {
        resolution = part.value;
      } else {
        throw new InputError('Enter a prompt of at most 10,000 characters and select a supported resolution.');
      }
      continue;
    }

    if (part.fieldname === 'source' && !source) {
      const file = 'source.mp4';
      await writeBounded(part.file, join(directory, file), limits.sourceBytes, 'Source video');
      if (part.file.truncated) throw new InputError('Source video exceeds the file size limit.', 413);
      source = { name: fileName(part.filename, file), file, contentType: 'video/mp4' };
    } else if (part.fieldname === 'references' && references.length < limits.maxReferences) {
      const prefix = 'reference-' + (references.length + 1);
      const temporary = join(directory, prefix + '.part');
      await writeBounded(part.file, temporary, limits.referenceBytes, 'Reference image');
      if (part.file.truncated) throw new InputError('Reference image exceeds the file size limit.', 413);
      const { extension, contentType } = await inspectReference(temporary);
      const file = prefix + '.' + extension;
      await rename(temporary, join(directory, file));
      references.push({ name: fileName(part.filename, file), file, contentType });
    } else {
      part.file.resume();
      throw new InputError('Choose one source video and at most eight reference images.');
    }
  }

  if (!source || !references.length || !resolution) throw new InputError('Choose a source video, references, and an output resolution.');
  const sourceInfo = await inspectVideo(join(directory, source.file), true);
  return { source, sourceInfo, references, resolution, prompt: prompt ?? '' };
}

export async function createApp(options: Options) {
  const { dataDirectory, webDirectory } = options;
  const credential = options.credential?.trim();
  const validCredential = credential && /^[\x21-\x7e]+$/.test(credential) ? credential : undefined;
  const jobsDirectory = join(dataDirectory, 'jobs');
  const stagingDirectory = join(dataDirectory, 'staging');
  await mkdir(jobsDirectory, { recursive: true, mode: 0o700 });
  await mkdir(stagingDirectory, { recursive: true, mode: 0o700 });

  const app = Fastify({
    logger: { level: 'warn' },
    logController: new LogController({ disableRequestLogging: true }),
    requestTimeout: 180_000,
  });
  const store = openJobs(dataDirectory);
  const worker = validCredential
    ? createWorker(store, dataDirectory, createHiggsfield(validCredential, options.transport), message => app.log.error(message), options.timing)
    : undefined;
  const intake = new Set<string>();
  const allowedOrigins = new Set([options.origin, ...(options.devOrigin ? [options.devOrigin] : [])]);
  const allowedHosts = new Set([...allowedOrigins].map(origin => new URL(origin).host));

  app.addHook('onRequest', async (request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Cross-Origin-Resource-Policy', 'same-origin');
    reply.header('Referrer-Policy', 'no-referrer');
    if (request.url.startsWith('/api/')) reply.header('Cache-Control', 'private, no-store');
    if (webDirectory) {
      reply.header('Content-Security-Policy', "default-src 'self'; media-src 'self' blob:; img-src 'self' blob:; base-uri 'none'; frame-ancestors 'none'");
    }
    if (!allowedHosts.has(request.headers.host ?? '')) {
      return reply.code(403).send({ error: 'Open the studio using its local address.' });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD' && !allowedOrigins.has(request.headers.origin ?? '')) {
      return reply.code(403).send({ error: 'This action must come from the local studio.' });
    }
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof InputError) return reply.code(error.status).send({ error: error.message });
    const code = (error as { statusCode?: number }).statusCode;
    if (code === 413) return reply.code(413).send({ error: 'The upload exceeds a file or part limit.' });
    if (code && code >= 400 && code < 500) {
      return reply.code(code).send({ error: code === 416 ? 'The requested media range is unavailable.' : 'The local request is invalid.' });
    }
    app.log.error('A local request failed. Check available storage and file permissions.');
    return reply.code(500).send({ error: 'The studio could not complete the request. Check available storage and try again.' });
  });

  await app.register(multipart);
  await app.register(staticFiles, { root: webDirectory ?? dataDirectory, serve: Boolean(webDirectory), cacheControl: false });

  app.get('/api/config', (): AppConfig => ({
    configured: Boolean(validCredential), limits, rates: listRates, resolutions,
  }));
  app.get('/api/jobs', () => store.list().map(summarize));

  type JobParams = { Params: { id: string } };
  function getJob(id: string) {
    if (!jobIdPattern.test(id)) throw new InputError('Invalid job ID.');
    const job = store.get(id.toLowerCase());
    if (!job) throw new InputError('Job not found.', 404);
    return job;
  }

  app.get<JobParams>('/api/jobs/:id', request => describe(getJob(request.params.id)));

  app.put<JobParams>('/api/jobs/:id', async (request, reply) => {
    const id = request.params.id.toLowerCase();
    if (!jobIdPattern.test(id)) throw new InputError('Invalid job ID.');
    const existing = store.get(id);
    if (existing) return reply.code(202).send(describe(existing));
    if (!worker) throw new InputError('Set HF_KEY on the server and restart the studio.', 503);
    if (!request.isMultipart()) throw new InputError('Select local files to generate a video.', 415);
    if (intake.has(id)) throw new InputError('This upload is already being received. Check history in a moment.', 409);

    intake.add(id);
    const temporary = join(stagingDirectory, id);
    const directory = join(jobsDirectory, id);
    let moved = false;
    let committed = false;
    try {
      await rm(temporary, { recursive: true, force: true });
      await mkdir(temporary, { mode: 0o700 });
      const input = await ingest(request, temporary);
      const job: Job = {
        ...input, id, createdAt: new Date().toISOString(), status: 'pending',
        estimate: estimateCost(input.sourceInfo.seconds, listRates[input.resolution]),
      };
      await rm(directory, { recursive: true, force: true });
      await rename(temporary, directory);
      moved = true;
      store.insert(job);
      committed = true;
      void worker.kick();
      return reply.code(202).send(describe(job));
    } catch (error) {
      if (!committed) await rm(moved ? directory : temporary, { recursive: true, force: true }).catch(() => {});
      throw error;
    } finally {
      intake.delete(id);
    }
  });

  app.post<JobParams>('/api/jobs/:id/resume', async (request, reply) => {
    const job = getJob(request.params.id);
    if (!worker) throw new InputError('Set HF_KEY on the server and restart the studio.', 503);
    if (job.status !== 'paused' || !job.requestId) throw new InputError('This job cannot be resumed.', 409);
    const resumed = store.update(job, job.providerComplete ? 'saving' : 'queued', { issue: undefined });
    void worker.kick();
    return reply.code(202).send(describe(resumed));
  });

  app.get<{ Params: { id: string; asset: string }; Querystring: { download?: string } }>(
    '/api/jobs/:id/media/:asset',
    (request, reply) => {
      const { id, asset } = request.params;
      const job = getJob(id);
      let file: StoredAsset | undefined;
      if (asset === 'source') file = job.source;
      else if (asset === 'result' && job.status === 'ready') {
        file = { name: 'recast-' + job.id.slice(0, 8) + '.mp4', file: outputFile, contentType: 'video/mp4' };
        if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="' + file.name + '"');
      } else if (/^reference-[1-8]$/.test(asset)) file = job.references[Number(asset.slice(-1)) - 1];

      if (!file) throw new InputError('Media not found.', 404);
      return reply.type(file.contentType).sendFile(file.file, join(jobsDirectory, job.id));
    },
  );

  app.addHook('onClose', async () => {
    await worker?.stop();
    store.close();
  });

  return {
    app, store, worker,
    async recover() {
      // Called after the listener has claimed the loopback port.
      for (const directory of [stagingDirectory, jobsDirectory]) {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
          if (!entry.isDirectory() || !jobIdPattern.test(entry.name) || intake.has(entry.name)) continue;
          if (directory === stagingDirectory || !store.get(entry.name)) {
            await rm(join(directory, entry.name), { recursive: true, force: true });
          }
        }
      }
      worker?.start();
    },
  };
}
