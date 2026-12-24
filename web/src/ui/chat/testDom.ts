/**
 * Test helper only. Nothing in the app imports this file.
 *
 * DOMPurify does not run on happy-dom as it comes: happy-dom differs from browsers in two places DOMPurify leans on,
 * and with either one the sanitizer silently skips most of the document. (markdown.ts notices that through its
 * self-test and shows plain text instead; markdown.test.ts checks that too.) This file closes both gaps so the real
 * sanitizer, with our real settings, can be tested in Vitest. The same attack list also runs in a real Chromium in
 * tests/e2e/shots-chat.mjs.
 *
 *   1. Node.prototype.nodeName returns "" for every node (each subclass has its own getter). DOMPurify reads the
 *      name through Node.prototype, so it saw no tag names at all.
 *   2. A NodeIterator stops when the node it stands on is removed. In a browser it carries on from the node before.
 */

type AnyWindow = { Node: { prototype: object }; document: { createNodeIterator: unknown } };

function fixNodeName(win: AnyWindow): void {
  const base = win.Node.prototype;
  const own = Object.getOwnPropertyDescriptor(base, 'nodeName');
  Object.defineProperty(base, 'nodeName', {
    configurable: true,
    get(this: object): string {
      for (let proto: object | null = Object.getPrototypeOf(this); proto && proto !== base; proto = Object.getPrototypeOf(proto)) {
        const getter = Object.getOwnPropertyDescriptor(proto, 'nodeName')?.get;
        if (getter) return getter.call(this) as string;
      }
      return (own?.get?.call(this) as string | undefined) ?? '';
    },
  });
}

const lastDescendant = (node: Node): Node => {
  let at = node;
  while (at.lastChild) at = at.lastChild;
  return at;
};

/** The next node in document order, staying inside `root`. */
function following(root: Node, node: Node): Node | null {
  if (node.firstChild) return node.firstChild;
  for (let at: Node | null = node; at && at !== root; at = at.parentNode) {
    if (at.nextSibling) return at.nextSibling;
  }
  return null;
}

function fixNodeIterator(win: AnyWindow): void {
  win.document.createNodeIterator = function createNodeIterator(root: Node, whatToShow = 0xffffffff) {
    let reference: Node = root;
    let beforeReference = true;
    /** the node just before the reference, remembered in case the reference is removed */
    let previous: Node | null = null;
    const shown = (node: Node): boolean => ((whatToShow >>> (node.nodeType - 1)) & 1) === 1;
    return {
      root,
      nextNode(): Node | null {
        if (reference !== root && !root.contains(reference)) {
          reference = previous && (previous === root || root.contains(previous)) ? previous : root;
          beforeReference = false;
        }
        let node: Node | null = reference;
        for (;;) {
          if (beforeReference) beforeReference = false;
          else node = following(root, node);
          if (!node) return null;
          if (shown(node)) break;
        }
        reference = node;
        previous = node === root ? null : node.previousSibling ? lastDescendant(node.previousSibling) : node.parentNode;
        return node;
      },
    };
  };
}

/** Makes this happy-dom window behave like a browser in the two places DOMPurify needs. Call it before createMarkdown. */
export function makeSanitizerRunHere(win: unknown): void {
  fixNodeName(win as AnyWindow);
  fixNodeIterator(win as AnyWindow);
}
