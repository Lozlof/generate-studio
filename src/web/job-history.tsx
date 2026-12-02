import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { JobBadge, shortDate } from './studio-ui.tsx';
import type { JobDeletionResult } from './studio-ui.tsx';

export function JobHistory<Status extends string, Job extends { id: string; createdAt: string; status: Status }>({
  title, empty, jobs, selected, busy, activeStatuses, statusLabels, jobName, jobEstimate, onSelect, onDelete,
}: {
  title: string;
  empty: string;
  jobs: Job[];
  selected?: string;
  busy: boolean;
  activeStatuses: readonly Status[];
  statusLabels: Record<Status, string>;
  jobName: (job: Job) => string;
  jobEstimate: (job: Job) => ReactNode;
  onSelect: (id: string) => void;
  onDelete: (ids: string[]) => Promise<JobDeletionResult>;
}) {
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [deleting, setDeleting] = useState(false);
  const [notice, setNotice] = useState('');
  const [issue, setIssue] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const dialogLabel = useId();
  const dialogDescription = useId();
  const selectedIds = jobs.filter(job => checked.has(job.id) && !activeStatuses.includes(job.status)).map(job => job.id);
  const blocked = busy || deleting;

  useEffect(() => {
    setChecked(current => {
      const available = jobs.filter(job => current.has(job.id) && !activeStatuses.includes(job.status));
      return available.length === current.size ? current : new Set(available.map(job => job.id));
    });
  }, [jobs, activeStatuses]);

  async function confirmDeletion() {
    dialog.current?.close();
    if (blocked || !selectedIds.length) return;
    setDeleting(true);
    setIssue('');
    setNotice('');
    try {
      const { deleted, failures } = await onDelete(selectedIds);
      if (deleted.length) {
        setChecked(current => {
          const next = new Set(current);
          deleted.forEach(id => next.delete(id));
          return next;
        });
        setNotice(`Deleted ${deleted.length} ${deleted.length === 1 ? 'job' : 'jobs'}.`);
      }
      if (failures.length) {
        setIssue(`${failures.length} ${failures.length === 1 ? 'job could' : 'jobs could'} not be deleted. ${[...new Set(failures)].join(' ')}`);
      }
    } finally {
      setDeleting(false);
    }
  }

  return (
    <section className="history" aria-label={title}>
      <div className="history-heading">
        <h2>{title}</h2>
        <div className="history-actions">
          <span aria-live="polite">{selectedIds.length ? `${selectedIds.length} selected` : `${jobs.length} ${jobs.length === 1 ? 'run' : 'runs'}`}</span>
          <button type="button" className="button button-small delete-button" disabled={blocked || !selectedIds.length}
            onClick={() => dialog.current?.showModal()}>{deleting ? 'Deleting…' : 'Delete'}</button>
        </div>
      </div>
      {jobs.length ? <ul>{jobs.map(job => {
        const name = jobName(job);
        const date = shortDate.format(new Date(job.createdAt));
        const active = activeStatuses.includes(job.status);
        return (
          <li className="history-entry" key={job.id}>
            <label className="history-check" title={active ? 'Available for deletion after the job stops' : undefined}>
              <input type="checkbox" checked={!active && checked.has(job.id)} disabled={blocked || active}
                aria-label={`Select ${name} from ${date} for deletion`} onChange={event => {
                  const isChecked = event.currentTarget.checked;
                  setChecked(current => {
                    const next = new Set(current);
                    if (isChecked) next.add(job.id);
                    else next.delete(job.id);
                    return next;
                  });
                }} />
            </label>
            <button className="history-row" type="button" disabled={blocked || job.status === 'deleting'}
              aria-pressed={selected === job.id} onClick={() => onSelect(job.id)}>
              <span className="history-file"><strong>{name}</strong><small>{date}</small></span>
              <span className="history-estimate">{jobEstimate(job)}</span>
              <JobBadge status={job.status} label={statusLabels[job.status]} />
            </button>
          </li>
        );
      })}</ul> : <p className="empty-history">{empty}</p>}
      {notice && <p className="history-message hint" role="status">{notice}</p>}
      {issue && <p className="history-message banner" role="alert">{issue}</p>}
      <dialog className="delete-dialog" ref={dialog} aria-labelledby={dialogLabel} aria-describedby={dialogDescription}>
        <h2 id={dialogLabel}>Delete {selectedIds.length} {selectedIds.length === 1 ? 'job' : 'jobs'}?</h2>
        <p id={dialogDescription}>This permanently removes the selected jobs and their saved uploads, artifacts, prompts, and settings from this studio.</p>
        <div className="history-actions">
          <button type="button" className="button" autoFocus onClick={() => dialog.current?.close()}>Cancel</button>
          <button type="button" className="button delete-button" disabled={blocked || !selectedIds.length} onClick={confirmDeletion}>Delete</button>
        </div>
      </dialog>
    </section>
  );
}
