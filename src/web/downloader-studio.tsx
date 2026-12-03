import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { aspectLabel } from '../shared/recast.ts';
import {
  activeDownloadStatuses, downloadLimits, downloadStatusLabels, downloadUrlIssue, undeletableDownloadStatuses,
} from '../shared/downloads.ts';
import type { DownloadConfig, DownloadJobDetail, DownloadJobSummary, DownloadStatus } from '../shared/downloads.ts';
import { JobHistory } from './job-history.tsx';
import { api, JobBadge, StudioHeader, useJobHistory, VideoCard, VideoPlaceholder } from './studio-ui.tsx';

const prefix = 'downloads/';
const sizeFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

function Status({ value }: { value: DownloadStatus }) {
  return <JobBadge status={value} label={downloadStatusLabels[value]} />;
}

function fileSize(bytes: number) {
  return bytes >= 1e9 ? sizeFormat.format(bytes / 1e9) + ' GB' : sizeFormat.format(bytes / 1e6) + ' MB';
}

function statusText(job: DownloadJobSummary) {
  if (job.status === 'downloading' && job.progress !== undefined) return 'Downloading ' + Math.floor(job.progress * 100) + '%';
  return downloadStatusLabels[job.status];
}

function DownloadDetails({ job }: { job: DownloadJobDetail }) {
  const info = job.output?.info;
  return (
    <div className="inspector-body">
      <div className="inspector-title"><h2>Download</h2><Status value={job.status} /></div>
      {job.title && <div className="field"><h3>Title</h3><p className="saved-prompt">{job.title}</p></div>}
      <div className="field"><h3>Link</h3><p className="saved-prompt">{job.url}</p></div>
      <dl className="run-details">
        <div><dt>Status</dt><dd>{statusText(job)}</dd></div>
        {info && <div><dt>Video</dt><dd>{info.width} × {info.height} · {aspectLabel(info)} · {Math.round(info.seconds)}s</dd></div>}
        {job.bytes !== undefined && <div><dt>Size</dt><dd>{fileSize(job.bytes)}</dd></div>}
      </dl>
      {job.issue && <p className="banner" role="status">{job.issue}</p>}
      {activeDownloadStatuses.includes(job.status) && job.status !== 'saving'
        && <p className="hint">To cancel, select this download in history and delete it.</p>}
    </div>
  );
}

export function DownloaderStudio() {
  const { config, networkIssue, jobs, selected, select, showDetail, selectedJob, deleteJobs } = useJobHistory<DownloadConfig, DownloadJobSummary, DownloadJobDetail>(prefix);
  const [url, setUrl] = useState('');
  const [issue, setIssue] = useState('');
  const [sending, setSending] = useState(false);
  const attempting = useRef(false);
  const draftId = useRef<string | undefined>(undefined);

  const watchingJob = selected !== undefined;
  const output = selectedJob?.output;
  const urlIssue = url.trim() ? downloadUrlIssue(url) : undefined;
  const canSave = config?.configured && url.trim() && !urlIssue;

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
      let job: DownloadJobDetail;
      try {
        job = await api<DownloadJobDetail>(path, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: url.trim() }),
        });
      } catch (error) {
        const existing = await api<DownloadJobDetail>(path).catch(() => undefined);
        if (!existing) throw error;
        job = existing;
      }
      showDetail(job);
      setUrl('');
      draftId.current = undefined;
    } catch (error) {
      setIssue(error instanceof Error ? error.message : 'Could not start this download.');
    } finally {
      attempting.current = false;
      setSending(false);
    }
  }

  return (
    <>
      <StudioHeader active="/downloader" action={
        <button type="button" className="button button-small" disabled={!watchingJob || sending} onClick={() => {
          select();
          setIssue('');
        }}>New download</button>
      } />
      <main className="shell">
        <div className="workspace-heading">
          <div><h1>Downloader</h1><p>Save a video from a link as an MP4.</p></div>
          <span className="model-label">yt-dlp{config?.version && <> <span aria-hidden="true">/</span> {config.version}</>}</span>
        </div>
        {networkIssue && <p className="banner" role="alert">{networkIssue}</p>}
        <div className="workspace downloader-workspace">
          <div className="review">
            <div className="previews">
              <VideoCard title="Downloaded video" info={output?.info}
                action={output && <a className="button button-small download" href={output.downloadUrl}>Download</a>}>
                {output ? <video key={output.url} src={output.url} controls playsInline preload="metadata" aria-label="Downloaded video preview" />
                  : <VideoPlaceholder kind="result">{selectedJob ? statusText(selectedJob) : 'Your video will appear here'}</VideoPlaceholder>}
              </VideoCard>
            </div>
            <JobHistory title="Job history" empty="Your downloads will appear here." jobs={jobs} selected={selected}
              busy={sending} activeStatuses={undeletableDownloadStatuses} statusLabels={downloadStatusLabels}
              jobName={job => job.title ?? job.url}
              jobEstimate={job => job.bytes !== undefined ? fileSize(job.bytes)
                : job.status === 'downloading' && job.progress !== undefined ? Math.floor(job.progress * 100) + '%' : ''}
              onDelete={deleteJobs} onSelect={id => { select(id); setIssue(''); }} />
          </div>
          <aside className="inspector" aria-label={watchingJob ? 'Job details' : 'Downloader settings'}>
            {watchingJob ? selectedJob
              ? <DownloadDetails job={selectedJob} />
              : <div className="inspector-body"><h2>Download</h2><p className="hint">Loading job details…</p></div>
            : <form className="inspector-body" onSubmit={save}>
              <label className="field">
                <span className="field-heading"><strong>Video URL</strong></span>
                <input type="url" value={url} required disabled={sending} maxLength={downloadLimits.urlCharacters}
                  placeholder="Paste a YouTube or other video link" autoComplete="off" spellCheck={false}
                  onChange={event => {
                    draftId.current = undefined;
                    setIssue('');
                    setUrl(event.target.value);
                  }} />
              </label>
              {urlIssue && <p className="banner" role="alert">{urlIssue}</p>}
              <p className="hint">Saved as an MP4 with H.264 video when available, usually up to 1080p and at most 2 GB. Live streams are skipped. Playlists save only their first video.</p>
              <div className="submit-area">
                {config && !config.configured && <p className="banner">Install yt-dlp with <code>npm run yt-dlp:install</code> and restart the studio.</p>}
                {issue && <p className="banner" role="alert">{issue}</p>}
                <button type="submit" className="button primary" disabled={!canSave || sending}>{sending ? 'Starting…' : 'Save video'}</button>
              </div>
            </form>}
          </aside>
        </div>
      </main>
    </>
  );
}
