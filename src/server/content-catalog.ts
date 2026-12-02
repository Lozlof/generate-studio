import type { DatabaseSync } from 'node:sqlite';
import type { ContentItem } from '../shared/content.ts';

export type StoredContent = Omit<ContentItem, 'url' | 'downloadUrl'> & { file: string };

export function openContentCatalog(db: DatabaseSync) {
  const select = 'SELECT id, kind, name, content_type AS contentType, created_at AS createdAt, status, file FROM content_items';
  const byId = db.prepare(select + ' WHERE id = ?');
  const all = db.prepare(select + ' ORDER BY created_at DESC, rowid DESC');
  const insert = db.prepare('INSERT INTO content_items (id, kind, name, content_type, created_at, status, file) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const deleting = db.prepare("UPDATE content_items SET status = 'deleting' WHERE id = ?");
  const pending = db.prepare("SELECT id FROM content_items WHERE status = 'deleting'");
  const remove = db.prepare("DELETE FROM content_items WHERE id = ? AND status = 'deleting'");
  const readCursor = db.prepare('SELECT cursor FROM content_import WHERE id = 1');
  const writeCursor = db.prepare('UPDATE content_import SET cursor = ? WHERE id = 1');

  return {
    get: (id: string) => byId.get(id) as StoredContent | undefined,
    list: () => all.all() as StoredContent[],
    beginDeletion: (id: string) => deleting.run(id),
    finishDeletion: (id: string) => remove.run(id),
    pendingDeletions: () => pending.all().map(row => String(row.id)),
    importCursor: () => String(readCursor.get()!.cursor),
    recordImport: (cursor: string) => writeCursor.run(cursor),
    commit(items: StoredContent[], update: () => void) {
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const item of items) {
          insert.run(item.id, item.kind, item.name, item.contentType, item.createdAt, item.status, item.file);
        }
        update();
        db.exec('COMMIT');
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}
