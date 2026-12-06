import { Fragment, useEffect, useId, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent, RefObject } from 'react';
import { contentKinds } from '../shared/content.ts';
import type { ContentItem } from '../shared/content.ts';
import { recastModels } from '../shared/recast.ts';
import type { VideoInfo } from '../shared/recast.ts';
import {
  activeTrimStatuses, clockTime, roundTime, trimAccept, trimFits, trimLimits, trimRangeIssue, trimStatusLabels,
} from '../shared/trim.ts';
import type { TrimConfig, TrimJobDetail, TrimJobSummary, TrimStatus } from '../shared/trim.ts';
import { editLimits } from '../shared/video-edit.ts';
import { sectionNames, VideoThumbnail } from './content-page.tsx';
import { JobHistory } from './job-history.tsx';
import { Trimmer } from './trimmer.tsx';
import { sendingLabel, uploadFiles } from './upload.ts';
import { api, JobBadge, StudioHeader, useJobHistory, VideoCard, VideoPlaceholder } from './studio-ui.tsx';

const prefix = 'trim/';
const unplayable = 'This browser cannot preview this video, so it cannot be trimmed here. Safari and phones can usually play it.';

type DraftSource =
  | { kind: 'file'; file: File; name: string; url: string }
  | { kind: 'content'; id: string; name: string; url: string };

function Status({ value }: { value: TrimStatus }) {
  return <JobBadge status={value} label={trimStatusLabels[value]} />;
}

function statusText(job: TrimJobSummary) {
  if (job.status === 'trimming' && job.progress !== undefined) return 'Trimming ' + Math.floor(job.progress * 100) + '%';
  return trimStatusLabels[job.status];
}

const seconds = (value: number) => Number(value.toFixed(2)) + 's';
const timeText = (value: number) => String(Number(value.toFixed(2)));

function FitBadges({ length }: { length: number }) {
  const fits = trimFits(length);
  const badge = (name: string, ok: boolean, range: string) => (
    <span className={'fit-badge' + (ok ? ' fit-yes' : '')}>
      <span aria-hidden="true">{ok ? '✓' : '✕'}</span> {name} {range}
      <span className="visually-hidden">{ok ? ' fits' : ' does not fit'}</span>
    </span>
  );
  return (
    <div className="fit-badges" role="group" aria-label="Fits">
      {(['genjutsu-light', 'genjutsu', 'minimax'] as const).map(model => {
        const { name, minSeconds, maxSeconds } = recastModels[model];
        const ok = { 'genjutsu-light': fits.light, genjutsu: fits.genjutsu, minimax: fits.minimax }[model];
        return <Fragment key={model}>{badge(name, ok, `${minSeconds}–${maxSeconds} s`)}</Fragment>;
      })}
      {badge('Video Edit', fits.edit, `${editLimits.minSeconds}–${editLimits.maxSeconds} s`)}
    </div>
  );
}

function TrimDetails({ job, configured, sending, issue, resume }: {
  job: TrimJobDetail;
  configured: boolean;
  sending: boolean;
  issue: string;
  resume: () => void;
}) {
  return (
    <div className="inspector-body">
      <div className="inspector-title"><h2>Trim</h2><Status value={job.status} /></div>
      <div className="field"><h3>Source</h3><p className="saved-prompt">{job.sourceName}</p></div>
      <dl className="run-details">
        <div><dt>Range</dt><dd>{clockTime(job.start)} – {clockTime(job.end)}</dd></div>
        <div><dt>Length</dt><dd>{seconds(job.end - job.start)}</dd></div>
        <div><dt>Status</dt><dd>{statusText(job)}</dd></div>
      </dl>
      {job.output && <FitBadges length={job.output.info.seconds} />}
      {job.output && <p className="hint">Saved in Content › Artifacts as {job.output.name}.</p>}
      {job.issue && <p className="banner" role="status">{job.issue}</p>}
      {job.status === 'paused' && <button className="button primary" type="button" disabled={sending || !configured} onClick={resume}>Resume</button>}
      {issue && <p className="banner" role="alert">{issue}</p>}
    </div>
  );
}

/** Lists the videos in Content so one can be trimmed without uploading it again. */
function ContentPicker({ dialog, onChoose }: { dialog: RefObject<HTMLDialogElement | null>; onChoose: (item: ContentItem) => void }) {
  const [items, setItems] = useState<ContentItem[]>();
  const [issue, setIssue] = useState('');
  const [open, setOpen] = useState(false);
  const title = useId();

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    // Load the list each time the dialog opens, so new downloads and artifacts appear.
    const observer = new MutationObserver(() => setOpen(element.open));
    observer.observe(element, { attributes: true, attributeFilter: ['open'] });
    return () => observer.disconnect();
  }, [dialog]);

  useEffect(() => {
    if (!open) return;
    let current = true;
    setIssue('');
    api<ContentItem[]>('content').then(result => {
      if (current) setItems(result.filter(item => item.status === 'ready' && item.contentType.startsWith('video/')));
    }, error => {
      if (current) setIssue(error instanceof Error ? error.message : 'Could not load Content.');
    });
    return () => { current = false; };
  }, [open]);

  return (
    <dialog className="content-preview content-picker" ref={dialog} aria-labelledby={title}>
      <div className="content-preview-header">
        <h2 id={title}>Choose from Content</h2>
        <button className="button" type="button" autoFocus onClick={() => dialog.current?.close()}>Close</button>
      </div>
      {issue && <p className="banner" role="alert">{issue}</p>}
      {open && !items && !issue && <p className="hint" role="status">Loading Content…</p>}
      {open && items?.length === 0 && <p className="hint">Content has no videos yet. Download or upload one first.</p>}
      {open && items && contentKinds.map(kind => {
        const section = items.filter(item => item.kind === kind);
        return section.length > 0 && (
          <section className="content-section" key={kind} aria-label={sectionNames[kind]}>
            <h3>{sectionNames[kind]}</h3>
            <ul className="content-grid" role="list">{section.map(item => (
              <li key={item.id} className="content-tile">
                <button type="button" className="content-thumbnail picker-choice" aria-label={'Choose ' + item.name}
                  onClick={() => { dialog.current?.close(); onChoose(item); }}>
                  <VideoThumbnail url={item.url} />
                </button>
                <div className="content-file-name" title={item.name}>{item.name}</div>
              </li>
            ))}</ul>
          </section>
        );
      })}
    </dialog>
  );
}

export function TrimStudio() {
  const { config, networkIssue, jobs, selected, select, showDetail, selectedJob, deleteJobs } = useJobHistory<TrimConfig, TrimJobSummary, TrimJobDetail>(prefix);
  const [source, setSource] = useState<DraftSource>();
  const [sourceInfo, setSourceInfo] = useState<VideoInfo>();
  const [sourceIssue, setSourceIssue] = useState('');
  const [range, setRange] = useState({ start: 0, end: 0 });
  const [fields, setFields] = useState({ start: '', end: '' });
  const [issue, setIssue] = useState('');
  const [sending, setSending] = useState(false);
  const [progress, setProgress] = useState<number>();
  const fileInput = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLDialogElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const attempting = useRef(false);
  const draftId = useRef<string | undefined>(undefined);

  // A chosen file is previewed through an object URL, released when the source changes.
  useEffect(() => {
    if (source?.kind !== 'file') return;
    const { url } = source;
    return () => URL.revokeObjectURL(url);
  }, [source]);

  const watchingJob = selected !== undefined;
  const output = selectedJob?.output;
  const duration = sourceInfo?.seconds ?? 0;
  const rangeIssue = sourceInfo ? trimRangeIssue(range.start, range.end, duration) : undefined;
  const length = range.end - range.start;
  const canSave = config?.configured && source && sourceInfo && !sourceIssue && !rangeIssue;

  function editDraft() {
    draftId.current = undefined;
    setIssue('');
  }

  function changeSource(next: DraftSource | undefined) {
    editDraft();
    setSource(next);
    setSourceInfo(undefined);
    setSourceIssue('');
    setRange({ start: 0, end: 0 });
    setFields({ start: '', end: '' });
  }

  function chooseFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (file.size > trimLimits.sourceBytes) {
      changeSource(undefined);
      setSourceIssue('Videos can be at most 2 GB.');
      return;
    }
    changeSource({ kind: 'file', file, name: file.name, url: URL.createObjectURL(file) });
  }

  function setTimes(start: number, end: number) {
    editDraft();
    setRange({ start, end });
    setFields({ start: timeText(start), end: timeText(end) });
  }

  function typeTime(which: 'start' | 'end', text: string) {
    editDraft();
    setFields(current => ({ ...current, [which]: text }));
    const value = text.trim() === '' ? NaN : Number(text);
    setRange(current => ({ ...current, [which]: value }));
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!canSave || attempting.current) return;
    attempting.current = true;
    setSending(true);
    setIssue('');
    const id = draftId.current ?? crypto.randomUUID();
    draftId.current = id;
    const path = prefix + 'jobs/' + id;
    try {
      let reference: object;
      if (source.kind === 'file') {
        setProgress(0);
        [reference] = await uploadFiles([source.file], setProgress);
      } else {
        reference = { content: source.id };
      }
      let job: TrimJobDetail;
      try {
        job = await api<TrimJobDetail>(path, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ source: reference, start: roundTime(range.start), end: roundTime(range.end) }),
        });
      } catch (error) {
        const existing = await api<TrimJobDetail>(path).catch(() => undefined);
        if (!existing) throw error;
        job = existing;
      }
      showDetail(job);
      changeSource(undefined);
      draftId.current = undefined;
    } catch (error) {
      setIssue(error instanceof Error ? error.message : 'Could not save this trim.');
    } finally {
      attempting.current = false;
      setSending(false);
      setProgress(undefined);
    }
  }

  async function resume() {
    if (!selectedJob || attempting.current) return;
    attempting.current = true;
    setSending(true);
    setIssue('');
    try {
      showDetail(await api<TrimJobDetail>(prefix + 'jobs/' + selectedJob.id + '/resume', { method: 'POST' }));
    } catch (error) {
      setIssue(error instanceof Error ? error.message : 'Could not resume this trim.');
    } finally {
      attempting.current = false;
      setSending(false);
    }
  }

  const sourceActions = (
    <div className="history-actions">
      <button type="button" className="button button-small" disabled={sending} onClick={() => fileInput.current?.click()}>Upload video</button>
      <button type="button" className="button button-small" disabled={sending} onClick={() => picker.current?.showModal()}>Choose from Content</button>
    </div>
  );

  return (
    <>
      <StudioHeader active="/trim" action={
        <button type="button" className="button button-small" disabled={!watchingJob || sending} onClick={() => {
          select();
          setIssue('');
        }}>New trim</button>
      } />
      <main className="shell">
        <div className="workspace-heading">
          <div><h1>Trim</h1><p>Cut a clip to the part you need.</p></div>
          <span className="model-label">ffmpeg <span aria-hidden="true">/</span> H.264</span>
        </div>
        {networkIssue && <p className="banner" role="alert">{networkIssue}</p>}
        <div className={'workspace trim-workspace' + (watchingJob ? '' : ' trim-drafting')}>
          <div className="review">
            <div className="previews">
              {watchingJob ? <>
                <VideoCard title="Source video" info={selectedJob?.sourceInfo}>
                  {selectedJob
                    ? <video key={selectedJob.source.url} src={selectedJob.source.url} controls playsInline preload="metadata" aria-label="Source video preview" />
                    : <VideoPlaceholder kind="source">Loading source…</VideoPlaceholder>}
                </VideoCard>
                <VideoCard title="Trimmed video" info={output?.info}
                  action={output && <a className="button button-small download" href={output.downloadUrl}>Download</a>}>
                  {output ? <video key={output.url} src={output.url} controls playsInline preload="metadata" aria-label="Trimmed video preview" />
                    : <VideoPlaceholder kind="result">{selectedJob ? statusText(selectedJob) : 'Loading…'}</VideoPlaceholder>}
                </VideoCard>
              </> : <VideoCard title="Source video" info={sourceInfo} action={source && !sending && <div className="history-actions">
                  <button type="button" className="button button-small" onClick={() => fileInput.current?.click()}>Replace</button>
                  <button type="button" className="button button-small" onClick={() => picker.current?.showModal()}>Choose from Content</button>
                </div>}>
                {source
                  ? <video key={source.url} ref={videoRef} src={source.url} playsInline preload="auto" aria-label="Source video preview"
                      onLoadedMetadata={({ currentTarget: video }) => {
                        if (!Number.isFinite(video.duration) || !video.videoWidth || !video.videoHeight) {
                          setSourceIssue(unplayable);
                          return;
                        }
                        setSourceInfo({ seconds: video.duration, width: video.videoWidth, height: video.videoHeight });
                        setTimes(0, roundTime(video.duration));
                      }}
                      onError={() => { setSourceInfo(undefined); setSourceIssue(unplayable); }} />
                  : <VideoPlaceholder kind="source" action={sourceActions}>MP4, MOV, or WebM · up to 2 GB</VideoPlaceholder>}
              </VideoCard>}
            </div>
            {!watchingJob && source && sourceInfo && !sourceIssue && <Trimmer src={source.url} video={videoRef} duration={duration}
              start={Number.isFinite(range.start) ? Math.min(Math.max(range.start, 0), duration) : 0}
              end={Number.isFinite(range.end) ? Math.min(Math.max(range.end, 0), duration) : duration}
              disabled={sending} onChange={setTimes} />}
            {!watchingJob && sourceIssue && <p className="banner" role="alert">{sourceIssue}</p>}
            <input hidden type="file" aria-label="Source video file" ref={fileInput} accept={trimAccept} onChange={chooseFile} />
            <JobHistory title="Job history" empty="Your trims will appear here." jobs={jobs} selected={selected}
              busy={sending} activeStatuses={activeTrimStatuses} statusLabels={trimStatusLabels} jobName={job => job.sourceName}
              jobEstimate={job => clockTime(job.start) + '–' + clockTime(job.end)}
              onDelete={deleteJobs} onSelect={id => { select(id); setIssue(''); }} />
          </div>
          <aside className="inspector" aria-label={watchingJob ? 'Job details' : 'Trim settings'}>
            {watchingJob ? selectedJob
              ? <TrimDetails job={selectedJob} configured={Boolean(config?.configured)} sending={sending} issue={issue} resume={resume} />
              : <div className="inspector-body"><h2>Trim</h2><p className="hint">Loading job details…</p></div>
            : <form className="inspector-body" onSubmit={save}>
              <div className="field">
                <h3>Source</h3>
                <p className="saved-prompt">{source ? source.name : 'Upload a video or choose one from Content.'}</p>
              </div>
              <div className="image-field-row">
                <label className="field">
                  <span className="field-heading"><strong>Start</strong><span>seconds</span></span>
                  <input type="number" min="0" step="0.1" inputMode="decimal" required value={fields.start}
                    disabled={!sourceInfo || sending} onChange={event => typeTime('start', event.target.value)} />
                </label>
                <label className="field">
                  <span className="field-heading"><strong>End</strong><span>seconds</span></span>
                  <input type="number" min="0" step="0.1" inputMode="decimal" required value={fields.end}
                    disabled={!sourceInfo || sending} onChange={event => typeTime('end', event.target.value)} />
                </label>
              </div>
              {rangeIssue && <p className="banner" role="alert">{rangeIssue}</p>}
              <div className="estimate"><span>Length</span><strong>{sourceInfo && Number.isFinite(length) ? seconds(Math.max(length, 0)) : '—'}</strong></div>
              {sourceInfo && Number.isFinite(length) && <FitBadges length={length} />}
              <div className="submit-area">
                {config && !config.configured && <p className="banner">Install ffmpeg and restart the studio to trim videos.</p>}
                {issue && <p className="banner" role="alert">{issue}</p>}
                <button type="submit" className="button primary" disabled={!canSave || sending}>{sending ? sendingLabel(progress) : 'Save trim'}</button>
                <p className="hint terms">Saved as an H.264 MP4 in Content › Artifacts.</p>
              </div>
            </form>}
          </aside>
        </div>
        <ContentPicker dialog={picker} onChoose={item => changeSource({ kind: 'content', id: item.id, name: item.name, url: item.url })} />
      </main>
    </>
  );
}
