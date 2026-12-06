import { mkdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import multipart from '@fastify/multipart';
import staticFiles from '@fastify/static';
import Fastify, { LogController } from 'fastify';
import type { FastifyRequest } from 'fastify';
import {
  characterTagIssue, defaultRecastMode, defaultRecastModel, draftExpired, estimateFor, isRecastAudio, isRecastMode, isRecastModel,
  isResolution, limits, modelSpec, providerKeys, recastModes, recastModels, recastSizeIssue, recastSourceIssue, resolutions,
  seedancePromptExample,
} from '../shared/recast.ts';
import type { AppConfig, Provider } from '../shared/recast.ts';
import { studioTools } from '../shared/studio-tools.ts';
import { openAuth, readSessionCookie, sessionCookie } from './auth.ts';
import { createHiggsfield } from './higgsfield.ts';
import { createHotApi } from './hotapi.ts';
import { createBfl } from './bfl.ts';
import { editUploads, openContentLibrary, recastUploads } from './content-library.ts';
import { registerImageRoutes } from './image-routes.ts';
import { createImageWorker } from './image-worker.ts';
import { loginPage, loginStyles } from './login-page.ts';
import { parsePublicOrigin } from './public-origin.ts';
import { availableJob, linkOrCopy, openJobFiles } from './job-files.ts';
import { describe, jobIdPattern, openJobs, summarize, videoOutputAsset } from './jobs.ts';
import type { DownloadJob, EditJob, ImageJob, Job, StoredAsset, TrimJob } from './jobs.ts';
import { fileName, InputError, inspectRecastSource, inspectReference } from './media.ts';
import { createRunway } from './runway.ts';
import { openUploads, uploadRef } from './uploads.ts';
import type { Uploads } from './uploads.ts';
import { registerEditRoutes } from './video-edit-routes.ts';
import { registerDownloadRoutes } from './download-routes.ts';
import { createDownloadWorker } from './download-worker.ts';
import { registerTrimRoutes } from './trim-routes.ts';
import { createTrimWorker } from './trim-worker.ts';
import { readOutput } from './yt-dlp.ts';
import { downloadLimits } from '../shared/downloads.ts';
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
  /** The Higgsfield key, HF_KEY. */
  credential?: string;
  transport?: typeof fetch;
  /** The HotAPI key, HOTAPI_API_KEY. */
  hotapiCredential?: string;
  hotapiTransport?: typeof fetch;
  bflCredential?: string;
  bflTransport?: typeof fetch;
  runwayCredential?: string;
  runwayTransport?: typeof fetch;
  timing?: Parameters<typeof createWorker>[4];
  /** The yt-dlp command. Without it, Downloader asks you to install yt-dlp. */
  ytDlp?: string[];
  /** The ffmpeg path. Without it, Trim asks you to install ffmpeg. */
  ffmpeg?: string;
  downloadMaxBytes?: number;
};

function serverCredential(value: string | undefined) {
  const trimmed = value?.trim();
  return trimmed && /^[\x21-\x7e]+$/.test(trimmed) ? trimmed : undefined;
}

/** The server message for a provider without a key. */
const missingKey = (provider: Provider) => `Set ${providerKeys[provider]} on the server and restart the studio.`;

async function ingest(body: unknown, directory: string, uploads: Uploads, hasFfmpeg: boolean, configured: Record<Provider, boolean>) {
  const input = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
  if (Object.keys(input).some(key => !['prompt', 'resolution', 'source', 'references', 'model', 'audio', 'draft', 'mode'].includes(key))) {
    throw new InputError('The Recast request contains an unexpected field.');
  }
  const { prompt, source, references } = input;
  // A tab opened before models could be chosen sends no model; it used Genjutsu Light.
  const model = input.model ?? defaultRecastModel;
  if (!isRecastModel(model)) throw new InputError('Select a supported model.');
  const spec = modelSpec(model);
  if (!configured[spec.provider]) throw new InputError(missingKey(spec.provider), 503);
  // MiniMax sets its output size by mode, so it takes no resolution; the other models need one.
  if (spec.modes && input.resolution !== undefined) throw new InputError(spec.name + ' sets its output size by mode and has no resolution setting.');
  if (!spec.modes && input.mode !== undefined) throw new InputError(spec.name + ' has no mode setting.');
  if (source === undefined || !Array.isArray(references) || !references.length || (!spec.modes && input.resolution === undefined)) {
    throw new InputError('Choose a source video, references, and an output resolution.');
  }
  if ((prompt !== undefined && (typeof prompt !== 'string' || prompt.length > limits.promptCharacters))
    || (!spec.modes && !isResolution(input.resolution))) {
    throw new InputError('Enter a prompt of at most 10,000 characters and select a supported resolution.');
  }
  const mode = spec.modes ? input.mode ?? defaultRecastMode : undefined;
  if (mode !== undefined && !isRecastMode(mode)) throw new InputError('Select Normal or Planner.');
  const options = spec.options;
  if (!options && (input.audio !== undefined || input.draft !== undefined)) {
    throw new InputError(recastModels[model].name + ' has no audio or draft settings.');
  }
  if (recastModels[model].promptRequired && !(typeof prompt === 'string' && prompt.trim())) {
    throw new InputError(`${recastModels[model].name} needs a prompt, such as "${seedancePromptExample}"`);
  }
  const audio = options ? input.audio ?? 'source' : undefined;
  if (audio !== undefined && !isRecastAudio(audio)) throw new InputError('Select a supported audio option.');
  if (audio === 'source' && !hasFfmpeg) throw new InputError('Install ffmpeg and restart the studio, or choose another audio option.');
  if (input.draft !== undefined && typeof input.draft !== 'boolean') throw new InputError('Draft must be on or off.');
  const draft = options && input.draft === true ? true : undefined;
  // Higgsfield makes every Seedance draft at 480p, and each MiniMax mode has one output size.
  const resolution = mode ? recastModes[mode].resolution : draft ? '480p' : input.resolution as typeof resolutions[number];
  const choice = spec.maxReferences < limits.maxReferences
    ? `${spec.name} takes 1–${spec.maxReferences} character images.`
    : 'Choose one source video and at most eight reference images.';
  if (references.length > spec.maxReferences) throw new InputError(choice);
  const tagIssue = characterTagIssue(model, typeof prompt === 'string' ? prompt : '', references.length);
  if (tagIssue) throw new InputError(tagIssue);
  const sourceRef = uploadRef(source, choice);
  const referenceRefs = references.map(reference => uploadRef(reference, choice));

  const file = 'source.mp4';
  await uploads.claim(sourceRef, join(directory, file), {
    maxBytes: spec.maxBytes,
    tooLarge: spec.maxBytes < limits.sourceBytes ? recastSizeIssue(model, spec.maxBytes + 1)! : 'Source video exceeds the file size limit.',
  });
  const stored: StoredAsset = { name: fileName(sourceRef.name, file), file, contentType: 'video/mp4' };
  const { info: sourceInfo, fps } = await inspectRecastSource(join(directory, file));
  const sourceIssue = recastSourceIssue(model, sourceInfo, fps);
  if (sourceIssue) throw new InputError(sourceIssue);
  const storedReferences: StoredAsset[] = [];
  for (const [index, ref] of referenceRefs.entries()) {
    const prefix = 'reference-' + (index + 1);
    const temporary = join(directory, prefix + '.part');
    await uploads.claim(ref, temporary, { maxBytes: limits.referenceBytes, tooLarge: 'Reference image exceeds the file size limit.' });
    const { extension, contentType } = await inspectReference(temporary);
    const name = prefix + '.' + extension;
    await rename(temporary, join(directory, name));
    storedReferences.push({ name: fileName(ref.name, name), file: name, contentType });
  }
  return {
    source: stored, sourceInfo, references: storedReferences, model, resolution, audio, draft, mode,
    prompt: typeof prompt === 'string' ? prompt.trim() : '',
  };
}

export async function createApp(options: Options) {
  const { dataDirectory, webDirectory } = options;
  const credential = serverCredential(options.credential);
  const hotapiCredential = serverCredential(options.hotapiCredential);
  const configured: Record<Provider, boolean> = { higgsfield: Boolean(credential), hotapi: Boolean(hotapiCredential) };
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
  const uploads = await openUploads(dataDirectory, options.timing?.now);
  const files = await openJobFiles<Job>(dataDirectory, 'jobs', 'staging', store, async (job, directory) => {
    // A 1080p final reuses its draft's source and references, which Content already holds.
    if (!job.draftOf) return content.saveUploads(directory, recastUploads(job), () => store.insert(job));
    store.insert(job);
    const draft = store.get(job.draftOf);
    if (draft) store.update(draft, draft.status, { finalizedAs: job.id });
  });
  const imageFiles = await openJobFiles<ImageJob>(dataDirectory, 'image-jobs', 'image-staging', store.images,
    (job, directory) => content.saveUploads(directory, job.references, () => store.images.insert(job)));
  const editFiles = await openJobFiles<EditJob>(dataDirectory, 'video-edit-jobs', 'video-edit-staging', store.edits,
    (job, directory) => content.saveUploads(directory, editUploads(job), () => store.edits.insert(job)));
  const report = (message: string) => app.log.error(message);
  const providers = {
    higgsfield: credential ? createHiggsfield(credential, options.transport) : undefined,
    hotapi: hotapiCredential ? createHotApi(hotapiCredential, options.hotapiTransport) : undefined,
  };
  const worker = credential || hotapiCredential
    ? createWorker(store, dataDirectory, providers, report, options.timing, content.saveArtifact, options.ffmpeg)
    : undefined;
  const imageWorker = bflCredential
    ? createImageWorker(store.images, imageFiles.directory, createBfl(bflCredential, options.bflTransport), report, options.timing, content.saveArtifact)
    : undefined;
  const downloadFiles = await openJobFiles<DownloadJob>(dataDirectory, 'download-jobs', 'download-staging', store.downloads,
    async job => store.downloads.insert(job));
  const { ytDlp } = options;
  const ytDlpVersion = ytDlp ? await readOutput([...ytDlp, '--version']) : undefined;
  const downloadWorker = ytDlp
    ? createDownloadWorker(store.downloads, downloadFiles.directory, ytDlp, report, content.saveDownload, options.downloadMaxBytes ?? downloadLimits.maxBytes)
    : undefined;
  const trimFiles = await openJobFiles<TrimJob>(dataDirectory, 'trim-jobs', 'trim-staging', store.trims,
    (job, directory) => job.uploaded ? content.saveUploads(directory, [job.source], () => store.trims.insert(job)) : Promise.resolve(store.trims.insert(job)));
  const trimWorker = options.ffmpeg
    ? createTrimWorker(store.trims, trimFiles.directory, options.ffmpeg, report, content.saveArtifact)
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
      if (/^\/api\/(?:images\/|video-edit\/|downloads\/|trim\/)?jobs(?:\/|$)/.test(request.routeOptions.url ?? '')) content.requireImported();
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
  await uploads.registerRoutes(app);
  registerImageRoutes(app, store.images, imageFiles, imageWorker);
  registerEditRoutes(app, store.edits, editFiles, editWorker, uploads);
  registerDownloadRoutes(app, store.downloads, downloadFiles, downloadWorker, ytDlpVersion);
  registerTrimRoutes(app, store.trims, trimFiles, trimWorker, uploads, content);
  content.registerRoutes(app);

  app.get('/api/config', (): AppConfig => ({
    configured: Boolean(worker), providers: configured, limits, models: recastModels, resolutions, ffmpeg: Boolean(options.ffmpeg),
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
    if (!worker) throw new InputError('Set HF_KEY or HOTAPI_API_KEY on the server and restart the studio.', 503);
    if (request.isMultipart() || !request.body || typeof request.body !== 'object') {
      throw new InputError('Reload the studio and try again.', 415);
    }
    const job = await files.create(id, async directory => {
      const input = await ingest(request.body, directory, uploads, Boolean(options.ffmpeg), configured);
      return {
        ...input, id, createdAt: new Date().toISOString(), status: 'pending',
        estimate: estimateFor(input.model, input.sourceInfo.seconds, input),
      };
    });
    void worker.kick();
    return reply.code(202).send(describe(job));
  });

  // Turns a ready Seedance draft into a new 1080p job. The browser chooses the new job's ID, so a retry returns the same job.
  app.post<JobParams>('/api/jobs/:id/finalize', async (request, reply) => {
    const draft = getJob(request.params.id);
    if (!worker || !configured.higgsfield) throw new InputError(missingKey('higgsfield'), 503);
    const next = (request.body as { id?: unknown } | undefined)?.id;
    if (typeof next !== 'string' || !jobIdPattern.test(next)) throw new InputError('Reload the studio and try again.');
    const id = next.toLowerCase();
    const existing = store.get(id);
    if (existing) {
      if (existing.draftOf !== draft.id) throw new InputError('That job ID is already in use.', 409);
      return reply.code(202).send(describe(availableJob(existing)));
    }
    if (!draft.draft || draft.model !== 'seedance' || draft.status !== 'ready' || !draft.requestId) {
      throw new InputError('Only a finished Seedance draft can be finalized.', 409);
    }
    if (draft.finalizedAs && store.get(draft.finalizedAs)) throw new InputError('This draft has already been finalized.', 409);
    if (draftExpired(draft.createdAt, (options.timing?.now ?? Date.now)(), draft.expiresAt)) {
      throw new InputError('Higgsfield keeps drafts for seven days. Generate a new draft to finalize.', 409);
    }
    const source = files.directory(draft.id);
    const job = await files.create(id, async directory => {
      for (const asset of [draft.source, ...draft.references]) await linkOrCopy(join(source, asset.file), join(directory, asset.file));
      return {
        id, createdAt: new Date().toISOString(), status: 'pending', model: 'seedance', resolution: '1080p', audio: draft.audio,
        draftOf: draft.id, prompt: draft.prompt, source: draft.source, references: draft.references, sourceInfo: draft.sourceInfo,
        estimate: estimateFor('seedance', draft.sourceInfo.seconds, { resolution: '1080p' }),
        submitBody: { draft_id: draft.requestId!, resolution: '1080p' },
      } satisfies Job;
    });
    void worker.kick();
    return reply.code(202).send(describe(job));
  });

  app.post<JobParams>('/api/jobs/:id/resume', async (request, reply) => {
    const job = getJob(request.params.id);
    const provider = modelSpec(job.model ?? defaultRecastModel).provider;
    if (!worker || !configured[provider]) throw new InputError(missingKey(provider), 503);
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
    await Promise.all([worker?.stop(), imageWorker?.stop(), editWorker?.stop(), downloadWorker?.stop(), trimWorker?.stop()]);
    store.close();
  });

  return {
    app, store, worker, imageWorker, editWorker, downloadWorker, trimWorker,
    async recover() {
      // Called after the listener has claimed the loopback port.
      await Promise.all([files.recover(), imageFiles.recover(), editFiles.recover(), downloadFiles.recover(), trimFiles.recover(), content.recover(), uploads.sweep()]);
      try {
        await content.importJobs(store);
      } catch {
        report('Content import could not finish. Check available storage and restart the studio.');
        return;
      }
      worker?.start();
      imageWorker?.start();
      editWorker?.start();
      downloadWorker?.start();
      trimWorker?.start();
    },
  };
}
