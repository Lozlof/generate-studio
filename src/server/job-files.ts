import { mkdir, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { jobIdPattern } from './jobs.ts';
import { InputError } from './media.ts';

export async function openJobFiles<Job>(
  root: string, jobsFolder: string, stagingFolder: string,
  store: { get: (id: string) => Job | undefined; insert: (job: Job) => void },
) {
  const jobsDirectory = join(root, jobsFolder);
  const stagingDirectory = join(root, stagingFolder);
  const intake = new Set<string>();
  await mkdir(jobsDirectory, { recursive: true, mode: 0o700 });
  await mkdir(stagingDirectory, { recursive: true, mode: 0o700 });

  return {
    directory: (id: string) => join(jobsDirectory, id),
    async create(id: string, build: (directory: string) => Promise<Job>) {
      if (intake.has(id)) throw new InputError('This upload is already being received. Check history in a moment.', 409);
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
        store.insert(job);
        return job;
      } catch (error) {
        await rm(moved ? directory : temporary, { recursive: true, force: true }).catch(() => {});
        throw error;
      } finally {
        intake.delete(id);
      }
    },
    async recover() {
      for (const directory of [stagingDirectory, jobsDirectory]) {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
          if (!entry.isDirectory() || !jobIdPattern.test(entry.name) || intake.has(entry.name)) continue;
          if (directory === stagingDirectory || !store.get(entry.name)) {
            await rm(join(directory, entry.name), { recursive: true, force: true });
          }
        }
      }
    },
  };
}
