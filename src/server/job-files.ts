import { constants } from 'node:fs';
import { copyFile, link, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { jobIdPattern } from './jobs.ts';
import { InputError } from './media.ts';

/**
 * Hard-links a file into a job: instant, no extra disk, and unaffected if the original is deleted later,
 * because job and Content files are never changed in place. Copies when a link is not possible.
 */
export async function linkOrCopy(from: string, to: string) {
  try {
    await link(from, to);
  } catch {
    await copyFile(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  }
}

export function availableJob<Job extends { status: string }>(job: Job): Job {
  if (job.status === 'deleting') throw new InputError('Deletion is pending for this job.', 409);
  return job;
}

export async function openJobFiles<Job extends { status: string }>(
  root: string, jobsFolder: string, stagingFolder: string,
  store: {
    get: (id: string) => Job | undefined;
    beginDeletion: (id: string) => 'missing' | 'active' | 'deleting';
    finishDeletion: (id: string) => void;
    pendingDeletions: () => string[];
  },
  commit: (job: Job, directory: string) => Promise<void>,
) {
  const jobsDirectory = join(root, jobsFolder);
  const stagingDirectory = join(root, stagingFolder);
  const intake = new Set<string>();
  const deletions = new Map<string, Promise<{ id: string }>>();
  await mkdir(jobsDirectory, { recursive: true, mode: 0o700 });
  await mkdir(stagingDirectory, { recursive: true, mode: 0o700 });

  async function purge(id: string) {
    try {
      await rm(join(stagingDirectory, id), { recursive: true, force: true });
      await rm(join(jobsDirectory, id), { recursive: true, force: true });
      store.finishDeletion(id);
      return { id };
    } catch {
      throw new InputError('Could not finish deleting this job. Check local storage permissions and try again.', 500);
    }
  }

  async function remove(rawId: string) {
    if (!jobIdPattern.test(rawId)) throw new InputError('Invalid job ID.');
    const id = rawId.toLowerCase();
    const pending = deletions.get(id);
    if (pending) return pending;
    if (intake.has(id)) throw new InputError('Wait for the upload to finish before deleting this job.', 409);
    const status = store.beginDeletion(id);
    if (status === 'active') throw new InputError('Wait for this job to stop before deleting it.', 409);
    if (status === 'missing') return { id };
    const deletion = purge(id).finally(() => { deletions.delete(id); });
    deletions.set(id, deletion);
    return deletion;
  }

  return {
    directory: (id: string) => join(jobsDirectory, id),
    remove,
    async create(id: string, build: (directory: string) => Promise<Job>) {
      if (intake.has(id)) throw new InputError('This upload is already being received. Check history in a moment.', 409);
      if (deletions.has(id)) throw new InputError('Deletion is pending for this job.', 409);
      intake.add(id);
      const temporary = join(stagingDirectory, id);
      const directory = join(jobsDirectory, id);
      let moved = false;
      try {
        await rm(temporary, { recursive: true, force: true });
        await mkdir(temporary, { mode: 0o700 });
        const job = await build(temporary);
        await rm(directory, { recursive: true, force: true });
        await rename(temporary, directory);
        moved = true;
        await commit(job, directory);
        return job;
      } catch (error) {
        await rm(moved ? directory : temporary, { recursive: true, force: true }).catch(() => {});
        throw error;
      } finally {
        intake.delete(id);
      }
    },
    async recover() {
      for (const id of store.pendingDeletions()) {
        // Leave a failed cleanup in history so it can be retried after storage is fixed.
        await remove(id).catch(() => {});
      }
      for (const directory of [stagingDirectory, jobsDirectory]) {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
          if (!entry.isDirectory() || !jobIdPattern.test(entry.name) || intake.has(entry.name) || deletions.has(entry.name)) continue;
          const job = store.get(entry.name);
          if (job?.status !== 'deleting' && (directory === stagingDirectory || !job)) {
            await rm(join(directory, entry.name), { recursive: true, force: true });
          }
        }
      }
    },
  };
}
