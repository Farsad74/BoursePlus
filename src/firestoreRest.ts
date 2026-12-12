import { loadFirebaseConfig } from './auth.js';
import type { CollectorSettings } from './marketCollector.js';
import type { BourseYarFilter, BourseYarHolding, BourseYarSettings } from './schemas.js';

export interface UserAccountRecord {
  uid: string;
  email: string;
  displayName: string;
  role: 'user' | 'admin';
  status: 'active' | 'disabled';
}

export interface PersistedWorkspaceSettings extends BourseYarSettings {
  ownerId: string;
}

type FirestoreValue =
  | { nullValue: null }
  | { booleanValue: boolean }
  | { integerValue: string }
  | { doubleValue: number }
  | { stringValue: string }
  | { timestampValue: string }
  | { arrayValue: { values?: FirestoreValue[] } }
  | { mapValue: { fields?: Record<string, FirestoreValue> } };

interface FirestoreDocument {
  name?: string;
  fields?: Record<string, FirestoreValue>;
}

function firestoreUrls() {
  const { projectId, firestoreDatabaseId } = loadFirebaseConfig();
  const dbPath = `projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(firestoreDatabaseId)}`;
  return {
    dbPath,
    documentsBase: `https://firestore.googleapis.com/v1/${dbPath}/documents`,
    commitUrl: `https://firestore.googleapis.com/v1/${dbPath}:commit`,
  };
}

function fromValue(val: FirestoreValue | undefined): unknown {
  if (!val) return undefined;
  if ('nullValue' in val) return null;
  if ('booleanValue' in val) return val.booleanValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('stringValue' in val) return val.stringValue;
  if ('timestampValue' in val) return val.timestampValue;
  if ('arrayValue' in val) {
    return (val.arrayValue.values ?? []).map((item) => fromValue(item));
  }
  if ('mapValue' in val) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val.mapValue.fields ?? {})) {
      out[k] = fromValue(v);
    }
    return out;
  }
  return undefined;
}

function toValue(val: unknown, forceInt = false): FirestoreValue {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return { nullValue: null };
    if (forceInt || Number.isInteger(val)) {
      return { integerValue: String(Math.trunc(val)) };
    }
    return { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map((item) => toValue(item)) } };
  }
  if (typeof val === 'object') {
    const fields: Record<string, FirestoreValue> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) fields[k] = toValue(v);
    }
    return { mapValue: { fields } };
  }
  return { nullValue: null };
}

function fromFields(fields?: Record<string, FirestoreValue>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields ?? {})) {
    out[k] = fromValue(v);
  }
  return out;
}

export async function fetchUserAccount(uid: string, idToken: string): Promise<UserAccountRecord | null> {
  const { documentsBase } = firestoreUrls();
  const resp = await fetch(`${documentsBase}/users/${encodeURIComponent(uid)}`, {
    headers: { Authorization: `Bearer ${idToken}` },
    signal: AbortSignal.timeout(8000),
  });
  if (resp.status === 404) return null;
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`Firestore get user failed (${resp.status}): ${text.slice(0, 200)}`);
  }
  const doc = (await resp.json()) as FirestoreDocument;
  const data = fromFields(doc.fields);
  const role = data.role === 'admin' ? 'admin' : 'user';
  const status = data.status === 'disabled' ? 'disabled' : 'active';
  return {
    uid: String(data.uid ?? uid),
    email: String(data.email ?? ''),
    displayName: String(data.displayName ?? ''),
    role,
    status,
  };
}

export async function fetchWorkspaceSettings(
  uid: string,
  idToken: string,
): Promise<PersistedWorkspaceSettings | null> {
  const { documentsBase } = firestoreUrls();
  const resp = await fetch(`${documentsBase}/users/${encodeURIComponent(uid)}/workspace/settings`, {
    headers: { Authorization: `Bearer ${idToken}` },
    signal: AbortSignal.timeout(8000),
  });
  if (resp.status === 404) return null;
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`Firestore get workspace settings failed (${resp.status}): ${text.slice(0, 200)}`);
  }
  const doc = (await resp.json()) as FirestoreDocument;
  const data = fromFields(doc.fields);
  return {
    ownerId: String(data.ownerId ?? uid),
    revision: typeof data.revision === 'number' && Number.isInteger(data.revision) ? data.revision : 0,
    drop_pct: typeof data.drop_pct === 'number' && Number.isFinite(data.drop_pct) ? data.drop_pct : 2,
    filters: Array.isArray(data.filters) ? (data.filters as BourseYarFilter[]) : [],
    holdings: Array.isArray(data.holdings) ? (data.holdings as BourseYarHolding[]) : [],
  };
}

export async function commitWorkspaceSettings(
  uid: string,
  idToken: string,
  settings: PersistedWorkspaceSettings,
): Promise<void> {
  const { dbPath, commitUrl } = firestoreUrls();
  const docName = `${dbPath}/documents/users/${uid}/workspace/settings`;
  const fields: Record<string, FirestoreValue> = {
    ownerId: { stringValue: uid },
    revision: toValue(settings.revision, true),
    drop_pct: toValue(settings.drop_pct),
    filters: {
      arrayValue: {
        values: settings.filters.map((f) => ({
          mapValue: {
            fields: {
              id: { stringValue: f.id },
              name: { stringValue: f.name },
              description: { stringValue: f.description },
              enabled: { booleanValue: f.enabled },
              expressions: { arrayValue: { values: f.expressions.map((e) => ({ stringValue: e })) } },
              disabled_conditions: {
                arrayValue: { values: f.disabled_conditions.map((idx) => toValue(idx, true)) },
              },
              mode: { stringValue: f.mode },
              parameters: toValue(f.parameters),
            },
          },
        })),
      },
    },
    holdings: {
      arrayValue: {
        values: settings.holdings.map((h) => ({
          mapValue: {
            fields: {
              id: { stringValue: h.id },
              kind: { stringValue: h.kind },
              symbol: { stringValue: h.symbol },
              name: { stringValue: h.name },
              note: { stringValue: h.note },
            },
          },
        })),
      },
    },
  };

  const resp = await fetch(commitUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      writes: [
        {
          update: {
            name: docName,
            fields,
          },
          updateTransforms: [
            {
              fieldPath: 'updatedAt',
              setToServerValue: 'REQUEST_TIME',
            },
          ],
        },
      ],
    }),
    signal: AbortSignal.timeout(8000),
  });

  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`Firestore save workspace settings failed (${resp.status}): ${text.slice(0, 240)}`);
  }
}

export async function fetchCollectorSettings(idToken: string): Promise<CollectorSettings | null> {
  const { documentsBase } = firestoreUrls();
  const resp = await fetch(`${documentsBase}/adminConfig/marketCollector`, {
    headers: { Authorization: `Bearer ${idToken}` },
    signal: AbortSignal.timeout(8000),
  });
  if (resp.status === 404) return null;
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`Firestore get collector config failed (${resp.status}): ${text.slice(0, 200)}`);
  }
  const doc = (await resp.json()) as FirestoreDocument;
  const data = fromFields(doc.fields);
  return {
    pollingEnabled: typeof data.pollingEnabled === 'boolean' ? data.pollingEnabled : true,
    collectionIntervalSeconds:
      typeof data.collectionIntervalSeconds === 'number' && Number.isInteger(data.collectionIntervalSeconds)
        ? data.collectionIntervalSeconds
        : 15,
    apiUrl: typeof data.apiUrl === 'string' ? data.apiUrl : 'https://api.brsapi.ir/Tsetmc/AllSymbols.php?type=1',
    activeKeyLabel: typeof data.activeKeyLabel === 'string' ? data.activeKeyLabel : 'primary',
    requestTimeoutMs:
      typeof data.requestTimeoutMs === 'number' && Number.isInteger(data.requestTimeoutMs)
        ? data.requestTimeoutMs
        : 20000,
    sessionRequestTarget:
      typeof data.sessionRequestTarget === 'number' && Number.isInteger(data.sessionRequestTarget)
        ? data.sessionRequestTarget
        : 2900,
    primaryCapacity:
      typeof data.primaryCapacity === 'number' && Number.isInteger(data.primaryCapacity)
        ? data.primaryCapacity
        : 2000,
    backupCapacity:
      typeof data.backupCapacity === 'number' && Number.isInteger(data.backupCapacity)
        ? data.backupCapacity
        : 100,
  };
}

export async function commitCollectorSettings(idToken: string, settings: CollectorSettings): Promise<void> {
  const { dbPath, commitUrl } = firestoreUrls();
  const docName = `${dbPath}/documents/adminConfig/marketCollector`;
  const fields: Record<string, FirestoreValue> = {
    pollingEnabled: { booleanValue: settings.pollingEnabled },
    collectionIntervalSeconds: toValue(settings.collectionIntervalSeconds, true),
    apiUrl: { stringValue: settings.apiUrl },
    activeKeyLabel: { stringValue: settings.activeKeyLabel },
    requestTimeoutMs: toValue(settings.requestTimeoutMs, true),
    sessionRequestTarget: toValue(settings.sessionRequestTarget, true),
    primaryCapacity: toValue(settings.primaryCapacity, true),
    backupCapacity: toValue(settings.backupCapacity, true),
  };

  const resp = await fetch(commitUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      writes: [
        {
          update: {
            name: docName,
            fields,
          },
          updateTransforms: [
            {
              fieldPath: 'updatedAt',
              setToServerValue: 'REQUEST_TIME',
            },
          ],
        },
      ],
    }),
    signal: AbortSignal.timeout(8000),
  });

  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`Firestore save collector config failed (${resp.status}): ${text.slice(0, 240)}`);
  }
}
