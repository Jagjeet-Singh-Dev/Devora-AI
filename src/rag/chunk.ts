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

const GRAMMARS: Record<string, string> = {
  '.php': 'tree-sitter-php/tree-sitter-php.wasm',
  '.js': 'tree-sitter-javascript/tree-sitter-javascript.wasm',
  '.jsx': 'tree-sitter-javascript/tree-sitter-javascript.wasm',
  '.mjs': 'tree-sitter-javascript/tree-sitter-javascript.wasm',
  '.cjs': 'tree-sitter-javascript/tree-sitter-javascript.wasm',
  '.ts': 'tree-sitter-typescript/tree-sitter-typescript.wasm',
  '.mts': 'tree-sitter-typescript/tree-sitter-typescript.wasm',
  '.cts': 'tree-sitter-typescript/tree-sitter-typescript.wasm',
  '.tsx': 'tree-sitter-typescript/tree-sitter-tsx.wasm',
};

const CLASS = /^((abstract_)?class|interface|trait|enum)_declaration$|^class$/;
const FUNCTION = /^(method_declaration|function_definition|method_definition|(generator_)?function_declaration)$/;
const FUNCTION_VALUE = /^(arrow_function|function_expression|generator_function)$/;

const parsers = new Map<string, Promise<Parser>>();

function parserFor(grammar: string): Promise<Parser> {
  let parser = parsers.get(grammar);
  if (!parser) {
    parser = (async () => {
      await Parser.init();
      const created = new Parser();
      created.setLanguage(await Language.load(createRequire(import.meta.url).resolve(grammar)));
      return created;
    })();
    parsers.set(grammar, parser);
  }
  return parser;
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

/** Code is split by function and class; other files by line windows. */
export async function chunkFile(file: string, source: string): Promise<Chunk[]> {
  const lines = source.split('\n');
  const grammar = GRAMMARS[path.extname(file)];
  const tree = grammar ? (await parserFor(grammar)).parse(source) : null;
  if (!tree) return windows(lines, 1, lines.length, '');

  // The innermost function or class that owns each line.
  const owners: ({ symbol: string } | undefined)[] = new Array(lines.length);
  const claim = (node: Node, symbol: string) => {
    const owner = { symbol };
    for (let row = node.startPosition.row; row <= node.endPosition.row; row++) owners[row] = owner;
  };
  const walk = (node: Node, scope: string) => {
    const name = node.childForFieldName('name')?.text ?? '';
    const symbol = scope && name ? `${scope}::${name}` : name;
    const value = node.childForFieldName('value');
    if (FUNCTION.test(node.type) || (value && FUNCTION_VALUE.test(value.type))) {
      claim(node, symbol);
      return;
    }
    const isClass = CLASS.test(node.type) && !!name;
    if (isClass) claim(node, name);
    for (const child of node.namedChildren) if (child) walk(child, isClass ? name : scope);
  };
  walk(tree.rootNode, '');
  tree.delete();

  const chunks: Chunk[] = [];
  let from = 0;
  for (let row = 1; row <= lines.length; row++) {
    if (row < lines.length && owners[row] === owners[from]) continue;
    chunks.push(...windows(lines, from + 1, row, owners[from]?.symbol ?? ''));
    from = row;
  }
  return chunks;
}
