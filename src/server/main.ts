import { resolve } from 'node:path';
import { stat } from 'node:fs/promises';
import { createApp } from './app.ts';
import { passwordIssue } from './auth.ts';
import { parsePublicOrigin } from './public-origin.ts';
import { findOnPath } from './executables.ts';
import { findYtDlp } from './yt-dlp.ts';
import { devServerOrigin, devServerPort, devWebOrigin, studioOrigin, studioPort } from '../shared/studio-address.ts';

const dev = process.argv.includes('--dev');
const webDirectory = dev ? undefined : resolve('dist');
if (webDirectory && !await stat(resolve(webDirectory, 'index.html')).then(info => info.isFile(), () => false)) {
  console.error('Build the studio with npm run build before starting it.');
  process.exit(1);
}

const password = process.env.STUDIO_PASSWORD;
const issue = passwordIssue(password);
if (issue) {
  console.error(issue);
  process.exit(1);
}
// Dev runs beside production with its own port and data, and is reached only through Vite.
const publicOrigin: ReturnType<typeof parsePublicOrigin> = dev ? {} : parsePublicOrigin(process.env.PUBLIC_ORIGIN);
if (publicOrigin.issue) {
  console.error(publicOrigin.issue);
  process.exit(1);
}

process.umask(0o077);
const origin = dev ? devServerOrigin : studioOrigin;
const port = dev ? devServerPort : studioPort;
const studio = await createApp({
  dataDirectory: resolve(dev ? 'data-dev' : 'data'),
  webDirectory,
  origin,
  password: password!,
  publicOrigin: publicOrigin.origin,
  devOrigin: dev ? devWebOrigin : undefined,
  credential: process.env.HF_KEY,
  hotapiCredential: process.env.HOTAPI_API_KEY,
  bflCredential: process.env.BFL_API_KEY,
  runwayCredential: process.env.RUNWAYML_API_SECRET,
  ytDlp: await findYtDlp().then(path => path ? [path] : undefined),
  ffmpeg: await findOnPath('ffmpeg'),
});

try {
  await studio.app.listen({ host: '127.0.0.1', port });
  await studio.recover();
} catch (error) {
  const code = (error as { code?: string }).code;
  console.error(code === 'EADDRINUSE' ? 'Port ' + port + ' is in use. Stop the other server and try again.' : 'Could not start Generate Studio. Check the local data directory.');
  await studio.app.close();
  process.exit(1);
}
console.log('Generate Studio is running at ' + (dev ? devWebOrigin : origin));

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await studio.app.close();
    process.exit(0);
  });
}
