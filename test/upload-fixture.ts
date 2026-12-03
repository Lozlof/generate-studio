import { readFile } from 'node:fs/promises';
import type { createApp } from '../src/server/app.ts';
import { uploadChunkBytes } from '../src/shared/uploads.ts';
import type { UploadRef } from '../src/shared/uploads.ts';
import { fixture } from './provider-fixture.ts';

type App = Awaited<ReturnType<typeof createApp>>['app'];

/** Uploads bytes through the chunked upload API and returns the upload ID. */
export async function uploadBuffer(app: App, headers: Record<string, string>, data: Uint8Array, chunkBytes = uploadChunkBytes) {
  const created = await app.inject({ method: 'POST', url: '/api/uploads', headers, payload: { size: data.length } });
  if (created.statusCode !== 201) throw new Error('Test upload failed with HTTP ' + created.statusCode + ': ' + created.body);
  const { id } = created.json() as { id: string };
  for (let offset = 0; offset < data.length; offset += chunkBytes) {
    const chunk = await app.inject({
      method: 'PUT', url: '/api/uploads/' + id + '?offset=' + offset,
      headers: { ...headers, 'content-type': 'application/octet-stream' }, payload: Buffer.from(data.subarray(offset, offset + chunkBytes)),
    });
    if (chunk.statusCode !== 200) throw new Error('Test upload chunk failed with HTTP ' + chunk.statusCode + ': ' + chunk.body);
  }
  return id;
}

/** Uploads a test fixture by name, or raw bytes, and returns the reference a job submission uses. */
export async function uploadRef(app: App, headers: Record<string, string>, file: string | Uint8Array, name = typeof file === 'string' ? file : 'upload.bin'): Promise<UploadRef> {
  const data = typeof file === 'string' ? await readFile(fixture(file)) : file;
  return { upload: await uploadBuffer(app, headers, data), name };
}
