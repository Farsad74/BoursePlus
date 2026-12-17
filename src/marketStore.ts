import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CollectorSettings } from './marketCollector.js';
import { getTehranParts } from './marketSession.js';
import { dailyBar, HISTORY_DAYS, type DailyBar } from './ownedStocks.js';
import { instrumentMetadata } from './instruments.js';

export interface StoredCaptureMeta {
  pollId: number;
  receivedAt: string;
  receivedAtMs: number;
  rowCount: number;
}

export interface StoredMarketCapture {
  pollId: number;
  receivedAt: string;
  receivedAtMs: number;
  rows: Record<string, unknown>[];
}

export interface StoredDirectoryEntry {
  id: string;
  symbol: string;
  name: string;
}

/**
 * Read-only interface exposed to MarketRuntime and user-facing endpoints.
 * User sessions can only read stored market data; they cannot write market captures
 * or alter collector state.
 */
export interface MarketReadStore {
  loadLatestCapture(): StoredMarketCapture | null;
  loadLatestCaptureMeta(): StoredCaptureMeta | null;
  loadDirectory(): StoredDirectoryEntry[];
  loadSymbolHistory(symbolId: string, limitDays?: number): DailyBar[];
}

export class MarketStore {
  private readonly db: DatabaseSync;
  readonly dbPath: string;

  constructor(dbPath = path.resolve(process.cwd(), 'data', 'market.db')) {
    this.dbPath = dbPath;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS collector_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        settings_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS market_archive (poll_id INTEGER PRIMARY KEY, received_at_ms INTEGER NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS market_capture_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        poll_id INTEGER NOT NULL,
        received_at TEXT NOT NULL,
        received_at_ms INTEGER NOT NULL,
        row_count INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS market_symbols (
        symbol_id TEXT PRIMARY KEY,
        symbol TEXT NOT NULL,
        name TEXT NOT NULL,
        instrument_type TEXT NOT NULL,
        capture_poll_id INTEGER NOT NULL,
        raw_json TEXT,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_market_symbols_poll
        ON market_symbols (capture_poll_id, instrument_type);

      CREATE TABLE IF NOT EXISTS symbol_history (
        symbol_id TEXT NOT NULL,
        day TEXT NOT NULL,
        bar_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (symbol_id, day)
      );

      CREATE INDEX IF NOT EXISTS idx_symbol_history_day
        ON symbol_history (symbol_id, day DESC);
    `);
  }

  /**
   * Returns a strict read-only view for user-facing market reading.
   */
  readOnlyView(): MarketReadStore {
    return {
      loadLatestCapture: () => this.loadLatestCapture(),
      loadLatestCaptureMeta: () => this.loadLatestCaptureMeta(),
      loadDirectory: () => this.loadDirectory(),
      loadSymbolHistory: (symbolId: string, limitDays?: number) => this.loadSymbolHistory(symbolId, limitDays),
    };
  }

  // ==================== Collector-only write/config operations ====================

  getCollectorSettings(): CollectorSettings | null {
    const stmt = this.db.prepare('SELECT settings_json FROM collector_config WHERE id = 1');
    const row = stmt.get() as { settings_json?: string } | undefined;
    if (!row?.settings_json) return null;
    try {
      return JSON.parse(row.settings_json) as CollectorSettings;
    } catch {
      return null;
    }
  }

  /**
   * Persists ONLY non-secret collector settings (URL, interval, key labels, capacities, pollingEnabled).
   * API key secrets stay strictly in server process.env / memory.
   */
  saveCollectorSettings(settings: CollectorSettings): void {
    const safePayload: CollectorSettings = {
      pollingEnabled: Boolean(settings.pollingEnabled),
      collectionIntervalSeconds: settings.collectionIntervalSeconds,
      apiUrl: settings.apiUrl,
      activeKeyLabel: settings.activeKeyLabel,
      requestTimeoutMs: settings.requestTimeoutMs,
      sessionRequestTarget: settings.sessionRequestTarget,
      primaryCapacity: settings.primaryCapacity,
      backupCapacity: settings.backupCapacity,
    };
    const stmt = this.db.prepare(`
      INSERT INTO collector_config (id, settings_json, updated_at)
      VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        settings_json = excluded.settings_json,
        updated_at = excluded.updated_at
    `);
    stmt.run(JSON.stringify(safePayload), new Date().toISOString());
  }

  saveMarketCapture(rawList: unknown[], receivedAt: Date): StoredCaptureMeta {
    const receivedAtIso = getTehranParts(receivedAt).isoTimestamp;
    const receivedAtMs = receivedAt.getTime();

    const prevMeta = this.loadLatestCaptureMeta();
    const nextPollId = (prevMeta?.pollId ?? 0) + 1;

    const upsertSymbol = this.db.prepare(`
      INSERT INTO market_symbols (symbol_id, symbol, name, instrument_type, capture_poll_id, raw_json, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(symbol_id) DO UPDATE SET
        symbol = excluded.symbol,
        name = excluded.name,
        instrument_type = excluded.instrument_type,
        capture_poll_id = excluded.capture_poll_id,
        raw_json = excluded.raw_json,
        updated_at_ms = excluded.updated_at_ms
    `);

    const upsertBar = this.db.prepare(`
      INSERT INTO symbol_history (symbol_id, day, bar_json, updated_at_ms)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(symbol_id, day) DO UPDATE SET
        bar_json = excluded.bar_json,
        updated_at_ms = excluded.updated_at_ms
    `);

    const upsertMeta = this.db.prepare(`
      INSERT INTO market_capture_meta (id, poll_id, received_at, received_at_ms, row_count)
      VALUES (1, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        poll_id = excluded.poll_id,
        received_at = excluded.received_at,
        received_at_ms = excluded.received_at_ms,
        row_count = excluded.row_count
    `);

    let storedRowCount = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT INTO market_archive VALUES(?,?,?)').run(nextPollId, receivedAtMs, JSON.stringify(rawList));
      for (const item of rawList) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const raw = item as Record<string, unknown>;
        const idStr = String(raw.id ?? '').trim();
        const symbol = typeof raw.l18 === 'string' ? raw.l18.trim() : '';
        if (!/^\d+$/.test(idStr) || Number(idStr) <= 0 || !symbol) continue;

        const meta = instrumentMetadata(raw);
        const rawJson = meta.instrument_type === 'stock' ? JSON.stringify(raw) : null;
        upsertSymbol.run(idStr, symbol, meta.name, meta.instrument_type, nextPollId, rawJson, receivedAtMs);
        storedRowCount++;

        if (meta.instrument_type === 'stock') {
          const bar = dailyBar(raw, receivedAt);
          if (bar) {
            const cleanBar = { ...bar };
            delete cleanBar.source_second;
            upsertBar.run(idStr, cleanBar.day, JSON.stringify(cleanBar), receivedAtMs);
          }
        }
      }

      upsertMeta.run(nextPollId, receivedAtIso, receivedAtMs, storedRowCount);
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback error if transaction wasn't active
      }
      throw err;
    }

    return {
      pollId: nextPollId,
      receivedAt: receivedAtIso,
      receivedAtMs,
      rowCount: storedRowCount,
    };
  }

  // ==================== Read-only operations for runtime/users ====================

  loadLatestCaptureMeta(): StoredCaptureMeta | null {
    const stmt = this.db.prepare(
      'SELECT poll_id, received_at, received_at_ms, row_count FROM market_capture_meta WHERE id = 1',
    );
    const row = stmt.get() as
      | { poll_id: number; received_at: string; received_at_ms: number; row_count: number }
      | undefined;
    if (!row) return null;
    return {
      pollId: row.poll_id,
      receivedAt: row.received_at,
      receivedAtMs: row.received_at_ms,
      rowCount: row.row_count,
    };
  }

  loadLatestCapture(): StoredMarketCapture | null {
    const meta = this.loadLatestCaptureMeta();
    if (!meta) return null;

    const stmt = this.db.prepare(`
      SELECT raw_json FROM market_symbols
      WHERE capture_poll_id = ? AND instrument_type = 'stock' AND raw_json IS NOT NULL
    `);
    const dbRows = stmt.all(meta.pollId) as Array<{ raw_json: string }>;
    const rows: Record<string, unknown>[] = [];
    for (const entry of dbRows) {
      try {
        const parsed = JSON.parse(entry.raw_json) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          rows.push(parsed as Record<string, unknown>);
        }
      } catch {
        // Skip malformed row
      }
    }

    return {
      pollId: meta.pollId,
      receivedAt: meta.receivedAt,
      receivedAtMs: meta.receivedAtMs,
      rows,
    };
  }

  loadDirectory(): StoredDirectoryEntry[] {
    const stmt = this.db.prepare('SELECT symbol_id, symbol, name FROM market_symbols ORDER BY symbol_id');
    const rows = stmt.all() as Array<{ symbol_id: string; symbol: string; name: string }>;
    return rows.map((r) => ({ id: r.symbol_id, symbol: r.symbol, name: r.name }));
  }

  loadSymbolHistory(symbolId: string, limitDays: number = HISTORY_DAYS): DailyBar[] {
    const safeLimit = Math.max(1, Math.min(HISTORY_DAYS, Math.trunc(limitDays)));
    const stmt = this.db.prepare(`
      SELECT bar_json FROM symbol_history
      WHERE symbol_id = ?
      ORDER BY day DESC
      LIMIT ?
    `);
    const rows = stmt.all(symbolId, safeLimit) as Array<{ bar_json: string }>;
    const bars: DailyBar[] = [];
    for (let i = rows.length - 1; i >= 0; i--) {
      try {
        bars.push(JSON.parse(rows[i].bar_json) as DailyBar);
      } catch {
        // Skip malformed bar
      }
    }
    return bars;
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // Ignore already-closed db
    }
  }
}
