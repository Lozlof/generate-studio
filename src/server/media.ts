import { createWriteStream } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { imageSizeFromFile } from 'image-size/fromFile';
import { FilePathSource, Input, MP4 } from 'mediabunny';
import { limits } from '../shared/recast.ts';
import type { VideoInfo } from '../shared/recast.ts';

export class InputError extends Error {
  status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export async function writeBounded(
  source: NodeJS.ReadableStream | ReadableStream<Uint8Array>,
  path: string,
  maxBytes: number,
  label: string,
  signal?: AbortSignal,
) {
  let bytes = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > maxBytes) callback(new InputError(label + ' exceeds the file size limit.', 413));
      else callback(null, chunk);
    },
  });
  await pipeline(source, meter, createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal });
  if (!bytes) throw new InputError(label + ' is empty.');
  return bytes;
}

export async function inspectVideo(path: string, source: boolean): Promise<VideoInfo> {
  const input = new Input({ source: new FilePathSource(path), formats: [MP4] });
  try {
    const video = await input.getPrimaryVideoTrack();
    if (!video) throw new InputError('Choose an MP4 with a video track.');
    if (source && await video.getCodec() !== 'avc') {
      throw new InputError('Export the source as an H.264 MP4 and try again.');
    }
    if (source) {
      for (const audio of await input.getAudioTracks()) {
        if (await audio.getCodec() !== 'aac') {
          throw new InputError('Export the source with AAC audio or no audio.');
        }
      }
    }
    // Negative audio preroll timestamps are outside the playable clip.
    const [seconds, width, height] = await Promise.all([
      input.computeDuration(),
      video.getDisplayWidth(),
      video.getDisplayHeight(),
    ]);
    if (!Number.isFinite(seconds) || seconds <= 0 || !Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
      throw new InputError('The MP4 has invalid duration or dimensions.');
    }
    if (source) {
      if (seconds < limits.minSeconds || seconds > limits.maxSeconds) {
        throw new InputError('Choose a clip from 4 to 15 seconds. Trim longer clips before uploading.');
      }
      const { averagePacketRate: fps } = await video.computePacketStats();
      if (!Number.isFinite(fps) || fps < limits.minSourceFps) {
        throw new InputError('Genjutsu Light requires at least ' + limits.minSourceFps + ' FPS. Export the source at 24 or 30 FPS.');
      }
    }
    return { seconds, width, height };
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError('Could not read this MP4. Export it again and retry.');
  } finally {
    input.dispose();
  }
}

export async function inspectReference(path: string) {
  try {
    const { type, width, height } = await imageSizeFromFile(path);
    if (!width || !height) throw new Error('Invalid image dimensions');
    if (type === 'jpg') return { extension: 'jpg', contentType: 'image/jpeg', width, height };
    if (type === 'png') return { extension: 'png', contentType: 'image/png', width, height };
    if (type === 'webp') return { extension: 'webp', contentType: 'image/webp', width, height };
  } catch {
    throw new InputError('Could not read a reference image. Choose a JPEG, PNG, or WebP image.');
  }
  throw new InputError('Choose JPEG, PNG, or WebP reference images.');
}

export async function saveOutput(
  body: ReadableStream<Uint8Array>, partial: string, destination: string, signal: AbortSignal,
) {
  try {
    await rm(partial, { force: true });
    await writeBounded(body, partial, 200 * 1024 * 1024, 'Output video', signal);
    const info = await inspectVideo(partial, false);
    signal.throwIfAborted();
    await rename(partial, destination);
    return info;
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
}
