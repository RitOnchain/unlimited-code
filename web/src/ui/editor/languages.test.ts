import { describe, expect, it } from 'vitest';
import { LANGUAGES, languageName, languageOf } from './languages';
import type { LanguageId } from './languages';
import { loadLanguage } from './loadLanguage';

describe('languageOf', () => {
  it('picks the language from the extension', () => {
    const cases: [string, LanguageId][] = [
      ['src/main.js', 'javascript'],
      ['lib/mod.mjs', 'javascript'],
      ['src/App.jsx', 'jsx'],
      ['src/contracts.ts', 'typescript'],
      ['src/ui/App.tsx', 'tsx'],
      ['tools/run.py', 'python'],
      ['index.html', 'html'],
      ['styles/main.css', 'css'],
      ['styles/theme.scss', 'scss'],
      ['package.json', 'json'],
      ['tsconfig.jsonc', 'json'],
      ['README.md', 'markdown'],
      ['crates/edit/src/lib.rs', 'rust'],
      ['native/add.c', 'c'],
      ['native/add.cpp', 'cpp'],
      ['Main.java', 'java'],
      ['cmd/main.go', 'go'],
      ['index.php', 'php'],
      ['schema.sql', 'sql'],
      ['icon.svg', 'xml'],
      ['.github/workflows/ci.yml', 'yaml'],
      ['scripts/build.sh', 'shell'],
      ['Cargo.toml', 'toml'],
      ['app.rb', 'ruby'],
      ['App.swift', 'swift'],
      ['Main.kt', 'kotlin'],
      ['init.lua', 'lua'],
      ['run.pl', 'perl'],
      ['Program.cs', 'csharp'],
    ];
    for (const [path, id] of cases) expect([path, languageOf(path)]).toEqual([path, id]);
  });

  it('does not care about the case of the extension', () => {
    expect(languageOf('SRC/APP.TSX')).toBe('tsx');
    expect(languageOf('Notes.MD')).toBe('markdown');
  });

  it('knows files that are named, not suffixed', () => {
    expect(languageOf('Dockerfile')).toBe('dockerfile');
    expect(languageOf('docker/Dockerfile.dev')).toBe('dockerfile');
    expect(languageOf('api.dockerfile')).toBe('dockerfile');
    expect(languageOf('Gemfile')).toBe('ruby');
    expect(languageOf('CMakeLists.txt')).toBe('cmake');
    expect(languageOf('.env')).toBe('properties');
    expect(languageOf('.env.local')).toBe('properties');
    expect(languageOf('.zshrc')).toBe('shell');
  });

  it('uses only the file name, never a folder', () => {
    expect(languageOf('app.js/README')).toBeNull();
    expect(languageOf('src.py/notes.txt')).toBeNull();
  });

  it('returns null for plain text and unknown kinds', () => {
    expect(languageOf('LICENSE')).toBeNull();
    expect(languageOf('notes.txt')).toBeNull();
    expect(languageOf('.gitignore')).toBeNull();
    expect(languageOf('photo.png')).toBeNull();
    expect(languageOf('archive.unknownext')).toBeNull();
    expect(languageOf('')).toBeNull();
  });
});

describe('languageName', () => {
  it('names the language for people', () => {
    expect(languageName('a.tsx')).toBe('TypeScript JSX');
    expect(languageName('a.cs')).toBe('C#');
    expect(languageName('LICENSE')).toBe('Plain text');
  });
});

describe('loadLanguage', () => {
  it('has a grammar for every language that can be detected', async () => {
    const ids = Object.keys(LANGUAGES) as LanguageId[];
    const loaded = await Promise.all(ids.map((id) => loadLanguage(id).then((extension) => [id, extension] as const)));
    for (const [id, extension] of loaded) expect([id, extension !== null && typeof extension === 'object']).toEqual([id, true]);
  });

  it('gives back the same grammar the second time', async () => {
    expect(await loadLanguage('json')).toBe(await loadLanguage('json'));
  });
});
