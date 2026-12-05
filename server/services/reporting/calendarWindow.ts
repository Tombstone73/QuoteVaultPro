/** Report dates are inclusive business dates, never dates in the server's timezone. */
export function analyticsLocalMidnightToUtc(year: number, month: number, day: number, timezone: string) {
  const midnight = Date.UTC(year, month - 1, day);
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  let instant = midnight;
  for (let pass = 0; pass < 2; pass++) {
    const parts = fmt.formatToParts(instant);
    const part = (name: string) => Number(parts.find(p => p.type === name)!.value);
    instant += midnight - Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'), part('second'));
  }
  return new Date(instant);
}

export function analyticsDateWindow(start: string, end: string, timezone: string) {
  const [y, m, d] = start.split('-').map(Number);
  const next = new Date(`${end}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return { start: analyticsLocalMidnightToUtc(y, m, d, timezone), endExclusive: analyticsLocalMidnightToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), timezone) };
}
