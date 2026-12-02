import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { aspectLabel } from '../shared/recast.ts';
import type { VideoInfo } from '../shared/recast.ts';
import { studioTools } from '../shared/studio-tools.ts';
import type { ToolPath } from '../shared/studio-tools.ts';

export const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch('/api/' + path, init);
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(body?.error ?? 'Could not reach the local studio.');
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

export function useJobHistory<Config, Summary extends { id: string }, Detail extends Summary>(prefix = '') {
  const [config, setConfig] = useState<Config>();
  const [networkIssue, setNetworkIssue] = useState('');
  const [jobs, setJobs] = useState<Summary[]>([]);
  const [selected, setSelected] = useState<string>();
  const [job, setJob] = useState<Detail>();

  useEffect(() => {
    let current = true;
    let running = false;
    async function refresh() {
      if (running) return;
      running = true;
      try {
        const [settings, history, detail] = await Promise.all([
          api<Config>(prefix + 'config'),
          api<Summary[]>(prefix + 'jobs'),
          selected ? api<Detail>(prefix + 'jobs/' + selected) : Promise.resolve(undefined),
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
  }, [prefix, selected]);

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

  return {
    config, networkIssue, jobs, selected, select, showDetail,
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
