/**
 * The small scripts that run inside the sandbox, next to project code: the console bridge of a previewed page,
 * and the worker that runs a script. They are kept as text because they are written into documents that the
 * sandboxed frame loads. They hold no secrets and trust nothing: all they do is report what the project code prints.
 *
 * Written in plain old JavaScript on purpose: this text is not compiled, and it must run in every browser as it is.
 */
import { MESSAGE_SOURCE, scriptLiteral } from './messages';

/** Names given to scripts through "//# sourceURL=" so that errors name a file of the project. */
export const BRIDGE_SCRIPT_NAME = 'uc-bridge.js';

/**
 * Shared by the page bridge and the worker: turning values into text, tidying error text, and a limit on how
 * fast messages may leave. Defines ucCore(scope, deliver, cfg) -> { send, show, clean }.
 */
const CORE = String.raw`
function ucCore(scope, deliver, cfg) {
  var MAX = 2000;
  var budget = 0;

  function show(v, depth, seen) {
    var t = typeof v;
    if (t === 'string') return depth ? JSON.stringify(v) : v;
    if (v === null || t === 'number' || t === 'boolean' || t === 'undefined') return String(v);
    if (t === 'bigint') return String(v) + 'n';
    if (t === 'symbol') return v.toString();
    if (t === 'function') return '[Function' + (v.name ? ' ' + v.name : '') + ']';
    try {
      if (v instanceof Error || (typeof v.message === 'string' && typeof v.name === 'string' && 'stack' in v)) {
        var head = String(v.name || 'Error') + (v.message ? ': ' + v.message : '');
        var stack = v.stack ? String(v.stack) : '';
        return stack.indexOf(head) === 0 ? stack : head + (stack ? '\n' + stack : '');
      }
      if (typeof Node !== 'undefined' && v instanceof Node) {
        if (v.nodeType !== 1) return v.nodeName;
        return '<' + v.tagName.toLowerCase() + (v.id ? ' id="' + v.id + '"' : '') + (typeof v.className === 'string' && v.className ? ' class="' + v.className + '"' : '') + '>';
      }
      if (v instanceof Date) return isNaN(v.getTime()) ? 'Invalid Date' : v.toISOString();
      if (v instanceof RegExp) return String(v);
      if (seen.indexOf(v) !== -1) return '[Circular]';
      if (depth >= 4 || budget > 4000) return Array.isArray(v) ? '[Array]' : '[Object]';
      seen.push(v);
      var parts = [];
      var out;
      var i;
      if (Array.isArray(v) || (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(v) && typeof v.length === 'number')) {
        for (i = 0; i < v.length && i < 50; i++) parts.push(show(v[i], depth + 1, seen));
        if (v.length > 50) parts.push((v.length - 50) + ' more');
        out = (Array.isArray(v) ? '' : (v.constructor && v.constructor.name || 'Array') + ' ') + '[' + parts.join(', ') + ']';
      } else if ((typeof Map !== 'undefined' && v instanceof Map) || (typeof Set !== 'undefined' && v instanceof Set)) {
        var isMap = v instanceof Map;
        i = 0;
        v.forEach(function (value, key) {
          if (i++ < 20) parts.push(isMap ? show(key, depth + 1, seen) + ' => ' + show(value, depth + 1, seen) : show(value, depth + 1, seen));
        });
        if (v.size > 20) parts.push((v.size - 20) + ' more');
        out = (isMap ? 'Map' : 'Set') + '(' + v.size + ') {' + parts.join(', ') + '}';
      } else {
        var keys = Object.keys(v);
        for (i = 0; i < keys.length && i < 30; i++) parts.push(keys[i] + ': ' + show(v[keys[i]], depth + 1, seen));
        if (keys.length > 30) parts.push((keys.length - 30) + ' more');
        var name = v.constructor && v.constructor.name;
        out = (name && name !== 'Object' ? name + ' ' : '') + '{' + parts.join(', ') + '}';
      }
      seen.pop();
      budget += out.length;
      return out;
    } catch (e) {
      return Object.prototype.toString.call(v);
    }
  }

  function format(args) {
    var list = Array.prototype.slice.call(args);
    budget = 0;
    var out = [];
    if (typeof list[0] === 'string' && list.length > 1 && list[0].indexOf('%') !== -1) {
      var rest = list.slice(1);
      out.push(list[0].replace(/%([sdifoOc%])/g, function (all, kind) {
        if (kind === '%') return '%';
        if (!rest.length) return all;
        var value = rest.shift();
        if (kind === 'c') return '';
        if (kind === 'd' || kind === 'i') return String(parseInt(value, 10));
        if (kind === 'f') return String(parseFloat(value));
        return show(value, kind === 's' ? 0 : 1, []);
      }));
      list = rest;
    }
    for (var i = 0; i < list.length; i++) out.push(show(list[i], 0, []));
    return out.join(' ');
  }

  // A bundled script is one long data: address. Its last line names the file it came from.
  function nameOf(b64) {
    try {
      var tail = atob(b64.slice(b64.length - (Math.min(b64.length, 600) & ~3)));
      var m = /\/\/# sourceURL=([^\s]+)\s*$/.exec(tail);
      if (m) return decodeURI(m[1]);
    } catch (e) {}
    return 'script';
  }

  var own = '';
  try { own = String(scope.location.href).split('#')[0]; } catch (e) {}
  var trusted = cfg.lines === true;

  function clean(text) {
    text = String(text);
    if (text.indexOf('data:text/javascript;base64,') !== -1) {
      text = text.replace(/data:text\/javascript;base64,([A-Za-z0-9+\/=]+)/g, function (all, b64) { return nameOf(b64); });
    }
    if (cfg.entry && own && text.indexOf(own) !== -1) text = text.split(own).join(cfg.entry);
    if (!trusted && cfg.inline && cfg.inline.length) {
      // This browser counts lines of scripts written into the page from the top of the page, so the numbers
      // would point at the wrong line of the file. No number is better than a wrong one.
      for (var i = 0; i < cfg.inline.length; i++) {
        var at = text.indexOf(cfg.inline[i] + ':');
        while (at !== -1) {
          var end = at + cfg.inline[i].length;
          var m = /^(:\d+)+/.exec(text.slice(end));
          if (m) text = text.slice(0, end) + text.slice(end + m[0].length);
          at = text.indexOf(cfg.inline[i] + ':', end);
        }
      }
    }
    return text.length > MAX ? text.slice(0, MAX - 1) + '\u2026' : text;
  }

  // At most 200 messages a second leave the frame, so a loop that prints cannot drown the app.
  var windowStart = 0;
  var sent = 0;
  var dropped = 0;
  function send(level, text, uncaught) {
    var now = Date.now();
    if (now - windowStart >= 1000) {
      if (dropped) deliver({ level: 'warn', text: dropped + ' more messages were not shown: too many at once.' });
      windowStart = now;
      sent = 0;
      dropped = 0;
    }
    if (++sent > 200) { dropped++; return; }
    var message = { level: level, text: clean(text) };
    if (uncaught) message.uncaught = true;
    deliver(message);
  }

  var c = scope.console || (scope.console = {});
  function patch(method, level) {
    var real = c[method];
    c[method] = function () {
      try { send(level, format(arguments)); } catch (e) {}
      if (typeof real === 'function') return real.apply(c, arguments);
    };
  }
  patch('log', 'log');
  patch('debug', 'log');
  patch('info', 'info');
  patch('warn', 'warn');
  patch('error', 'error');
  var realAssert = c.assert;
  c.assert = function (ok) {
    if (!ok) {
      try { send('error', 'Assertion failed' + (arguments.length > 1 ? ': ' + format(Array.prototype.slice.call(arguments, 1)) : '')); } catch (e) {}
    }
    if (typeof realAssert === 'function') return realAssert.apply(c, arguments);
  };

  scope.addEventListener('error', function (e) {
    var target = e && e.target;
    if (target && target !== scope && target.tagName) {
      var what = target.getAttribute('data-uc-src') || target.getAttribute('src') || target.getAttribute('href') || '';
      if (what.length > 200) what = what.slice(0, 80) + '\u2026';
      send('error', 'Could not load <' + target.tagName.toLowerCase() + '>' + (what ? ' ' + what : '') + '.');
      return;
    }
    var text;
    if (e && e.error && typeof e.error === 'object' && e.error.stack) {
      text = show(e.error, 0, []);
    } else {
      text = String((e && e.message) || 'Script error.');
      if (e && e.error !== undefined && e.error !== null && !e.message) text = show(e.error, 0, []);
      if (e && e.filename) text += ' (' + e.filename + (e.lineno ? ':' + e.lineno + (e.colno ? ':' + e.colno : '') : '') + ')';
    }
    if (/\b(require|module|exports|process|__dirname) is not defined/.test(text)) {
      text += '\nThis runs in a browser, where Node.js features such as require() do not exist. Use import and export.';
    }
    send('error', text.indexOf('Uncaught') === 0 ? text : 'Uncaught ' + text, true);
  }, true);

  scope.addEventListener('unhandledrejection', function (e) {
    send('error', 'Uncaught (in promise) ' + show(e ? e.reason : undefined, 0, []), true);
  });

  return { send: send, show: show, clean: clean };
}
`;

export interface PageBridgeConfig {
  token: string;
  /** the page being shown, as a project path */
  entry: string;
  /** small text files of the project, by path, that fetch() may read */
  files: Record<string, string>;
  /** names of the scripts written into the page itself, whose line numbers need care */
  inline: string[];
  /** true for the hidden frame of checkPage: nothing may ask the user anything */
  headless: boolean;
}

/** The first script of every previewed page. */
const PAGE = String.raw`
(function (cfg) {
  'use strict';
  var W = window;
  function deliver(message) {
    message.source = cfg.source;
    message.token = cfg.token;
    try { parent.postMessage(message, '*'); } catch (e) {}
  }
  // Does this browser number the lines of a script from the script's own first line? This script is one line long.
  try {
    var probe = /uc-bridge\.js:(\d+)/.exec(String(new Error('probe').stack));
    cfg.lines = !!probe && probe[1] === '1';
  } catch (e) { cfg.lines = false; }
  var core = ucCore(W, deliver, cfg);
  deliver({ event: 'start' });

  var dir = cfg.entry.indexOf('/') === -1 ? '' : cfg.entry.slice(0, cfg.entry.lastIndexOf('/'));
  var base = null;
  try { base = new URL(document.baseURI); } catch (e) {}

  function tidy(path) {
    var out = [];
    var parts = path.split('/');
    for (var i = 0; i < parts.length; i++) {
      var s = parts[i];
      if (s === '' || s === '.') continue;
      if (s === '..') { if (!out.length) return null; out.pop(); continue; }
      try { s = decodeURIComponent(s); } catch (e) {}
      out.push(s);
    }
    return out.join('/');
  }

  // The project path an address points at, or null when it points outside the project.
  function local(raw) {
    raw = String(raw).trim();
    if (raw === '' || raw.charAt(0) === '#') return null;
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.slice(0, 2) === '//') {
      // A full address is ours only when it was built from this page's own address.
      if (!base || base.origin === 'null') return null;
      var u;
      try { u = new URL(raw, base); } catch (e) { return null; }
      if (u.origin !== base.origin) return null;
      var folder = base.pathname.slice(0, base.pathname.lastIndexOf('/') + 1);
      return u.pathname.indexOf(folder) === 0 ? tidy(dir + '/' + u.pathname.slice(folder.length)) : tidy(u.pathname);
    }
    raw = raw.split('#')[0].split('?')[0];
    return raw.charAt(0) === '/' ? tidy(raw) : tidy(dir + '/' + raw);
  }

  var TYPES = { json: 'application/json', geojson: 'application/json', svg: 'image/svg+xml', html: 'text/html', htm: 'text/html', csv: 'text/csv', xml: 'application/xml', md: 'text/markdown' };
  var realFetch = W.fetch;
  if (typeof realFetch === 'function' && typeof Response === 'function') {
    W.fetch = function (input, init) {
      try {
        var isRequest = typeof Request === 'function' && input instanceof Request;
        var method = String((init && init.method) || (isRequest && input.method) || 'GET').toUpperCase();
        var raw = isRequest ? input.url : String(input);
        var path = method === 'GET' || method === 'HEAD' ? local(raw) : null;
        if (path !== null) {
          if (Object.prototype.hasOwnProperty.call(cfg.files, path)) {
            var ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
            return Promise.resolve(new Response(cfg.files[path], { status: 200, headers: { 'content-type': (TYPES[ext] || 'text/plain') + '; charset=utf-8' } }));
          }
          core.send('warn', 'fetch: ' + path + ' is not available in the preview. Only small text files of the project can be fetched.');
          return Promise.resolve(new Response('Not found', { status: 404, statusText: 'Not Found' }));
        }
      } catch (e) {}
      return realFetch.apply(this, arguments);
    };
  }

  // A link to another page of the project would leave the preview. Ask the app to show that page instead.
  document.addEventListener('click', function (e) {
    if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a || a.hasAttribute('download')) return;
    var path = local(a.getAttribute('href'));
    if (path === null) return;
    e.preventDefault();
    deliver({ open: path });
  });

  // A script can still send the page elsewhere (location.href = "next.html"), and a page in a sandbox cannot stop
  // or redirect that. All that can be done is to say what happened, so the frame is not left looking broken without
  // a word. It has to be said now: once the page is on its way out, the app no longer accepts what it posts.
  W.addEventListener('beforeunload', function () {
    core.send('warn', 'The page moved itself to another address, which the preview cannot follow. Links to other pages of the project work; a move made by a script does not. Show the page again to carry on.');
  });

  document.addEventListener('submit', function (e) {
    if (e.defaultPrevented) return;
    var form = e.target;
    var action = form && form.getAttribute ? form.getAttribute('action') || '' : '';
    if (action !== '' && local(action) === null) return;
    e.preventDefault();
    core.send('info', 'A form was submitted. The preview has no server to send it to, so nothing was sent.');
  });

  if (cfg.headless) {
    // Nobody is looking at this frame. Nothing in it may open a dialog or a window in front of the user.
    W.alert = function (m) { core.send('info', 'alert: ' + core.show(m, 0, [])); };
    W.confirm = function (m) { core.send('info', 'confirm: ' + core.show(m, 0, []) + ' (answered no)'); return false; };
    W.prompt = function (m) { core.send('info', 'prompt: ' + core.show(m, 0, []) + ' (not answered)'); return null; };
    W.print = function () {};
    W.open = function () { core.send('info', 'window.open was called. The check does not open windows.'); return null; };
    // Browsers do not run animation frames in a frame that is not on screen. A timer keeps drawing code running.
    W.requestAnimationFrame = function (fn) { return setTimeout(function () { fn(performance.now()); }, 16); };
    W.cancelAnimationFrame = function (id) { clearTimeout(id); };
  }

  W.addEventListener('load', function () { deliver({ event: 'loaded' }); });
})
`;

/** The text of the script that makes a previewed page report to the app. One line, so line numbers after it hold. */
export function pageBridgeScript(config: PageBridgeConfig): string {
  const cfg = { ...config, source: MESSAGE_SOURCE };
  return `${oneLine(CORE)}${oneLine(PAGE)}(${scriptLiteral(cfg)});\n//# sourceURL=${BRIDGE_SCRIPT_NAME}`;
}

/** Runs inside a Worker in the sandboxed frame: reports output, runs the entry module, says when it is done. */
const WORKER = String.raw`
(function (cfg) {
  'use strict';
  function deliver(message) { try { self.postMessage(message); } catch (e) {} }
  var core = ucCore(self, deliver, cfg);
  var pending = 0;
  var finished = false;
  var idle = null;
  var setT = self.setTimeout, clearT = self.clearTimeout, setI = self.setInterval, clearI = self.clearInterval;
  var live = {};

  // The run is over when the module has finished and no timer or request it started is still waiting.
  function check() {
    if (!finished) return;
    if (idle !== null) clearT(idle);
    if (pending > 0) return;
    idle = setT(function () { if (pending === 0) deliver({ event: 'done' }); }, 120);
  }
  function release(id) {
    if (live[id]) { delete live[id]; pending--; check(); }
  }
  self.setTimeout = function (fn, ms) {
    var args = Array.prototype.slice.call(arguments, 2);
    var id = setT(function () {
      try { if (typeof fn === 'function') fn.apply(self, args); } finally { release(id); }
    }, ms);
    live[id] = true;
    pending++;
    return id;
  };
  self.clearTimeout = function (id) { clearT(id); release(id); };
  self.setInterval = function () {
    var id = setI.apply(self, arguments);
    live[id] = true;
    pending++;
    return id;
  };
  self.clearInterval = function (id) { clearI(id); release(id); };
  var realFetch = self.fetch;
  if (typeof realFetch === 'function') {
    self.fetch = function () {
      pending++;
      var settle = function () { pending--; check(); };
      var p = realFetch.apply(self, arguments);
      p.then(settle, settle);
      return p;
    };
  }

  deliver({ event: 'start' });
  import(cfg.module).then(function () {
    finished = true;
    check();
  }, function (e) {
    var text = core.show(e, 0, []);
    if (/\b(require|module|exports|process|__dirname) is not defined/.test(text)) {
      text += '\nThis runs in a browser, where Node.js features such as require() do not exist. Use import and export.';
    }
    core.send('error', 'Uncaught ' + text, true);
    finished = true;
    check();
  });
})
`;

/** The tiny page that the sandboxed frame becomes for a script run: it starts the worker and passes on what it says. */
const HOST = String.raw`
(function (cfg) {
  'use strict';
  function say(message) {
    message.source = cfg.source;
    message.token = cfg.token;
    try { parent.postMessage(message, '*'); } catch (e) {}
  }
  try {
    var worker = new Worker(URL.createObjectURL(new Blob([cfg.worker], { type: 'text/javascript' })));
    worker.onmessage = function (e) {
      var d = e.data;
      if (!d || typeof d !== 'object') return;
      if (typeof d.event === 'string') say({ event: d.event });
      else if (typeof d.level === 'string' && typeof d.text === 'string') say(d.uncaught ? { level: d.level, text: d.text, uncaught: true } : { level: d.level, text: d.text });
    };
    worker.onerror = function (e) {
      say({ level: 'error', text: 'Uncaught ' + ((e && e.message) || 'The script could not be started.'), uncaught: true });
      say({ event: 'done' });
    };
  } catch (e) {
    say({ level: 'error', text: 'This browser could not start the script runner: ' + String(e && e.message ? e.message : e), uncaught: true });
    say({ event: 'done' });
  }
})
`;

function oneLine(source: string): string {
  // Safe for this code: it has no line comments left after this, no template strings and every statement ends in ";" or "}".
  return source
    .split('\n')
    .map((line) => line.replace(/^\s+/, '').replace(/^\/\/.*$/, ''))
    .filter((line) => line !== '')
    .join(' ');
}

/** The document a script run puts in the sandboxed frame. `moduleUrl` is the bundled entry module. */
export function runnerDocument(token: string, moduleUrl: string, entry: string): string {
  const workerSource = `${oneLine(CORE)}${oneLine(WORKER)}(${JSON.stringify({ module: moduleUrl, entry: '', inline: [], lines: true })});`;
  const cfg = { source: MESSAGE_SOURCE, token, worker: workerSource };
  return `<!doctype html><html><head><meta charset="utf-8"><title>${entry.replace(/[<>&"]/g, '')}</title></head><body><script>${oneLine(HOST)}(${scriptLiteral(cfg)});</script></body></html>`;
}
