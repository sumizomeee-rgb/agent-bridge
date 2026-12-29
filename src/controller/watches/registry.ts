import type { DatabaseSync } from 'node:sqlite';
import type { Watch } from './protocol.js';

/** Shares the controller transaction with tool receipts and the durable wake queue. */
export class WatchRegistry {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS controller_watches (
      id TEXT PRIMARY KEY, status TEXT NOT NULL, due INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS controller_watch_due ON controller_watches(status,due);
      CREATE TABLE IF NOT EXISTS controller_watch_events (
        watch_id TEXT NOT NULL, event_id TEXT NOT NULL, PRIMARY KEY(watch_id,event_id));`);
  }
  get(id: string): Watch | undefined {
    const row = this.db.prepare('SELECT body FROM controller_watches WHERE id=?').get(id);
    return row ? JSON.parse(String(row.body)) : undefined;
  }
  list(all = false): Watch[] {
    return this.db.prepare('SELECT body FROM controller_watches ' + (all ? '' : "WHERE status IN ('active','preparing') ") +
      'ORDER BY rowid DESC').all().map(row => JSON.parse(String(row.body)));
  }
  due(now: number): Watch[] {
    return this.db.prepare("SELECT body FROM controller_watches WHERE status IN ('active','preparing') AND due<=? ORDER BY due,rowid LIMIT 64")
      .all(now).map(row => JSON.parse(String(row.body)));
  }
  save(w: Watch): void {
    this.db.prepare(`INSERT INTO controller_watches VALUES(?,?,?,?) ON CONFLICT(id)
      DO UPDATE SET status=excluded.status,due=excluded.due,body=excluded.body`)
      .run(w.id, w.status, Math.min(w.next, w.expiresAt ?? Infinity), JSON.stringify(w));
  }
  claim(id: string, event: string): boolean {
    return this.db.prepare('INSERT OR IGNORE INTO controller_watch_events VALUES(?,?)').run(id, event).changes === 1;
  }
  forgetEvents(id: string): void {
    this.db.prepare('DELETE FROM controller_watch_events WHERE watch_id=?').run(id);
  }
}
