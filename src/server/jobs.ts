import * as sqlite from 'node:sqlite';
import { join } from 'node:path';
import { activeStatuses, defaultRecastModel } from '../shared/recast.ts';
import type { JobDetail, JobStatus, JobSummary, RecastModel, VideoInfo } from '../shared/recast.ts';
import type { RecastBody } from './provider.ts';
import { activeImageStatuses } from '../shared/images.ts';
import type { ImageDimensions, ImageJobStatus, ImageJobSummary } from '../shared/images.ts';
import { activeEditStatuses } from '../shared/video-edit.ts';
import type { EditJobSummary, EditStatus, PublicFigureThreshold } from '../shared/video-edit.ts';
import { activeDownloadStatuses } from '../shared/downloads.ts';
import type { DownloadJobSummary, DownloadStatus } from '../shared/downloads.ts';
import { activeTrimStatuses } from '../shared/trim.ts';
import type { TrimJobSummary, TrimStatus } from '../shared/trim.ts';
import { openContentCatalog } from './content-catalog.ts';

export type StoredAsset = { name: string; file: string; contentType: string };

export type Job = Omit<JobSummary, 'sourceName' | 'model'> & {
  /** Missing on jobs created before models could be chosen; those used Genjutsu Light. */
  model?: RecastModel;
  prompt: string;
  source: StoredAsset;
  references: StoredAsset[];
  outputInfo?: VideoInfo;
  /** The result's video codec as Mediabunny names it, such as avc or hevc. */
  outputCodec?: string;
  issue?: string;
  requestId?: string;
  submitBody?: RecastBody;
  /** The provider's exact charge in 1/10,000 USD, when its submit response reports one. */
  charged?: number;
  submitStartedAt?: number;
  submitAttempts?: number;
  providerComplete?: boolean;
  expiresAt?: string;
};

export type ImageJob = ImageJobSummary & {
  references: StoredAsset[];
  output?: StoredAsset & { info: ImageDimensions };
  issue?: string;
  requestId?: string;
  pollingUrl?: string;
};

export type EditJob = Omit<EditJobSummary, 'sourceName'> & {
  prompt: string;
  publicFigureThreshold?: PublicFigureThreshold;
  source: StoredAsset;
  keyframes: (StoredAsset & { seconds: number })[];
  outputInfo?: VideoInfo;
  taskId?: string;
  providerComplete?: boolean;
  issue?: string;
};

export type DownloadJob = DownloadJobSummary & {
  output?: StoredAsset & { info: VideoInfo };
  issue?: string;
};

export type TrimJob = Omit<TrimJobSummary, 'sourceName'> & {
  source: StoredAsset;
  sourceInfo: VideoInfo;
  /** Whether the source was uploaded for this job, rather than taken from Content. */
  uploaded: boolean;
  output?: StoredAsset & { info: VideoInfo };
  issue?: string;
};

export const jobIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const outputFile = 'result.mp4';
export const outputPart = 'result.part';

export function videoOutputAsset(tool: 'recast' | 'edit', id: string): StoredAsset {
  return { name: tool + '-' + id.slice(0, 8) + '.mp4', file: outputFile, contentType: 'video/mp4' };
}

// Node 24 exports DatabaseSync. Node 26 also exports its new name, Database.
const Database = (sqlite as typeof sqlite & { Database?: typeof sqlite.DatabaseSync }).Database
  ?? sqlite.DatabaseSync;

export function openJobs(root: string) {
  const db = new Database(join(root, 'studio.sqlite'), { timeout: 2500 });
  db.exec('PRAGMA journal_mode = WAL');
  const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  if (version > 6) {
    db.close();
    throw new Error('The local database requires a newer version of Generate Studio.');
  }
  if (version < 6) {
    db.exec([
      'BEGIN IMMEDIATE;',
      'CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, status TEXT NOT NULL, document TEXT NOT NULL) STRICT;',
      'CREATE TABLE IF NOT EXISTS image_jobs (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, status TEXT NOT NULL, document TEXT NOT NULL) STRICT;',
      'CREATE TABLE IF NOT EXISTS video_edit_jobs (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, status TEXT NOT NULL, document TEXT NOT NULL) STRICT;',
      'CREATE TABLE IF NOT EXISTS download_jobs (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, status TEXT NOT NULL, document TEXT NOT NULL) STRICT;',
      'CREATE TABLE IF NOT EXISTS trim_jobs (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, status TEXT NOT NULL, document TEXT NOT NULL) STRICT;',
      'CREATE TABLE IF NOT EXISTS content_items (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, content_type TEXT NOT NULL, created_at TEXT NOT NULL, status TEXT NOT NULL, file TEXT NOT NULL) STRICT;',
      'CREATE TABLE IF NOT EXISTS content_import (id INTEGER PRIMARY KEY CHECK (id = 1), cursor TEXT NOT NULL) STRICT;',
      `INSERT OR IGNORE INTO content_import VALUES (1, CASE WHEN EXISTS (SELECT 1 FROM jobs)
        OR EXISTS (SELECT 1 FROM image_jobs) OR EXISTS (SELECT 1 FROM video_edit_jobs) THEN '' ELSE 'done' END);`,
      'PRAGMA user_version = 6;',
      'COMMIT;',
    ].join('\n'));
  }
  return {
    ...openTable<Job, JobStatus>(db, 'jobs', activeStatuses),
    images: openTable<ImageJob, ImageJobStatus>(db, 'image_jobs', activeImageStatuses),
    edits: openTable<EditJob, EditStatus>(db, 'video_edit_jobs', activeEditStatuses),
    downloads: openTable<DownloadJob, DownloadStatus>(db, 'download_jobs', activeDownloadStatuses),
    trims: openTable<TrimJob, TrimStatus>(db, 'trim_jobs', activeTrimStatuses),
    content: openContentCatalog(db),
    close: () => db.close(),
  };
}

function openTable<Row extends { id: string; createdAt: string; status: Status }, Status extends string>(
  db: sqlite.DatabaseSync, table: 'jobs' | 'image_jobs' | 'video_edit_jobs' | 'download_jobs' | 'trim_jobs', active: readonly Status[],
) {
  const byId = db.prepare('SELECT document FROM ' + table + ' WHERE id = ?');
  const all = db.prepare('SELECT document FROM ' + table + ' ORDER BY created_at DESC, rowid DESC');
  const next = db.prepare(
    'SELECT document FROM ' + table + ' WHERE status IN (' + active.map(() => '?').join(',') + ') ORDER BY created_at, rowid LIMIT 1',
  );
  const insert = db.prepare('INSERT INTO ' + table + ' (id, created_at, status, document) VALUES (?, ?, ?, ?)');
  const update = db.prepare('UPDATE ' + table + ' SET status = ?, document = ? WHERE id = ?');
  const deleting = db.prepare("SELECT id FROM " + table + " WHERE status = 'deleting'");
  const remove = db.prepare("DELETE FROM " + table + " WHERE id = ? AND status = 'deleting'");

  function decode(row: Record<string, unknown> | undefined): Row | undefined {
    return row ? JSON.parse(String(row.document)) as Row : undefined;
  }

  return {
    get: (id: string) => decode(byId.get(id)),
    list: () => all.all().map(row => decode(row)!),
    next: () => decode(next.get(...active)),
    pendingDeletions: () => deleting.all().map(({ id }) => String(id)),
    beginDeletion(id: string) {
      const job = decode(byId.get(id));
      if (!job) return 'missing';
      if (active.includes(job.status)) return 'active';
      if (job.status !== 'deleting') update.run('deleting', JSON.stringify({ ...job, status: 'deleting' }), id);
      return 'deleting';
    },
    finishDeletion(id: string) { remove.run(id); },
    insert(job: Row) {
      insert.run(job.id, job.createdAt, job.status, JSON.stringify(job));
    },
    update(job: Row, status: Status, changes: Partial<Row> = {}): Row {
      const updated = { ...job, ...changes, status };
      update.run(status, JSON.stringify(updated), job.id);
      return updated;
    },
  };
}

export type JobStore = ReturnType<typeof openJobs>;

export function summarize(job: Job): JobSummary {
  const { id, createdAt, status, resolution, sourceInfo, estimate, audio, mode, draft, draftOf, finalizedAs } = job;
  return {
    id, createdAt, status, model: job.model ?? defaultRecastModel, resolution, sourceInfo, estimate, sourceName: job.source.name,
    audio, mode, draft, draftOf, finalizedAs,
  };
}

export function describe(job: Job): JobDetail {
  const base = '/api/jobs/' + job.id + '/media/';
  const result = base + 'result';
  return {
    ...summarize(job),
    prompt: job.prompt,
    source: { name: job.source.name, url: base + 'source' },
    references: job.references.map((item, index) => ({ name: item.name, url: base + 'reference-' + (index + 1) })),
    output: job.status === 'ready' && job.outputInfo
      ? { name: videoOutputAsset('recast', job.id).name, url: result, downloadUrl: result + '?download=1', info: job.outputInfo, codec: job.outputCodec }
      : undefined,
    issue: job.issue,
    requestId: job.requestId,
    charged: job.charged,
  };
}
