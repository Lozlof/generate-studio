// A stand-in for yt-dlp in tests. The URL path selects the behavior. Usage: node fake-yt-dlp.ts --log <file> <yt-dlp arguments>
import { spawn } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
let log: string | undefined;
if (args[0] === '--log') log = args.splice(0, 2)[1];
if (args.includes('--version')) {
  console.log('2099.01.01');
  process.exit(0);
}
const record = (entry: object) => { if (log) appendFileSync(log, JSON.stringify({ pid: process.pid, ...entry }) + '\n'); };
record({ args });

const directory = args[args.indexOf('-P') + 1];
const url = new URL(args[args.indexOf('--') + 1]);
const target = join(directory, 'download.mp4');
const fixture = new URL('./fixtures/vertical.mp4', import.meta.url);
const progress = (done: number, total: number) => console.log('studio-progress ' + done + ' ' + total);
const finish = (title: string, filepath = target) => console.log('studio-result ' + JSON.stringify({ filepath, title }));

switch (url.pathname) {
  case '/ok':
    progress(0, 100);
    progress(50, 100);
    copyFileSync(fixture, target);
    progress(100, 100);
    finish('Test "clip" / one');
    break;
  case '/error':
    console.error('WARNING: something minor');
    console.error('ERROR: [generic] Unsupported URL: ' + url.href);
    process.exit(1);
    break;
  case '/skip':
    break;
  case '/not-mp4':
    writeFileSync(target, 'not a video');
    finish('Broken');
    break;
  case '/webm':
    writeFileSync(join(directory, 'download.webm'), 'webm bytes');
    finish('WebM', join(directory, 'download.webm'));
    break;
  case '/hang': {
    // The first run leaves a partial file and waits to be stopped; a later run resumes and finishes.
    const part = target + '.part';
    if (existsSync(part)) {
      rmSync(part);
      copyFileSync(fixture, target);
      finish('Resumed clip');
      break;
    }
    writeFileSync(part, 'partial');
    const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    record({ helper: helper.pid });
    progress(10, 100);
    setInterval(() => {}, 1000);
    break;
  }
  default:
    console.error('ERROR: unexpected test URL');
    process.exit(1);
}
