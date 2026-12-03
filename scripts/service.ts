// Installs the studio as a user systemd service and deploys new versions to it.
// Usage: node scripts/service.ts install | deploy
import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { studioOrigin } from '../src/shared/studio-address.ts';
import { renderServiceUnit, serviceName } from './service-unit.ts';
import { findYtDlp } from '../src/server/yt-dlp.ts';

const projectDirectory = resolve(import.meta.dirname, '..');
const unitDirectory = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd', 'user');
const healthTimeout = 30_000;

function run(command: string, args: string[], quiet = false) {
  if (!quiet) console.log('\n> ' + [command, ...args].join(' '));
  const result = spawnSync(command, args, { cwd: projectDirectory, stdio: quiet ? 'ignore' : 'inherit' });
  if (result.error) throw result.error;
  return result.status === 0;
}

function step(command: string, args: string[]) {
  if (!run(command, args)) {
    console.error('\nDeploy stopped: ' + [command, ...args].join(' ') + ' failed. The running service was not restarted.');
    process.exit(1);
  }
}

async function install() {
  const unitPath = join(unitDirectory, serviceName + '.service');
  await mkdir(dirname(unitPath), { recursive: true });
  await writeFile(unitPath, renderServiceUnit({ directory: projectDirectory, node: process.execPath }));
  console.log('Wrote ' + unitPath);
  if (!run('systemctl', ['--user', 'daemon-reload']) || !run('systemctl', ['--user', 'enable', serviceName])) {
    console.error('\nCould not register the service with systemd.');
    process.exit(1);
  }
  console.log('\nRun npm run deploy to build and start the studio.');
}

async function healthy() {
  const deadline = Date.now() + healthTimeout;
  while (Date.now() < deadline) {
    if (run('systemctl', ['--user', 'is-active', '--quiet', serviceName], true)) {
      try {
        const response = await fetch(studioOrigin + '/login', { signal: AbortSignal.timeout(2_000) });
        if (response.status === 200) return true;
      } catch {
        // Not listening yet.
      }
    }
    await new Promise(done => setTimeout(done, 500));
  }
  return false;
}

async function deploy() {
  if (!run('systemctl', ['--user', 'cat', serviceName], true)) {
    console.error('The studio service is not installed. Run npm run service:install first.');
    process.exit(1);
  }
  // Sites change often, so keep yt-dlp current. A failed update leaves the installed version in place.
  const ytDlp = await findYtDlp();
  if (!ytDlp) console.warn('\nyt-dlp is not installed, so Downloader is unavailable. Run npm run yt-dlp:install to add it.');
  else if (!run(ytDlp, ['-U'])) console.warn('\nCould not update yt-dlp. Continuing with the installed version.');
  step('npm', ['ci']);
  step('npm', ['run', 'typecheck']);
  step('npm', ['test']);
  step('npm', ['run', 'build']);
  step('npm', ['run', 'test:browser']);
  step('systemctl', ['--user', 'restart', serviceName]);
  if (!await healthy()) {
    console.error('\nThe studio did not come up within ' + healthTimeout / 1000 + ' seconds. Recent service log:\n');
    run('journalctl', ['--user', '-u', serviceName, '-n', '40', '--no-pager']);
    process.exit(1);
  }
  console.log('\nGenerate Studio is running at ' + studioOrigin);
}

const command = process.argv[2];
if (command === 'install') await install();
else if (command === 'deploy') await deploy();
else {
  console.error('Usage: node scripts/service.ts install | deploy');
  process.exit(1);
}
