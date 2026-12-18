import { randomUUID } from 'node:crypto';
import path from 'node:path';
import Database from 'better-sqlite3';
import { devoraHome, ensureDir } from '../config.js';

export interface Session {
  id: string;
  repo: string;
  title: string;
  cortexSession: string | null;
  /** Cost already counted for the CORTEX transcript; resumed results include it again. */
  cortexCost: number;
  created: string;
}

export class Store {
  private db: Database.Database;

  constructor(file = path.join(ensureDir(devoraHome()), 'devora.db')) {
    this.db = new Database(file);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, repo TEXT, title TEXT,
        cortexSession TEXT, cortexCost REAL DEFAULT 0, created TEXT);
      CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, sessionId TEXT, branch TEXT,
        request TEXT, state TEXT, cost REAL DEFAULT 0, created TEXT);
      CREATE TABLE IF NOT EXISTS audit(time TEXT, sessionId TEXT, kind TEXT, detail TEXT, decision TEXT);
      CREATE TABLE IF NOT EXISTS secrets(scope TEXT, name TEXT, PRIMARY KEY(scope, name));
    `);
  }

  createSession(repo: string): Session {
    const session: Session = {
      id: randomUUID().slice(0, 8), repo, title: '', cortexSession: null, cortexCost: 0,
      created: new Date().toISOString(),
    };
    this.db.prepare(`INSERT INTO sessions VALUES (@id,@repo,@title,@cortexSession,@cortexCost,@created)`).run(session);
    return session;
  }

  saveSession(s: Session): void {
    this.db.prepare(`UPDATE sessions SET title=@title, cortexSession=@cortexSession, cortexCost=@cortexCost WHERE id=@id`).run(s);
  }

  sessions(repo?: string): Session[] {
    const sql = `SELECT * FROM sessions ${repo ? 'WHERE repo = ?' : ''} ORDER BY created DESC`;
    return this.db.prepare(sql).all(...(repo ? [repo] : [])) as Session[];
  }

  session(id: string): Session | undefined {
    return this.db.prepare(`SELECT * FROM sessions WHERE id = ?`).get(id) as Session | undefined;
  }

  createTask(sessionId: string, branch: string, request: string): string {
    const id = randomUUID().slice(0, 8);
    this.db.prepare(`INSERT INTO tasks VALUES (?,?,?,?,?,0,?)`)
      .run(id, sessionId, branch, request, 'planning', new Date().toISOString());
    return id;
  }

  updateTask(id: string, state: string, cost: number): void {
    this.db.prepare(`UPDATE tasks SET state = ?, cost = ? WHERE id = ?`).run(state, cost, id);
  }

  audit(sessionId: string, kind: string, detail: string, decision: string): void {
    this.db.prepare(`INSERT INTO audit VALUES (?,?,?,?,?)`)
      .run(new Date().toISOString(), sessionId, kind, detail, decision);
  }

  addSecretName(scope: string, name: string): void {
    this.db.prepare(`INSERT OR IGNORE INTO secrets VALUES (?,?)`).run(scope, name);
  }

  removeSecretName(scope: string, name: string): void {
    this.db.prepare(`DELETE FROM secrets WHERE scope = ? AND name = ?`).run(scope, name);
  }

  secretNames(scope: string): string[] {
    return (this.db.prepare(`SELECT name FROM secrets WHERE scope = ? ORDER BY name`).all(scope) as { name: string }[])
      .map((row) => row.name);
  }

  close(): void {
    this.db.close();
  }
}
