import { mkdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import multipart from '@fastify/multipart';
import staticFiles from '@fastify/static';
import Fastify, { LogController } from 'fastify';
import type { FastifyRequest } from 'fastify';
import { estimateCost, isResolution, limits, listRates, resolutions } from '../shared/recast.ts';
import type { AppConfig, Resolution } from '../shared/recast.ts';
import { studioTools } from '../shared/studio-tools.ts';
import { openAuth, readSessionCookie, sessionCookie } from './auth.ts';
import { createHiggsfield } from './higgsfield.ts';
import { createBfl } from './bfl.ts';
import { editUploads, openContentLibrary, recastUploads } from './content-library.ts';
import { registerImageRoutes } from './image-routes.ts';
import { createImageWorker } from './image-worker.ts';
import { loginPage, loginStyles } from './login-page.ts';
import { parsePublicOrigin } from './public-origin.ts';
import { availableJob, openJobFiles } from './job-files.ts';
import { describe, jobIdPattern, openJobs, summarize, videoOutputAsset } from './jobs.ts';
import type { EditJob, ImageJob, Job, StoredAsset } from './jobs.ts';
import { fileName, InputError, inspectReference, inspectVideo, writeBounded } from './media.ts';
import { createRunway } from './runway.ts';
import { registerEditRoutes } from './video-edit-routes.ts';
import { createEditWorker } from './video-edit-worker.ts';
import { createWorker } from './worker.ts';

type Options = {
  dataDirectory: string;
  origin: string;
  /** The studio password. Every request needs a session signed with it. */
  password: string;
  devOrigin?: string;
  /** The HTTPS address that a tunnel forwards to this server, such as https://studio.example.com. */
  publicOrigin?: string;
  webDirectory?: string;
  credential?: string;
  transport?: typeof fetch;
  bflCredential?: string;
  bflTransport?: typeof fetch;
  runwayCredential?: string;
  runwayTransport?: typeof fetch;
  timing?: Parameters<typeof createWorker>[4];
};

function serverCredential(value: string | undefined) {
  const trimmed = value?.trim();
  return trimmed && /^[\x21-\x7e]+$/.test(trimmed) ? trimmed : undefined;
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
  const credential = serverCredential(options.credential);
  const bflCredential = serverCredential(options.bflCredential);
  const runwayCredential = serverCredential(options.runwayCredential);
  const publicOrigin = parsePublicOrigin(options.publicOrigin);
  if (publicOrigin.issue) throw new Error(publicOrigin.issue);
  await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
  const auth = await openAuth(dataDirectory, options.password, options.timing?.now ?? Date.now);

  const app = Fastify({
    logger: { level: 'warn' },
    logController: new LogController({ disableRequestLogging: true }),
    requestTimeout: 180_000,
  });
  const store = openJobs(dataDirectory);
  const content = await openContentLibrary(dataDirectory, store.content);
  const files = await openJobFiles<Job>(dataDirectory, 'jobs', 'staging', store,
    (job, directory) => content.saveUploads(directory, recastUploads(job), () => store.insert(job)));
  const imageFiles = await openJobFiles<ImageJob>(dataDirectory, 'image-jobs', 'image-staging', store.images,
    (job, directory) => content.saveUploads(directory, job.references, () => store.images.insert(job)));
  const editFiles = await openJobFiles<EditJob>(dataDirectory, 'video-edit-jobs', 'video-edit-staging', store.edits,
    (job, directory) => content.saveUploads(directory, editUploads(job), () => store.edits.insert(job)));
  const report = (message: string) => app.log.error(message);
  const worker = credential
    ? createWorker(store, dataDirectory, createHiggsfield(credential, options.transport), report, options.timing, content.saveArtifact)
    : undefined;
  const imageWorker = bflCredential
    ? createImageWorker(store.images, imageFiles.directory, createBfl(bflCredential, options.bflTransport), report, options.timing, content.saveArtifact)
    : undefined;
  const editWorker = runwayCredential
    ? createEditWorker(store.edits, editFiles.directory, createRunway(runwayCredential, options.runwayTransport), report, options.timing, content.saveArtifact)
    : undefined;
  const allowedOrigins = new Set([options.origin, ...[options.devOrigin, publicOrigin.origin].filter(origin => origin !== undefined)]);
  const allowedHosts = new Set([...allowedOrigins].map(origin => new URL(origin).host));
  const publicHost = publicOrigin.origin && new URL(publicOrigin.origin).host;
  // Requests through the public address arrive over HTTPS at the tunnel, so their cookie can require HTTPS.
  const isPublic = (request: FastifyRequest) => publicHost !== undefined && request.headers.host === publicHost;
  const pagePaths = new Set<string>(['/', ...studioTools.map(tool => tool.path)]);
  const pagePath = (value: unknown) => typeof value === 'string' && pagePaths.has(value) ? value : '/';
  const publicPaths = new Set(['/login', '/login.css']);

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
    const path = request.url.split('?')[0];
    if (!publicPaths.has(path)) {
      const token = readSessionCookie(request.headers.cookie);
      const reading = request.method === 'GET' || request.method === 'HEAD';
      if (!auth.verify(token)) {
        if (path.startsWith('/api/') || !reading) return reply.code(401).send({ error: 'Sign in to the studio again.' });
        return reply.redirect('/login' + (pagePaths.has(path) ? '?next=' + encodeURIComponent(path) : ''), 303);
      }
      // Renew the session on each page load so a browser in regular use stays signed in.
      if (reading && pagePaths.has(path)) reply.header('Set-Cookie', sessionCookie(token!, isPublic(request)));
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      if (!allowedOrigins.has(request.headers.origin ?? '')) {
        return reply.code(403).send({ error: 'This action must come from the local studio.' });
      }
      if (/^\/api\/(?:images\/|video-edit\/)?jobs(?:\/|$)/.test(request.routeOptions.url ?? '')) content.requireImported();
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

  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 4096 },
    (_request, body, done) => done(null, new URLSearchParams(String(body))));
  await app.register(multipart);

  // Browsers send "Origin: null" on form posts from a no-referrer page, so the login form
  // uses same-origin. Its POST then carries the real origin for the local origin check.
  const loginHeaders = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin' };
  type LoginQuery = { Querystring: { next?: string } };
  app.get<LoginQuery>('/login', (request, reply) => {
    reply.headers(loginHeaders);
    const next = pagePath(request.query.next);
    if (auth.verify(readSessionCookie(request.headers.cookie))) return reply.redirect(next, 303);
    return reply.type('text/html; charset=utf-8').send(loginPage(next));
  });
  app.get('/login.css', (_request, reply) => reply.header('Cache-Control', 'no-store').type('text/css; charset=utf-8').send(loginStyles));
  app.post('/login', async (request, reply) => {
    reply.headers(loginHeaders).type('text/html; charset=utf-8');
    const form = request.body instanceof URLSearchParams ? request.body : new URLSearchParams();
    const next = pagePath(form.get('next'));
    const locked = auth.lockedFor();
    if (locked) {
      const minutes = Math.ceil(locked / 60_000);
      return reply.code(429).header('Retry-After', Math.ceil(locked / 1000))
        .send(loginPage(next, 'Too many incorrect attempts. Try again in ' + minutes + (minutes === 1 ? ' minute.' : ' minutes.')));
    }
    if (!await auth.checkPassword(form.get('password') ?? '')) {
      auth.recordFailure();
      return reply.code(401).send(loginPage(next, 'Incorrect password.'));
    }
    return reply.header('Set-Cookie', sessionCookie(auth.issue(), isPublic(request))).redirect(next, 303);
  });
  await app.register(staticFiles, { root: webDirectory ?? dataDirectory, serve: Boolean(webDirectory), cacheControl: false });
  if (webDirectory) {
    for (const { path } of studioTools) {
      app.get(path, (_request, reply) => reply.sendFile('index.html'));
      app.get(path + '/', (_request, reply) => reply.redirect(path));
    }
  }
  registerImageRoutes(app, store.images, imageFiles, imageWorker);
  registerEditRoutes(app, store.edits, editFiles, editWorker);
  content.registerRoutes(app);

  app.get('/api/config', (): AppConfig => ({
    configured: Boolean(credential), limits, rates: listRates, resolutions,
  }));
  app.get('/api/jobs', () => store.list().map(summarize));

  type JobParams = { Params: { id: string } };
  function getJob(id: string) {
    if (!jobIdPattern.test(id)) throw new InputError('Invalid job ID.');
    const job = store.get(id.toLowerCase());
    if (!job) throw new InputError('Job not found.', 404);
    return availableJob(job);
  }

  app.get<JobParams>('/api/jobs/:id', request => describe(getJob(request.params.id)));
  app.delete<JobParams>('/api/jobs/:id', request => files.remove(request.params.id));

  app.put<JobParams>('/api/jobs/:id', async (request, reply) => {
    const id = request.params.id.toLowerCase();
    if (!jobIdPattern.test(id)) throw new InputError('Invalid job ID.');
    const existing = store.get(id);
    if (existing) return reply.code(202).send(describe(availableJob(existing)));
    if (!worker) throw new InputError('Set HF_KEY on the server and restart the studio.', 503);
    if (!request.isMultipart()) throw new InputError('Select local files to generate a video.', 415);
    const job = await files.create(id, async directory => {
      const input = await ingest(request, directory);
      return {
        ...input, id, createdAt: new Date().toISOString(), status: 'pending',
        estimate: estimateCost(input.sourceInfo.seconds, listRates[input.resolution]),
      };
    });
    void worker.kick();
    return reply.code(202).send(describe(job));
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
      file = videoOutputAsset('recast', job.id);
        if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="' + file.name + '"');
      } else if (/^reference-[1-8]$/.test(asset)) file = job.references[Number(asset.slice(-1)) - 1];

      if (!file) throw new InputError('Media not found.', 404);
      return reply.type(file.contentType).sendFile(file.file, files.directory(job.id));
    },
  );

  app.addHook('onClose', async () => {
    await Promise.all([worker?.stop(), imageWorker?.stop(), editWorker?.stop()]);
    store.close();
  });

  return {
    app, store, worker, imageWorker, editWorker,
    async recover() {
      // Called after the listener has claimed the loopback port.
      await Promise.all([files.recover(), imageFiles.recover(), editFiles.recover(), content.recover()]);
      try {
        await content.importJobs(store);
      } catch {
        report('Content import could not finish. Check available storage and restart the studio.');
        return;
      }
      worker?.start();
      imageWorker?.start();
      editWorker?.start();
    },
  };
}
