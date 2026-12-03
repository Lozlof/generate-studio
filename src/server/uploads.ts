import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance } from 'fastify';
import { maxUploadBytes, uploadChunkBytes, uploadExpiry } from '../shared/uploads.ts';
import type { UploadRef, UploadStatus } from '../shared/uploads.ts';
import { jobIdPattern } from './jobs.ts';
import { InputError } from './media.ts';

const unavailable = 'An upload is no longer available. Choose the files again.';

/** Reads `{ upload, name }` from a job submission. */
export function uploadRef(value: unknown, invalid: string): UploadRef {
  if (!value || typeof value !== 'object') throw new InputError(invalid);
  const { upload, name } = value as Record<string, unknown>;
  if (typeof upload !== 'string' || !jobIdPattern.test(upload) || typeof name !== 'string' || name.length > 1000) {
    throw new InputError(invalid);
  }
  return { upload: upload.toLowerCase(), name };
}

/**
 * Chunked uploads in `<data>/uploads`. Each upload is `<id>.upload` with its declared size in `<id>.json`.
 * A job claims a finished upload by moving it into the job's staging folder.
 */
export async function openUploads(dataDirectory: string, now: () => number = Date.now) {
  const directory = join(dataDirectory, 'uploads');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const busy = new Set<string>();
  const dataPath = (id: string) => join(directory, id + '.upload');
  const metaPath = (id: string) => join(directory, id + '.json');

  async function status(rawId: string): Promise<UploadStatus> {
    if (!jobIdPattern.test(rawId)) throw new InputError(unavailable, 404);
    const id = rawId.toLowerCase();
    try {
      const { size } = JSON.parse(await readFile(metaPath(id), 'utf8')) as { size: number };
      return { size, received: (await stat(dataPath(id))).size };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new InputError(unavailable, 404);
      throw error;
    }
  }

  async function sweep() {
    const cutoff = now() - uploadExpiry;
    for (const entry of await readdir(directory)) {
      const id = entry.replace(/\.(upload|json)$/, '');
      if (!jobIdPattern.test(id) || busy.has(id)) continue;
      const info = await stat(join(directory, entry)).catch(() => undefined);
      // The data file's time changes with every chunk, so an active upload is never swept.
      const touched = await stat(dataPath(id)).then(data => data.mtimeMs, () => info?.mtimeMs ?? 0);
      if (touched < cutoff) await rm(join(directory, entry), { force: true });
    }
  }

  function registerRoutes(app: FastifyInstance) {
    return app.register(async scope => {
      // Hand chunk bodies to the route as a stream; the route enforces the size limits while writing.
      scope.addContentTypeParser('application/octet-stream', (_request, payload, done) => done(null, payload));

      scope.post('/api/uploads', async (request, reply) => {
        const size = (request.body as { size?: unknown } | undefined)?.size;
        if (typeof size !== 'number' || !Number.isInteger(size) || size < 1) throw new InputError('Choose a file that is not empty.');
        if (size > maxUploadBytes) throw new InputError('Files can be at most 200 MB.', 413);
        await sweep().catch(() => {});
        const id = randomUUID();
        await writeFile(dataPath(id), '', { flag: 'wx', mode: 0o600 });
        await writeFile(metaPath(id), JSON.stringify({ size }), { flag: 'wx', mode: 0o600 });
        return reply.code(201).send({ id, received: 0 });
      });

      scope.get<{ Params: { id: string } }>('/api/uploads/:id', request => status(request.params.id));

      scope.put<{ Params: { id: string }; Querystring: { offset?: string } }>('/api/uploads/:id', async (request, reply) => {
        const body = request.body as NodeJS.ReadableStream | undefined;
        const refuse = (code: number, payload: object) => {
          body?.resume();
          return reply.code(code).send(payload);
        };
        if (!body || typeof body.pipe !== 'function') return refuse(415, { error: 'Send upload chunks as application/octet-stream.' });
        const id = request.params.id.toLowerCase();
        let current: UploadStatus;
        try {
          current = await status(id);
        } catch (error) {
          body.resume();
          throw error;
        }
        const offset = Number(request.query.offset);
        const length = Number(request.headers['content-length']);
        if (busy.has(id)) return refuse(409, { error: 'This upload is already receiving a chunk.', received: current.received });
        if (!Number.isInteger(offset) || offset !== current.received) {
          return refuse(409, { error: 'The upload resumed from a different position.', received: current.received });
        }
        if (!Number.isInteger(length) || length < 1) return refuse(411, { error: 'Upload chunks need a Content-Length.' });
        const limit = Math.min(uploadChunkBytes, current.size - offset);
        if (length > limit) return refuse(413, { error: 'The upload chunk is too large.' });

        busy.add(id);
        try {
          let bytes = 0;
          const meter = new Transform({
            transform(chunk: Buffer, _encoding, callback) {
              bytes += chunk.length;
              if (bytes > limit) callback(new InputError('The upload chunk is too large.', 413));
              else callback(null, chunk);
            },
          });
          try {
            await pipeline(body, meter, createWriteStream(dataPath(id), { flags: 'r+', start: offset }));
          } catch (error) {
            if (error instanceof InputError) throw error;
            // A dropped connection keeps the bytes that arrived; the browser asks for the status and resumes.
            throw new InputError('The upload chunk was interrupted. Try again to resume.', 400);
          }
          return { received: (await stat(dataPath(id))).size };
        } finally {
          busy.delete(id);
        }
      });
    });
  }

  /** Moves a finished upload to `destination` and returns its size. The upload can only be claimed once. */
  async function claim(ref: UploadRef, destination: string, rules: {
    maxBytes: number; tooLarge: string; minBytes?: number; tooSmall?: string;
  }) {
    const id = ref.upload;
    if (busy.has(id)) throw new InputError('An upload is still in progress. Wait for it to finish.', 409);
    busy.add(id);
    try {
      const { size, received } = await status(id).catch(error => {
        throw error instanceof InputError ? new InputError(unavailable) : error;
      });
      if (received !== size) throw new InputError('An upload is incomplete. Try again to resume it.', 409);
      if (size > rules.maxBytes) throw new InputError(rules.tooLarge, 413);
      if (size < (rules.minBytes ?? 1)) throw new InputError(rules.tooSmall ?? 'Uploaded files cannot be empty.');
      await rename(dataPath(id), destination);
      await rm(metaPath(id), { force: true });
      return size;
    } finally {
      busy.delete(id);
    }
  }

  return { registerRoutes, claim, sweep, directory };
}

export type Uploads = Awaited<ReturnType<typeof openUploads>>;
