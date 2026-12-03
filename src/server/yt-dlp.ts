import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Where `npm run yt-dlp:install` puts the binary. The systemd service's PATH does not include this folder. */
export const installedYtDlp = join(homedir(), '.local', 'bin', 'yt-dlp');

/** Finds yt-dlp: YT_DLP_PATH, then the installed copy, then yt-dlp on the PATH. */
export async function findYtDlp(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  if (env.YT_DLP_PATH?.trim()) return env.YT_DLP_PATH.trim();
  if (await access(installedYtDlp, constants.X_OK).then(() => true, () => false)) return installedYtDlp;
  for (const folder of (env.PATH ?? '').split(':').filter(Boolean)) {
    const candidate = join(folder, 'yt-dlp');
    if (await access(candidate, constants.X_OK).then(() => true, () => false)) return candidate;
  }
}

/** Runs a command and returns its trimmed standard output, or undefined if it fails. */
export function readOutput(command: string[], timeout = 15_000): Promise<string | undefined> {
  return new Promise(resolve => {
    const child = spawn(command[0], command.slice(1), { stdio: ['ignore', 'pipe', 'ignore'], timeout });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.on('error', () => resolve(undefined));
    child.on('close', code => resolve(code === 0 ? output.trim() : undefined));
  });
}
