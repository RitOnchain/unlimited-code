/** Reads what was typed in the GitHub import field, to check it before the import starts and to name it in messages. */

export interface RepoRef {
  owner: string;
  repo: string;
  /** a branch, tag or commit when the text names one */
  ref?: string;
}

const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;

/** Accepts "owner/repo", "owner/repo@branch", a github.com link (with or without /tree/branch) and the git@ form. */
export function parseRepo(typed: string): RepoRef | null {
  let text = typed.trim();
  if (!text) return null;
  let ref: string | undefined;
  const ssh = /^git@github\.com:(.+)$/i.exec(text);
  if (ssh) text = ssh[1]!;
  else if (/^(https?:\/\/)?(www\.)?github\.com\//i.test(text)) text = text.replace(/^(https?:\/\/)?(www\.)?github\.com\//i, '');
  else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) || /^[\w.-]+\.[a-z]{2,}\//i.test(text)) return null; // a link to some other site
  text = text.replace(/[?#].*$/, '').replace(/\/+$/, '');
  const at = text.indexOf('@');
  if (at > 0) {
    ref = text.slice(at + 1) || undefined;
    text = text.slice(0, at);
  }
  const parts = text.split('/');
  if (parts.length < 2) return null;
  const owner = parts[0]!;
  const repo = parts[1]!.replace(/\.git$/i, '');
  if ((parts[2] === 'tree' || parts[2] === 'blob') && parts[3]) ref = ref ?? parts[3];
  else if (parts.length > 2 && parts[2] !== 'tree' && parts[2] !== 'blob') return null;
  if (!NAME.test(owner) || !REPO.test(repo) || repo === '.' || repo === '..') return null;
  return ref ? { owner, repo, ref } : { owner, repo };
}
