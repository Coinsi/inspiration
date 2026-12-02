import { useEffect, useState } from "react";

function readDraft(key: string, source?: string): string {
  try {
    const stored = JSON.parse(localStorage.getItem(key) ?? '""');
    const text = source === undefined ? stored : stored?.source === source ? stored.prompt : "";
    return typeof text === "string" ? text.slice(0, 10000) : "";
  } catch {
    return "";
  }
}

export function useGenerationDraft(key: string, source?: string) {
  const [draft, setDraft] = useState(() => ({ key, source, text: readDraft(key, source) }));
  const active = draft.key === key && draft.source === source
    ? draft : { key, source, text: readDraft(key, source) };
  if (draft !== active) setDraft(active);
  const prompt = active.text;
  const setPrompt = (text: string) => setDraft({ key, source, text });
  const [storageError, setStorageError] = useState(false);
  useEffect(() => {
    try {
      if (prompt) localStorage.setItem(key, JSON.stringify(source === undefined ? prompt : { source, prompt }));
      else localStorage.removeItem(key);
      setStorageError(false);
    } catch {
      setStorageError(true);
    }
  }, [key, source, prompt]);
  return { prompt, setPrompt, storageError };
}
