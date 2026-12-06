import { createWriteStream } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { basename } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { imageSizeFromFile } from 'image-size/fromFile';
import { ALL_FORMATS, FilePathSource, Input, MP4 } from 'mediabunny';
import type { VideoInfo } from '../shared/recast.ts';
import { editDurationIssue, editLimits } from '../shared/video-edit.ts';

export class InputError extends Error {
  status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export function fileName(value: string, fallback: string) {
  return basename(value.replaceAll('\\', '/')).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 180) || fallback;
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
  const { seconds, width, height } = await inspectMp4(path, source ? 'recast-source' : 'recast-result');
  return { seconds, width, height };
}

/** Names a video's codec, such as avc or hevc, or returns undefined if it cannot be read. */
export async function videoCodec(path: string) {
  const input = new Input({ source: new FilePathSource(path), formats: ALL_FORMATS });
  try {
    return await (await input.getPrimaryVideoTrack())?.getCodec() ?? undefined;
  } catch {
    return undefined;
  } finally {
    input.dispose();
  }
}

/** Reads a Recast source and its average frame rate; length, size, and frame rate are checked per model by recastSourceIssue. */
export async function inspectRecastSource(path: string) {
  const { fps, ...info } = await inspectMp4(path, 'recast-source');
  return { info, fps: fps ?? 0 };
}

export function inspectEditVideo(path: string, source: boolean) {
  return inspectMp4(path, source ? 'edit-source' : 'edit-result');
}

async function inspectMp4(path: string, use: 'recast-source' | 'recast-result' | 'edit-source' | 'edit-result'): Promise<VideoInfo & { fps?: number }> {
  const source = use === 'recast-source' || use === 'edit-source';
  const input = new Input({ source: new FilePathSource(path), formats: [MP4] });
  try {
    const video = await input.getPrimaryVideoTrack();
    if (!video) throw new InputError('Choose an MP4 with a video track.');
    if (use !== 'recast-result' && await video.getCodec() !== 'avc') {
      throw new InputError(source ? 'Export the source as an H.264 MP4 and try again.' : 'Runway did not return an H.264 MP4.');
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
    if (use === 'recast-source') {
      const { averagePacketRate: fps } = await video.computePacketStats();
      return { seconds, width, height, fps: Number.isFinite(fps) ? fps : 0 };
    } else if (use === 'edit-source') {
      const issue = editDurationIssue(seconds);
      if (issue) throw new InputError(issue);
      const { averagePacketRate: fps } = await video.computePacketStats();
      if (!Number.isFinite(fps) || fps <= 0 || fps > editLimits.maxFps + 1e-6) {
        throw new InputError('Aleph 2.0 accepts clips at up to 30 FPS.');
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

const trimContainers = new Map([['video/mp4', 'mp4'], ['video/quicktime', 'mov'], ['video/webm', 'webm']]);

/** Reads a Trim source: an MP4, MOV, or WebM with a video track, in any codec ffmpeg can decode. */
export async function inspectTrimSource(path: string) {
  const input = new Input({ source: new FilePathSource(path), formats: ALL_FORMATS });
  try {
    const contentType = (await input.getMimeType()).split(';')[0].trim();
    const extension = trimContainers.get(contentType);
    const video = await input.getPrimaryVideoTrack();
    if (!extension || !video) throw new InputError('Choose an MP4, MOV, or WebM video.');
    const [seconds, width, height, hdr] = await Promise.all([
      input.computeDuration(), video.getDisplayWidth(), video.getDisplayHeight(), video.hasHighDynamicRange(),
    ]);
    if (!Number.isFinite(seconds) || seconds <= 0 || !width || !height) throw new InputError('The video has an invalid duration or size.');
    return { info: { seconds, width, height }, contentType, extension, hdr };
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError('Choose an MP4, MOV, or WebM video.');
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
  inspect = (path: string) => inspectVideo(path, false),
) {
  try {
    await rm(partial, { force: true });
    await writeBounded(body, partial, 200 * 1024 * 1024, 'Output video', signal);
    const info = await inspect(partial);
    signal.throwIfAborted();
    await rename(partial, destination);
    return info;
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
}
