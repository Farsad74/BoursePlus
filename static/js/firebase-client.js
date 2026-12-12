import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.4.0/firebase-app.js';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
} from 'https://www.gstatic.com/firebasejs/11.4.0/firebase-auth.js';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getFirestore,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'https://www.gstatic.com/firebasejs/11.4.0/firebase-firestore.js';

export const BOOTSTRAP_ADMIN_EMAIL = 'farsad.zamani@gmail.com';

export const OperationType = Object.freeze({
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  LIST: 'list',
  GET: 'get',
  WRITE: 'write',
});

export const DEFAULT_CLASSIC_FILTER = Object.freeze({
  id: 'classic-four',
  name: 'چهار شرط کلاسیک',
  description:
    'فاصلهٔ قیمت آخرین معامله تا قیمت پایانی بیش از «فاصلهٔ قیمتی»، حجم روز بیش از «حداقل حجم»، ' +
    'بازگشت از کف روز یا نشستن قیمت روی کف و تفاوت اولین قیمت معامله با قیمت پایانی دیروز.',
  enabled: true,
  expressions: [
    '(plp - pcp) > price_gap',
    'tvol > min_volume',
    '(pl >= (1 + rebound_pct / 100) * pmin) or (pmin == tmin)',
    '(pf)!=(py)',
  ],
  disabled_conditions: [],
  mode: 'all',
  parameters: { price_gap: 2, min_volume: 2_000_000, rebound_pct: 3 },
});

let firebaseCtxPromise = null;

export function handleFirestoreError(error, operationType, path, authInstance = null) {
  const user = authInstance?.currentUser ?? null;
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: user?.uid,
      email: user?.email,
      emailVerified: user?.emailVerified,
      isAnonymous: user?.isAnonymous,
      tenantId: user?.tenantId,
      providerInfo: (user?.providerData ?? []).map((p) => ({
        providerId: p.providerId,
        displayName: p.displayName,
        email: p.email,
        photoUrl: p.photoURL,
      })),
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection(db) {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}

export async function initFirebase() {
  if (firebaseCtxPromise) return firebaseCtxPromise;
  firebaseCtxPromise = (async () => {
    const resp = await fetch('/firebase-applet-config.json', { cache: 'no-store' });
    if (!resp.ok) throw new Error('Failed to load Firebase client config.');
    const config = await resp.json();
    const app = initializeApp(config);
    const auth = getAuth(app);
    const db = getFirestore(app, config.firestoreDatabaseId);
    const googleProvider = new GoogleAuthProvider();
    googleProvider.setCustomParameters({ prompt: 'select_account' });
    await testConnection(db);
    return { app, auth, db, googleProvider, config };
  })();
  return firebaseCtxPromise;
}

export async function signInWithGooglePopup() {
  const { auth, googleProvider } = await initFirebase();
  const cred = await signInWithPopup(auth, googleProvider);
  return cred.user;
}

export async function signOutUser() {
  try {
    sessionStorage.removeItem('bourseyar-last-match-notification');
    sessionStorage.removeItem('bourseyar-shown-declining-alerts');
  } catch {}
  const { auth } = await initFirebase();
  await signOut(auth);
}

export async function getUserAccount(uid) {
  const { auth, db } = await initFirebase();
  const path = `users/${uid}`;
  try {
    const snap = await getDoc(doc(db, 'users', uid));
    return snap.exists() ? { id: snap.id, ...snap.data() } : null;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path, auth);
  }
}

export async function ensureDefaultWorkspace(uid) {
  const { auth, db } = await initFirebase();
  const path = `users/${uid}/workspace/settings`;
  try {
    const ref = doc(db, 'users', uid, 'workspace', 'settings');
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        revision: 0,
        drop_pct: 2,
        filters: [
          {
            id: DEFAULT_CLASSIC_FILTER.id,
            name: DEFAULT_CLASSIC_FILTER.name,
            description: DEFAULT_CLASSIC_FILTER.description,
            enabled: DEFAULT_CLASSIC_FILTER.enabled,
            expressions: [...DEFAULT_CLASSIC_FILTER.expressions],
            disabled_conditions: [...DEFAULT_CLASSIC_FILTER.disabled_conditions],
            mode: DEFAULT_CLASSIC_FILTER.mode,
            parameters: { ...DEFAULT_CLASSIC_FILTER.parameters },
          },
        ],
        holdings: [],
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path, auth);
  }
}

export async function registerUserAccount(user, customDisplayName = '') {
  const { auth, db } = await initFirebase();
  const existing = await getUserAccount(user.uid);
  const cleanName = String(customDisplayName || '').trim().slice(0, 80);

  if (existing) {
    if (existing.status === 'disabled') {
      return { account: existing, created: false };
    }
    if (cleanName && cleanName !== existing.displayName) {
      const path = `users/${user.uid}`;
      try {
        await updateDoc(doc(db, 'users', user.uid), {
          displayName: cleanName,
          updatedAt: serverTimestamp(),
        });
      } catch (error) {
        handleFirestoreError(error, OperationType.UPDATE, path, auth);
      }
    }
    await ensureDefaultWorkspace(user.uid);
    const refreshed = await getUserAccount(user.uid);
    return { account: refreshed, created: false };
  }

  const fallbackName = String(user.displayName || user.email?.split('@')[0] || 'کاربر').trim().slice(0, 80) || 'کاربر';
  const displayName = cleanName || fallbackName;
  const role = user.email === BOOTSTRAP_ADMIN_EMAIL ? 'admin' : 'user';
  const path = `users/${user.uid}`;

  try {
    await setDoc(doc(db, 'users', user.uid), {
      uid: user.uid,
      email: user.email,
      displayName,
      role,
      status: 'active',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path, auth);
  }

  await ensureDefaultWorkspace(user.uid);
  const created = await getUserAccount(user.uid);
  return { account: created, created: true };
}

export function isAdminAccount(account, user) {
  if (!account || account.status !== 'active') return false;
  return account.role === 'admin' || user?.email === BOOTSTRAP_ADMIN_EMAIL;
}

function showBlockedScreen(title, message, showBackHome = false) {
  const main = document.querySelector('main');
  if (!main) return;
  const card = document.createElement('section');
  card.className = 'account-blocked-card';
  const h = document.createElement('h1');
  h.textContent = title;
  const p = document.createElement('p');
  p.textContent = message;
  const actions = document.createElement('div');
  actions.className = 'account-blocked-actions';

  if (showBackHome) {
    const home = document.createElement('a');
    home.className = 'log-action';
    home.href = '/';
    home.textContent = 'بازگشت به دیده‌بان';
    actions.append(home);
  }

  const out = document.createElement('button');
  out.type = 'button';
  out.className = 'primary';
  out.textContent = 'خروج از حساب';
  out.addEventListener('click', async () => {
    await signOutUser();
    window.location.replace('/login');
  });
  actions.append(out);

  card.append(h, p, actions);
  main.replaceChildren(card);
}

function wireHeader(user, account) {
  const badge = document.getElementById('header-user-badge');
  if (badge) {
    badge.textContent = account.displayName || user.email || '';
    badge.hidden = false;
  }
  const adminLink = document.getElementById('header-admin-link');
  if (adminLink) {
    adminLink.hidden = !isAdminAccount(account, user);
  }
  const logoutBtn = document.getElementById('header-logout-btn');
  if (logoutBtn && !logoutBtn.dataset.wired) {
    logoutBtn.dataset.wired = '1';
    logoutBtn.addEventListener('click', async () => {
      logoutBtn.disabled = true;
      try {
        await signOutUser();
      } finally {
        window.location.replace('/login');
      }
    });
  }
}

export async function waitForSignedInUser() {
  const { auth } = await initFirebase();
  if (auth.currentUser) return auth.currentUser;
  return new Promise((resolve) => {
    const unsub = onAuthStateChanged(auth, (user) => {
      unsub();
      resolve(user);
    });
  });
}

let sessionReadyPromise = null;

export function requireActiveSession({ requireAdmin = false } = {}) {
  if (!sessionReadyPromise) {
    sessionReadyPromise = (async () => {
      const user = await waitForSignedInUser();
      if (!user) {
        window.location.replace('/login');
        throw new Error('UNAUTHENTICATED');
      }
      const account = await getUserAccount(user.uid);
      if (!account) {
        window.location.replace('/login?reason=signup');
        throw new Error('ACCOUNT_NOT_FOUND');
      }
      if (account.status !== 'active') {
        wireHeader(user, account);
        showBlockedScreen(
          'حساب کاربری غیرفعال است',
          'حساب کاربری شما توسط مدیر سایت غیرفعال شده است. برای فعال‌سازی با مدیر تماس بگیرید.',
        );
        throw new Error('ACCOUNT_DISABLED');
      }
      wireHeader(user, account);
      return { user, account };
    })();
  }

  return sessionReadyPromise.then((ctx) => {
    if (requireAdmin && !isAdminAccount(ctx.account, ctx.user)) {
      showBlockedScreen(
        'دسترسی غیرمجاز',
        'فقط مدیر سایت به بخش مدیریت کاربران دسترسی دارد.',
        true,
      );
      throw new Error('ADMIN_REQUIRED');
    }
    return ctx;
  });
}

export async function authFetch(url, options = {}) {
  const { auth } = await initFirebase();
  const user = auth.currentUser ?? (await waitForSignedInUser());
  if (!user) {
    window.location.replace('/login');
    throw new Error('UNAUTHENTICATED');
  }
  const token = await user.getIdToken();
  const headers = new Headers(options.headers || {});
  headers.set('Authorization', `Bearer ${token}`);
  const response = await fetch(url, { ...options, headers });
  if (response.status === 401) {
    window.location.replace('/login');
    throw new Error('UNAUTHENTICATED');
  }
  if (response.status === 403) {
    const clone = response.clone();
    const body = await clone.json().catch(() => null);
    if (body?.code === 'ACCOUNT_DISABLED') {
      showBlockedScreen(
        'حساب کاربری غیرفعال است',
        body.detail || 'حساب کاربری شما توسط مدیر سایت غیرفعال شده است.',
      );
      throw new Error('ACCOUNT_DISABLED');
    }
    if (body?.code === 'ACCOUNT_NOT_FOUND') {
      await signOutUser().catch(() => {});
      window.location.replace('/login?reason=deleted');
      throw new Error('ACCOUNT_NOT_FOUND');
    }
  }
  return response;
}

export async function adminListUsers() {
  const { auth, db } = await initFirebase();
  const path = 'users';
  try {
    const q = query(collection(db, 'users'), orderBy('createdAt', 'desc'), limit(200));
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path, auth);
  }
}

export async function adminSetUserStatus(targetUid, status) {
  const { auth, db } = await initFirebase();
  const path = `users/${targetUid}`;
  try {
    await updateDoc(doc(db, 'users', targetUid), {
      status,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path, auth);
  }
  await authFetch(`/api/admin/evict/${encodeURIComponent(targetUid)}`, { method: 'POST' }).catch(() => {});
}

export async function adminSetUserRole(targetUid, role) {
  const { auth, db } = await initFirebase();
  const path = `users/${targetUid}`;
  try {
    await updateDoc(doc(db, 'users', targetUid), {
      role,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path, auth);
  }
  await authFetch(`/api/admin/evict/${encodeURIComponent(targetUid)}`, { method: 'POST' }).catch(() => {});
}

export async function adminDeleteUser(targetUid) {
  const { auth, db } = await initFirebase();
  const settingsPath = `users/${targetUid}/workspace/settings`;
  try {
    await deleteDoc(doc(db, 'users', targetUid, 'workspace', 'settings'));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, settingsPath, auth);
  }
  const userPath = `users/${targetUid}`;
  try {
    await deleteDoc(doc(db, 'users', targetUid));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, userPath, auth);
  }
  await authFetch(`/api/admin/evict/${encodeURIComponent(targetUid)}`, { method: 'POST' }).catch(() => {});
}
