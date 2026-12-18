import { createRequire } from 'node:module';
import path from 'node:path';
import { Language, Parser, type Node } from 'web-tree-sitter';

export interface Chunk {
  start: number;
  end: number;
  symbol: string;
  text: string;
}

const WINDOW = 80;
let php: Promise<Parser> | undefined;

async function phpParser(): Promise<Parser> {
  php ??= (async () => {
    await Parser.init();
    const wasm = createRequire(import.meta.url).resolve('tree-sitter-php/tree-sitter-php.wasm');
    const parser = new Parser();
    parser.setLanguage(await Language.load(wasm));
    return parser;
  })();
  return php;
}

function windows(lines: string[], from: number, to: number, symbol: string): Chunk[] {
  const chunks: Chunk[] = [];
  for (let start = from; start <= to; start += WINDOW) {
    const end = Math.min(start + WINDOW - 1, to);
    const text = lines.slice(start - 1, end).join('\n');
    if (text.trim()) chunks.push({ start, end, symbol, text });
  }
  return chunks;
}

/** PHP is split by function and method; everything else, and leftovers, by line windows. */
export async function chunkFile(file: string, source: string): Promise<Chunk[]> {
  const lines = source.split('\n');
  if (path.extname(file) !== '.php') return windows(lines, 1, lines.length, '');

  const tree = (await phpParser()).parse(source);
  if (!tree) return windows(lines, 1, lines.length, '');

  const units: { start: number; end: number; symbol: string }[] = [];
  const walk = (node: Node, owner: string) => {
    const name = node.childForFieldName('name')?.text ?? '';
    if (node.type === 'method_declaration' || node.type === 'function_definition') {
      units.push({ start: node.startPosition.row + 1, end: node.endPosition.row + 1, symbol: owner ? `${owner}::${name}` : name });
      return;
    }
    const next = /^(class|interface|trait|enum)_declaration$/.test(node.type) ? name : owner;
    for (const child of node.namedChildren) if (child) walk(child, next);
  };
  walk(tree.rootNode, '');
  tree.delete();

  const chunks: Chunk[] = [];
  let next = 1;
  for (const unit of units.sort((a, b) => a.start - b.start)) {
    if (unit.start > next) chunks.push(...windows(lines, next, unit.start - 1, ''));
    chunks.push(...windows(lines, unit.start, unit.end, unit.symbol));
    next = unit.end + 1;
  }
  if (next <= lines.length) chunks.push(...windows(lines, next, lines.length, ''));
  return chunks;
}
