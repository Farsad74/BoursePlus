export const SAFE_INTERVAL = 1.05;
export const SESSION_REQUEST_TARGET = 2900;
export const REQUEST_INTERVAL = 15;
export const OPEN_SECONDS = 9 * 3600;
export const CLOSE_SECONDS = 12 * 3600 + 30 * 60;
export const PURGE_SECONDS = 23 * 3600;

export interface TehranParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  dateIso: string;
  timeSeconds: number;
  isoTimestamp: string;
}

const TEHRAN_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Tehran',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

export function getTehranParts(date: Date = new Date()): TehranParts {
  const parts = TEHRAN_FORMATTER.formatToParts(date);
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const year = Number(map.year);
  const month = Number(map.month);
  const day = Number(map.day);
  let hour = Number(map.hour);
  if (hour === 24) hour = 0;
  const minute = Number(map.minute);
  const second = Number(map.second);
  const pad = (n: number) => String(n).padStart(2, '0');
  const dateIso = `${year}-${pad(month)}-${pad(day)}`;
  const timeSeconds = hour * 3600 + minute * 60 + second;
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  const isoTimestamp = `${dateIso}T${pad(hour)}:${pad(minute)}:${pad(second)}.${ms}000+03:30`;
  return { year, month, day, hour, minute, second, dateIso, timeSeconds, isoTimestamp };
}

export function tehranDateOffset(dateIso: string, deltaDays: number): string {
  const d = new Date(`${dateIso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

export function tehranIsoAt(dateIso: string, hour: number, minute = 0, second = 0): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${dateIso}T${pad(hour)}:${pad(minute)}:${pad(second)}+03:30`;
}

export function sourceSeconds(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = Number(match[3]);
  if (hour > 23 || minute > 59 || second > 59) return null;
  return hour * 3600 + minute * 60 + second;
}

export interface SessionStatus {
  date: string;
  now: string;
  open: string;
  close: string;
  purge_at: string;
  retaining_data: boolean;
  next_open: string;
  active: boolean;
  export_ready: boolean;
  seconds_remaining: number;
  timezone: string;
  request_target: number;
}

export function sessionStatus(now: Date = new Date()): SessionStatus {
  const parts = getTehranParts(now);
  const active = parts.timeSeconds >= OPEN_SECONDS && parts.timeSeconds < CLOSE_SECONDS;
  const retaining = parts.timeSeconds >= OPEN_SECONDS && parts.timeSeconds < PURGE_SECONDS;
  const nextOpenDate = parts.timeSeconds < OPEN_SECONDS ? parts.dateIso : tehranDateOffset(parts.dateIso, 1);
  const secondsRemaining = parts.timeSeconds >= CLOSE_SECONDS
    ? 0
    : CLOSE_SECONDS - Math.max(OPEN_SECONDS, parts.timeSeconds);

  return {
    date: parts.dateIso,
    now: parts.isoTimestamp,
    open: tehranIsoAt(parts.dateIso, 9, 0, 0),
    close: tehranIsoAt(parts.dateIso, 12, 30, 0),
    purge_at: tehranIsoAt(parts.dateIso, 23, 0, 0),
    retaining_data: retaining,
    next_open: tehranIsoAt(nextOpenDate, 9, 0, 0),
    active,
    export_ready: false,
    seconds_remaining: secondsRemaining,
    timezone: 'Asia/Tehran',
    request_target: SESSION_REQUEST_TARGET,
  };
}

export function pacingSeconds(
  usage: { remaining?: number | null; session_remaining?: number; configured?: boolean; retry_after_ms?: number; retry_after?: number },
  targetInterval: number = REQUEST_INTERVAL,
): number | null {
  let remaining = usage.remaining;
  if (remaining !== null && remaining !== undefined && usage.session_remaining !== undefined) {
    remaining = Math.min(remaining, usage.session_remaining);
  }
  if (!usage.configured || !remaining) return null;
  const retryMs = usage.retry_after_ms ?? (usage.retry_after ?? 0) * 1000;
  return Math.max(targetInterval, SAFE_INTERVAL, retryMs / 1000);
}
