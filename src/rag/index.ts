import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { git } from '../harness/git.js';
import { checkPath } from '../harness/files.js';
import { chunkFile, type Chunk } from './chunk.js';
import type { Embedder } from './embed.js';

export type Summarizer = (chunks: (Chunk & { path: string })[]) => Promise<string[]>;

export interface Hit {
  path: string;
  start: number;
  end: number;
  symbol: string;
  summary: string;
}

const SKIP = /(^|\/)(\.devora|vendor|node_modules|dist|build|\.git|storage\/framework|tests\/_devora)\//;
const BINARY = /\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|woff2?|ttf|eot|mp[34]|sqlite|phar|lock|min\.(js|css)|map)$/i;

/** Files that may be read, searched and indexed. */
export function repoFiles(root: string): string[] {
  const listed = git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0');
  return listed.filter((file) => {
    if (!file || SKIP.test(file) || BINARY.test(file)) return false;
    try {
      checkPath(root, file, 'read');
      return statSync(path.join(root, file)).size < 500_000;
    } catch {
      return false;
    }
  });
}

export class RepoIndex {
  private db: Database.Database;

  constructor(private root: string, file: string) {
    this.db = new Database(file);
    sqliteVec.load(this.db);
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY, hash TEXT);
      CREATE TABLE IF NOT EXISTS chunks(id INTEGER PRIMARY KEY, path TEXT, start INTEGER, end INTEGER,
        symbol TEXT, summary TEXT DEFAULT '', text TEXT, embedded INTEGER DEFAULT 0);
      CREATE INDEX IF NOT EXISTS chunks_path ON chunks(path);
      CREATE VIRTUAL TABLE IF NOT EXISTS words USING fts5(path, symbol, summary, text);
    `);
  }

  private hasVectors(): boolean {
    return !!this.db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'vectors'`).get();
  }

  private hash = (file: string) => createHash('sha256').update(readFileSync(path.join(this.root, file))).digest('hex');

  /** Files that are new or changed since they were indexed, and indexed files that are gone. */
  stale(): { changed: string[]; removed: string[] } {
    const known = new Map((this.db.prepare(`SELECT path, hash FROM files`).all() as { path: string; hash: string }[])
      .map((row) => [row.path, row.hash]));
    const files = repoFiles(this.root);
    const changed = files.filter((file) => known.get(file) !== this.hash(file));
    const current = new Set(files);
    return { changed, removed: [...known.keys()].filter((file) => !current.has(file)) };
  }

  isEmpty(): boolean {
    return !this.db.prepare(`SELECT 1 FROM files LIMIT 1`).get();
  }

  private remove(file: string): void {
    for (const { id } of this.db.prepare(`SELECT id FROM chunks WHERE path = ?`).all(file) as { id: number }[]) {
      this.db.prepare(`DELETE FROM words WHERE rowid = ?`).run(id);
      if (this.hasVectors()) this.db.prepare(`DELETE FROM vectors WHERE rowid = ?`).run(BigInt(id));
    }
    this.db.prepare(`DELETE FROM chunks WHERE path = ?`).run(file);
    this.db.prepare(`DELETE FROM files WHERE path = ?`).run(file);
  }

  async update(options: { summarize?: Summarizer; embed?: Embedder; warn?: (message: string) => void } = {}) {
    const { changed, removed } = this.stale();
    removed.forEach((file) => this.remove(file));

    for (const file of changed) {
      const source = readFileSync(path.join(this.root, file), 'utf8');
      if (source.includes('\0')) continue;
      const chunks = (await chunkFile(file, source)).map((chunk) => ({ ...chunk, path: file }));
      let summaries: string[] = [];
      try {
        summaries = chunks.length && options.summarize ? await options.summarize(chunks) : [];
      } catch (error) {
        options.warn?.(`No summaries for ${file}: ${(error as Error).message}`);
      }
      this.db.transaction(() => {
        this.remove(file);
        chunks.forEach((chunk, i) => {
          const summary = summaries[i] ?? '';
          const { lastInsertRowid } = this.db
            .prepare(`INSERT INTO chunks(path, start, end, symbol, summary, text) VALUES (?,?,?,?,?,?)`)
            .run(file, chunk.start, chunk.end, chunk.symbol, summary, chunk.text);
          this.db.prepare(`INSERT INTO words(rowid, path, symbol, summary, text) VALUES (?,?,?,?,?)`)
            .run(lastInsertRowid, file, chunk.symbol, summary, chunk.text);
        });
        this.db.prepare(`INSERT INTO files VALUES (?,?)`).run(file, this.hash(file));
      })();
    }

    if (options.embed) await this.embedPending(options.embed, options.warn);
    return { changed: changed.length, removed: removed.length };
  }

  /** Embeds whatever has no vector yet, so a run without Ollama is completed later. */
  private async embedPending(embed: Embedder, warn?: (message: string) => void): Promise<void> {
    const pending = this.db.prepare(`SELECT id, path, symbol, summary, text FROM chunks WHERE embedded = 0 LIMIT 32`);
    for (;;) {
      const rows = pending.all() as { id: number; path: string; symbol: string; summary: string; text: string }[];
      if (!rows.length) return;
      let vectors: number[][];
      try {
        vectors = await embed(rows.map((r) => `${r.path} ${r.symbol}\n${r.summary}\n${r.text}`.slice(0, 6000)), 'document');
      } catch (error) {
        warn?.(`Embeddings unavailable, using keyword search only: ${(error as Error).message}`);
        return;
      }
      this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS vectors USING vec0(embedding float[${vectors[0]!.length}])`);
      this.db.transaction(() => {
        rows.forEach((row, i) => {
          this.db.prepare(`INSERT INTO vectors(rowid, embedding) VALUES (?,?)`).run(BigInt(row.id), new Float32Array(vectors[i]!));
          this.db.prepare(`UPDATE chunks SET embedded = 1 WHERE id = ?`).run(row.id);
        });
      })();
    }
  }

  /** Keyword and vector results merged by reciprocal rank. */
  async search(query: string, embed?: Embedder, limit = 8): Promise<Hit[]> {
    const scores = new Map<number, number>();
    const add = (ids: number[]) => ids.forEach((id, rank) => scores.set(id, (scores.get(id) ?? 0) + 1 / (60 + rank)));

    const terms = query.match(/\w+/g);
    if (terms) {
      const match = terms.map((term) => `"${term}"`).join(' OR ');
      add((this.db.prepare(`SELECT rowid AS id FROM words WHERE words MATCH ? ORDER BY rank LIMIT 30`).all(match) as { id: number }[]).map((r) => r.id));
    }
    if (embed && this.hasVectors()) {
      try {
        const [vector] = await embed([query], 'query');
        add((this.db.prepare(`SELECT rowid AS id FROM vectors WHERE embedding MATCH ? AND k = 30 ORDER BY distance`)
          .all(new Float32Array(vector!)) as { id: number }[]).map((r) => r.id));
      } catch {
        // keyword results still apply
      }
    }
    const best = [...scores].sort((a, b) => b[1] - a[1]).slice(0, limit);
    const get = this.db.prepare(`SELECT path, start, end, symbol, summary FROM chunks WHERE id = ?`);
    return best.map(([id]) => get.get(id) as Hit);
  }

  close(): void {
    this.db.close();
  }
}

/** Literal text search over live files, for finding callers. */
export function findText(root: string, needle: string, limit = 60): string[] {
  const found: string[] = [];
  for (const file of repoFiles(root)) {
    const lines = readFileSync(path.join(root, file), 'utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (lines[i]!.includes(needle)) found.push(`${file}:${i + 1}: ${lines[i]!.trim().slice(0, 200)}`);
      if (found.length >= limit) return found;
    }
  }
  return found;
}
