import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { aspectLabel } from '../shared/recast.ts';
import type { VideoInfo } from '../shared/recast.ts';
import { studioTools } from '../shared/studio-tools.ts';
import type { ToolPath } from '../shared/studio-tools.ts';

export const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

export class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch('/api/' + path, init);
  if (!response.ok) {
    if (response.status === 401) {
      // The studio session ended, for example after a password change. Sign in and return here.
      window.location.assign('/login?next=' + encodeURIComponent(window.location.pathname));
    }
    const body = await response.json().catch(() => null) as { error?: string } | null;
    throw new ApiError(body?.error ?? 'Could not reach the local studio.', response.status);
  }
  return response.json() as Promise<T>;
}

export function usePreviewFiles(files: File[]) {
  const [previews, setPreviews] = useState<{ file: File; url: string }[]>([]);
  useEffect(() => {
    const next = files.map(file => ({ file, url: URL.createObjectURL(file) }));
    setPreviews(next);
    return () => next.forEach(item => URL.revokeObjectURL(item.url));
  }, [files]);
  return previews;
}

export type DeletionResult = { deleted: string[]; failures: string[] };

export async function deleteItems(path: string, ids: string[]): Promise<DeletionResult> {
  const deleted: string[] = [];
  const failures: string[] = [];
  for (const id of ids) {
    try {
      await api<{ id: string }>(path + '/' + id, { method: 'DELETE' });
      deleted.push(id);
    } catch (error) {
      failures.push(error instanceof Error ? error.message : 'Deletion failed. Try again.');
    }
  }
  return { deleted, failures };
}

export function DeleteDialog({ dialog, title, description, disabled, onConfirm }: {
  dialog: RefObject<HTMLDialogElement | null>;
  title: string;
  description: string;
  disabled: boolean;
  onConfirm: () => void;
}) {
  const label = useId();
  const descriptionId = useId();
  return (
    <dialog className="delete-dialog" ref={dialog} aria-labelledby={label} aria-describedby={descriptionId}>
      <h2 id={label}>{title}</h2>
      <p id={descriptionId}>{description}</p>
      <div className="history-actions">
        <button type="button" className="button" autoFocus onClick={() => dialog.current?.close()}>Cancel</button>
        <button type="button" className="button delete-button" disabled={disabled} onClick={onConfirm}>Delete</button>
      </div>
    </dialog>
  );
}

export function useJobHistory<Config, Summary extends { id: string; status: string }, Detail extends Summary>(prefix = '') {
  const [config, setConfig] = useState<Config>();
  const [networkIssue, setNetworkIssue] = useState('');
  const [jobs, setJobs] = useState<Summary[]>([]);
  const [selected, setSelected] = useState<string>();
  const [job, setJob] = useState<Detail>();
  const [revision, setRevision] = useState(0);
  const historyRevision = useRef(0);

  useEffect(() => {
    let current = true;
    let running = false;
    async function refresh() {
      if (running) return;
      running = true;
      try {
        const [settings, history, detail] = await Promise.allSettled([
          api<Config>(prefix + 'config'),
          api<Summary[]>(prefix + 'jobs'),
          selected ? api<Detail>(prefix + 'jobs/' + selected) : Promise.resolve(undefined),
        ]);
        if (!current || revision !== historyRevision.current) return;
        if (settings.status === 'fulfilled') setConfig(settings.value);
        if (history.status === 'fulfilled') setJobs(history.value);

        const detailUnavailable = detail.status === 'rejected' && detail.reason instanceof ApiError
          && (detail.reason.status === 404 || detail.reason.status === 409);
        const entry = history.status === 'fulfilled' ? history.value.find(item => item.id === selected) : undefined;
        if (selected && (detailUnavailable || entry?.status === 'deleting')) {
          setSelected(value => value === selected ? undefined : value);
          setJob(value => value?.id === selected ? undefined : value);
        } else if (detail.status === 'fulfilled' && detail.value) {
          setJob(detail.value);
        }
        const requests = detailUnavailable ? [settings, history] : [settings, history, detail];
        const failure = requests.find(result => result.status === 'rejected');
        setNetworkIssue(failure ? failure.reason instanceof Error ? failure.reason.message : 'Could not reach the local studio.' : '');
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
  }, [prefix, selected, revision]);

  function showDetail(detail: Detail) {
    setSelected(detail.id);
    setJob(detail);
    setJobs(current => current.some(item => item.id === detail.id)
      ? current.map(item => item.id === detail.id ? detail : item)
      : [detail, ...current]);
  }

  function select(id?: string) {
    setSelected(id);
    if (!id) setJob(undefined);
  }

  async function deleteJobs(ids: string[]): Promise<DeletionResult> {
    const result = await deleteItems(prefix + 'jobs', ids);
    // Invalidate any poll already in flight before applying the deletion result.
    setRevision(++historyRevision.current);
    const removed = new Set(result.deleted);
    setJobs(value => value.filter(item => !removed.has(item.id)));
    setSelected(value => value && removed.has(value) ? undefined : value);
    setJob(value => value && removed.has(value.id) ? undefined : value);
    return result;
  }

  return {
    config, networkIssue, jobs, selected, select, showDetail, deleteJobs,
    selectedJob: job?.id === selected ? job : undefined,
  };
}

export function StudioHeader({ active, action }: { active?: ToolPath; action?: ReactNode }) {
  return (
    <header className="top-bar">
      <div className="top-inner">
        <a className="wordmark" href="/" aria-current={active ? undefined : 'page'}>
          <span className="brand-mark" aria-hidden="true"><i /><i /><i /></span><span>Generate Studio</span>
        </a>
        {active && <nav className="studio-nav" aria-label="Tools">
          {studioTools.map(({ path, name }) => (
            <a key={path} href={path} aria-current={active === path ? 'page' : undefined}>{name}</a>
          ))}
        </nav>}
        {action && <div className="top-action">{action}</div>}
      </div>
    </header>
  );
}

export function JobBadge({ status, label }: { status: string; label: string }) {
  return <span className={'status status-' + status}><span aria-hidden="true" />{label}</span>;
}

export function VideoCard({ title, info, action, children }: {
  title: string;
  info?: VideoInfo;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="video-card" aria-label={title}>
      <div className="video-card-head">
        <div>
          <h2>{title}</h2>
          {info && <span className="clip-info">{aspectLabel(info)} <span aria-hidden="true">·</span> {info.width} × {info.height} <span aria-hidden="true">·</span> {Number(info.seconds.toFixed(2))}s</span>}
        </div>
        {action}
      </div>
      <div className="video-stage">{children}</div>
    </section>
  );
}

export function VideoPlaceholder({ kind, children, action }: { kind: 'source' | 'result'; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="placeholder">
      <span className={'film-icon film-' + kind} aria-hidden="true">{kind === 'source' ? '＋' : '▷'}</span>
      <div>{children}</div>
      {action}
    </div>
  );
}
