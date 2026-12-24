/** Loads a part of the app on demand and says how that went, so the screen can show a spinner or a way to retry. */
import { useEffect, useState } from 'preact/hooks';

const done = new Map<() => Promise<unknown>, unknown>();

export interface Chunk<T> {
  mod: T | null;
  failed: boolean;
  retry: () => void;
}

export function useChunk<T>(load: () => Promise<T>, wanted: boolean): Chunk<T> {
  const [mod, setMod] = useState<T | null>(() => (done.get(load) as T | undefined) ?? null);
  const [failed, setFailed] = useState(false);
  const [round, setRound] = useState(0);

  useEffect(() => {
    if (!wanted || mod) return;
    let alive = true;
    load().then(
      (loaded) => {
        done.set(load, loaded);
        if (alive) setMod(() => loaded);
      },
      () => {
        if (alive) setFailed(true);
      },
    );
    return () => {
      alive = false;
    };
  }, [wanted, round]);

  return {
    mod,
    failed,
    retry: () => {
      setFailed(false);
      setRound((n) => n + 1);
    },
  };
}
