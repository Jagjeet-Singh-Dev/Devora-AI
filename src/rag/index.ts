import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { connect, type Connection, type Table } from '@lancedb/lancedb';
import { rgPath } from '@vscode/ripgrep';
import { ensureDir } from '../config.js';
import { checkPath } from '../harness/files.js';
import { git } from '../harness/git.js';
import { redact } from '../harness/redact.js';
import { chunkFile } from './chunk.js';
import type { Embedder } from './embed.js';

export interface Hit {
  path: string;
  start: number;
  end: number;
  symbol: string;
}

export interface IndexStatus {
  files: number;
  chunks: number;
  updated: string;
  changed: string[];
  removed: string[];
}

interface Manifest {
  model: string;
  updated: string;
  files: Record<string, { hash: string; chunks: number }>;
}

const SKIP = /(^|\/)(\.devora|\.git|vendor|node_modules|bower_components|jspm_packages|\.venv|venv|__pycache__|\.next|\.nuxt|coverage|dist|build|storage\/framework|tests\/_devora)\//;
const BINARY = /\.(png|jpe?g|gif|webp|avif|bmp|tiff?|ico|pdf|docx?|xlsx?|pptx?|zip|gz|bz2|xz|7z|rar|tar|jar|war|class|so|dll|exe|bin|o|a|pyc|wasm|woff2?|ttf|otf|eot|mp[34]|mov|avi|wav|sqlite|db|phar|lock|min\.(js|css)|map)$/i;
const LOCKFILE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml)$/;
const BATCH = 32;

/** Files that may be read, searched and indexed. */
export function repoFiles(root: string): string[] {
  const list = (...args: string[]) => git(root, ['ls-files', '-z', '--exclude-standard', ...args]).split('\0');
  // Tracked files that .gitignore matches are skipped too.
  const ignored = new Set(list('--cached', '--ignored'));
  return list('--cached', '--others').filter((file) => {
    if (!file || ignored.has(file) || SKIP.test(file) || BINARY.test(file) || LOCKFILE.test(file)) return false;
    try {
      checkPath(root, file, 'read');
      return statSync(path.join(root, file)).size < 500_000;
    } catch {
      return false;
    }
  });
}

/** Text that must not be stored in the index: binary content or something that looks like a key. */
const unsafe = (source: string) => source.includes('\0') || redact(source) !== source;

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;

/** One LanceDB table of chunks, plus a manifest of the file hashes it was built from. */
export class RepoIndex {
  private connection?: Promise<Connection>;

  constructor(private root: string, private dir: string, private embed: Embedder, private model = '') {}

  private get manifestFile(): string {
    return path.join(this.dir, 'manifest.json');
  }

  private manifest(): Manifest {
    if (existsSync(this.manifestFile)) return JSON.parse(readFileSync(this.manifestFile, 'utf8'));
    return { model: this.model, updated: '', files: {} };
  }

  private save(manifest: Manifest): void {
    ensureDir(this.dir);
    const temporary = `${this.manifestFile}.${process.pid}`;
    writeFileSync(temporary, JSON.stringify(manifest));
    renameSync(temporary, this.manifestFile);
  }

  private db(): Promise<Connection> {
    return (this.connection ??= connect(ensureDir(this.dir)));
  }

  private async table(): Promise<Table | undefined> {
    const db = await this.db();
    return (await db.tableNames()).includes('chunks') ? db.openTable('chunks') : undefined;
  }

  private read = (file: string) => readFileSync(path.join(this.root, file), 'utf8');
  private hash = (source: string) => createHash('sha256').update(source).digest('hex');

  /** Files that are new or changed since they were indexed, and indexed files that are gone. */
  stale(): { changed: string[]; removed: string[] } {
    const manifest = this.manifest();
    // Vectors from another model cannot be compared, so everything is stale.
    const known = manifest.model === this.model ? manifest.files : {};
    const files = repoFiles(this.root);
    const current = new Set(files);
    return {
      changed: files.filter((file) => known[file]?.hash !== this.hash(this.read(file))),
      removed: Object.keys(manifest.files).filter((file) => !current.has(file)),
    };
  }

  isEmpty(): boolean {
    return !Object.keys(this.manifest().files).length;
  }

  status(): IndexStatus {
    const manifest = this.manifest();
    const files = Object.values(manifest.files);
    return {
      files: files.length,
      chunks: files.reduce((sum, file) => sum + file.chunks, 0),
      updated: manifest.updated,
      ...this.stale(),
    };
  }

  /**
   * Re-indexes new and changed files and drops deleted ones. A file is recorded only once its
   * vectors are stored, so whatever failed is retried on the next run.
   */
  async update(warn: (message: string) => void = () => {}): Promise<{ indexed: string[]; removed: string[] }> {
    const { changed, removed } = this.stale();
    const indexed: string[] = [];
    if (!changed.length && !removed.length) return { indexed, removed };

    const manifest = this.manifest();
    let table = await this.table();
    if (manifest.model !== this.model) {
      if (table) await (await this.db()).dropTable('chunks');
      table = undefined;
      manifest.files = {};
      manifest.model = this.model;
    }
    const forget = async (file: string) => {
      // Saved first: if this run stops here, the file is simply indexed again.
      delete manifest.files[file];
      this.save(manifest);
      await table?.delete(`path = ${quote(file)}`);
    };
    for (const file of removed) await forget(file);

    for (const file of changed) {
      const source = this.read(file);
      const chunks = unsafe(source) ? [] : await chunkFile(file, source);
      const vectors: number[][] = [];
      try {
        for (let i = 0; i < chunks.length; i += BATCH) {
          const batch = chunks.slice(i, i + BATCH);
          vectors.push(...await this.embed(batch.map((c) => `${file} ${c.symbol}\n${c.text}`.slice(0, 6000)), 'document'));
        }
      } catch (error) {
        warn(`Embeddings unavailable, so the index is incomplete: ${(error as Error).message}`);
        break;
      }
      await forget(file);
      if (chunks.length) {
        const rows = chunks.map((c, i) => ({ path: file, start: c.start, end: c.end, symbol: c.symbol, text: c.text, vector: vectors[i]! }));
        if (table) await table.add(rows);
        else table = await (await this.db()).createTable('chunks', rows);
      }
      manifest.files[file] = { hash: this.hash(source), chunks: chunks.length };
      this.save(manifest);
      indexed.push(file);
    }

    manifest.updated = new Date().toISOString();
    this.save(manifest);
    await table?.optimize();
    return { indexed, removed };
  }

  /** Nearest chunks by meaning. Line numbers always match the live file. */
  async search(query: string, limit = 8): Promise<Hit[]> {
    const table = await this.table();
    if (!table) return [];
    const [vector] = await this.embed([query], 'query');
    const rows = (await table.vectorSearch(vector!).limit(limit * 2).toArray()) as Hit[];

    const files = this.manifest().files;
    const allowed = new Set(repoFiles(this.root));
    const hits = new Map<string, Hit>();
    for (const row of rows) {
      if (!allowed.has(row.path)) continue;
      let hit: Hit | undefined = { path: row.path, start: row.start, end: row.end, symbol: row.symbol };
      const source = this.read(row.path);
      if (files[row.path]?.hash !== this.hash(source)) {
        // The file changed since it was indexed: take the position from the live file, or drop the hit.
        const live = unsafe(source) ? undefined : (await chunkFile(row.path, source)).find((c) => row.symbol && c.symbol === row.symbol);
        hit = live && { path: row.path, start: live.start, end: live.end, symbol: live.symbol };
      }
      if (hit) hits.set(`${hit.path}:${hit.start}`, hit);
      if (hits.size === limit) break;
    }
    return [...hits.values()];
  }
}

/** Literal text search with ripgrep over the live files, for finding callers. */
export function findText(root: string, needle: string, limit = 60): string[] {
  const files = repoFiles(root);
  const found: string[] = [];
  // In groups, to stay within the command line length limit.
  for (let i = 0; i < files.length && found.length < limit; i += 500) {
    try {
      const output = execFileSync(rgPath, [
        '--no-config', '--fixed-strings', '--line-number', '--with-filename', '--no-heading', '--sort=path',
        '--max-columns=200', '--max-columns-preview', '-e', needle, '--', ...files.slice(i, i + 500),
      ], { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
      found.push(...output.split('\n').filter(Boolean));
    } catch (error) {
      if ((error as { status?: number }).status !== 1) throw error; // 1 means no match
    }
  }
  return found.slice(0, limit);
}
