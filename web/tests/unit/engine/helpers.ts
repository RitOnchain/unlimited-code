/** Shared by the engine tests: loads the language-neutral vectors and the recorded provider fixtures. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export interface VectorCase {
  name: string;
  fn: string;
  in: Record<string, unknown>;
  out: unknown;
}

export interface VectorFile {
  module: string;
  cases: VectorCase[];
}

const read = (relative: string): string => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

/** web/tests/vectors/<module>.json. The Rattle port runs the same file. */
export function loadVectors(module: string): VectorFile {
  return JSON.parse(read(`../../vectors/${module}.json`)) as VectorFile;
}

/** web/tests/fixtures/<name>: a stream or error body recorded from a real provider. */
export function fixture(name: string): string {
  return read(`../../fixtures/${name}`);
}

/** A small fixed-seed generator, so the property checks are the same on every run. */
export function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/** An integer in [0, n). */
export function pick(rnd: () => number, n: number): number {
  return Math.floor(rnd() * n);
}

/** Cuts `text` into pieces whose sizes come from `sizes`, used round and round. */
export function chunksOf(text: string, sizes: number[]): string[] {
  const out: string[] = [];
  let at = 0;
  let i = 0;
  while (at < text.length) {
    const size = Math.max(1, sizes[i % sizes.length]!);
    out.push(text.slice(at, at + size));
    at += size;
    i++;
  }
  return out;
}
