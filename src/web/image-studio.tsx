import { useRef, useState } from 'react';
import type { ChangeEvent, FormEvent } from 'react';
import {
  imageDefaults, imageEstimate, imageLimits, imageRatios, imageReferenceIssue, imageSizeIssue,
  imageStatusLabels, imageTiers, moderationLevels,
} from '../shared/images.ts';
import type {
  ImageConfig, ImageDimensions, ImageJobDetail, ImageJobStatus, ImageJobSummary, ImageRatio, ImageResolution,
  ImageSettings, ImageSize,
} from '../shared/images.ts';
import { imageTypes } from '../shared/recast.ts';
import { api, JobBadge, shortDate, StudioHeader, useJobHistory, usePreviewFiles } from './studio-ui.tsx';

const dollars = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 3,
});
const money = (estimate: number) => '≈' + dollars.format(estimate / 10_000);
const boundingBoxGuide = 'https://docs.bfl.ai/flux_3/flux3_image_bounding_boxes';

function ImageStatus({ value }: { value: ImageJobStatus }) {
  return <JobBadge status={value} label={imageStatusLabels[value]} />;
}

function AspectPreview({ ratio }: { ratio: ImageRatio }) {
  const [wide, tall] = ratio === 'auto' ? [1, 1] : ratio.split(':').map(Number);
  const scale = (ratio === 'auto' ? 14 : 20) / Math.max(wide, tall);
  return <span className="ratio-icon" aria-hidden="true">
    <span className={ratio === 'auto' ? 'ratio-frame ratio-auto' : 'ratio-frame'}
      style={{ width: wide * scale, height: tall * scale }} />
  </span>;
}

const ratioLabel = (ratio: ImageRatio) => ratio === 'auto' ? 'Auto' : ratio;

function sizeLabel(size: ImageSize) {
  if ('width' in size) return size.width + ' × ' + size.height;
  const label = imageTiers.find(tier => tier.id === size.resolution)?.label ?? 'Match first reference';
  return label + ' · ' + ratioLabel(size.aspectRatio);
}

function ImageDetails({ job, configured, sending, resume }: {
  job: ImageJobDetail; configured: boolean; sending: boolean; resume: () => void;
}) {
  return (
    <>
      <div className="inspector-title"><h2>Generation</h2><ImageStatus value={job.status} /></div>
      {job.references.length > 0 && <div className="field">
        <h3>References</h3>
        <div className="references">
          {job.references.map((reference, index) => (
            <div className="reference" key={reference.url}>
              <img src={reference.url} alt={reference.name} />
              <span className="reference-index">{index + 1}</span>
            </div>
          ))}
        </div>
      </div>}
      <div className="field"><h3>Prompt</h3><p className="saved-prompt">{job.prompt}</p></div>
      <dl className="run-details">
        <div><dt>Requested size</dt><dd>{sizeLabel(job.settings.size)}</dd></div>
        <div><dt>Grounding</dt><dd>{job.settings.grounding ? 'On' : 'Off'}</dd></div>
        <div><dt>Moderation sensitivity</dt><dd>{job.settings.safetyTolerance}</dd></div>
        {job.estimate !== undefined && <div><dt>Estimated cost</dt><dd>{money(job.estimate)}</dd></div>}
        {job.settledCredits !== undefined && <div><dt>Settled cost</dt><dd>{job.settledCredits} BFL credits</dd></div>}
      </dl>
      {job.issue && <p className="banner" role="status">{job.issue}</p>}
      {job.requestId && <p className="request-id">BFL request <code>{job.requestId}</code></p>}
      {!configured && job.status !== 'ready' && <p className="banner">Set <code>BFL_API_KEY</code> and restart the studio.</p>}
      {job.status === 'paused' && <button className="button primary" type="button" disabled={sending || !configured} onClick={resume}>Resume</button>}
    </>
  );
}

export function ImageStudio() {
  const { config, networkIssue, jobs, selected, select, showDetail, selectedJob } =
    useJobHistory<ImageConfig, ImageJobSummary, ImageJobDetail>('images/');
  const [prompt, setPrompt] = useState('');
  const [references, setReferences] = useState<File[]>([]);
  const [referenceMeta, setReferenceMeta] = useState(new Map<File, ImageDimensions | null>());
  const [referenceWarning, setReferenceWarning] = useState('');
  const [aspectRatio, setAspectRatio] = useState<ImageRatio>('auto');
  const [ratioPickerOpen, setRatioPickerOpen] = useState(false);
  const [resolution, setResolution] = useState<ImageResolution>('1k');
  const [custom, setCustom] = useState(false);
  const [width, setWidth] = useState('1024');
  const [height, setHeight] = useState('1024');
  const [grounding, setGrounding] = useState(imageDefaults.grounding);
  const [moderation, setModeration] = useState<ImageSettings['safetyTolerance']>(imageDefaults.safetyTolerance);
  const [sending, setSending] = useState(false);
  const [issue, setIssue] = useState('');
  const referenceInput = useRef<HTMLInputElement>(null);
  const ratioTrigger = useRef<HTMLButtonElement>(null);
  const requestInProgress = useRef(false);
  const draftId = useRef<string | undefined>(undefined);
  const previews = usePreviewFiles(references);
  const size: ImageSize = custom ? { width: Number(width), height: Number(height) } : { resolution, aspectRatio };
  const sizeIssue = imageSizeIssue(size, references.length);
  const imageIssue = references.map(file => {
    const dimensions = referenceMeta.get(file);
    return dimensions === null ? 'Could not preview ' + file.name + '.' : dimensions && imageReferenceIssue(dimensions);
  }).find(Boolean);
  const promptIssue = new TextEncoder().encode(prompt).length > imageLimits.maxPromptBytes
    ? 'The image prompt can use up to 64 KiB.' : '';
  const quote = !sizeIssue ? imageEstimate(size, referenceMeta.get(references[0]) ?? undefined) : undefined;
  const ready = Boolean(config?.configured && prompt.trim() && !promptIssue && !sizeIssue && !imageIssue
    && references.every(file => referenceMeta.has(file)));

  function edit() {
    setIssue('');
    draftId.current = undefined;
  }

  function chooseReferences(event: ChangeEvent<HTMLInputElement>) {
    const chosen = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (!chosen.length) return;
    const updated = [...references, ...chosen];
    if (updated.length > imageLimits.maxReferences) {
      setReferenceWarning('Choose up to ten reference images.');
    } else if (chosen.some(file => !file.size || file.size > imageLimits.bytesPerReference)) {
      setReferenceWarning('Each reference must be a nonempty image up to 10 MiB.');
    } else if (updated.reduce((bytes, file) => bytes + file.size, 0) > imageLimits.referenceBytesTotal) {
      setReferenceWarning('Combined reference uploads can use up to 30 MiB.');
    } else {
      edit();
      setReferenceWarning('');
      setReferences(updated);
    }
  }

  function removeReference(index: number) {
    const remaining = references.filter((_, i) => i !== index);
    edit();
    setReferenceWarning('');
    setReferences(remaining);
    setReferenceMeta(current => new Map([...current].filter(([file]) => remaining.includes(file))));
    if (!remaining.length && resolution === 'match_input') setResolution('1k');
  }

  function rememberDimensions(file: File, size: ImageDimensions | null) {
    setReferenceMeta(current => current.has(file) ? current : new Map(current).set(file, size));
  }

  async function generate(event: FormEvent) {
    event.preventDefault();
    if (!ready || requestInProgress.current) return;
    requestInProgress.current = true;
    setSending(true);
    setIssue('');
    const id = draftId.current ?? crypto.randomUUID();
    draftId.current = id;

    const form = new FormData();
    form.append('prompt', prompt);
    form.append('settings', JSON.stringify({ size, grounding, safetyTolerance: moderation } satisfies ImageSettings));
    for (const reference of references) form.append('references', reference);
    const path = 'images/jobs/' + id;
    try {
      let detail: ImageJobDetail;
      try {
        detail = await api<ImageJobDetail>(path, { method: 'PUT', body: form });
      } catch (error) {
        const existing = await api<ImageJobDetail>(path).catch(() => undefined);
        if (!existing) throw error;
        detail = existing;
      }
      showDetail(detail);
      draftId.current = undefined;
    } catch (error) {
      setIssue(error instanceof Error ? error.message : 'Could not save the image job.');
    } finally {
      requestInProgress.current = false;
      setSending(false);
    }
  }

  async function resume() {
    if (!selectedJob || requestInProgress.current) return;
    requestInProgress.current = true;
    setSending(true);
    setIssue('');
    try {
      showDetail(await api<ImageJobDetail>('images/jobs/' + selectedJob.id + '/resume', { method: 'POST' }));
    } catch (error) {
      setIssue(error instanceof Error ? error.message : 'Could not resume the image job.');
    } finally {
      requestInProgress.current = false;
      setSending(false);
    }
  }

  function chooseJob(id?: string) {
    select(id);
    setIssue('');
  }

  const output = selectedJob?.output;
  const referenceError = referenceWarning || imageIssue;
  return (
    <>
      <StudioHeader active="/images" action={
        <button className="button button-small" type="button" disabled={sending || !selected} onClick={() => chooseJob()}>New image</button>
      } />
      <main className="shell">
        <div className="workspace-heading">
          <div><h1>Images</h1><p>Generate from a prompt or use photos as references.</p></div>
          <span className="model-label">FLUX.3 Image <span aria-hidden="true">/</span> Black Forest Labs</span>
        </div>
        {networkIssue && <p className="banner" role="alert">{networkIssue}</p>}
        <div className="workspace image-workspace">
          <div className="review">
            <section className="video-card" aria-label="Image result">
              <div className="video-card-head">
                <div>
                  <h2>Image result</h2>
                  {output && <span className="clip-info">{output.info.width} × {output.info.height}</span>}
                </div>
                {output && <a href={output.downloadUrl} className="button button-small download">Download image</a>}
              </div>
              <div className="image-stage">
                {output ? <img src={output.url} alt="Generated image" /> : (
                  <div className="placeholder">
                    <span className="film-icon film-result" aria-hidden="true">◇</span>
                    <div role="status">{selectedJob ? imageStatusLabels[selectedJob.status] : selected ? 'Loading image…' : 'Your image will appear here.'}</div>
                  </div>
                )}
              </div>
            </section>
            <section className="history" aria-label="Image history">
              <div className="history-heading"><h2>Image history</h2><span>{jobs.length} {jobs.length === 1 ? 'run' : 'runs'}</span></div>
              {jobs.length ? <ul>{jobs.map(job => (
                <li key={job.id}>
                  <button className="history-row" type="button" disabled={sending} aria-pressed={selected === job.id} onClick={() => chooseJob(job.id)}>
                    <span className="history-file"><strong>{job.prompt.trim()}</strong><small>{shortDate.format(new Date(job.createdAt))}</small></span>
                    <span className="history-estimate">{job.settledCredits !== undefined
                      ? job.settledCredits + ' credits' : job.estimate !== undefined ? money(job.estimate) : ''}</span>
                    <ImageStatus value={job.status} />
                  </button>
                </li>
              ))}</ul> : <p className="empty-history">Your image runs will appear here.</p>}
            </section>
          </div>

          <aside className="inspector" aria-label={selected ? 'Image job details' : 'Image settings'}>
            {selected ? <div className="inspector-body">
              {selectedJob ? <ImageDetails job={selectedJob} configured={Boolean(config?.configured)} sending={sending} resume={resume} />
                : <p className="hint">Loading job details…</p>}
              {issue && <p role="alert" className="banner">{issue}</p>}
            </div> : (
              <form className="inspector-body" onSubmit={generate}>
                <div className="field">
                  <label htmlFor="image-prompt"><strong>Prompt</strong></label>
                  <textarea id="image-prompt" value={prompt} disabled={sending} placeholder="Describe the image or the change you want."
                    onChange={event => { edit(); setPrompt(event.target.value); }} />
                  <p className="hint">Use “image 1” and “image 2” to refer to your photos. <a href={boundingBoxGuide} target="_blank" rel="noreferrer">Layout syntax</a></p>
                  {promptIssue && <p role="alert" className="banner">{promptIssue}</p>}
                </div>

                {!custom && <div className="image-field-row image-size-controls">
                  <div className="field">
                    <span id="ratio-label">Aspect ratio</span>
                    <button type="button" className="ratio-trigger" ref={ratioTrigger} disabled={sending}
                      aria-labelledby="ratio-label ratio-value" aria-expanded={ratioPickerOpen} aria-controls="ratio-options"
                      onClick={() => setRatioPickerOpen(open => !open)}>
                      <AspectPreview ratio={aspectRatio} />
                      <span id="ratio-value">{ratioLabel(aspectRatio)}</span>
                      <span className="ratio-chevron" aria-hidden="true">⌄</span>
                    </button>
                  </div>
                  <fieldset id="ratio-options" className="ratio-options" aria-label="Aspect ratio choices"
                    hidden={!ratioPickerOpen} disabled={sending}
                    onKeyDown={event => {
                      if (event.key === 'Escape') {
                        event.preventDefault();
                        setRatioPickerOpen(false);
                        ratioTrigger.current?.focus();
                      }
                    }}>
                    <div className="ratio-choices">
                      {imageRatios.map(ratio => <label className="ratio-choice" key={ratio}>
                        <input type="radio" name="image-aspect-ratio" value={ratio} checked={aspectRatio === ratio}
                          onChange={() => { edit(); setAspectRatio(ratio); }} />
                        <span><AspectPreview ratio={ratio} />{ratioLabel(ratio)}</span>
                      </label>)}
                    </div>
                  </fieldset>
                  <label className="field">Resolution
                    <select value={resolution} disabled={sending} onChange={event => { edit(); setResolution(event.target.value as ImageResolution); }}>
                      {imageTiers.map(tier => <option key={tier.id} value={tier.id}>{tier.label}</option>)}
                      {references.length > 0 && <option value="match_input">Match first reference</option>}
                    </select>
                  </label>
                </div>}

                <div className="field">
                  <div className="field-heading"><h3>Reference photos</h3><span>{references.length} / {imageLimits.maxReferences}</span></div>
                  <div className="references">
                    {previews.map((entry, index) => (
                      <div className="reference" key={entry.url}>
                        <img src={entry.url} alt={entry.file.name} title={entry.file.name}
                          onLoad={({ currentTarget: img }) => rememberDimensions(entry.file, { width: img.naturalWidth, height: img.naturalHeight })}
                          onError={() => rememberDimensions(entry.file, null)} />
                        <span className="reference-index">{index + 1}</span>
                        <button type="button" aria-label={'Remove ' + entry.file.name} disabled={sending} onClick={() => removeReference(index)}>×</button>
                      </div>
                    ))}
                    {references.length < imageLimits.maxReferences && <button type="button" className="add-reference" disabled={sending}
                      onClick={() => referenceInput.current?.click()}><span aria-hidden="true">＋</span>Add photos</button>}
                  </div>
                  <input hidden type="file" aria-label="Reference image files" ref={referenceInput} multiple accept={imageTypes.join(',')} onChange={chooseReferences} />
                  {referenceError && <p role="alert" className="banner">{referenceError}</p>}
                </div>

                <details className="image-settings">
                  <summary>Settings</summary>
                  <div className="field">
                    <label className="check-option"><input type="checkbox" checked={custom} disabled={sending}
                      onChange={event => { edit(); setCustom(event.target.checked); }} /> Custom dimensions</label>
                    {custom && <div className="image-field-row">
                      <label className="field">Width (px)<input type="number" min={imageLimits.minSide} max={imageLimits.maxSide}
                        value={width} disabled={sending} onChange={event => { edit(); setWidth(event.target.value); }} /></label>
                      <label className="field">Height (px)<input type="number" min={imageLimits.minSide} max={imageLimits.maxSide}
                        value={height} disabled={sending} onChange={event => { edit(); setHeight(event.target.value); }} /></label>
                    </div>}
                    <label className="check-option"><input type="checkbox" checked={grounding} disabled={sending}
                      onChange={event => { edit(); setGrounding(event.target.checked); }} /> Grounding</label>
                    <p className="hint">Let FLUX.3 search the web and images for context.</p>
                    <div className="field">
                      <label htmlFor="image-moderation">Moderation sensitivity</label>
                      <select id="image-moderation" aria-describedby="image-moderation-help" value={moderation} disabled={sending} onChange={event => {
                        edit();
                        setModeration(Number(event.target.value) as ImageSettings['safetyTolerance']);
                      }}>
                        {moderationLevels.map(level => <option key={level} value={level}>
                          {level === 0 ? '0 (strictest)' : level === 4 ? '4 (least strict)' : level}
                        </option>)}
                      </select>
                      <p className="hint" id="image-moderation-help">Controls how strictly BFL screens your prompt, photos, and result. 0 is strictest and 4 is least strict.</p>
                    </div>
                  </div>
                </details>

                <div className="submit-area">
                  <div className="estimate"><span>Estimated cost</span><strong>{quote === undefined ? '—' : money(quote)}</strong></div>
                  {sizeIssue && <p role="alert" className="banner">{sizeIssue}</p>}
                  {config && !config.configured && <p className="banner">Set <code>BFL_API_KEY</code> and restart to generate images.</p>}
                  {issue && <p role="alert" className="banner">{issue}</p>}
                  <button type="submit" className="button primary" disabled={!ready || sending}>{sending ? 'Saving job…' : 'Generate image'}</button>
                  <p className="hint terms">Generate sends your prompt and any reference photos to Black Forest Labs and uses BFL credits.</p>
                </div>
              </form>
            )}
          </aside>
        </div>
      </main>
    </>
  );
}
