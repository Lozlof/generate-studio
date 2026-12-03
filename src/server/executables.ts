import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { join } from 'node:path';

export const isExecutable = (path: string) => access(path, constants.X_OK).then(() => true, () => false);

/** Finds a program in the PATH folders, like `which`. */
export async function findOnPath(name: string, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  for (const folder of (env.PATH ?? '').split(':').filter(Boolean)) {
    const candidate = join(folder, name);
    if (await isExecutable(candidate)) return candidate;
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

const killGrace = 5000;

/**
 * Starts a program without a shell, in its own process group, so stopping it also stops any
 * processes it started (such as ffmpeg under yt-dlp). Output is delivered line by line.
 */
export function startProcess(command: string[], options: {
  cwd: string; onStdout?: (line: string) => void; onStderr?: (line: string) => void;
}) {
  const child = spawn(command[0], command.slice(1), { cwd: options.cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = (stream: NodeJS.ReadableStream, handle?: (line: string) => void) => {
    let rest = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      const parts = (rest + chunk).split(/\r?\n/);
      rest = parts.pop() ?? '';
      for (const line of parts) handle?.(line);
    });
    stream.on('end', () => { if (rest) handle?.(rest); });
  };
  lines(child.stdout, options.onStdout);
  lines(child.stderr, options.onStderr);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const signalGroup = (signal: NodeJS.Signals) => {
    try { if (child.pid) process.kill(-child.pid, signal); } catch { /* Already exited. */ }
  };
  const exited = new Promise<number | null>(done => {
    child.on('error', () => done(null));
    child.on('close', code => {
      clearTimeout(timer);
      done(code);
    });
  });
  return {
    exited,
    stop() {
      signalGroup('SIGTERM');
      timer ??= setTimeout(() => signalGroup('SIGKILL'), killGrace).unref();
    },
  };
}
