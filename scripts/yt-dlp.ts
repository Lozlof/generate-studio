// Installs or replaces yt-dlp in ~/.local/bin from the latest official release, after checking its SHA-256.
// Usage: node scripts/yt-dlp.ts install
import { createHash } from 'node:crypto';
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { installedYtDlp, readOutput } from '../src/server/yt-dlp.ts';

const release = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/';
const asset = 'yt-dlp_linux';

/** Returns the expected SHA-256 for `name` from a SHA2-256SUMS file. */
export function checksumFor(sums: string, name: string) {
  for (const line of sums.split('\n')) {
    const match = /^([0-9a-f]{64})\s+\*?(\S+)$/i.exec(line.trim());
    if (match && match[2] === name) return match[1].toLowerCase();
  }
}

export function verifyChecksum(data: Uint8Array, sums: string, name: string) {
  const expected = checksumFor(sums, name);
  if (!expected) throw new Error('The release checksums do not list ' + name + '.');
  const actual = createHash('sha256').update(data).digest('hex');
  if (actual !== expected) throw new Error('The downloaded ' + name + ' does not match its published SHA-256. Nothing was installed.');
}

async function fetchRelease(name: string) {
  const response = await fetch(release + name, { redirect: 'follow', signal: AbortSignal.timeout(300_000) });
  if (!response.ok) throw new Error('Could not download ' + name + ' (HTTP ' + response.status + ').');
  return new Uint8Array(await response.arrayBuffer());
}

async function install() {
  console.log('Downloading ' + asset + ' and its checksums from the latest yt-dlp release…');
  const [binary, sums] = await Promise.all([fetchRelease(asset), fetchRelease('SHA2-256SUMS')]);
  verifyChecksum(binary, new TextDecoder().decode(sums), asset);
  await mkdir(dirname(installedYtDlp), { recursive: true });
  const temporary = installedYtDlp + '.download';
  try {
    await writeFile(temporary, binary, { mode: 0o755 });
    await chmod(temporary, 0o755);
    await rename(temporary, installedYtDlp);
  } finally {
    await rm(temporary, { force: true });
  }
  const version = await readOutput([installedYtDlp, '--version']);
  if (!version) throw new Error('Installed ' + installedYtDlp + ', but it did not run.');
  console.log('Installed yt-dlp ' + version + ' at ' + installedYtDlp + '. Restart the studio to use it.');
}

if (import.meta.main) {
  if (process.argv[2] === 'install') {
    await install().catch(error => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    });
  } else {
    console.error('Usage: node scripts/yt-dlp.ts install');
    process.exit(1);
  }
}
