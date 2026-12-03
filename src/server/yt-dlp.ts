import { homedir } from 'node:os';
import { join } from 'node:path';
import { findOnPath, isExecutable } from './executables.ts';

export { readOutput } from './executables.ts';

/** Where `npm run yt-dlp:install` puts the binary. The systemd service's PATH does not include this folder. */
export const installedYtDlp = join(homedir(), '.local', 'bin', 'yt-dlp');

/** Finds yt-dlp: YT_DLP_PATH, then the installed copy, then yt-dlp on the PATH. */
export async function findYtDlp(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  if (env.YT_DLP_PATH?.trim()) return env.YT_DLP_PATH.trim();
  if (await isExecutable(installedYtDlp)) return installedYtDlp;
  return findOnPath('yt-dlp', env);
}
