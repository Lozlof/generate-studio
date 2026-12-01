import * as sqlite from 'node:sqlite';
import { join } from 'node:path';
import { activeStatuses } from '../shared/recast.ts';
import type { JobDetail, JobStatus, JobSummary, VideoInfo } from '../shared/recast.ts';
import type { GenerationInput } from './higgsfield.ts';

export type StoredAsset = { name: string; file: string; contentType: string };

export type Job = Omit<JobSummary, 'sourceName'> & {
  prompt: string;
  source: StoredAsset;
  references: StoredAsset[];
  outputInfo?: VideoInfo;
  issue?: string;
  requestId?: string;
  submitBody?: GenerationInput;
  submitStartedAt?: number;
  submitAttempts?: number;
  providerComplete?: boolean;
  expiresAt?: string;
};

export const jobIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const outputFile = 'result.mp4';
export const outputPart = 'result.part';

// Node 24 exports DatabaseSync. Node 26 also exports its new name, Database.
const Database = (sqlite as typeof sqlite & { Database?: typeof sqlite.DatabaseSync }).Database
  ?? sqlite.DatabaseSync;

export function openJobs(root: string) {
  const db = new Database(join(root, 'studio.sqlite'), { timeout: 2500 });
  db.exec('PRAGMA journal_mode = WAL');
  const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  if (version > 1) {
    db.close();
    throw new Error('The local database requires a newer version of Generate Studio.');
  }
  db.exec([
    'BEGIN IMMEDIATE;',
    'CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, status TEXT NOT NULL, document TEXT NOT NULL) STRICT;',
    'PRAGMA user_version = 1;',
    'COMMIT;',
  ].join('\n'));

  const byId = db.prepare('SELECT document FROM jobs WHERE id = ?');
  const all = db.prepare('SELECT document FROM jobs ORDER BY created_at DESC, rowid DESC');
  const next = db.prepare(
    'SELECT document FROM jobs WHERE status IN (' + activeStatuses.map(() => '?').join(',') + ') ORDER BY created_at, rowid LIMIT 1',
  );
  const insert = db.prepare('INSERT INTO jobs (id, created_at, status, document) VALUES (?, ?, ?, ?)');
  const update = db.prepare('UPDATE jobs SET status = ?, document = ? WHERE id = ?');

  function decode(row: Record<string, unknown> | undefined): Job | undefined {
    return row ? JSON.parse(String(row.document)) as Job : undefined;
  }

  return {
    get: (id: string) => decode(byId.get(id)),
    list: () => all.all().map(row => decode(row)!),
    next: () => decode(next.get(...activeStatuses)),
    insert(job: Job) {
      insert.run(job.id, job.createdAt, job.status, JSON.stringify(job));
    },
    update(job: Job, status: JobStatus, changes: Partial<Job> = {}) {
      const updated = { ...job, ...changes, status };
      update.run(status, JSON.stringify(updated), job.id);
      return updated;
    },
    close: () => db.close(),
  };
}

export type JobStore = ReturnType<typeof openJobs>;

export function summarize(job: Job): JobSummary {
  const { id, createdAt, status, resolution, sourceInfo, estimate } = job;
  return { id, createdAt, status, resolution, sourceInfo, estimate, sourceName: job.source.name };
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
      ? { name: 'recast-' + job.id.slice(0, 8) + '.mp4', url: result, downloadUrl: result + '?download=1', info: job.outputInfo }
      : undefined,
    issue: job.issue,
    requestId: job.requestId,
  };
}
