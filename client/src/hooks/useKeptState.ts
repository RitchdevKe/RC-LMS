import { useState, type SetStateAction } from 'react';
import { getStoredToken } from '../api/client';

let kept = { token: null as string | null, values: new Map<string, unknown>() };

/** Kept values belong to one sign-in: a different or missing session always starts empty. */
function valuesForSession() {
  const token = getStoredToken();
  if (!token || token !== kept.token) kept = { token, values: new Map() };
  return kept.values;
}

/**
 * useState that survives leaving a screen and coming back, so records already loaded show at once
 * while fresh ones are fetched. It stays in memory only, never in browser storage.
 */
export function useKeptState<T>(key: string, initial: T) {
  // Held from first render, so a late reply can never land in the next person's session.
  const [values] = useState(valuesForSession);
  const [value, setValue] = useState<T>(() => (values.has(key) ? (values.get(key) as T) : initial));
  const set = (next: SetStateAction<T>) => {
    const current = values.has(key) ? (values.get(key) as T) : initial;
    const result = typeof next === 'function' ? (next as (v: T) => T)(current) : next;
    values.set(key, result);
    setValue(result);
  };
  return [value, set] as const;
}
