import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { createApp } from '../src/server/app.ts';
import { imageDefaults } from '../src/shared/images.ts';
import { fixture, providerId } from './provider-fixture.ts';

export const histories = {
  recast: { url: '/api/jobs', folder: 'jobs', staging: 'staging', keyframe: 'reference-1', page: '/recast' },
  images: { url: '/api/images/jobs', folder: 'image-jobs', staging: 'image-staging', keyframe: 'reference-1', page: '/images' },
  'video-edit': { url: '/api/video-edit/jobs', folder: 'video-edit-jobs', staging: 'video-edit-staging', keyframe: 'keyframe-1', page: '/video-edit' },
} as const;

type Workspace = keyof typeof histories;
type Studio = Awaited<ReturnType<typeof createApp>>;

export async function seedHistory(studio: Studio, root: string, workspace: Workspace, name: string, status: 'ready' | 'paused' | 'pending' = 'ready') {
  const { url, folder, staging, keyframe } = histories[workspace];
  const id = randomUUID();
  const directory = join(root, folder, id);
  const staged = join(root, staging, id);
  const common = { id, createdAt: new Date().toISOString(), status, prompt: name };
  const source = { name: name + '.mp4', file: 'source.mp4', contentType: 'video/mp4' };
  const sourceInfo = { width: 480, height: 854, seconds: 5 };
  const reference = { name: 'Uploaded still.png', file: keyframe + '.png', contentType: 'image/png' };
  const outputFile = workspace === 'images' ? 'result.png' : 'result.mp4';

  await mkdir(directory, { recursive: true });
  await mkdir(staged, { recursive: true });
  await Promise.all([
    copyFile(fixture('flux-reference.png'), join(directory, reference.file)),
    copyFile(fixture(workspace === 'images' ? 'flux-second-reference.png' : 'vertical.mp4'), join(directory, outputFile)),
    writeFile(join(directory, 'result.part'), 'partial artifact'),
    writeFile(join(staged, 'upload.part'), 'partial upload'),
    ...(workspace === 'images' ? [] : [copyFile(fixture('vertical.mp4'), join(directory, source.file))]),
  ]);

  if (workspace === 'images') {
    studio.store.images.insert({ ...common, settings: imageDefaults, references: [reference],
      output: { name: outputFile, file: outputFile, contentType: 'image/png', info: { width: 512, height: 512 } } });
  } else if (workspace === 'video-edit') {
    studio.store.edits.insert({ ...common, source, sourceInfo, keyframes: [{ ...reference, seconds: 0 }], outputInfo: sourceInfo, estimateCents: 140 });
  } else {
    studio.store.insert({ ...common, source, sourceInfo, references: [reference], outputInfo: sourceInfo,
      resolution: '480p', estimate: 3695, ...(status === 'paused' ? { requestId: providerId } : {}) });
  }
  return { id, directory, staged, endpoint: url + '/' + id, upload: keyframe };
}
