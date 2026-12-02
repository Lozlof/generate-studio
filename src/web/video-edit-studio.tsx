import { useMemo, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent } from 'react';
import { imageTypes } from '../shared/recast.ts';
import type { VideoInfo } from '../shared/recast.ts';
import {
  activeEditStatuses, defaultPublicFigureThreshold, editDurationIssue, editLimits, editStatusLabels,
  estimateEdit, keyframeTimeIssue, publicFigureThresholdLabels,
} from '../shared/video-edit.ts';
import type { EditConfig, EditJobDetail, EditJobSummary, EditStatus, PublicFigureThreshold } from '../shared/video-edit.ts';
import { api, JobBadge, shortDate, StudioHeader, useJobHistory, usePreviewFiles, VideoCard, VideoPlaceholder } from './studio-ui.tsx';

const prefix = 'video-edit/';
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const money = (cents: number) => dollars.format(cents / 100);

type DraftKeyframe = { id: string; file: File; time: string };

function Status({ value }: { value: EditStatus }) {
  return <JobBadge status={value} label={editStatusLabels[value]} />;
}

function KeyframeField({ frame, index, disabled, canUsePlayhead, onTime, onPlayhead, onRemove }: {
  frame: DraftKeyframe;
  index: number;
  disabled: boolean;
  canUsePlayhead: boolean;
  onTime: (time: string) => void;
  onPlayhead: () => void;
  onRemove: () => void;
}) {
  const files = useMemo(() => [frame.file], [frame.file]);
  const [preview] = usePreviewFiles(files);
  return (
    <div className="edit-keyframe">
      <div className="reference">{preview && <img src={preview.url} alt="" />}</div>
      <div className="field">
        <span className="edit-keyframe-name" title={frame.file.name}>{frame.file.name}</span>
        <label className="field">
          <span className="hint">Timestamp (seconds)</span>
          <input type="number" min="0" step="any" inputMode="decimal" required value={frame.time} disabled={disabled}
            aria-label={'Keyframe ' + (index + 1) + ' timestamp (seconds)'} onChange={event => onTime(event.target.value)} />
        </label>
        <div className="edit-keyframe-actions">
          <button type="button" className="button button-small" disabled={disabled || !canUsePlayhead}
            aria-label={'Use playhead for keyframe ' + (index + 1)} onClick={onPlayhead}>Use playhead</button>
          <button type="button" className="button button-small" disabled={disabled}
            aria-label={'Remove ' + frame.file.name} onClick={onRemove}>Remove</button>
        </div>
      </div>
    </div>
  );
}

function EditDetails({ job, configured, sending, issue, resume }: {
  job: EditJobDetail;
  configured: boolean;
  sending: boolean;
  issue: string;
  resume: () => void;
}) {
  return (
    <div className="inspector-body">
      <div className="inspector-title"><h2>Edit</h2><Status value={job.status} /></div>
      <div className="field"><h3>Prompt</h3><p className="saved-prompt">{job.prompt}</p></div>
      {job.keyframes.length > 0 && <div className="field"><h3>Keyframes</h3><div className="references">
        {job.keyframes.map(frame => (
          <div key={frame.url} className="reference">
            <img src={frame.url} alt={frame.name} title={frame.name} />
            <span className="reference-index">{frame.seconds}s</span>
          </div>
        ))}
      </div></div>}
      <dl className="run-details">
        <div><dt>Public figure moderation</dt><dd>{publicFigureThresholdLabels[job.publicFigureThreshold]}</dd></div>
        <div><dt>Estimated cost</dt><dd>{job.estimatedCredits === undefined ? '≈' + money(job.estimateCents) : money(job.estimatedCredits)}</dd></div>
        {job.chargedCredits !== undefined && <div><dt>Runway charge</dt><dd>{money(job.chargedCredits)}</dd></div>}
      </dl>
      {job.issue && <p className="banner" role="status">{job.issue}</p>}
      {(activeEditStatuses.includes(job.status) || job.status === 'paused') && !configured
        && <p className="banner">Set <code>RUNWAYML_API_SECRET</code> and restart the studio to continue.</p>}
      {job.taskId && <p className="request-id">Runway task <code>{job.taskId}</code></p>}
      {job.status === 'paused' && <button className="button primary" type="button" disabled={sending || !configured} onClick={resume}>Resume</button>}
      {issue && <p className="banner" role="alert">{issue}</p>}
    </div>
  );
}

export function VideoEditStudio() {
  const { config, networkIssue, jobs, selected, select, showDetail, selectedJob } = useJobHistory<EditConfig, EditJobSummary, EditJobDetail>(prefix);
  const [source, setSource] = useState<File[]>([]);
  const [sourceInfo, setSourceInfo] = useState<VideoInfo>();
  const [sourceIssue, setSourceIssue] = useState('');
  const [frames, setFrames] = useState<DraftKeyframe[]>([]);
  const [frameIssue, setFrameIssue] = useState('');
  const [prompt, setPrompt] = useState('');
  const [publicFigureThreshold, setPublicFigureThreshold] = useState<PublicFigureThreshold>(defaultPublicFigureThreshold);
  const [issue, setIssue] = useState('');
  const [sending, setSending] = useState(false);
  const sourceInput = useRef<HTMLInputElement>(null);
  const frameInput = useRef<HTMLInputElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const attempting = useRef(false);
  const draftId = useRef<string | undefined>(undefined);
  const [preview] = usePreviewFiles(source);

  const watchingJob = selected !== undefined;
  const clip = source[0];
  const output = selectedJob?.output;
  const durationIssue = sourceInfo && editDurationIssue(sourceInfo.seconds);
  const times = frames.map(frame => frame.time === '' ? NaN : Number(frame.time));
  const timeIssue = sourceInfo && keyframeTimeIssue(times, sourceInfo.seconds);
  const estimate = sourceInfo && !durationIssue ? estimateEdit(sourceInfo.seconds, config?.pricing) : undefined;
  const canRun = config?.configured && clip && sourceInfo && !sourceIssue && !durationIssue && !timeIssue && prompt.trim();

  function editDraft() {
    draftId.current = undefined;
    setIssue('');
  }

  function chooseSource(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    editDraft();
    setSourceInfo(undefined);
    setFrames([]);
    setFrameIssue('');
    if (file.size < editLimits.minAssetBytes || file.size > editLimits.sourceBytes) {
      setSource([]);
      setSourceIssue('Choose an MP4 between 512 bytes and 200 MB.');
      return;
    }
    setSourceIssue('');
    setSource([file]);
  }

  function chooseFrames(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (!files.length) return;
    if (frames.length + files.length > editLimits.maxKeyframes) {
      setFrameIssue('Choose up to five keyframes.');
      return;
    }
    if (files.some(file => file.size < editLimits.minAssetBytes || file.size > editLimits.keyframeBytes)) {
      setFrameIssue('Each keyframe must be between 512 bytes and 10 MiB.');
      return;
    }
    editDraft();
    setFrameIssue('');
    setFrames([...frames, ...files.map(file => ({ id: crypto.randomUUID(), file, time: '' }))]);
  }

  function updateTime(id: string, time: string) {
    editDraft();
    setFrames(current => current.map(frame => frame.id === id ? { ...frame, time } : frame));
  }

  async function runEdit(event: FormEvent) {
    event.preventDefault();
    if (!canRun || attempting.current) return;
    attempting.current = true;
    setSending(true);
    setIssue('');
    const id = draftId.current ?? crypto.randomUUID();
    draftId.current = id;
    const path = prefix + 'jobs/' + id;
    const form = new FormData();
    form.append('source', clip);
    form.append('prompt', prompt);
    form.append('publicFigureThreshold', publicFigureThreshold);
    form.append('keyframeTimes', JSON.stringify(times));
    for (const frame of frames) form.append('keyframes', frame.file);
    try {
      let job: EditJobDetail;
      try {
        job = await api<EditJobDetail>(path, { method: 'PUT', body: form });
      } catch (error) {
        const existing = await api<EditJobDetail>(path).catch(() => undefined);
        if (!existing) throw error;
        job = existing;
      }
      showDetail(job);
      setSource([]);
      setSourceInfo(undefined);
      setSourceIssue('');
      setFrames([]);
      setFrameIssue('');
      setPrompt('');
      setPublicFigureThreshold(defaultPublicFigureThreshold);
      draftId.current = undefined;
    } catch (error) {
      setIssue(error instanceof Error ? error.message : 'Could not save this edit.');
    } finally {
      attempting.current = false;
      setSending(false);
    }
  }

  async function resume() {
    if (!selectedJob || attempting.current) return;
    attempting.current = true;
    setSending(true);
    setIssue('');
    try {
      showDetail(await api<EditJobDetail>(prefix + 'jobs/' + selectedJob.id + '/resume', { method: 'POST' }));
    } catch (error) {
      setIssue(error instanceof Error ? error.message : 'Could not resume this edit.');
    } finally {
      attempting.current = false;
      setSending(false);
    }
  }

  return (
    <>
      <StudioHeader active="/video-edit" action={
        <button type="button" className="button button-small" disabled={!watchingJob || sending} onClick={() => {
          select();
          setIssue('');
        }}>New edit</button>
      } />
      <main className="shell">
        <div className="workspace-heading">
          <div><h1>Video Edit</h1><p>Add, remove, or change details in an existing clip.</p></div>
          <span className="model-label">Runway <span aria-hidden="true">/</span> Aleph 2.0</span>
        </div>
        {networkIssue && <p className="banner" role="alert">{networkIssue}</p>}
        <div className="workspace video-edit-workspace">
          <div className="review">
            <div className="previews">
              <VideoCard title="Source video" info={watchingJob ? selectedJob?.sourceInfo : sourceInfo}
                action={!watchingJob && clip && <button type="button" className="button button-small" disabled={sending}
                  onClick={() => sourceInput.current?.click()}>Replace</button>}>
                {watchingJob && selectedJob
                  ? <video key={selectedJob.source.url} src={selectedJob.source.url} controls playsInline preload="metadata" aria-label="Source video preview" />
                  : !watchingJob && preview?.file === clip && preview
                    ? <video key={preview.url} ref={videoRef} src={preview.url} controls playsInline preload="metadata" aria-label="Source video preview"
                        onLoadedMetadata={({ currentTarget: video }) => {
                          if (Number.isFinite(video.duration) && video.videoWidth && video.videoHeight) {
                            setSourceInfo({ seconds: video.duration, width: video.videoWidth, height: video.videoHeight });
                            setSourceIssue('');
                          } else setSourceIssue('Could not read the clip duration or dimensions.');
                        }} onError={() => { setSourceInfo(undefined); setSourceIssue('Could not preview this clip. Export it as an H.264 MP4.'); }} />
                    : <VideoPlaceholder kind="source" action={!watchingJob && <button type="button" className="button" disabled={sending}
                        onClick={() => sourceInput.current?.click()}>Choose video</button>}>
                        {watchingJob ? 'Loading source…' : 'H.264 MP4 · 2–30 seconds · Up to 30 FPS'}
                      </VideoPlaceholder>}
                <input hidden type="file" aria-label="Source video file" ref={sourceInput} accept="video/mp4,.mp4" onChange={chooseSource} />
              </VideoCard>
              <VideoCard title="Edited video" info={output?.info}
                action={output && <a className="button button-small download" href={output.downloadUrl}>Download</a>}>
                {output ? <video key={output.url} src={output.url} controls playsInline preload="metadata" aria-label="Edited video preview" />
                  : <VideoPlaceholder kind="result">{selectedJob ? editStatusLabels[selectedJob.status] : 'Your edit will appear here'}</VideoPlaceholder>}
              </VideoCard>
            </div>
            {!watchingJob && (sourceIssue || durationIssue) && <p className="banner" role="alert">{sourceIssue || durationIssue}</p>}
            <section className="history" aria-label="Job history">
              <div className="history-heading"><h2>Job history</h2><span>{jobs.length} {jobs.length === 1 ? 'run' : 'runs'}</span></div>
              {jobs.length === 0 ? <p className="empty-history">Your edits will appear here.</p>
                : <ul>{jobs.map(job => (
                  <li key={job.id}>
                    <button type="button" className="history-row" disabled={sending} aria-pressed={selected === job.id} onClick={() => {
                      select(job.id);
                      setIssue('');
                    }}>
                      <span className="history-file"><strong>{job.sourceName}</strong><small>{shortDate.format(new Date(job.createdAt))}</small></span>
                      <span className="history-estimate">{job.chargedCredits === undefined ? '≈' + money(job.estimatedCredits ?? job.estimateCents) : money(job.chargedCredits)}</span>
                      <Status value={job.status} />
                    </button>
                  </li>
                ))}</ul>}
            </section>
          </div>
          <aside className="inspector" aria-label={watchingJob ? 'Job details' : 'Video Edit settings'}>
            {watchingJob ? selectedJob
              ? <EditDetails job={selectedJob} configured={Boolean(config?.configured)} sending={sending} issue={issue} resume={resume} />
              : <div className="inspector-body"><h2>Edit</h2><p className="hint">Loading job details…</p></div>
            : <form className="inspector-body" onSubmit={runEdit}>
              <label className="field">
                <span className="field-heading"><strong>Prompt</strong></span>
                <textarea value={prompt} required disabled={sending} maxLength={editLimits.promptCharacters}
                  placeholder="Describe what to change and what to keep in the clip." onChange={event => {
                    editDraft();
                    setPrompt(event.target.value);
                  }} />
              </label>
              <div className="field">
                <div className="field-heading"><h3>Keyframes</h3><span>{frames.length} / {editLimits.maxKeyframes}</span></div>
                <p className="hint">Optional. Upload edited stills from the clip. Match the source framing and set the time each still came from.</p>
                {frames.map((frame, index) => <KeyframeField key={frame.id} frame={frame} index={index} disabled={sending}
                  canUsePlayhead={Boolean(sourceInfo)} onTime={time => updateTime(frame.id, time)} onPlayhead={() => {
                    if (videoRef.current) updateTime(frame.id, String(videoRef.current.currentTime));
                  }} onRemove={() => {
                    editDraft();
                    setFrameIssue('');
                    setFrames(current => current.filter(item => item.id !== frame.id));
                  }} />)}
                <input hidden type="file" multiple aria-label="Keyframe image files" ref={frameInput} accept={imageTypes.join(',')} onChange={chooseFrames} />
                <button type="button" className="button" disabled={!sourceInfo || sending || frames.length === editLimits.maxKeyframes}
                  onClick={() => frameInput.current?.click()}>Add keyframes</button>
                {(frameIssue || timeIssue) && <p className="banner" role="alert">{frameIssue || timeIssue}</p>}
              </div>
              <div className="field">
                <label className="field-heading" htmlFor="edit-public-figure-threshold"><strong>Public figure moderation</strong></label>
                <select id="edit-public-figure-threshold" aria-describedby="edit-public-figure-help" value={publicFigureThreshold}
                  disabled={sending} onChange={event => {
                    editDraft();
                    setPublicFigureThreshold(event.target.value as PublicFigureThreshold);
                  }}>
                  {Object.entries(publicFigureThresholdLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
                <p className="hint" id="edit-public-figure-help">Low is less strict about recognizable public figures. Auto uses Runway’s standard threshold.</p>
              </div>
              <div className="submit-area">
                <div className="estimate"><span>Estimated cost</span><strong>{estimate === undefined ? '—' : '≈' + money(estimate)}</strong></div>
                {config && !config.configured && <p className="banner">Set <code>RUNWAYML_API_SECRET</code> and restart the studio to run edits.</p>}
                {issue && <p className="banner" role="alert">{issue}</p>}
                <button type="submit" className="button primary" disabled={!canRun || sending}>{sending ? 'Saving job…' : 'Run edit'}</button>
                <p className="hint terms">Run edit sends your clip and keyframes to Runway and uses your API balance.</p>
              </div>
            </form>}
          </aside>
        </div>
      </main>
    </>
  );
}
