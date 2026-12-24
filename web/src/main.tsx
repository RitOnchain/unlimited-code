import { render } from 'preact';
import './ui/theme.css';
import { App } from './ui/App';

/** True when another page is showing this one inside a frame. */
function framed(): boolean {
  try {
    return window.top !== window.self;
  } catch {
    return true;
  }
}

/**
 * A page that holds a visitor's keys and projects must not run inside someone else's page, where taps can be
 * steered onto its buttons. A static host cannot send the header that forbids framing, so the page refuses itself.
 */
function refuseFrame(): void {
  const box = document.createElement('p');
  box.style.cssText = 'font: 16px/1.5 system-ui, sans-serif; padding: 24px; max-width: 520px; margin: 0 auto;';
  box.append('For your safety this app does not run inside another page. ');
  const link = document.createElement('a');
  link.href = location.href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = 'Open it in its own tab.';
  box.append(link);
  document.getElementById('app')!.replaceChildren(box);
}

async function start(): Promise<void> {
  if (framed()) {
    refuseFrame();
    return;
  }
  if (import.meta.env.DEV && new URLSearchParams(location.search).has('demo')) {
    const { startDemo } = await import('./state/demo');
    startDemo();
  } else {
    const { wire } = await import('./state/wire');
    await wire();
  }
  render(<App />, document.getElementById('app')!);
}

void start();
