/**
 * An in-memory stand-in for the browser's File System Access handles, for tests of LocalWorkspace.
 * Like the real ones, a handle is a location: it works again when something is put back at its path.
 */

interface FakeFileNode {
  type: 'file';
  data: Uint8Array;
  mtime: number;
}
interface FakeDirNode {
  type: 'dir';
  children: Map<string, FakeNode>;
}
type FakeNode = FakeFileNode | FakeDirNode;

export interface FakeFsOptions {
  /** the folder name the user "picked" */
  name?: string;
  /** give file handles a move() method, as some browsers do */
  move?: boolean;
  /** treat names that differ only in capital letters as the same entry, as Windows and macOS disks do */
  ignoreCase?: boolean;
}

function fail(name: string, message: string): never {
  throw new DOMException(message, name);
}

/** The state shared by every handle of one fake disk. */
export class FakeFs {
  readonly root: FakeDirNode = { type: 'dir', children: new Map() };
  readonly name: string;
  readonly canMove: boolean;
  readonly ignoreCase: boolean;
  permission: PermissionState = 'granted';
  /** what requestPermission answers when it is allowed to ask */
  answer: PermissionState = 'granted';
  /** true while a test pretends to be inside a click */
  userGesture = false;
  private clock = 1_700_000_000_000;

  constructor(options: FakeFsOptions = {}) {
    this.name = options.name ?? 'project';
    this.canMove = options.move === true;
    this.ignoreCase = options.ignoreCase === true;
  }

  tick(): number {
    this.clock += 1000;
    return this.clock;
  }

  check(): void {
    if (this.permission !== 'granted') fail('NotAllowedError', 'The request is not allowed by the user agent or the platform in the current context.');
  }

  private find(dir: FakeDirNode, name: string): [string, FakeNode] | undefined {
    const exact = dir.children.get(name);
    if (exact) return [name, exact];
    if (!this.ignoreCase) return undefined;
    const lower = name.toLowerCase();
    for (const entry of dir.children) if (entry[0].toLowerCase() === lower) return entry;
    return undefined;
  }

  node(path: string[]): FakeNode | undefined {
    let node: FakeNode = this.root;
    for (const name of path) {
      if (node.type !== 'dir') return undefined;
      const next = this.find(node, name);
      if (!next) return undefined;
      node = next[1];
    }
    return node;
  }

  dir(path: string[]): FakeDirNode {
    const node = this.node(path);
    if (!node) fail('NotFoundError', 'A requested file or directory could not be found at the time an operation was processed.');
    if (node.type !== 'dir') fail('TypeMismatchError', 'The path supplied exists, but was not an entry of requested type.');
    return node;
  }

  child(path: string[], name: string): [string, FakeNode] | undefined {
    return this.find(this.dir(path), name);
  }

  handle(): FileSystemDirectoryHandle {
    return new FakeDirectoryHandle(this, []) as unknown as FileSystemDirectoryHandle;
  }

  /** Puts a file on the disk behind the app's back, as another program would. */
  seed(path: string, content: string | Uint8Array): void {
    const names = path.split('/');
    const file = names.pop() as string;
    let dir = this.root;
    for (const name of names) {
      let next = dir.children.get(name);
      if (!next) {
        next = { type: 'dir', children: new Map() };
        dir.children.set(name, next);
      }
      if (next.type !== 'dir') throw new Error(`${name} is a file`);
      dir = next;
    }
    dir.children.set(file, { type: 'file', data: typeof content === 'string' ? new TextEncoder().encode(content) : content, mtime: this.tick() });
  }

  /** Every file on the disk with its text, for assertions. */
  dump(): Record<string, string> {
    const out: Record<string, string> = {};
    const walk = (dir: FakeDirNode, prefix: string): void => {
      for (const [name, node] of dir.children) {
        const path = prefix === '' ? name : `${prefix}/${name}`;
        if (node.type === 'dir') walk(node, path);
        else out[path] = new TextDecoder().decode(node.data);
      }
    };
    walk(this.root, '');
    return out;
  }
}

function validName(name: string): void {
  if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    throw new TypeError('Name is not allowed.');
  }
}

abstract class FakeHandle {
  constructor(
    protected readonly fs: FakeFs,
    readonly path: string[],
  ) {}

  get name(): string {
    return this.path.length === 0 ? this.fs.name : (this.path[this.path.length - 1] as string);
  }

  async isSameEntry(other: unknown): Promise<boolean> {
    if (!(other instanceof FakeHandle) || other.fs !== this.fs) return false;
    const a = this.fs.node(this.path);
    return a !== undefined && a === this.fs.node(other.path);
  }

  async queryPermission(): Promise<PermissionState> {
    return this.fs.permission;
  }

  async requestPermission(): Promise<PermissionState> {
    if (this.fs.permission === 'granted') return 'granted';
    if (!this.fs.userGesture) fail('SecurityError', 'User activation is required to request permissions.');
    this.fs.permission = this.fs.answer;
    return this.fs.permission;
  }
}

class FakeWritable {
  private chunks: Uint8Array[] = [];
  private closed = false;

  constructor(
    private readonly fs: FakeFs,
    private readonly path: string[],
  ) {}

  async write(data: unknown): Promise<void> {
    if (this.closed) throw new TypeError('The stream is closed.');
    if (typeof data === 'string') this.chunks.push(new TextEncoder().encode(data));
    else if (data instanceof Blob) this.chunks.push(new Uint8Array(await data.arrayBuffer()));
    else if (data instanceof ArrayBuffer) this.chunks.push(new Uint8Array(data.slice(0)));
    else if (ArrayBuffer.isView(data)) this.chunks.push(new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)));
    else throw new TypeError('Unsupported data.');
  }

  /** As in a browser, the file changes only now. */
  async close(): Promise<void> {
    this.closed = true;
    this.fs.check();
    const parent = this.fs.dir(this.path.slice(0, -1));
    const name = this.path[this.path.length - 1] as string;
    const size = this.chunks.reduce((n, c) => n + c.length, 0);
    const data = new Uint8Array(size);
    let at = 0;
    for (const chunk of this.chunks) {
      data.set(chunk, at);
      at += chunk.length;
    }
    const existing = this.fs.child(this.path.slice(0, -1), name);
    parent.children.set(existing ? existing[0] : name, { type: 'file', data, mtime: this.fs.tick() });
  }

  async abort(): Promise<void> {
    this.closed = true;
    this.chunks = [];
  }
}

class FakeFileHandle extends FakeHandle {
  readonly kind = 'file';
  move?: (...to: [string] | [FakeDirectoryHandle, string]) => Promise<void>;

  constructor(fs: FakeFs, path: string[]) {
    super(fs, path);
    if (fs.canMove) {
      this.move = async (...to) => {
        fs.check();
        const [target, name] = to.length === 1 ? [this.path.slice(0, -1), to[0]] : [to[0].path, to[1]];
        validName(name);
        const from = fs.dir(this.path.slice(0, -1));
        const found = fs.child(this.path.slice(0, -1), this.name);
        if (!found || found[1].type !== 'file') fail('NotFoundError', 'A requested file or directory could not be found at the time an operation was processed.');
        from.children.delete(found[0]);
        fs.dir(target).children.set(name, found[1]);
        this.path.splice(0, this.path.length, ...target, name);
      };
    }
  }

  private node(): FakeFileNode {
    this.fs.check();
    const node = this.fs.node(this.path);
    if (!node) fail('NotFoundError', 'A requested file or directory could not be found at the time an operation was processed.');
    if (node.type !== 'file') fail('TypeMismatchError', 'The path supplied exists, but was not an entry of requested type.');
    return node;
  }

  async getFile(): Promise<File> {
    const node = this.node();
    return new File([node.data.slice()], this.name, { lastModified: node.mtime });
  }

  async createWritable(): Promise<FakeWritable> {
    this.node();
    return new FakeWritable(this.fs, this.path);
  }
}

class FakeDirectoryHandle extends FakeHandle {
  readonly kind = 'directory';

  private make(name: string, node: FakeNode): FakeDirectoryHandle | FakeFileHandle {
    const path = [...this.path, name];
    return node.type === 'dir' ? new FakeDirectoryHandle(this.fs, path) : new FakeFileHandle(this.fs, path);
  }

  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FakeDirectoryHandle> {
    this.fs.check();
    validName(name);
    const found = this.fs.child(this.path, name);
    if (found) {
      if (found[1].type !== 'dir') fail('TypeMismatchError', 'The path supplied exists, but was not an entry of requested type.');
      return new FakeDirectoryHandle(this.fs, [...this.path, found[0]]);
    }
    if (options?.create !== true) fail('NotFoundError', 'A requested file or directory could not be found at the time an operation was processed.');
    this.fs.dir(this.path).children.set(name, { type: 'dir', children: new Map() });
    return new FakeDirectoryHandle(this.fs, [...this.path, name]);
  }

  async getFileHandle(name: string, options?: { create?: boolean }): Promise<FakeFileHandle> {
    this.fs.check();
    validName(name);
    const found = this.fs.child(this.path, name);
    if (found) {
      if (found[1].type !== 'file') fail('TypeMismatchError', 'The path supplied exists, but was not an entry of requested type.');
      return new FakeFileHandle(this.fs, [...this.path, found[0]]);
    }
    if (options?.create !== true) fail('NotFoundError', 'A requested file or directory could not be found at the time an operation was processed.');
    this.fs.dir(this.path).children.set(name, { type: 'file', data: new Uint8Array(0), mtime: this.fs.tick() });
    return new FakeFileHandle(this.fs, [...this.path, name]);
  }

  async removeEntry(name: string, options?: { recursive?: boolean }): Promise<void> {
    this.fs.check();
    validName(name);
    const found = this.fs.child(this.path, name);
    if (!found) fail('NotFoundError', 'A requested file or directory could not be found at the time an operation was processed.');
    if (found[1].type === 'dir' && found[1].children.size > 0 && options?.recursive !== true) {
      fail('InvalidModificationError', 'The object can not be modified in this way.');
    }
    this.fs.dir(this.path).children.delete(found[0]);
  }

  async resolve(): Promise<string[] | null> {
    return null;
  }

  async *entries(): AsyncGenerator<[string, FakeDirectoryHandle | FakeFileHandle]> {
    this.fs.check();
    for (const [name, node] of [...this.fs.dir(this.path).children]) yield [name, this.make(name, node)];
  }

  async *keys(): AsyncGenerator<string> {
    for await (const [name] of this.entries()) yield name;
  }

  async *values(): AsyncGenerator<FakeDirectoryHandle | FakeFileHandle> {
    for await (const [, handle] of this.entries()) yield handle;
  }

  [Symbol.asyncIterator](): AsyncGenerator<[string, FakeDirectoryHandle | FakeFileHandle]> {
    return this.entries();
  }
}
