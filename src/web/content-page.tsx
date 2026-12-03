import { useEffect, useId, useRef, useState } from 'react';
import { contentKinds } from '../shared/content.ts';
import type { ContentItem } from '../shared/content.ts';
import { api, DeleteDialog, deleteItems, StudioHeader } from './studio-ui.tsx';

export const sectionNames = { artifacts: 'Artifacts', uploads: 'Uploads', downloads: 'Downloads' } as const;
const emptyText = { artifacts: 'No artifacts yet.', uploads: 'No uploads yet.', downloads: 'No downloads yet.' } as const;

export function VideoThumbnail({ url }: { url: string }) {
  const video = useRef<HTMLVideoElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const element = video.current;
    if (!element) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      setVisible(true);
      observer.disconnect();
    }, { rootMargin: '160px' });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return <video ref={video} src={visible ? url + '#t=0.001' : undefined} preload="metadata" muted playsInline aria-hidden="true" />;
}

function ContentTile({ item, checked, busy, onCheck, onOpen }: {
  item: ContentItem;
  checked: boolean;
  busy: boolean;
  onCheck: (checked: boolean) => void;
  onOpen: () => void;
}) {
  const isVideo = item.contentType.startsWith('video/');
  return (
    <li className="content-tile">
      {item.status === 'ready'
        ? <button className="content-thumbnail" type="button" aria-label={'Preview ' + item.name} disabled={busy} onClick={onOpen}>
            {isVideo ? <VideoThumbnail url={item.url} /> : <img src={item.url} loading="lazy" alt="" />}
            {isVideo && <span aria-hidden="true" className="content-play">▶</span>}
          </button>
        : <div className="content-thumbnail content-pending">Deletion pending</div>}
      <div className="content-file-name" title={item.name}>{item.name}</div>
      <div className="content-tile-actions">
        <label className="history-check">
          <input type="checkbox" aria-label={'Select ' + item.name + ' for deletion'} checked={checked} disabled={busy}
            onChange={event => onCheck(event.currentTarget.checked)} />
        </label>
        {item.status === 'ready' && <a href={item.downloadUrl} className="button button-small download" aria-label={'Download ' + item.name}>Download</a>}
      </div>
    </li>
  );
}

export function ContentPage() {
  const [items, setItems] = useState<ContentItem[]>();
  const [checked, setChecked] = useState(() => new Set<string>());
  const [previewId, setPreviewId] = useState<string>();
  const [networkIssue, setNetworkIssue] = useState('');
  const [deleteIssue, setDeleteIssue] = useState('');
  const [notice, setNotice] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [revision, setRevision] = useState(0);
  const currentRevision = useRef(0);
  const previewDialog = useRef<HTMLDialogElement>(null);
  const deleteDialog = useRef<HTMLDialogElement>(null);
  const previewTitle = useId();
  const preview = items?.find(item => item.id === previewId && item.status === 'ready');
  const selected = items?.filter(item => checked.has(item.id)).map(item => item.id) ?? [];

  useEffect(() => {
    let mounted = true;
    let fetching = false;
    async function refresh() {
      if (fetching) return;
      fetching = true;
      try {
        const result = await api<ContentItem[]>('content');
        if (!mounted || revision !== currentRevision.current) return;
        setItems(result);
        setNetworkIssue('');
      } catch (error) {
        if (mounted && revision === currentRevision.current) {
          setNetworkIssue(error instanceof Error ? error.message : 'Could not load Content.');
        }
      } finally {
        fetching = false;
      }
    }
    void refresh();
    const interval = window.setInterval(() => { if (!document.hidden) void refresh(); }, 2000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      mounted = false;
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [revision]);

  useEffect(() => {
    if (previewId && !preview) previewDialog.current?.close();
  }, [preview, previewId]);

  function checkItem(id: string, next: boolean) {
    setChecked(current => {
      const selection = new Set(current);
      if (next) selection.add(id);
      else selection.delete(id);
      return selection;
    });
  }

  async function confirmDeletion() {
    deleteDialog.current?.close();
    if (!selected.length || deleting) return;
    setDeleting(true);
    setDeleteIssue('');
    setNotice('');
    try {
      const result = await deleteItems('content', selected);
      const removed = new Set(result.deleted);
      setRevision(++currentRevision.current);
      setItems(current => current?.filter(item => !removed.has(item.id)));
      setChecked(current => new Set([...current].filter(id => !removed.has(id))));
      if (removed.size) setNotice(`Deleted ${removed.size} ${removed.size === 1 ? 'item' : 'items'}.`);
      if (result.failures.length) {
        setDeleteIssue(`${result.failures.length} ${result.failures.length === 1 ? 'item could' : 'items could'} not be deleted. ${[...new Set(result.failures)].join(' ')}`);
      }
    } finally {
      setDeleting(false);
    }
  }

  return (
    <>
      <StudioHeader active="/content" />
      <main className="shell content-page">
        <div className="workspace-heading">
          <h1>Content</h1>
          <div className="history-actions">
            {selected.length > 0 && <span className="hint" aria-live="polite">{selected.length} selected</span>}
            <button type="button" className="button delete-button" disabled={deleting || !selected.length}
              onClick={() => deleteDialog.current?.showModal()}>{deleting ? 'Deleting…' : 'Delete'}</button>
          </div>
        </div>
        {networkIssue && <p className="banner" role="alert">{networkIssue}</p>}
        {deleteIssue && <p className="banner" role="alert">{deleteIssue}</p>}
        {notice && <p className="hint" role="status">{notice}</p>}
        {!items && !networkIssue && <p className="hint" role="status">Loading Content…</p>}
        {items && contentKinds.map(kind => {
          const section = items.filter(item => item.kind === kind);
          return (
            <section className="content-section" key={kind} aria-label={sectionNames[kind]}>
              <h2>{sectionNames[kind]}</h2>
              {section.length === 0 ? <p className="hint">{emptyText[kind]}</p>
                : <ul className="content-grid" role="list">{section.map(item => (
                    <ContentTile key={item.id} item={item} busy={deleting} checked={checked.has(item.id)}
                      onCheck={next => checkItem(item.id, next)} onOpen={() => {
                        setPreviewId(item.id);
                        previewDialog.current?.showModal();
                      }} />
                  ))}</ul>}
            </section>
          );
        })}
        <dialog className="content-preview" ref={previewDialog} aria-labelledby={previewTitle} onClose={() => setPreviewId(undefined)}>
          <div className="content-preview-header">
            <h2 id={previewTitle}>{preview?.name ?? 'Preview'}</h2>
            <button className="button" type="button" autoFocus onClick={() => previewDialog.current?.close()}>Close</button>
          </div>
          {preview && (preview.contentType.startsWith('video/')
            ? <video controls playsInline preload="metadata" src={preview.url} aria-label={preview.name} />
            : <img src={preview.url} alt={preview.name} />)}
        </dialog>
        <DeleteDialog dialog={deleteDialog} title={`Delete ${selected.length} ${selected.length === 1 ? 'item' : 'items'}?`}
          description="This permanently removes the selected copies from Content. Job copies are managed in job history."
          disabled={deleting || !selected.length} onConfirm={confirmDeletion} />
      </main>
    </>
  );
}
