/**
 * Turns something dropped on the window, or picked in a file dialog, into what actions.importFiles takes:
 * a folder handle, or a list of files whose webkitRelativePath says where each one sits in the folder.
 */

export interface Dropped {
  items: File[] | FileSystemDirectoryHandle;
  /** what to call it in a message: the folder or file name */
  label: string;
  /** true when the file limit cut the list short */
  truncated: boolean;
}

/** folders that are never part of a project's own files and can hold a hundred thousand entries */
const SKIPPED = new Set(['.git', 'node_modules']);
export const MAX_DROPPED_FILES = 20000;

interface HandleItem {
  getAsFileSystemHandle(): Promise<FileSystemHandle | null>;
}

const hasHandle = (item: DataTransferItem): item is DataTransferItem & HandleItem => typeof (item as Partial<HandleItem>).getAsFileSystemHandle === 'function';

function readAll(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  return new Promise((resolve, reject) => {
    const all: FileSystemEntry[] = [];
    // a reader hands out its entries in batches and ends with an empty one
    const next = (): void => reader.readEntries((batch) => (batch.length ? (all.push(...batch), next()) : resolve(all)), reject);
    next();
  });
}

const asFile = (entry: FileSystemFileEntry): Promise<File> => new Promise((resolve, reject) => entry.file(resolve, reject));

async function walk(entries: (FileSystemEntry | null)[], limit: number): Promise<{ files: File[]; truncated: boolean }> {
  const files: File[] = [];
  const queue = entries.filter((entry): entry is FileSystemEntry => entry !== null);
  let truncated = false;
  while (queue.length) {
    const entry = queue.shift()!;
    if (entry.isDirectory) {
      if (SKIPPED.has(entry.name)) continue;
      queue.push(...(await readAll((entry as FileSystemDirectoryEntry).createReader())));
    } else if (entry.isFile) {
      if (files.length >= limit) {
        truncated = true;
        break;
      }
      const file = await asFile(entry as FileSystemFileEntry);
      // a dropped file does not know its folder; an input with webkitdirectory does. Make both look the same.
      Object.defineProperty(file, 'webkitRelativePath', { value: entry.fullPath.replace(/^\/+/, ''), configurable: true });
      files.push(file);
    }
  }
  return { files, truncated };
}

/** True when a drag carries files (and not, say, selected text). */
export function carriesFiles(data: DataTransfer | null): boolean {
  return !!data && [...data.types].includes('Files');
}

/**
 * Reads a drop. Call it straight from the drop handler: the browser only lets the dropped items be read
 * while that handler runs, so everything that touches them happens before the first await.
 */
export function readDrop(data: DataTransfer, limit = MAX_DROPPED_FILES): Promise<Dropped | null> {
  const items = [...data.items].filter((item) => item.kind === 'file');
  const handle = items.length === 1 && hasHandle(items[0]!) ? items[0].getAsFileSystemHandle().catch(() => null) : null;
  const entries = items.map((item) => (typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null));
  const plain = [...data.files];

  return (async () => {
    const dir = await handle;
    if (dir && dir.kind === 'directory') return { items: dir as FileSystemDirectoryHandle, label: dir.name, truncated: false };
    const folders = entries.filter((entry) => entry?.isDirectory);
    if (folders.length) {
      const { files, truncated } = await walk(entries, limit);
      if (!files.length) return null;
      return { items: files, label: entries.length === 1 ? folders[0]!.name : `${files.length} files`, truncated };
    }
    if (!plain.length) return null;
    return { items: plain, label: plain.length === 1 ? plain[0]!.name : `${plain.length} files`, truncated: false };
  })();
}

/** Files picked with a file input: a folder (webkitdirectory) or a .zip. */
export function readPicked(list: FileList | null): Dropped | null {
  const files = list ? [...list] : [];
  if (!files.length) return null;
  const first = files[0]!;
  const folder = first.webkitRelativePath ? first.webkitRelativePath.split('/')[0]! : '';
  return { items: files, label: folder || (files.length === 1 ? first.name : `${files.length} files`), truncated: false };
}
