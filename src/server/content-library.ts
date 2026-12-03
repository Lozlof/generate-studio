import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { contentKinds } from '../shared/content.ts';
import type { ContentItem, ContentKind } from '../shared/content.ts';
import type { StoredContent } from './content-catalog.ts';
import { jobIdPattern, videoOutputAsset } from './jobs.ts';
import type { EditJob, Job, JobStore, StoredAsset } from './jobs.ts';
import { InputError } from './media.ts';

const extensions = new Map([
  ['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/webp', 'webp'], ['video/mp4', 'mp4'],
  ['video/quicktime', 'mov'], ['video/webm', 'webm'],
]);
const contentUrl = '/api/content';
type Capture = { kind: ContentKind; asset: StoredAsset };

export const recastUploads = (job: Job) => [job.source, ...job.references];
export const editUploads = (job: EditJob) => [job.source, ...job.keyframes];

export async function openContentLibrary(root: string, catalog: JobStore['content']) {
  const folder = (kind: ContentKind) => join(root, 'content', kind);
  await Promise.all(contentKinds.map(kind => mkdir(folder(kind), { recursive: true, mode: 0o700 })));
  const writing = new Set<string>();
  const deletions = new Map<string, Promise<{ id: string }>>();
  const pathFor = (item: StoredContent) => join(folder(item.kind), item.file);

  async function capture(directory: string, entries: Capture[], commit: () => void, importedAt?: string) {
    const items: StoredContent[] = [];
    const createdAt = importedAt ?? new Date().toISOString();
    try {
      for (const { kind, asset } of entries) {
        const extension = extensions.get(asset.contentType);
        if (!extension || basename(asset.file) !== asset.file) throw new Error('Invalid content asset.');
        const source = join(directory, asset.file);
        if (importedAt !== undefined) {
          const info = await lstat(source).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
          });
          if (!info?.isFile()) continue;
        }
        const id = randomUUID();
        const item: StoredContent = { id, kind, name: asset.name, contentType: asset.contentType, createdAt, status: 'ready', file: id + '.' + extension };
        writing.add(id);
        items.push(item);
        await copyFile(source, pathFor(item) + '.part', constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      }
      for (const item of items) await rename(pathFor(item) + '.part', pathFor(item));
      catalog.commit(items, commit);
    } catch (error) {
      for (const item of items) {
        await rm(pathFor(item) + '.part', { force: true }).catch(() => {});
        await rm(pathFor(item), { force: true }).catch(() => {});
      }
      throw error;
    } finally {
      for (const item of items) writing.delete(item.id);
    }
  }

  async function purge(item: StoredContent) {
    try {
      await rm(pathFor(item), { force: true });
      catalog.finishDeletion(item.id);
      return { id: item.id };
    } catch {
      throw new InputError('Could not delete this Content item. Check local storage permissions and try again.', 500);
    }
  }

  async function remove(id: string) {
    const pending = deletions.get(id);
    if (pending) return pending;
    const item = catalog.get(id);
    if (!item) return { id };
    catalog.beginDeletion(id);
    const deletion = purge(item).finally(() => { deletions.delete(id); });
    deletions.set(id, deletion);
    return deletion;
  }

  function requireImported() {
    if (catalog.importCursor() !== 'done') throw new InputError('Content import is still pending. If it does not finish, check local storage and restart the studio.', 503);
  }

  return {
    requireImported,
    async saveUploads(directory: string, assets: StoredAsset[], commit: () => void) {
      try {
        await capture(directory, assets.map(asset => ({ kind: 'uploads', asset })), commit);
      } catch {
        throw new InputError('Could not save the uploads in Content. Check available storage and try again.', 500);
      }
    },
    async saveArtifact(directory: string, asset: StoredAsset, ready: () => void, pause: (issue: string) => void) {
      try {
        await capture(directory, [{ kind: 'artifacts', asset }], ready);
      } catch {
        pause('The result was saved with the job, but could not be copied to Content. Check available storage and select Resume.');
      }
    },
    /** The file of a ready Content item, for workspaces that start from Content. */
    contentFile(id: string) {
      if (!jobIdPattern.test(id)) return undefined;
      const item = catalog.get(id.toLowerCase());
      if (!item || item.status !== 'ready') return undefined;
      return { path: pathFor(item), name: item.name, contentType: item.contentType, kind: item.kind };
    },
    async saveDownload(directory: string, asset: StoredAsset, ready: () => void, fail: (issue: string) => void) {
      try {
        await capture(directory, [{ kind: 'downloads', asset }], ready);
      } catch {
        fail('The video was saved with the job, but could not be copied to Content. Check available storage and download it again.');
      }
    },
    async recover() {
      for (const id of catalog.pendingDeletions()) await remove(id).catch(() => {});
      for (const kind of contentKinds) {
        for (const name of await readdir(folder(kind))) {
          const [id, extension, part, extra] = name.split('.');
          if (!jobIdPattern.test(id) || writing.has(id) || !/^(jpg|png|webp|mp4|mov|webm)$/.test(extension) || extra !== undefined) continue;
          const item = part === undefined ? catalog.get(id) : undefined;
          if (part === 'part' || (part === undefined && (item?.file !== name || item.kind !== kind))) {
            await rm(join(folder(kind), name), { force: true });
          }
        }
      }
    },
    async importJobs(store: JobStore) {
      const cursor = catalog.importCursor();
      if (cursor === 'done') return;
      const jobs = [
        ...store.images.list().map(job => ({ job, group: '0', directory: 'image-jobs', uploads: job.references, output: job.output })),
        ...store.list().map(job => ({ job, group: '1', directory: 'jobs', uploads: recastUploads(job), output: videoOutputAsset('recast', job.id) })),
        ...store.edits.list().map(job => ({ job, group: '2', directory: 'video-edit-jobs', uploads: editUploads(job), output: videoOutputAsset('edit', job.id) })),
      ].map(item => ({ ...item, key: item.group + ':' + item.job.id }));
      jobs.sort((a, b) => a.key.localeCompare(b.key));
      for (const { job, key, directory, uploads, output } of jobs) {
        if (key <= cursor || job.status === 'deleting' || !jobIdPattern.test(job.id)) continue;
        const entries: Capture[] = uploads.map(asset => ({ kind: 'uploads', asset }));
        if (job.status === 'ready' && output) entries.push({ kind: 'artifacts', asset: output });
        await capture(join(root, directory, job.id), entries, () => catalog.recordImport(key), job.createdAt);
      }
      catalog.recordImport('done');
    },
    registerRoutes(app: FastifyInstance) {
      type Params = { Params: { id: string } };
      function parseId(id: string) {
        if (!jobIdPattern.test(id)) throw new InputError('Invalid Content item ID.');
        return id.toLowerCase();
      }

      app.get(contentUrl, (): ContentItem[] => {
        requireImported();
        return catalog.list().map(({ id, kind, name, contentType, createdAt, status }) => {
          const url = contentUrl + '/' + id + '/file';
          return { id, kind, name, contentType, createdAt, status, url, downloadUrl: url + '?download=1' };
        });
      });
      app.get<Params & { Querystring: { download?: string } }>(contentUrl + '/:id/file', (request, reply) => {
        requireImported();
        const item = catalog.get(parseId(request.params.id));
        if (!item || item.status !== 'ready') throw new InputError('Content item not found.', 404);
        reply.type(item.contentType);
        const options = { root: folder(item.kind), cacheControl: false };
        return request.query.download === '1'
          ? reply.download(item.file, item.name, options)
          : reply.sendFile(item.file, options.root);
      });
      app.delete<Params>(contentUrl + '/:id', request => {
        requireImported();
        return remove(parseId(request.params.id));
      });
    },
  };
}

export type SaveArtifact = Awaited<ReturnType<typeof openContentLibrary>>['saveArtifact'];
export type SaveDownload = Awaited<ReturnType<typeof openContentLibrary>>['saveDownload'];
