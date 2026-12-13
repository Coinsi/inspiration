// One formatter set per conversation, reused across streamed message updates.
export function replyTimeFormatter(locale: string) {
  const time = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" } as const;
  const date = { month: "numeric", day: "numeric" } as const;
  const clock = new Intl.DateTimeFormat(locale, time);
  const dated = new Intl.DateTimeFormat(locale, { ...date, ...time });
  const full = new Intl.DateTimeFormat(locale, { year: "numeric", ...date, ...time });

  return (created: string, updated?: string, today = new Date()) => {
    const start = new Date(created);
    if (!Number.isFinite(start.getTime())) return null;
    const end = new Date(updated || "");
    // Only completed, long or cross-day replies pass an update through to
    // the label. These are persisted message times, not remote job times.
    const late = end > start && (
      end.getTime() - start.getTime() >= 3_600_000 || end.toDateString() !== start.toDateString()
    );
    const at = late ? end : start;
    const format = at.toDateString() === today.toDateString() ? clock
      : at.getFullYear() === today.getFullYear() ? dated : full;
    return {
      dateTime: late ? updated : created, text: format.format(at),
      created: full.format(start), updated: late ? full.format(end) : null,
    };
  };
}
