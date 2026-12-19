type Turn = {
  role: string;
  context: {
    progress_for?: string;
    outputs?: { id: string; blob_hash: string }[];
    production?: {
      run_id: string;
      side_for?: string | null;
      is_current: boolean;
      saved_resources?: { kind: string; id: string; revision?: number }[];
    };
  };
};

/** Only a receipt or side answer explicitly connected to a producer may
 * surface its result again. An ordinary new turn ends the association. */
export function followupSource<T extends Turn>(messages: T[]): T | undefined {
  const tail = messages[messages.length - 1];
  if (tail?.role !== "assistant") return;
  const parent = tail.context.progress_for || tail.context.production?.side_for;
  if (!parent) return;
  for (let index = messages.length - 2; index >= 0; index--) {
    const item = messages[index];
    const run = item.context.production;
    if (item.role !== "assistant" || !run || run.side_for || run.is_current === false) continue;
    if (run.run_id === parent) return item;
  }
}

/** Snapshots keep the results visible when approval was requested. On the
 * assembled page, render each delivered version on the last turn that has it.
 * Never mutate a cached page: its newer sibling may not be present on reload. */
export function visibleDeliveries<T extends Turn>(messages: T[]): T[] {
  const seen = new Set<string>();
  const result = [...messages];
  for (let i = result.length - 1; i >= 0; i--) {
    const turn = messages[i];
    const { production: run, outputs } = turn.context;
    if (turn.role !== "assistant" || !run?.run_id) continue;
    const keep = (key: string) => {
      if (seen.has(key) && run.is_current === false) return false;
      seen.add(key);
      return true;
    };
    const media = outputs?.filter(o => keep([run.run_id, "media", o.id, o.blob_hash].join(":")));
    const files = run.saved_resources?.filter(f =>
      keep([run.run_id, "file", f.kind, f.id, f.revision].join(":")));
    if (media?.length !== outputs?.length || files?.length !== run.saved_resources?.length) {
      result[i] = {
        ...turn, context: {
          ...turn.context, outputs: media, production: { ...run, saved_resources: files },
        },
      };
    }
  }
  return result;
}
