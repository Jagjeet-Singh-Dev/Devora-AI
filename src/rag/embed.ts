import type { Config } from '../config.js';

export type Embedder = (texts: string[], kind: 'document' | 'query') => Promise<number[][]>;

export const ollamaEmbedder = (config: Config): Embedder => async (texts, kind) => {
  // nomic-embed-text expects a task prefix.
  const prefix = config.embeddingModel.startsWith('nomic') ? `search_${kind}: ` : '';
  const response = await fetch(`${config.ollamaUrl}/api/embed`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: config.embeddingModel, input: texts.map((text) => prefix + text), truncate: true }),
  });
  if (!response.ok) throw new Error(`Ollama returned ${response.status}: ${await response.text()}`);
  return ((await response.json()) as { embeddings: number[][] }).embeddings;
};
