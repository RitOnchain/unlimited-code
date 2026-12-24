# Security

Unlimited Code runs in your browser tab. It reads and changes the project you open, and it sends parts of that project to the model provider you chose. This page says what it can and cannot do, and how that is enforced.

## Report a problem

Open a private report at https://github.com/RitOnchain/unlimited-code/security/advisories/new. Please do not open a public issue for a security problem.

## What leaves your browser

| What | Where it goes | When |
|---|---|---|
| Your messages, and the files and tool results the agent puts in the conversation | The model provider answering that request | Every request |
| Your API key for a provider | That provider only, in the `Authorization` header | Every request to it |
| A repository address | `api.github.com` and `raw.githubusercontent.com` | When you import from GitHub |

Nothing else. There is no server of ours, no account, no analytics, no error reporting, no web fonts and no scripts from other sites. You can check this in the Network tab of your browser.

**Free hosts may log or train on what you send.** Do not open a project with secrets in it on a host you do not trust. The model picker marks hosts that say they train on prompts.

## What is kept, and where

| What | Where |
|---|---|
| API keys | `localStorage` of this site, in this browser |
| Projects kept in the browser, saved conversations, settings | IndexedDB of this site, in this browser |
| Access to a folder you opened | A handle the browser keeps; the browser asks you again when it is needed |

**Settings, Erase everything** deletes all of it. Keys are stored as plain text, as every browser app must: anyone who can use your browser profile can read them. Use free keys, never a paid key you could not afford to lose.

## How the rules are enforced

1. **A strict content security policy.** The page only runs its own script files (`script-src 'self'`). Inline scripts, `eval` and scripts from other sites are refused by the browser. Forms cannot post anywhere, the page cannot be framed by its own content, and plugins are off.
2. **Model output is text.** Replies are drawn as Markdown through one function, which removes every tag and attribute that could run code (DOMPurify, with a test list of known attacks). Links open in a new tab without access to this one.
3. **Your project's code runs in a sandbox.** The live preview and the script runner use a frame with its own empty origin (no `allow-same-origin`). Code in it cannot read this site's storage, your keys, your files or the page around it. It talks to the app only through messages that carry a one-time token.
4. **Paths cannot leave the project.** Every path from the model goes through one function that rejects `..`, absolute paths and drive letters before a file is touched.
5. **The agent asks first.** In the default mode every file change and every command waits for your tap. Every change can be undone (checkpoints), and plan mode cannot change anything.
6. **Keys stay in one place.** Only the provider module reads a key. A key is never put in a web address, a log, an error message, the conversation or a saved session. Error text from a provider is cleaned of the key before it is shown.
7. **No framing.** The page refuses to start inside another site's frame, so nobody can lay their own page over its buttons.
8. **Pinned dependencies.** Every package version is exact, with a lockfile, and `npm audit` reports no known problem in any of them (checked 24 December 2026). The build workflow pins each GitHub Action to a commit.

## The self-host bridge

`tools/bridge.mjs` lets the page work on a folder of your computer and, if you allow it, run commands there.

- It listens on `127.0.0.1` only.
- Every API call needs the token printed at start. The token travels in the page address after `#`, which browsers never send to a server.
- It checks the `Host` and `Origin` of every request and sends no CORS headers, so another website cannot call it, even one that knows the port.
- It never serves or changes a file outside the folder you started it in. Links that point outside are refused.
- It never lets the page that holds the token be rewritten: when the page's own folder lies inside the project, changes to it are refused.
- The shell is **off** unless you start the bridge with `--shell` or `UC_SHELL=1`. With the shell on, the agent can run any command you approve, with your user's rights. Run it in a container or a throwaway machine when you do not know the project.
- The provider proxy only reaches the provider hosts in the catalog. It refuses localhost and private addresses.

The Rattle server has the same file rules and token checks. It has no shell and no proxy, because Rattle's standard library cannot start a process or make a TLS connection.

## What this does not protect against

- A model can write bad or harmful code. Read the diff before you allow it, and before you run it.
- A page you preview runs in the sandbox, but it can still make network requests of its own, as any web page can. A project that imports a package (for example `react`) loads it from esm.sh in the preview, and the preview says so.
- Text inside your files, or inside a web page the model was shown, can try to give the agent instructions. The agent still cannot act outside your project, and in the default mode it cannot change anything without your tap.
- A browser extension with access to this site can read what the page can read.
