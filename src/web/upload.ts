import { uploadChunkBytes } from '../shared/uploads.ts';
import type { UploadRef, UploadStatus } from '../shared/uploads.ts';
import { api, ApiError } from './studio-ui.tsx';

// Remember each file's upload so choosing Generate again after a failure resumes it.
const started = new WeakMap<File, string>();
const retryDelays = [1000, 2000, 4000, 8000, 15_000];
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const json = { 'Content-Type': 'application/json' };

/** Failures worth retrying: lost connections, proxy and server errors, and a position mismatch. */
function retryable(error: unknown) {
  return !(error instanceof ApiError) || error.status === 409 || error.status === 400 || error.status >= 500;
}

async function uploadFile(file: File, onSent: (bytes: number) => void): Promise<string> {
  let id = started.get(file);
  let received = 0;
  if (id) {
    try {
      received = (await api<UploadStatus>('uploads/' + id)).received;
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 404) throw error;
      id = undefined;
    }
  }
  if (!id) {
    id = (await api<{ id: string }>('uploads', { method: 'POST', headers: json, body: JSON.stringify({ size: file.size }) })).id;
    started.set(file, id);
    received = 0;
  }

  let failures = 0;
  while (received < file.size) {
    onSent(received);
    try {
      ({ received } = await api<{ received: number }>('uploads/' + id + '?offset=' + received, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: file.slice(received, received + uploadChunkBytes),
      }));
      failures = 0;
    } catch (error) {
      if (!retryable(error)) throw error;
      if (failures >= retryDelays.length) throw new Error('The upload was interrupted. Check your connection and try again to resume.');
      await wait(retryDelays[failures++]);
      // Continue from whatever the studio received, which may include part of the failed chunk.
      received = await api<UploadStatus>('uploads/' + id).then(status => status.received, () => received);
    }
  }
  onSent(file.size);
  return id;
}

/** Uploads files in order in chunks and reports overall progress from 0 to 1. */
export async function uploadFiles(files: File[], onProgress: (fraction: number) => void): Promise<UploadRef[]> {
  const total = files.reduce((sum, file) => sum + file.size, 0) || 1;
  const refs: UploadRef[] = [];
  let done = 0;
  for (const file of files) {
    refs.push({ upload: await uploadFile(file, sent => onProgress((done + sent) / total)), name: file.name });
    done += file.size;
  }
  return refs;
}

export function sendingLabel(progress: number | undefined) {
  return progress !== undefined && progress < 1 ? 'Uploading ' + Math.floor(progress * 100) + '%…' : 'Saving job…';
}
