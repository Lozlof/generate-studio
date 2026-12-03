import { resolve } from 'node:path';
import { stat } from 'node:fs/promises';
import { createApp } from './app.ts';
import { passwordIssue } from './auth.ts';
import { parsePublicOrigin } from './public-origin.ts';
import { studioOrigin, studioPort } from '../shared/studio-address.ts';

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
const publicOrigin = parsePublicOrigin(process.env.PUBLIC_ORIGIN);
if (publicOrigin.issue) {
  console.error(publicOrigin.issue);
  process.exit(1);
}

process.umask(0o077);
const origin = studioOrigin;
const studio = await createApp({
  dataDirectory: resolve('data'),
  webDirectory,
  origin,
  password: password!,
  publicOrigin: publicOrigin.origin,
  devOrigin: dev ? 'http://127.0.0.1:5173' : undefined,
  credential: process.env.HF_KEY,
  bflCredential: process.env.BFL_API_KEY,
  runwayCredential: process.env.RUNWAYML_API_SECRET,
});

try {
  await studio.app.listen({ host: '127.0.0.1', port: studioPort });
  await studio.recover();
} catch (error) {
  const code = (error as { code?: string }).code;
  console.error(code === 'EADDRINUSE' ? 'Port ' + studioPort + ' is in use. Stop the other server and try again.' : 'Could not start Generate Studio. Check the local data directory.');
  await studio.app.close();
  process.exit(1);
}
console.log('Generate Studio is running at ' + (dev ? 'http://127.0.0.1:5173' : origin));

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await studio.app.close();
  });
}
