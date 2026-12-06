import { useRef, useState } from 'react';
import type { ChangeEvent, FormEvent, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import {
  activeStatuses, aspectLabel, defaultRecastModel, estimateCost, imageTypes, isRecastModel, limits, recastModelIds, recastModels,
  recastSourceIssue, resolutions, statusLabels,
} from '../shared/recast.ts';
import type { AppConfig, JobDetail, JobStatus, JobSummary, RecastModel, Resolution, VideoInfo } from '../shared/recast.ts';
import { studioTools } from '../shared/studio-tools.ts';
import type { ToolPath } from '../shared/studio-tools.ts';
import { ContentPage } from './content-page.tsx';
import { DownloaderStudio } from './downloader-studio.tsx';
import { TrimStudio } from './trim-studio.tsx';
import { ImageStudio } from './image-studio.tsx';
import { JobHistory } from './job-history.tsx';
import { sendingLabel, uploadFiles } from './upload.ts';
import { VideoEditStudio } from './video-edit-studio.tsx';
import { api, JobBadge, StudioHeader, useJobHistory, usePreviewFiles, VideoCard, VideoPlaceholder as Placeholder } from './studio-ui.tsx';
import './studio.css';

const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const money = (estimate: number) => dollars.format(estimate / 10_000);
const rateFormat = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 4 });
const modelKey = 'recast-model';

/** The model chosen last time in this browser, or Genjutsu Light. */
function savedModel(): RecastModel {
  try {
    const value = localStorage.getItem(modelKey);
    return isRecastModel(value) ? value : defaultRecastModel;
  } catch {
    return defaultRecastModel;
  }
}

function Status({ value }: { value: JobStatus }) {
  return <JobBadge status={value} label={statusLabels[value]} />;
}

function RecastStudio() {
  const { config, networkIssue, jobs, selected, select, showDetail, selectedJob, deleteJobs } = useJobHistory<AppConfig, JobSummary, JobDetail>();
  const [source, setSource] = useState<File[]>([]);
  const [sourceInfo, setSourceInfo] = useState<VideoInfo>();
  const [sourceIssue, setSourceIssue] = useState('');
  const [references, setReferences] = useState<File[]>([]);
  const [referenceIssue, setReferenceIssue] = useState('');
  const [prompt, setPrompt] = useState('');
  const [resolution, setResolution] = useState<Resolution>('480p');
  const [model, setModel] = useState<RecastModel>(savedModel);
  const [actionIssue, setActionIssue] = useState('');
  const [sending, setSending] = useState(false);
  const [progress, setProgress] = useState<number>();
  const attempting = useRef(false);
  const draftId = useRef<string | undefined>(undefined);
  const sourceInput = useRef<HTMLInputElement>(null);
  const referenceInput = useRef<HTMLInputElement>(null);
  const sourcePreview = usePreviewFiles(source)[0];
  const referencePreviews = usePreviewFiles(references);

  const watchingJob = selected !== undefined;
  const clip = source[0];
  const models = config?.models ?? recastModels;
  const durationIssue = sourceInfo ? recastSourceIssue(model, sourceInfo) ?? '' : '';
  const estimated = sourceInfo && !durationIssue
    ? estimateCost(sourceInfo.seconds, models[model].rates[resolution]) : undefined;
  const shownModel = watchingJob ? selectedJob?.model : model;
  const willGenerate = config?.configured && clip && sourceInfo && !sourceIssue && !durationIssue && references.length > 0;

  function editDraft() {
    draftId.current = undefined;
    setActionIssue('');
  }

  function chooseModel(next: RecastModel) {
    editDraft();
    setModel(next);
    try {
      localStorage.setItem(modelKey, next);
    } catch {
      // Private browsing can refuse storage; the choice still applies to this page.
    }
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

  async function generate(event: FormEvent) {
    event.preventDefault();
    if (!willGenerate || attempting.current) return;
    attempting.current = true;
    setSending(true);
    setActionIssue('');
    const id = draftId.current ?? crypto.randomUUID();
    draftId.current = id;
    try {
      setProgress(0);
      const [source, ...referenceUploads] = await uploadFiles([clip, ...references], setProgress);
      let detail: JobDetail;
      try {
        detail = await api<JobDetail>('jobs/' + id, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, prompt, resolution, source, references: referenceUploads }),
        });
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
      setProgress(undefined);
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
      <StudioHeader active="/recast" action={
        <button type="button" className="button button-small" disabled={sending || !watchingJob} onClick={() => {
          select();
          setActionIssue('');
        }}>New recast</button>
      } />

      <main className="shell">
        <div className="workspace-heading">
          <div><h1>Recast</h1><p>Replace a character or object in an existing clip.</p></div>
          <span className="model-label">{shownModel ? recastModels[shownModel].name : 'Genjutsu'} <span aria-hidden="true">/</span> Object Swap</span>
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
                        {watchingJob ? 'Loading source…' : `MP4 · ${limits.minSeconds}–${models[model].maxSeconds} seconds · ${limits.minSourceFps}+ FPS`}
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

            <JobHistory title="Job history" empty="Your generations will appear here." jobs={jobs} selected={selected}
              busy={sending} activeStatuses={activeStatuses} statusLabels={statusLabels} jobName={job => job.sourceName}
              jobEstimate={job => <>{recastModels[job.model].short} <span aria-hidden="true">·</span> {job.resolution} <span aria-hidden="true">·</span> ≈{money(job.estimate)}</>}
              onDelete={deleteJobs} onSelect={id => { select(id); setActionIssue(''); }} />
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
                  <div><dt>Model</dt><dd>{recastModels[selectedJob.model].name}</dd></div>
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
                <fieldset className="field">
                  <legend>Model</legend>
                  <div className="model-options">{recastModelIds.map(option => (
                    <label key={option}>
                      <input type="radio" name="model" value={option} checked={model === option} disabled={sending}
                        onChange={() => chooseModel(option)} />
                      <span>
                        <strong>{models[option].name}</strong>
                        <small>{models[option].summary}</small>
                        <small>{rateFormat.format(models[option].rates[resolution] / 10_000)}/s at {resolution}</small>
                      </span>
                    </label>
                  ))}</div>
                </fieldset>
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
                  <textarea value={prompt} disabled={sending} maxLength={limits.promptCharacters}
                    placeholder="Describe what you want to change in the video." onChange={event => {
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
                  <button type="submit" className="button primary" disabled={!willGenerate || sending}>{sending ? sendingLabel(progress) : 'Generate video'}</button>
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

function LandingPage() {
  return (
    <>
      <StudioHeader />
      <main className="shell">
        <div className="workspace-heading"><h1>Tools</h1></div>
        <ul className="tool-grid" role="list">
          {studioTools.map(({ path, name, description }) => (
            <li key={path}>
              <a className="tool-card" href={path}>
                <div>
                  <h2>{name}</h2>
                  <p>{description}</p>
                </div>
                <span aria-hidden="true">→</span>
              </a>
            </li>
          ))}
        </ul>
      </main>
    </>
  );
}

const toolPages: Record<ToolPath, () => ReactNode> = {
  '/content': ContentPage,
  '/recast': RecastStudio,
  '/video-edit': VideoEditStudio,
  '/images': ImageStudio,
  '/downloader': DownloaderStudio,
  '/trim': TrimStudio,
};
const { pathname } = window.location;
const selectedTool = studioTools.find(({ path }) => pathname === path || pathname === path + '/');
const Page = selectedTool ? toolPages[selectedTool.path] : LandingPage;

createRoot(document.getElementById('root')!).render(<Page />);
