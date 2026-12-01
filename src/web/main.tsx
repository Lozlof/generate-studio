import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import {
  activeStatuses, aspectLabel, estimateCost, examplePrompt, imageTypes, limits, listRates, resolutions, statusLabels,
} from '../shared/recast.ts';
import type { AppConfig, JobDetail, JobStatus, JobSummary, Resolution, VideoInfo } from '../shared/recast.ts';
import './studio.css';

const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const money = (estimate: number) => dollars.format(estimate / 10_000);

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch('/api/' + path, init);
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(body?.error ?? 'Could not reach the local studio.');
  }
  return response.json() as Promise<T>;
}

function usePreviewFiles(files: File[]) {
  const [previews, setPreviews] = useState<{ file: File; url: string }[]>([]);
  useEffect(() => {
    const next = files.map(file => ({ file, url: URL.createObjectURL(file) }));
    setPreviews(next);
    return () => next.forEach(item => URL.revokeObjectURL(item.url));
  }, [files]);
  return previews;
}

function ClipInfo({ info }: { info: VideoInfo }) {
  return <span className="clip-info">{aspectLabel(info)} <span aria-hidden="true">·</span> {info.width} × {info.height} <span aria-hidden="true">·</span> {Number(info.seconds.toFixed(2))}s</span>;
}

function Status({ value }: { value: JobStatus }) {
  return <span className={'status status-' + value}><span aria-hidden="true" />{statusLabels[value]}</span>;
}

function VideoCard({ title, info, action, children }: {
  title: string;
  info?: VideoInfo;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="video-card" aria-label={title}>
      <div className="video-card-head">
        <div><h2>{title}</h2>{info && <ClipInfo info={info} />}</div>
        {action}
      </div>
      <div className="video-stage">{children}</div>
    </section>
  );
}

function Placeholder({ kind, children, action }: { kind: 'source' | 'result'; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="placeholder">
      <span className={'film-icon film-' + kind} aria-hidden="true">{kind === 'source' ? '＋' : '▷'}</span>
      <div>{children}</div>
      {action}
    </div>
  );
}

function Studio() {
  const [config, setConfig] = useState<AppConfig>();
  const [networkIssue, setNetworkIssue] = useState('');
  const [jobs, setJobs] = useState<JobSummary[]>([]);
  const [selected, setSelected] = useState<string>();
  const [job, setJob] = useState<JobDetail>();
  const [source, setSource] = useState<File[]>([]);
  const [sourceInfo, setSourceInfo] = useState<VideoInfo>();
  const [sourceIssue, setSourceIssue] = useState('');
  const [references, setReferences] = useState<File[]>([]);
  const [referenceIssue, setReferenceIssue] = useState('');
  const [prompt, setPrompt] = useState(examplePrompt);
  const [resolution, setResolution] = useState<Resolution>('480p');
  const [actionIssue, setActionIssue] = useState('');
  const [sending, setSending] = useState(false);
  const attempting = useRef(false);
  const draftId = useRef<string | undefined>(undefined);
  const sourceInput = useRef<HTMLInputElement>(null);
  const referenceInput = useRef<HTMLInputElement>(null);
  const sourcePreview = usePreviewFiles(source)[0];
  const referencePreviews = usePreviewFiles(references);

  useEffect(() => {
    let current = true;
    let running = false;
    async function refresh() {
      if (running) return;
      running = true;
      try {
        const [settings, history, detail] = await Promise.all([
          api<AppConfig>('config'), api<JobSummary[]>('jobs'),
          selected ? api<JobDetail>('jobs/' + selected) : Promise.resolve(undefined),
        ]);
        if (!current) return;
        setConfig(settings);
        setJobs(history);
        if (detail) setJob(detail);
        setNetworkIssue('');
      } catch (error) {
        if (current) setNetworkIssue(error instanceof Error ? error.message : 'Could not reach the local studio.');
      } finally {
        running = false;
      }
    }
    void refresh();
    const interval = window.setInterval(() => { if (!document.hidden) void refresh(); }, 2000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      current = false;
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [selected]);

  const selectedJob = job?.id === selected ? job : undefined;
  const watchingJob = selected !== undefined;
  const clip = source[0];
  const durationIssue = sourceInfo && (sourceInfo.seconds < limits.minSeconds || sourceInfo.seconds > limits.maxSeconds)
    ? 'Choose a 4–15 second clip. Trim longer clips before uploading.' : '';
  const estimated = sourceInfo && !durationIssue
    ? estimateCost(sourceInfo.seconds, (config?.rates ?? listRates)[resolution]) : undefined;
  const willGenerate = config?.configured && clip && sourceInfo && !sourceIssue && !durationIssue && references.length > 0;

  function editDraft() {
    draftId.current = undefined;
    setActionIssue('');
  }

  function chooseSource(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    editDraft();
    setSourceInfo(undefined);
    if (file.size > limits.sourceBytes || !file.size) {
      setSource([]);
      setSourceIssue('Choose an MP4 between 1 byte and 100 MiB.');
      return;
    }
    setSourceIssue('');
    setSource([file]);
  }

  function chooseReferences(event: ChangeEvent<HTMLInputElement>) {
    const selection = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (!selection.length) return;
    if (references.length + selection.length > limits.maxReferences) {
      setReferenceIssue('A run can have up to eight reference images.');
      return;
    }
    if (selection.some(file => !file.size || file.size > limits.referenceBytes)) {
      setReferenceIssue('Each reference image must be between 1 byte and 10 MiB.');
      return;
    }
    editDraft();
    setReferenceIssue('');
    setReferences([...references, ...selection]);
  }

  function showDetail(detail: JobDetail) {
    setSelected(detail.id);
    setJob(detail);
    setJobs(current => [detail, ...current.filter(item => item.id !== detail.id)]);
  }

  async function generate(event: FormEvent) {
    event.preventDefault();
    if (!willGenerate || attempting.current) return;
    attempting.current = true;
    setSending(true);
    setActionIssue('');
    const id = draftId.current ?? crypto.randomUUID();
    draftId.current = id;
    const form = new FormData();
    form.append('prompt', prompt);
    form.append('resolution', resolution);
    form.append('source', clip);
    for (const reference of references) form.append('references', reference);
    try {
      let detail: JobDetail;
      try {
        detail = await api<JobDetail>('jobs/' + id, { method: 'PUT', body: form });
      } catch (error) {
        const existing = await api<JobDetail>('jobs/' + id).catch(() => undefined);
        if (!existing) throw error;
        detail = existing;
      }
      showDetail(detail);
      setSource([]);
      setSourceInfo(undefined);
      setSourceIssue('');
      setReferences([]);
      setReferenceIssue('');
      draftId.current = undefined;
    } catch (error) {
      setActionIssue(error instanceof Error ? error.message : 'Could not send this job to the local studio.');
    } finally {
      attempting.current = false;
      setSending(false);
    }
  }

  async function resume() {
    if (!selectedJob || attempting.current) return;
    attempting.current = true;
    setSending(true);
    setActionIssue('');
    try {
      showDetail(await api<JobDetail>('jobs/' + selectedJob.id + '/resume', { method: 'POST' }));
    } catch (error) {
      setActionIssue(error instanceof Error ? error.message : 'Could not resume the job.');
    } finally {
      attempting.current = false;
      setSending(false);
    }
  }

  const ratioChanged = selectedJob?.output
    && Math.abs((selectedJob.output.info.width / selectedJob.output.info.height)
      / (selectedJob.sourceInfo.width / selectedJob.sourceInfo.height) - 1) > 0.01;

  return (
    <>
      <header className="top-bar">
        <div className="top-inner">
          <div className="wordmark"><span className="brand-mark" aria-hidden="true"><i /><i /><i /></span>Generate Studio</div>
          <button type="button" className="button button-small" disabled={sending || !watchingJob} onClick={() => {
            setSelected(undefined);
            setJob(undefined);
            setActionIssue('');
          }}>New recast</button>
        </div>
      </header>

      <main className="shell">
        <div className="workspace-heading">
          <div><h1>Recast</h1><p>Replace a character or object in an existing clip.</p></div>
          <span className="model-label">Genjutsu Light <span aria-hidden="true">/</span> Object Swap</span>
        </div>
        {networkIssue && <p className="banner" role="alert">{networkIssue}</p>}
        <div className="workspace">
          <div className="review">
            <div className="previews">
              <VideoCard title="Source video" info={watchingJob ? selectedJob?.sourceInfo : sourceInfo}
                action={!watchingJob && clip ? <button className="button button-small" type="button" disabled={sending} onClick={() => sourceInput.current?.click()}>Replace</button> : undefined}>
                {watchingJob && selectedJob
                  ? <video key={selectedJob.source.url} src={selectedJob.source.url} controls playsInline preload="metadata" aria-label="Source video preview" />
                  : !watchingJob && sourcePreview?.file === clip && sourcePreview
                    ? <video key={sourcePreview.url} src={sourcePreview.url} controls playsInline preload="metadata" aria-label="Source video preview"
                        onLoadedMetadata={({ currentTarget: video }) => {
                          if (Number.isFinite(video.duration) && video.videoWidth > 0 && video.videoHeight > 0) {
                            setSourceInfo({ seconds: video.duration, width: video.videoWidth, height: video.videoHeight });
                          } else setSourceIssue('The clip has no readable duration or dimensions.');
                        }}
                        onError={() => { setSourceInfo(undefined); setSourceIssue('Could not preview this clip. Export it as an H.264 MP4.'); }} />
                    : <Placeholder kind="source" action={!watchingJob && <button type="button" className="button" disabled={sending}
                        onClick={() => sourceInput.current?.click()}>Choose video</button>}>
                        {watchingJob ? 'Loading source…' : 'MP4 · 4–15 seconds · ' + limits.minSourceFps + '+ FPS'}
                      </Placeholder>}
                <input hidden type="file" aria-label="Source video file" ref={sourceInput} accept="video/mp4,.mp4" onChange={chooseSource} />
              </VideoCard>
              <VideoCard title="Recast video" info={selectedJob?.output?.info}
                action={selectedJob?.output && <a className="button button-small download" href={selectedJob.output.downloadUrl}>Download</a>}>
                {selectedJob?.output
                  ? <video key={selectedJob.output.url} src={selectedJob.output.url} controls playsInline preload="metadata" aria-label="Recast video preview" />
                  : <Placeholder kind="result">
                      {selectedJob ? statusLabels[selectedJob.status] : watchingJob ? 'Loading result…' : 'Your recast will appear here.'}
                    </Placeholder>}
              </VideoCard>
            </div>
            {(sourceIssue || durationIssue) && !watchingJob && <p className="banner" role="alert">{sourceIssue || durationIssue}</p>}
            {ratioChanged && <p className="banner">Higgsfield returned {aspectLabel(selectedJob.output!.info)} from a {aspectLabel(selectedJob.sourceInfo)} source. The download keeps the returned framing.</p>}

            <section className="history" aria-label="Job history">
              <div className="history-heading"><h2>Job history</h2><span>{jobs.length} {jobs.length === 1 ? 'run' : 'runs'}</span></div>
              {jobs.length === 0
                ? <p className="empty-history">Your generations will appear here.</p>
                : <ul>{jobs.map(item => (
                    <li key={item.id}>
                      <button type="button" className="history-row" disabled={sending} aria-pressed={selected === item.id} onClick={() => {
                        setSelected(item.id);
                        setActionIssue('');
                      }}>
                        <span className="history-file"><strong>{item.sourceName}</strong><small>{shortDate.format(new Date(item.createdAt))}</small></span>
                        <span className="history-estimate">{item.resolution} <span aria-hidden="true">·</span> ≈{money(item.estimate)}</span>
                        <Status value={item.status} />
                      </button>
                    </li>
                  ))}</ul>}
            </section>
          </div>

          <aside className="inspector" aria-label={watchingJob ? 'Job details' : 'Recast settings'}>
            {watchingJob ? selectedJob ? (
              <div className="inspector-body">
                <div className="inspector-title"><h2>Generation</h2><Status value={selectedJob.status} /></div>
                <div className="field"><h3>References</h3><div className="references">
                  {selectedJob.references.map(item => <div key={item.url} className="reference"><img src={item.url} alt={item.name} title={item.name} /></div>)}
                </div></div>
                <div className="field"><h3>Prompt</h3><p className="saved-prompt">{selectedJob.prompt || 'No prompt'}</p></div>
                <dl className="run-details">
                  <div><dt>Output resolution</dt><dd>{selectedJob.resolution}</dd></div>
                  <div><dt>Estimated cost</dt><dd>≈{money(selectedJob.estimate)}</dd></div>
                </dl>
                {selectedJob.issue && <p className="banner" role="status">{selectedJob.issue}</p>}
                {activeStatuses.includes(selectedJob.status) && !config?.configured && <p className="banner">Set <code>HF_KEY</code> and restart the studio to continue.</p>}
                {selectedJob.requestId && <p className="request-id">Higgsfield request <code>{selectedJob.requestId}</code></p>}
                {selectedJob.status === 'paused' && <button className="button primary" type="button" disabled={sending || !config?.configured} onClick={resume}>Resume</button>}
                {actionIssue && <p className="banner" role="alert">{actionIssue}</p>}
              </div>
            ) : <div className="inspector-body"><h2>Generation</h2><p className="hint">Loading job details…</p></div> : (
              <form className="inspector-body" onSubmit={generate}>
                <h2>Configure swap</h2>
                <div className="field">
                  <div className="field-heading"><h3>References</h3><span>{references.length} / 8</span></div>
                  <p className="hint">Add images of the replacement character or object.</p>
                  <div className="references">
                    {referencePreviews.map((item, index) => (
                      <div key={item.url} className="reference">
                        <img src={item.url} alt={item.file.name} title={item.file.name} />
                        <button type="button" aria-label={'Remove ' + item.file.name} disabled={sending} onClick={() => {
                          editDraft();
                          setReferenceIssue('');
                          setReferences(references.filter((_, position) => position !== index));
                        }}>×</button>
                      </div>
                    ))}
                    {references.length < limits.maxReferences && <button type="button" className="add-reference" disabled={sending}
                      onClick={() => referenceInput.current?.click()}><span aria-hidden="true">＋</span>Add images</button>}
                  </div>
                  <input hidden type="file" aria-label="Reference image files" ref={referenceInput} multiple accept={imageTypes.join(',')} onChange={chooseReferences} />
                  {referenceIssue && <p className="banner" role="alert">{referenceIssue}</p>}
                </div>

                <label className="field">
                  <span className="field-heading"><strong>Prompt</strong><span>Optional</span></span>
                  <textarea value={prompt} disabled={sending} maxLength={limits.promptCharacters} onChange={event => {
                    editDraft();
                    setPrompt(event.target.value);
                  }} />
                </label>
                <fieldset className="field">
                  <legend>Output resolution</legend>
                  <div className="options">{(config?.resolutions ?? resolutions).map(option => (
                    <label key={option}>
                      <input type="radio" name="resolution" value={option} checked={resolution === option} disabled={sending} onChange={() => {
                        editDraft();
                        setResolution(option);
                      }} />
                      <span>{option}</span>
                    </label>
                  ))}</div>
                </fieldset>

                <div className="submit-area">
                  <div className="estimate"><span>Estimated cost</span><strong>{estimated === undefined ? '—' : '≈' + money(estimated)}</strong></div>
                  {config && !config.configured && <p className="banner">Set <code>HF_KEY</code> and restart the studio to generate.</p>}
                  {actionIssue && <p className="banner" role="alert">{actionIssue}</p>}
                  <button type="submit" className="button primary" disabled={!willGenerate || sending}>{sending ? 'Saving job…' : 'Generate video'}</button>
                  <p className="hint terms">Generate sends the selected files to Higgsfield and uses your API balance.</p>
                </div>
              </form>
            )}
          </aside>
        </div>
      </main>
    </>
  );
}

createRoot(document.getElementById('root')!).render(<Studio />);
