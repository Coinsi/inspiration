type Turn = {
  role: string;
  context: {
    outputs?: { id: string; blob_hash: string }[];
    production?: {
      run_id: string;
      is_current: boolean;
      saved_resources?: { kind: string; id: string; revision?: number }[];
    };
  };
};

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
