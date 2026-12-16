import crypto from 'node:crypto';
import {
  collectFieldNames,
  combineConditions,
  evaluate,
  expressionValue,
  METRIC_FIELDS,
  parseCondition,
  RAW_FIELDS,
  type ExprNode,
} from './filterExpression.js';
import {
  db, commitWorkspaceSettings,
  fetchWorkspaceSettings,
  type PersistedWorkspaceSettings,
} from './accounts.js';
import { instrumentMetadata, normalize } from './instruments.js';
import {
  CLOSE_SECONDS,
  getTehranParts,
  OPEN_SECONDS,
  PURGE_SECONDS,
  sessionStatus,
  sourceSeconds,
} from './marketSession.js';
import type { MarketReadStore } from './marketStore.js';
import { number } from './numbers.js';
import { dailyBar, intradayBars, percentage, quoteDetails } from './ownedStocks.js';
import {
  CLASSIC_FILTER_ID,
  CLASSIC_MATCH_LABELS,
  classicFilter,
  DECLINING_STOCKS_FILTER_ID,
  decliningStocksFilter,
  defaultSettings,
  MATCH_LOG_LABELS,
  validateSettings,
  type MarketFilter,
  type MarketSettings,
} from './schemas.js';

const FRESH_SECONDS = 60;
const MAX_MOVE_SECONDS = 180;
const LIVE_SECONDS = 10;
const ALERT_SECONDS = 60;
const WORKSPACE_IDLE_MS = 12 * 60 * 60 * 1000;
const SESSION_FILTER_IDS = new Set([CLASSIC_FILTER_ID, DECLINING_STOCKS_FILTER_ID]);
const METRIC_SET = new Set<string>(METRIC_FIELDS);

export class RevisionConflictError extends Error {}
export class ValidationError extends Error {}
export class NotFoundError extends Error {}

interface CompiledRule {
  nodes: ExprNode[];
  parameters: Record<string, number | string | null>;
  requiresFreshQuote: boolean;
  names: string[];
}

interface FilterSnapshot {
  filter_id: string;
  filter_name: string;
  mode: 'all' | 'any';
  conditions: string[];
  parameters: Record<string, number | string>;
  log_fields: string[];
}

interface FilterArrival {
  id: string;
  symbol: string;
  name: string;
  price: number | null;
  matched_at: string;
  source_time: string;
  filters: FilterSnapshot[];
  match_values: Record<string, unknown>;
  owned_declining_filter?: string;
}

interface FilterBatch {
  id: number;
  day: string;
  matched_at: string;
  matched_at_ms: number;
  events: FilterArrival[];
}

interface MarketRow {
  id: string;
  symbol: string;
  name: string;
  industry: string | null;
  last_price: number | null;
  daily_pct: number | null;
  close_price: number | null;
  yesterday_price: number | null;
  open_price: number | null;
  low: number | null;
  high: number | null;
  volume: number | null;
  value: number | null;
  trades: number | null;
  buy_value: number | null;
  sell_value: number | null;
  change_pct: number | null;
  source_time: string | null;
  direction: 'up' | 'down' | 'flat' | 'unknown';
  filters: string[];
  window_seconds: number | null;
  fresh?: boolean;
  kind?: 'watch' | 'owned';
  rise_at?: string | null;
  fall_at?: string | null;
}

interface Observation {
  id: string;
  symbol: string;
  name: string;
  last_price: number | null;
  previous_close: number | null;
  daily_change_pct: number | null;
  interval_seconds: number | null;
  delta: { tvol: number | null; tval: number | null; tno: number | null } | null;
  scan: {
    quality: string;
    watermark: number | null;
    incremental_return_pct: number | null;
    rolling_return_pct: number | null;
    rolling_return_span_seconds: number | null;
  };
}

interface SymbolState {
  day: string;
  seconds: number;
  price: number;
  tvol: number | null;
  tval: number | null;
  tno: number | null;
  points: Array<[number, number]>;
  lastStamp: string;
  riseAt: string | null;
  fallAt: string | null;
}

interface MarketReport {
  poll_id: number;
  received_at: string;
  received_at_ms: number;
  observations: Observation[];
}

type MarketEntry = ReturnType<typeof buildMarketEntry>;

function compileRules(settings: MarketSettings): Map<string, CompiledRule> {
  const compiled = new Map<string, CompiledRule>();
  for (const rule of settings.filters) {
    const disabled = new Set(rule.disabled_conditions);
    const nodes = rule.expressions
      .filter((_, idx) => !disabled.has(idx))
      .map((expr) => parseCondition(expr, rule.parameters));
    const names: string[] = [];
    for (const node of nodes) {
      for (const name of collectFieldNames(node)) {
        if (!names.includes(name)) names.push(name);
      }
    }
    const requiresFreshQuote = !SESSION_FILTER_IDS.has(rule.id) || names.some((n) => METRIC_SET.has(n));
    const parameters: Record<string, number | string | null> = {};
    for (const [k, v] of Object.entries(rule.parameters)) {
      parameters[k] = expressionValue(v);
    }
    compiled.set(rule.id, { nodes, parameters, requiresFreshQuote, names });
  }
  return compiled;
}

function largestOrder(raw: Record<string, unknown>, side: 'buy' | 'sell'): number | null {
  let largest: number | null = null;
  const pricePrefix = side === 'buy' ? 'pd' : 'po';
  const volPrefix = side === 'buy' ? 'qd' : 'qo';
  for (let level = 1; level <= 5; level++) {
    const price = number(raw, `${pricePrefix}${level}`);
    const volume = number(raw, `${volPrefix}${level}`);
    if (price === null || volume === null || price <= 0 || volume <= 0) continue;
    const value = price * volume;
    if (Number.isFinite(value)) {
      largest = Math.max(largest ?? 0, value);
    }
  }
  return largest;
}

function extractMove(
  scan: Observation['scan'],
  valueName: 'incremental_return_pct' | 'rolling_return_pct',
  span: number | null,
): [number, number] | null {
  const val = scan[valueName];
  if (scan.quality !== 'accepted' || val === null || !Number.isFinite(val)) return null;
  if (span === null || !Number.isFinite(span) || span <= 0 || span > MAX_MOVE_SECONDS) return null;
  return [Math.round(val * 1e8) / 1e8, span];
}

function buildMarketEntry(raw: Record<string, unknown>, metric: Observation) {
  const scan = metric.scan;
  let interval = extractMove(scan, 'incremental_return_pct', metric.interval_seconds);
  let window = extractMove(scan, 'rolling_return_pct', scan.rolling_return_span_seconds);
  if (scan.watermark !== sourceSeconds(raw.time)) {
    interval = null;
    window = null;
  }
  const move = interval ?? window;
  const fields: Record<string, number | string | null> = {};
  for (const key of RAW_FIELDS) {
    fields[key] = number(raw, key);
  }
  for (const key of ['pl', 'pc', 'pf', 'py', 'pmin', 'pmax', 'tmin', 'tmax'] as const) {
    const val = fields[key];
    if (typeof val === 'number' && val <= 0) fields[key] = null;
  }
  const delta = metric.delta;
  fields.symbol = metric.symbol || (typeof raw.l18 === 'string' ? raw.l18 : null);
  fields.name = metric.name || (typeof raw.l30 === 'string' ? raw.l30 : '');
  fields.industry = typeof raw.cs === 'string' ? raw.cs : null;
  fields.interval_pct = interval ? interval[0] : null;
  fields.window_pct = window ? window[0] : null;
  fields.interval_volume = delta?.tvol ?? null;
  fields.interval_value = delta?.tval ?? null;
  fields.interval_trades = delta?.tno ?? null;
  fields.buy_value = largestOrder(raw, 'buy');
  fields.sell_value = largestOrder(raw, 'sell');

  const row: MarketRow = {
    id: metric.id,
    symbol: String(fields.symbol ?? metric.id),
    name: String(fields.name ?? ''),
    industry: typeof fields.industry === 'string' ? fields.industry : null,
    last_price: typeof fields.pl === 'number' ? fields.pl : null,
    daily_pct: typeof fields.plp === 'number' ? fields.plp : null,
    close_price: typeof fields.pc === 'number' ? fields.pc : null,
    yesterday_price: typeof fields.py === 'number' ? fields.py : null,
    open_price: typeof fields.pf === 'number' ? fields.pf : null,
    low: typeof fields.tmin === 'number' ? fields.tmin : null,
    high: typeof fields.tmax === 'number' ? fields.tmax : null,
    volume: typeof fields.interval_volume === 'number' ? fields.interval_volume : null,
    value: typeof fields.interval_value === 'number' ? fields.interval_value : null,
    trades: typeof fields.interval_trades === 'number' ? fields.interval_trades : null,
    buy_value: typeof fields.buy_value === 'number' ? fields.buy_value : null,
    sell_value: typeof fields.sell_value === 'number' ? fields.sell_value : null,
    change_pct: move ? move[0] : null,
    source_time: typeof raw.time === 'string' ? raw.time : null,
    direction: 'unknown',
    filters: [],
    window_seconds: move ? move[1] : null,
  };

  return { row, fields, interval, window };
}

function captureIsFresh(report: MarketReport | null, now: Date): boolean {
  if (!report) return false;
  const nowParts = getTehranParts(now);
  const capParts = getTehranParts(new Date(report.received_at_ms));
  if (nowParts.timeSeconds < OPEN_SECONDS || nowParts.timeSeconds >= CLOSE_SECONDS) return false;
  if (capParts.dateIso !== nowParts.dateIso) return false;
  if (capParts.timeSeconds < OPEN_SECONDS || capParts.timeSeconds >= CLOSE_SECONDS) return false;
  const ageSec = (now.getTime() - report.received_at_ms) / 1000;
  return ageSec >= -2 && ageSec <= FRESH_SECONDS;
}

function quoteAge(row: MarketRow, fields: Record<string, number | string | null>, wallSeconds: number): number | null {
  const sec = sourceSeconds(row.source_time);
  const price = typeof fields.pl === 'number' ? fields.pl : null;
  const low = typeof fields.tmin === 'number' ? fields.tmin : null;
  const high = typeof fields.tmax === 'number' ? fields.tmax : null;
  if (
    sec !== null &&
    sec >= OPEN_SECONDS &&
    sec < CLOSE_SECONDS &&
    sec <= wallSeconds + 2 &&
    price !== null &&
    low !== null &&
    high !== null &&
    low > 0 &&
    low < high &&
    price >= low &&
    price <= high
  ) {
    return wallSeconds - sec;
  }
  return null;
}

class UserWorkspace {
  readonly uid: string;
  settings: MarketSettings;
  compiled: Map<string, CompiledRule>;
  lastAccessMs: number = Date.now();

  matchCache = new Map<string, string[]>();
  filterStateDay = '';
  filterStateCaptureId = -1;
  filterStateRevision = -1;
  activeFilterState = new Map<string, Record<string, string>>();
  filterBatches: FilterBatch[] = [];
  batchCounter = 0;

  ownedIntraday = new Map<string, Array<{ stamp: unknown; price: number; receivedAt: Date }>>();

  constructor(uid: string, settings: MarketSettings) {
    this.uid = uid;
    const saved = db.prepare('SELECT activity FROM users WHERE uid=?').get(uid)?.activity;
    if (saved) {
      const state = JSON.parse(String(saved));
      this.filterBatches = state.filterBatches;
      this.batchCounter = state.batchCounter;
      this.activeFilterState = new Map(state.active);
      this.filterStateDay = state.day;
      this.filterStateCaptureId = state.captureId;
      this.filterStateRevision = state.revision;
      this.ownedIntraday = new Map(state.bars);
      for (const series of this.ownedIntraday.values()) for (const bar of series) bar.receivedAt = new Date(bar.receivedAt);
    }
    this.settings = settings;
    this.compiled = compileRules(settings);
  }

  touch(): void {
    this.lastAccessMs = Date.now();
  }

  resetSessionData(): void {
    this.matchCache.clear();
    this.filterBatches = [];
    this.activeFilterState.clear();
    this.ownedIntraday.clear();
  }

  persistedPayload(settingsOverride?: MarketSettings): PersistedWorkspaceSettings {
    const targetSettings = settingsOverride ?? this.settings;
    return {
      ownerId: this.uid,
      revision: targetSettings.revision,
      drop_pct: targetSettings.drop_pct,
      filters: targetSettings.filters,
      holdings: targetSettings.holdings,
    };
  }

  recordOwnedBars(rawRows: Map<string, Record<string, unknown>>, receivedAt: Date): void {
    for (const h of this.settings.holdings) {
      if (h.kind !== 'owned') continue;
      const raw = rawRows.get(h.id);
      if (!raw) continue;
      const price = number(raw, 'pl');
      if (price !== null && price > 0) {
        const intra = this.ownedIntraday.get(h.id) ?? [];
        intra.push({ stamp: raw.time, price, receivedAt });
        if (intra.length > 1500) intra.shift();
        this.ownedIntraday.set(h.id, intra);
      }
    }
  }

  matchingRules(fields: Record<string, number | string | null>, quoteFresh: boolean): MarketFilter[] {
    const values: Record<string, number | string | null> = {};
    for (const [k, v] of Object.entries(fields)) {
      values[k] = expressionValue(v);
    }
    const matched: MarketFilter[] = [];
    for (const rule of this.settings.filters) {
      if (!rule.enabled) continue;
      const compiled = this.compiled.get(rule.id);
      if (!compiled || !compiled.nodes.length) continue;
      if (!quoteFresh && compiled.requiresFreshQuote) continue;
      const scope = { ...values, ...compiled.parameters };
      const outcomes = compiled.nodes.map((node) => {
        const res = evaluate(node, scope);
        return res === true ? true : res === false ? false : null;
      });
      if (combineConditions(outcomes, rule.mode === 'all') === true) {
        matched.push(rule);
      }
    }
    return matched;
  }

  matchedFilterNames(key: string, fields: Record<string, number | string | null>, quoteFresh: boolean): string[] {
    const cacheKey = `${key}:${quoteFresh ? 1 : 0}`;
    const cached = this.matchCache.get(cacheKey);
    if (cached) return cached;
    const names = this.matchingRules(fields, quoteFresh).map((r) => r.name);
    this.matchCache.set(cacheKey, names);
    return names;
  }

  recordActivity(now: Date, report: MarketReport | null, marketEntries: Map<string, MarketEntry>): void {
    if (!report || !captureIsFresh(report, now)) return;
    const parts = getTehranParts(now);
    const day = parts.dateIso;
    const captureId = report.poll_id;
    const revision = this.settings.revision;

    if (
      this.filterStateDay === day &&
      (captureId < this.filterStateCaptureId ||
        (captureId === this.filterStateCaptureId && revision <= this.filterStateRevision))
    ) {
      return;
    }

    const previous = this.filterStateDay === day ? this.activeFilterState : new Map<string, Record<string, string>>();
    const definitions = new Map<string, { signature: string; snapshot: FilterSnapshot }>();
    for (const rule of this.settings.filters) {
      if (!rule.enabled) continue;
      const disabled = new Set(rule.disabled_conditions);
      const conditions = rule.expressions.filter((_, idx) => !disabled.has(idx));
      const snapBase = {
        filter_name: rule.name,
        mode: rule.mode,
        conditions,
        parameters: rule.parameters,
      };
      const signature = crypto.createHash('sha256').update(JSON.stringify(snapBase)).digest('hex');
      let logFields = [...(this.compiled.get(rule.id)?.names ?? [])];
      if (rule.id === CLASSIC_FILTER_ID) {
        logFields = [...new Set([...Object.keys(CLASSIC_MATCH_LABELS), ...logFields])];
      }
      definitions.set(rule.id, {
        signature,
        snapshot: { ...snapBase, filter_id: rule.id, log_fields: logFields },
      });
    }

    const active = new Map<string, Record<string, string>>();
    const arrivals: FilterArrival[] = [];
    const owned = new Set(this.settings.holdings.filter((h) => h.kind === 'owned').map((h) => h.id));
    const wall = parts.timeSeconds;

    for (const [key, entry] of marketEntries) {
      const age = quoteAge(entry.row, entry.fields, wall);
      if (age === null) continue;
      const arrived: FilterSnapshot[] = [];
      const symbolState: Record<string, string> = {};
      for (const rule of this.matchingRules(entry.fields, age <= FRESH_SECONDS)) {
        const def = definitions.get(rule.id);
        if (!def) continue;
        symbolState[rule.id] = def.signature;
        if (owned.has(key) && rule.id === DECLINING_STOCKS_FILTER_ID) {
          symbolState.owned_decline =
            previous.get(key)?.owned_decline || `declining:${day}:${key}:${captureId}:${revision}`;
        }
        if (previous.get(key)?.[rule.id] !== def.signature) {
          arrived.push(def.snapshot);
        }
      }
      if (Object.keys(symbolState).length) active.set(key, symbolState);
      if (arrived.length) {
        const matchValues: Record<string, unknown> = {};
        for (const r of arrived) {
          for (const field of r.log_fields) {
            if (Object.hasOwn(entry.fields, field)) matchValues[field] = entry.fields[field];
          }
        }
        const sourceTime = (entry.row.source_time ?? '')
          .split(':')
          .map((p) => p.padStart(2, '0'))
          .join(':');
        const arrival: FilterArrival = {
          id: key,
          symbol: entry.row.symbol,
          name: entry.row.name,
          price: entry.row.last_price,
          matched_at: parts.isoTimestamp,
          source_time: sourceTime,
          filters: arrived,
          match_values: matchValues,
        };
        if (owned.has(key)) {
          const dec = arrived.find((r) => r.filter_id === DECLINING_STOCKS_FILTER_ID);
          if (dec) arrival.owned_declining_filter = dec.filter_name;
        }
        arrivals.push(arrival);
      }
    }

    if (arrivals.length) {
      const batchId = ++this.batchCounter;
      this.filterBatches.push({
        id: batchId,
        day,
        matched_at: parts.isoTimestamp,
        matched_at_ms: now.getTime(),
        events: arrivals.sort((a, b) => a.id.localeCompare(b.id)),
      });
      if (this.filterBatches.length > 500) this.filterBatches.shift();
    }
    this.filterStateDay = day;
    this.filterStateCaptureId = captureId;
    this.filterStateRevision = revision;
    this.activeFilterState = active;
    db.prepare('UPDATE users SET activity=? WHERE uid=?').run(JSON.stringify({
      filterBatches:this.filterBatches, batchCounter:this.batchCounter, active:[...active],
      day, captureId, revision, bars:[...this.ownedIntraday]
    }), this.uid);
  }

  activityPreview(now: Date) {
    const day = getTehranParts(now).dateIso;
    const todayBatches = this.filterBatches.filter((b) => b.day === day);
    let live: Array<Record<string, unknown>> = [];
    let liveCount = 0;
    let liveId: string | null = null;
    let remainingMs = 0;
    let historyVersion = day;

    const latest = todayBatches[todayBatches.length - 1];
    if (latest) {
      historyVersion = `${day}:${latest.id}`;
      const ageSec = (now.getTime() - latest.matched_at_ms) / 1000;
      if (ageSec >= 0 && ageSec < LIVE_SECONDS) {
        liveId = `${day}:${latest.id}`;
        remainingMs = Math.round((LIVE_SECONDS - ageSec) * 1000);
        liveCount = latest.events.length;
        live = latest.events.map((ev) => ({
          id: ev.id,
          symbol: ev.symbol,
          name: ev.name,
          price: ev.price,
          matched_at: ev.matched_at,
          filters: ev.filters.map((f) => f.filter_name),
        }));
      }
    }

    const latestBySymbol = new Map<string, { batchId: number; ev: FilterArrival }>();
    for (const batch of todayBatches) {
      for (const ev of batch.events) {
        latestBySymbol.set(ev.id, { batchId: batch.id, ev });
      }
    }
    const sorted = [...latestBySymbol.values()].sort(
      (a, b) => b.batchId - a.batchId || a.ev.id.localeCompare(b.ev.id),
    );
    const recent = sorted.slice(0, 10).map(({ ev }) => ({
      id: ev.id,
      symbol: ev.symbol,
      name: ev.name,
      price: ev.price,
      matched_at: ev.matched_at,
      filters: ev.filters.map((f) => f.filter_name),
    }));

    return {
      live,
      live_count: liveCount,
      live_id: liveId,
      live_remaining_ms: remainingMs,
      recent,
      recent_count: sorted.length,
      history_version: historyVersion,
    };
  }

  alertBatches(now: Date) {
    const day = getTehranParts(now).dateIso;
    const cutoff = now.getTime() - ALERT_SECONDS * 1000;
    return this.filterBatches
      .filter((b) => b.day === day && b.matched_at_ms >= cutoff && b.matched_at_ms <= now.getTime())
      .map((b) => {
        const matches = b.events
          .map((ev) => {
            const names = ev.filters
              .map((f) => f.filter_name)
              .filter((name) => name !== ev.owned_declining_filter);
            return names.length ? { id: ev.id, symbol: ev.symbol, filters: names } : null;
          })
          .filter((x): x is { id: string; symbol: string; filters: string[] } => x !== null);
        return { id: `${day}:${b.id}`, matches };
      });
  }

  dropAlerts(
    now: Date,
    holdingIds: string[],
    report: MarketReport | null,
    marketEntries: Map<string, MarketEntry>,
    options: { includeEventId?: boolean; includeDetails?: boolean } = {},
  ) {
    if (!holdingIds.length || !report || !captureIsFresh(report, now)) return [];
    const parts = getTehranParts(now);
    const wall = parts.timeSeconds;
    const day = parts.dateIso;
    const declining = this.settings.filters.find(
      (r) => r.enabled && r.id === DECLINING_STOCKS_FILTER_ID,
    )?.name;
    const alerts: Array<Record<string, unknown>> = [];

    for (const key of holdingIds) {
      const entry = marketEntries.get(key);
      if (!entry) continue;
      const { row, fields, interval, window } = entry;
      const drop = [interval, window].find((m) => m && m[0] <= -this.settings.drop_pct) ?? null;
      const age = drop ? quoteAge(row, fields, wall) : null;
      const validDrop = age !== null && age <= FRESH_SECONDS ? drop : null;
      const declineId =
        declining &&
        this.filterStateDay === day &&
        this.filterStateCaptureId === report.poll_id &&
        this.filterStateRevision === this.settings.revision
          ? this.activeFilterState.get(key)?.owned_decline
          : undefined;

      if (!validDrop && !declineId) continue;
      const basis = validDrop ? (validDrop === interval ? 'interval' : 'window') : 'filter';
      const alert: Record<string, unknown> = {
        id: key,
        symbol: row.symbol,
        change_pct: validDrop ? validDrop[0] : null,
      };
      if (options.includeEventId) {
        alert.event_id = validDrop
          ? `market-drop:${row.id}:${day}:${row.source_time}:${basis}`
          : declineId;
      }
      if (declineId) {
        alert.filter_name = declining;
        alert.filter_event_id = declineId;
      }
      if (options.includeDetails) {
        alert.basis = basis;
        alert.direction = 'down';
        alert.window_seconds = validDrop ? validDrop[1] : null;
        alert.fall_at = row.source_time;
        alert.received_at = report.received_at;
      }
      alerts.push(alert);
    }
    return alerts;
  }
}

export class MarketRuntime {
  private readonly readStore: MarketReadStore;
  private readonly isCollectorActive: () => boolean;
  private report: MarketReport | null = null;
  private rawRows = new Map<string, Record<string, unknown>>();
  private directory = new Map<string, { id: string; symbol: string; name: string }>();
  private symbolStates = new Map<string, SymbolState>();
  private pollCounter = 0;

  private marketEntries = new Map<string, MarketEntry>();
  private workspaces = new Map<string, UserWorkspace>();
  private loadingWorkspaces = new Map<string, Promise<UserWorkspace>>();
  private lastRetentionPhase = '';

  constructor(readStore: MarketReadStore, isCollectorActive: () => boolean = () => false) {
    this.readStore = readStore;
    this.isCollectorActive = isCollectorActive;
    this.hydrateFromDatabase();
  }

  private hydrateFromDatabase(): void {
    for (const item of this.readStore.loadDirectory()) {
      this.directory.set(item.id, item);
    }
    const latest = this.readStore.loadLatestCapture();
    if (!latest) return;
    const now = new Date();
    const nowParts = getTehranParts(now);
    const capDate = new Date(latest.receivedAtMs);
    const capParts = getTehranParts(capDate);
    const session = sessionStatus(now);
    const sameDayManualAfterPurge = capParts.dateIso === nowParts.dateIso && capParts.timeSeconds >= PURGE_SECONDS;
    if ((session.retaining_data && capParts.dateIso === nowParts.dateIso) || sameDayManualAfterPurge) {
      this.ingestCapture(latest.rows, capDate, latest.pollId);
    }
  }

  evictUser(uid: string): void {
    this.workspaces.delete(uid);
  }

  private purgeExpired(now: Date): void {
    if (this.workspaces.size > 50) {
      const cutoff = now.getTime() - WORKSPACE_IDLE_MS;
      for (const [uid, ws] of this.workspaces) {
        if (ws.lastAccessMs < cutoff) this.workspaces.delete(uid);
      }
    }
    const session = sessionStatus(now);
    const phase = `${session.date}:${session.retaining_data}`;
    if (phase === this.lastRetentionPhase) return;
    this.lastRetentionPhase = phase;
    if (!session.retaining_data) {
      this.report = null;
      this.rawRows.clear();
      this.symbolStates.clear();
      this.marketEntries.clear();
      for (const ws of this.workspaces.values()) {
        ws.resetSessionData();
      }
    }
  }

  private async ensureWorkspace(uid: string): Promise<UserWorkspace> {
    const existing = this.workspaces.get(uid);
    if (existing) {
      existing.touch();
      return existing;
    }
    const inflight = this.loadingWorkspaces.get(uid);
    if (inflight) return inflight;

    const loader = (async () => {
      const persisted = await fetchWorkspaceSettings(uid);
      let settings: MarketSettings;
      if (!persisted) {
        settings = defaultSettings();
        await commitWorkspaceSettings(uid, {
          ownerId: uid,
          revision: settings.revision,
          drop_pct: settings.drop_pct,
          filters: settings.filters,
          holdings: settings.holdings,
        });
      } else {
        try {
          settings = validateSettings(persisted);
        } catch {
          settings = {
            ...defaultSettings(),
            revision: persisted.revision,
          };
        }
      }

      const ws = new UserWorkspace(uid, settings);
      if (this.report) {
        ws.recordOwnedBars(this.rawRows, new Date(this.report.received_at_ms));
        ws.recordActivity(new Date(), this.report, this.marketEntries);
      }
      this.workspaces.set(uid, ws);
      return ws;
    })();

    this.loadingWorkspaces.set(uid, loader);
    try {
      return await loader;
    } finally {
      this.loadingWorkspaces.delete(uid);
    }
  }

  ingestCapture(rawList: unknown[], receivedAt: Date = new Date(), persistedPollId?: number): void {
    this.purgeExpired(receivedAt);
    const parts = getTehranParts(receivedAt);
    const day = parts.dateIso;
    const pollId = typeof persistedPollId === 'number' && persistedPollId > 0
      ? Math.max(this.pollCounter + 1, persistedPollId)
      : ++this.pollCounter;
    this.pollCounter = pollId;
    const observations: Observation[] = [];
    const nextRaw = new Map<string, Record<string, unknown>>();

    for (const item of rawList) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const raw = item as Record<string, unknown>;
      const idStr = String(raw.id ?? '').trim();
      const symbol = typeof raw.l18 === 'string' ? raw.l18.trim() : '';
      if (!/^\d+$/.test(idStr) || Number(idStr) <= 0 || !symbol) continue;

      const meta = instrumentMetadata(raw);
      this.directory.set(idStr, { id: idStr, symbol, name: meta.name });
      if (meta.instrument_type !== 'stock') continue;

      nextRaw.set(idStr, raw);
      const sec = sourceSeconds(raw.time);
      const price = number(raw, 'pl');
      const tvol = number(raw, 'tvol');
      const tval = number(raw, 'tval');
      const tno = number(raw, 'tno');

      let quality = 'baseline';
      let intervalSeconds: number | null = null;
      let incrementalPct: number | null = null;
      let rollingPct: number | null = null;
      let rollingSpan: number | null = null;
      let delta: Observation['delta'] = null;

      if (sec !== null && price !== null && price > 0) {
        const prev = this.symbolStates.get(idStr);
        if (!prev || prev.day !== day) {
          this.symbolStates.set(idStr, {
            day,
            seconds: sec,
            price,
            tvol,
            tval,
            tno,
            points: [[sec, price]],
            lastStamp: String(raw.time),
            riseAt: null,
            fallAt: null,
          });
        } else {
          const dt = sec - prev.seconds;
          if (dt > 0 && dt <= MAX_MOVE_SECONDS) {
            quality = 'accepted';
            intervalSeconds = dt;
            incrementalPct = prev.price > 0 ? (price / prev.price - 1) * 100 : null;
            if (price > prev.price) prev.riseAt = String(raw.time);
            else if (price < prev.price) prev.fallAt = String(raw.time);
            delta = {
              tvol: tvol !== null && prev.tvol !== null ? Math.max(0, tvol - prev.tvol) : null,
              tval: tval !== null && prev.tval !== null ? Math.max(0, tval - prev.tval) : null,
              tno: tno !== null && prev.tno !== null ? Math.max(0, tno - prev.tno) : null,
            };
            prev.points = [...prev.points.filter(([s]) => s >= sec - 300), [sec, price]];
            const anchors = prev.points.filter(([s]) => s <= sec - 60);
            if (anchors.length) {
              const anchor = anchors[anchors.length - 1];
              rollingPct = anchor[1] > 0 ? (price / anchor[1] - 1) * 100 : null;
              rollingSpan = sec - anchor[0];
            }
            prev.seconds = sec;
            prev.price = price;
            prev.tvol = tvol;
            prev.tval = tval;
            prev.tno = tno;
            prev.lastStamp = String(raw.time);
          } else if (dt > MAX_MOVE_SECONDS) {
            quality = 'gap_baseline';
            prev.seconds = sec;
            prev.price = price;
            prev.tvol = tvol;
            prev.tval = tval;
            prev.tno = tno;
            prev.points = [[sec, price]];
          } else {
            quality = 'duplicate';
          }
        }
      }

      observations.push({
        id: idStr,
        symbol,
        name: meta.name,
        last_price: price,
        previous_close: number(raw, 'py'),
        daily_change_pct: number(raw, 'plp'),
        interval_seconds: intervalSeconds,
        delta,
        scan: {
          quality,
          watermark: sec,
          incremental_return_pct: incrementalPct,
          rolling_return_pct: rollingPct,
          rolling_return_span_seconds: rollingSpan,
        },
      });
    }

    this.rawRows = nextRaw;
    this.report = {
      poll_id: pollId,
      received_at: parts.isoTimestamp,
      received_at_ms: receivedAt.getTime(),
      observations,
    };
    this.rebuildMarketEntries();
    for (const ws of this.workspaces.values()) {
      ws.recordOwnedBars(this.rawRows, receivedAt);
      ws.recordActivity(receivedAt, this.report, this.marketEntries);
    }
  }

  private rebuildMarketEntries(): void {
    this.marketEntries.clear();
    if (!this.report) return;
    for (const obs of this.report.observations) {
      const raw = this.rawRows.get(obs.id) ?? {};
      this.marketEntries.set(obs.id, buildMarketEntry(raw, obs));
    }
    for (const ws of this.workspaces.values()) {
      ws.matchCache.clear();
    }
  }

  symbols(query: string) {
    const q = normalize(query);
    if (!q || !this.directory.size) return [];
    const found: Array<{ rank: number; symbol: string; id: string; item: { id: string; symbol: string; name: string } }> = [];
    for (const item of this.directory.values()) {
      const sym = normalize(item.symbol);
      const name = normalize(item.name);
      const normId = normalize(item.id);
      if (sym.includes(q) || name.includes(q) || q === normId) {
        const rank = q === sym || q === normId ? 0 : sym.startsWith(q) ? 1 : 2;
        found.push({ rank, symbol: sym, id: item.id, item });
      }
    }
    found.sort((a, b) => a.rank - b.rank || a.symbol.localeCompare(b.symbol) || a.id.localeCompare(b.id));
    return found.slice(0, 15).map((x) => x.item);
  }

  async save(uid: string, rawSettings: unknown) {
    const ws = await this.ensureWorkspace(uid);
    let validated: MarketSettings;
    try {
      validated = validateSettings(rawSettings);
    } catch (err) {
      throw new ValidationError(err instanceof Error ? err.message : String(err));
    }
    if (validated.revision !== ws.settings.revision) {
      throw new RevisionConflictError('تنظیمات تغییر کرده است؛ صفحه را تازه کنید و دوباره ذخیره کنید.');
    }
    const compiled = compileRules(validated);
    const previous = new Map(ws.settings.holdings.map((h) => [h.id, h]));
    const seen = new Set<string>();
    const holdings = validated.holdings.map((item) => {
      const key = normalize(item.id);
      const hits = [...this.directory.values()]
        .filter((e) => normalize(e.id) === key || normalize(e.symbol) === key)
        .map((e) => e.id);
      if (!hits.length && previous.has(item.id)) hits.push(item.id);
      if (hits.length !== 1) {
        throw new ValidationError('نماد را از فهرست سهام ثبت‌شده انتخاب کنید.');
      }
      const symbolId = hits[0];
      if (seen.has(symbolId)) {
        throw new ValidationError('هر نماد را فقط یک بار به فهرست اضافه کنید.');
      }
      seen.add(symbolId);
      const entry = this.directory.get(symbolId);
      const existing = previous.get(symbolId);
      return {
        id: symbolId,
        kind: item.kind,
        symbol: entry?.symbol || existing?.symbol || item.symbol || '',
        name: entry?.name || existing?.name || item.name || '',
        note: existing?.note ?? item.note ?? '',
      };
    });

    const nextSettings: MarketSettings = {
      ...validated,
      holdings,
      revision: validated.revision + 1,
    };

    await commitWorkspaceSettings(uid, ws.persistedPayload(nextSettings));

    ws.settings = nextSettings;
    ws.compiled = compiled;
    ws.matchCache.clear();
    if (this.report) {
      ws.recordOwnedBars(this.rawRows, new Date(this.report.received_at_ms));
    }
    ws.recordActivity(new Date(), this.report, this.marketEntries);
    return this.buildResultForWorkspace(ws);
  }

  async notifications(uid: string) {
    const ws = await this.ensureWorkspace(uid);
    const now = new Date();
    this.purgeExpired(now);
    ws.recordActivity(now, this.report, this.marketEntries);
    const parts = getTehranParts(now);
    const marketOpen = parts.timeSeconds >= OPEN_SECONDS && parts.timeSeconds < CLOSE_SECONDS;
    const batches = marketOpen ? ws.alertBatches(now) : [];
    const fresh = captureIsFresh(this.report, now);
    if (!fresh && !batches.length) {
      return { filter_activity: null, alerts: [] };
    }
    const preview = ws.activityPreview(now);
    return {
      filter_activity: {
        live: preview.live,
        live_count: preview.live_count,
        live_id: preview.live_id,
        alert_batches: batches,
      },
      alerts: ws.dropAlerts(
        now,
        ws.settings.holdings.map((h) => h.id),
        this.report,
        this.marketEntries,
        { includeEventId: true },
      ),
    };
  }

  async filterHistory(uid: string) {
    const ws = await this.ensureWorkspace(uid);
    const now = new Date();
    this.purgeExpired(now);
    ws.recordActivity(now, this.report, this.marketEntries);
    const parts = getTehranParts(now);
    const day = parts.dateIso;
    const retaining = parts.timeSeconds >= OPEN_SECONDS && parts.timeSeconds < PURGE_SECONDS;
    const items: Array<Record<string, unknown>> = [];
    if (retaining) {
      const batches = ws.filterBatches.filter((b) => b.day === day).slice().reverse();
      for (const batch of batches) {
        for (const ev of batch.events) {
          for (const rule of ev.filters) {
            items.push({
              id: ev.id,
              symbol: ev.symbol,
              name: ev.name,
              price: ev.price,
              matched_at: ev.matched_at,
              filter_id: rule.filter_id,
              filter_name: rule.filter_name,
              mode: rule.mode,
              conditions: rule.conditions,
              parameters: rule.parameters,
            });
          }
        }
      }
    }
    return {
      date: day,
      items,
      alerts: ws.dropAlerts(
        now,
        ws.settings.holdings.map((h) => h.id),
        this.report,
        this.marketEntries,
      ),
    };
  }

  async filterMatchLog(uid: string, filterId?: string | null) {
    const ws = await this.ensureWorkspace(uid);
    const now = new Date();
    this.purgeExpired(now);
    ws.recordActivity(now, this.report, this.marketEntries);
    const parts = getTehranParts(now);
    const day = parts.dateIso;
    const filtersMap = new Map(ws.settings.filters.map((r) => [r.id, r]));
    const rule = filtersMap.get(filterId || CLASSIC_FILTER_ID) ?? ws.settings.filters[0] ?? null;
    const selection = rule ? { id: rule.id, name: rule.name } : null;
    const items: Array<{ symbol: string; name: string; matched_at: string; source_time: string; values: Record<string, unknown> }> = [];
    const fieldSet = new Set<string>();

    if (rule) {
      const includeParams = Boolean(filterId);
      const retaining = parts.timeSeconds >= OPEN_SECONDS && parts.timeSeconds < PURGE_SECONDS;
      if (retaining) {
        const batches = ws.filterBatches.filter((b) => b.day === day).slice().reverse();
        for (const batch of batches) {
          for (const ev of batch.events) {
            const matchedRule = ev.filters.find((f) => f.filter_id === rule.id);
            if (!matchedRule) continue;
            const values: Record<string, unknown> = {};
            for (const name of matchedRule.log_fields) {
              if (Object.hasOwn(ev.match_values, name)) {
                values[name] = ev.match_values[name];
              } else if (includeParams && Object.hasOwn(matchedRule.parameters, name)) {
                values[name] = matchedRule.parameters[name];
              }
            }
            items.push({
              symbol: ev.symbol,
              name: ev.name,
              matched_at: ev.matched_at,
              source_time: ev.source_time,
              values,
            });
          }
        }
      }
      if (rule.id === CLASSIC_FILTER_ID) {
        for (const f of Object.keys(CLASSIC_MATCH_LABELS)) fieldSet.add(f);
      }
      for (const name of ws.compiled.get(rule.id)?.names ?? []) {
        if (includeParams || !Object.hasOwn(rule.parameters, name)) fieldSet.add(name);
      }
      for (const item of items) {
        for (const name of Object.keys(item.values)) fieldSet.add(name);
      }
    }

    return {
      date: day,
      filters: ws.settings.filters.map((r) => ({ id: r.id, name: r.name })),
      filter: selection,
      columns: [...fieldSet].map((field) => ({ field, label: MATCH_LOG_LABELS[field] ?? 'پارامتر' })),
      items,
      alerts: ws.dropAlerts(
        now,
        ws.settings.holdings.map((h) => h.id),
        this.report,
        this.marketEntries,
      ),
    };
  }

  async ownedStocks(uid: string) {
    const ws = await this.ensureWorkspace(uid);
    const now = new Date();
    this.purgeExpired(now);
    const owned = ws.settings.holdings.filter((h) => h.kind === 'owned');
    const prices = new Map((this.report?.observations ?? []).map((obs) => [obs.id, obs]));
    const items = owned.map((holding) => {
      const obs = prices.get(holding.id);
      const lastPrice = obs?.last_price ?? null;
      const changePct = obs?.daily_change_pct ?? percentage(lastPrice, obs?.previous_close ?? null);
      return {
        id: holding.id,
        symbol: obs?.symbol || holding.symbol || holding.id,
        name: obs?.name || holding.name,
        last_price: lastPrice,
        change_pct: changePct,
      };
    });
    return {
      received_at: this.report?.received_at ?? null,
      revision: ws.settings.revision,
      items,
      alerts: ws.dropAlerts(
        now,
        owned.map((h) => h.id),
        this.report,
        this.marketEntries,
      ),
    };
  }

  async ownedStock(uid: string, symbolId: string) {
    const ws = await this.ensureWorkspace(uid);
    const holding = ws.settings.holdings.find((h) => h.id === symbolId && h.kind === 'owned');
    if (!holding) {
      throw new NotFoundError('این نماد در فهرست سهم‌های خریداری‌شده نیست.');
    }
    const now = new Date();
    const today = getTehranParts(now).dateIso;
    const raw = this.rawRows.get(symbolId) ?? null;
    const history = this.readStore.loadSymbolHistory(symbolId);
    const intraday = intradayBars(ws.ownedIntraday.get(symbolId) ?? []);

    if (raw && this.report) {
      const bar = dailyBar(raw, new Date(this.report.received_at_ms));
      if (bar && (!history.length || history[history.length - 1].day !== today)) {
        const cleanBar = { ...bar };
        delete cleanBar.source_second;
        history.push(cleanBar);
      }
    }

    return {
      id: symbolId,
      symbol: (typeof raw?.l18 === 'string' && raw.l18) || holding.symbol || symbolId,
      name: (typeof raw?.l30 === 'string' && raw.l30) || holding.name,
      note: holding.note,
      received_at: raw && this.report ? this.report.received_at : null,
      quote: raw ? quoteDetails(raw) : null,
      intraday,
      history,
      date: today,
    };
  }

  async saveOwnedNote(uid: string, symbolId: string, note: string) {
    const ws = await this.ensureWorkspace(uid);
    if (typeof note !== 'string' || note.length > 1000) {
      throw new ValidationError('یادداشت حداکثر ۱۰۰۰ نویسه است.');
    }
    const idx = ws.settings.holdings.findIndex((h) => h.id === symbolId && h.kind === 'owned');
    if (idx === -1) {
      throw new NotFoundError('این نماد در فهرست سهم‌های خریداری‌شده نیست.');
    }
    const holdings = [...ws.settings.holdings];
    holdings[idx] = { ...holdings[idx], note };
    const nextSettings: MarketSettings = {
      ...ws.settings,
      holdings,
      revision: ws.settings.revision + 1,
    };
    await commitWorkspaceSettings(uid, ws.persistedPayload(nextSettings));
    ws.settings = nextSettings;
    return { note };
  }

  async result(uid: string) {
    const ws = await this.ensureWorkspace(uid);
    return this.buildResultForWorkspace(ws);
  }

  private buildResultForWorkspace(ws: UserWorkspace) {
    const now = new Date();
    this.purgeExpired(now);
    ws.recordActivity(now, this.report, this.marketEntries);
    const parts = getTehranParts(now);
    const marketOpen = parts.timeSeconds >= OPEN_SECONDS && parts.timeSeconds < CLOSE_SECONDS;
    const fresh = captureIsFresh(this.report, now);
    const wall = parts.timeSeconds;

    const growth: MarketRow[] = [];
    const falling: MarketRow[] = [];
    const recommendations: MarketRow[] = [];
    const filterMatches: MarketRow[] = [];
    const current = new Map<string, MarketRow>();
    const tracked = new Map(ws.settings.holdings.map((h) => [h.id, h.kind]));

    for (const [key, entry] of this.marketEntries) {
      const row: MarketRow = { ...entry.row, filters: [] };
      const age = fresh ? quoteAge(row, entry.fields, wall) : null;
      const usable = age !== null && age <= FRESH_SECONDS;
      row.fresh = usable;
      const matches = age !== null ? ws.matchedFilterNames(key, entry.fields, usable) : [];
      row.filters = matches;

      if (tracked.has(key)) {
        const st = this.symbolStates.get(key);
        row.kind = tracked.get(key);
        row.rise_at = st?.riseAt ?? null;
        row.fall_at = st?.fallAt ?? null;
      }

      if (usable && row.change_pct !== null) {
        const change = row.change_pct;
        row.direction = change > 0 ? 'up' : change < 0 ? 'down' : 'flat';
        if (change > 0) {
          growth.push(row);
          if (row.filters.length) recommendations.push(row);
        } else if (change < 0) {
          falling.push(row);
        }
      }

      if (matches.length) {
        filterMatches.push(
          usable ? row : { ...row, filters: matches, change_pct: null, window_seconds: null },
        );
      }
      current.set(key, row);
    }

    const holdings: MarketRow[] = ws.settings.holdings.map((item) => {
      const live = current.get(item.id);
      if (live) return live;
      const dir = this.directory.get(item.id);
      const st = this.symbolStates.get(item.id);
      return {
        id: item.id,
        symbol: dir?.symbol || item.symbol || item.id,
        name: dir?.name || item.name,
        industry: null,
        kind: item.kind,
        last_price: null,
        daily_pct: null,
        close_price: null,
        yesterday_price: null,
        open_price: null,
        low: null,
        high: null,
        volume: null,
        value: null,
        trades: null,
        buy_value: null,
        sell_value: null,
        change_pct: null,
        source_time: null,
        direction: 'unknown',
        filters: [],
        fresh: false,
        window_seconds: null,
        rise_at: st?.riseAt ?? null,
        fall_at: st?.fallAt ?? null,
      };
    });

    growth.sort((a, b) => (b.change_pct ?? 0) - (a.change_pct ?? 0) || a.symbol.localeCompare(b.symbol) || a.id.localeCompare(b.id));
    falling.sort((a, b) => (a.change_pct ?? 0) - (b.change_pct ?? 0) || a.symbol.localeCompare(b.symbol) || a.id.localeCompare(b.id));
    recommendations.sort((a, b) => (b.change_pct ?? 0) - (a.change_pct ?? 0) || a.symbol.localeCompare(b.symbol) || a.id.localeCompare(b.id));
    filterMatches.sort((a, b) => a.symbol.localeCompare(b.symbol) || a.id.localeCompare(b.id));

    const alerts = ws.dropAlerts(
      now,
      ws.settings.holdings.map((h) => h.id),
      this.report,
      this.marketEntries,
      { includeEventId: true, includeDetails: true },
    ).map((item) => ({ ...(current.get(String(item.id)) ?? {}), ...item }));

    alerts.sort((a, b) => {
      const aNull = a.change_pct === null || a.change_pct === undefined ? 1 : 0;
      const bNull = b.change_pct === null || b.change_pct === undefined ? 1 : 0;
      return aNull - bNull || Number(a.change_pct ?? 0) - Number(b.change_pct ?? 0);
    });

    return {
      settings: ws.settings,
      new_filter_template: classicFilter(),
      filter_presets: [decliningStocksFilter()],
      settings_warning: null,
      collector_active: this.isCollectorActive(),
      poll_id: this.report?.poll_id ?? null,
      received_at: this.report?.received_at ?? null,
      market_open: marketOpen,
      fresh,
      growth,
      falling,
      recommendations,
      filter_matches: filterMatches,
      alerts,
      holdings,
      filter_activity: {
        ...ws.activityPreview(now),
        alert_batches: marketOpen ? ws.alertBatches(now) : [],
      },
    };
  }
}
