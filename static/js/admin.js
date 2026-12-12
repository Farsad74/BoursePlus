import {
  adminDeleteUser,
  adminListUsers,
  adminSetUserRole,
  adminSetUserStatus,
  authFetch,
  requireActiveSession,
} from './firebase-client.js';

(() => {
  'use strict';

  const numbers = new Intl.NumberFormat('fa-IR');
  const dates = new Intl.DateTimeFormat('fa-IR-u-ca-persian', {
    timeZone: 'Asia/Tehran',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
  const times = new Intl.DateTimeFormat('fa-IR', {
    timeZone: 'Asia/Tehran',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

  // Collector elements
  const collectorRefreshBtn = document.getElementById('collector-refresh');
  const collectorFetchNowBtn = document.getElementById('collector-fetch-now');
  const collectorResetBlocksBtn = document.getElementById('collector-reset-blocks');
  const collectorStatusMsg = document.getElementById('collector-status-msg');
  const collectorStateEl = document.getElementById('collector-state');
  const collectorLastFetchEl = document.getElementById('collector-last-fetch');
  const collectorSessionUsageEl = document.getElementById('collector-session-usage');
  const collectorDailyUsageEl = document.getElementById('collector-daily-usage');
  const collectorErrorStateEl = document.getElementById('collector-error-state');
  const collectorErrorTimeEl = document.getElementById('collector-error-time');

  const settingsForm = document.getElementById('collector-settings-form');
  const pollingEnabledEl = document.getElementById('collector-polling-enabled');
  const apiUrlEl = document.getElementById('collector-api-url');
  const activeKeyEl = document.getElementById('collector-active-key');
  const intervalEl = document.getElementById('collector-interval');
  const timeoutEl = document.getElementById('collector-timeout');
  const sessionTargetEl = document.getElementById('collector-session-target');
  const primaryCapEl = document.getElementById('collector-primary-cap');
  const backupCapEl = document.getElementById('collector-backup-cap');
  const saveSettingsBtn = document.getElementById('collector-save-btn');

  const keyForm = document.getElementById('collector-key-form');
  const keyLabelSelect = document.getElementById('key-label-select');
  const keySecretInput = document.getElementById('key-secret-input');
  const keySaveBtn = document.getElementById('key-save-btn');
  const keysCountEl = document.getElementById('collector-keys-count');
  const keysRowsEl = document.getElementById('collector-keys-rows');

  // Users elements
  const refreshBtn = document.getElementById('admin-refresh');
  const statusEl = document.getElementById('admin-status');
  const countEl = document.getElementById('admin-count');
  const scrollEl = document.getElementById('admin-scroll');
  const rowsEl = document.getElementById('admin-rows');
  const deleteDialog = document.getElementById('admin-delete-dialog');
  const deleteText = document.getElementById('admin-delete-text');
  const deleteConfirm = document.getElementById('admin-delete-confirm');
  const deleteCancel = document.getElementById('admin-delete-cancel');

  let currentUid = '';
  let pendingDeleteUser = null;
  let busy = false;
  let collectorBusy = false;
  let currentCollectorSettings = null;

  function latinNumber(value) {
    return String(value ?? '').replace(/[۰-۹٠-٩]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩'.indexOf(d) % 10));
  }

  function setCollectorMessage(text = '') {
    collectorStatusMsg.textContent = text;
    collectorStatusMsg.hidden = !text;
  }

  function setStatus(text = '') {
    statusEl.textContent = text;
    statusEl.hidden = !text;
  }

  function formatTimestamp(ts) {
    if (!ts) return '—';
    const d = typeof ts.toDate === 'function' ? ts.toDate() : new Date(ts);
    return Number.isNaN(d.getTime()) ? '—' : dates.format(d);
  }

  function formatTehranTime(iso) {
    if (!iso) return '—';
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? times.format(new Date(ms)) : '—';
  }

  function renderCollector(snapshot) {
    if (!snapshot) return;
    const { settings, keys, status } = snapshot;
    currentCollectorSettings = settings;

    collectorStateEl.textContent = !status.polling_enabled
      ? 'غیرفعال — منتظر فعال‌سازی مدیر'
      : status.market_open
        ? 'فعال در ساعت بازار (ذخیره در پایگاه داده)'
        : 'فعال / آماده (خارج از ساعت بازار)';

    collectorLastFetchEl.textContent = status.last_success_at
      ? `آخرین ذخیره در پایگاه داده: ${formatTehranTime(status.last_success_at)} (${numbers.format(status.last_success_count)} ردیف)`
      : 'هنوز داده‌ای در پایگاه داده ثبت نشده است.';

    collectorSessionUsageEl.textContent = `${numbers.format(status.used_this_session)} از ${numbers.format(status.session_target)}`;
    collectorDailyUsageEl.textContent = `باقی‌ماندهٔ روزانه کلیدها: ${numbers.format(status.daily_remaining)} از ${numbers.format(status.daily_budget)}`;

    if (status.last_error?.message) {
      collectorErrorStateEl.textContent = status.last_error.message;
      collectorErrorTimeEl.textContent = `زمان: ${formatTehranTime(status.last_error.at)}`;
    } else if (status.blocked_by_provider) {
      collectorErrorStateEl.textContent = `محدودیت موقت سرویس (${numbers.format(status.retry_after)} ثانیه)`;
      collectorErrorTimeEl.textContent = '';
    } else {
      collectorErrorStateEl.textContent = 'بدون خطا';
      collectorErrorTimeEl.textContent = '';
    }

    pollingEnabledEl.checked = Boolean(settings.pollingEnabled);
    apiUrlEl.value = settings.apiUrl || '';
    intervalEl.value = String(settings.collectionIntervalSeconds ?? 15);
    timeoutEl.value = String(settings.requestTimeoutMs ?? 20000);
    sessionTargetEl.value = String(settings.sessionRequestTarget ?? 2900);
    primaryCapEl.value = String(settings.primaryCapacity ?? 2000);
    backupCapEl.value = String(settings.backupCapacity ?? 100);

    const activeOptions = keys.map((k) => new Option(k.label, k.label));
    if (!keys.some((k) => k.label === settings.activeKeyLabel)) {
      activeOptions.unshift(new Option(settings.activeKeyLabel, settings.activeKeyLabel));
    }
    activeKeyEl.replaceChildren(...activeOptions);
    activeKeyEl.value = settings.activeKeyLabel;

    keysCountEl.textContent = `${numbers.format(keys.length)} کلید`;
    const frag = document.createDocumentFragment();
    for (const k of keys) {
      const tr = document.createElement('tr');

      const labelCell = tr.insertCell();
      const labelStrong = document.createElement('strong');
      labelStrong.dir = 'ltr';
      labelStrong.textContent = k.label;
      labelCell.append(labelStrong);
      if (k.is_active) {
        const pill = document.createElement('span');
        pill.className = 'admin-pill admin-pill-admin';
        pill.textContent = 'اولویت اول';
        labelCell.append(' ', pill);
      }

      const maskedCell = tr.insertCell();
      const code = document.createElement('code');
      code.dir = 'ltr';
      code.textContent = k.masked;
      maskedCell.append(code);

      const usageCell = tr.insertCell();
      usageCell.textContent = `${numbers.format(k.used_24h)} از ${numbers.format(k.capacity)}`;

      const stateCell = tr.insertCell();
      const statePill = document.createElement('span');
      statePill.className = `admin-pill ${k.blocked_seconds > 0 ? 'admin-pill-disabled' : 'admin-pill-active'}`;
      statePill.textContent = k.blocked_seconds > 0 ? `مسدود (${numbers.format(k.blocked_seconds)} ثانیه)` : 'آماده';
      stateCell.append(statePill);

      const actCell = tr.insertCell();
      const wrap = document.createElement('div');
      wrap.className = 'admin-row-actions';

      const makeActiveBtn = document.createElement('button');
      makeActiveBtn.type = 'button';
      makeActiveBtn.textContent = 'انتخاب به‌عنوان اولویت';
      makeActiveBtn.disabled = k.is_active || collectorBusy;
      makeActiveBtn.addEventListener('click', () => setPriorityKey(k.label));

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'warn-btn';
      removeBtn.textContent = 'حذف کلید';
      removeBtn.disabled = collectorBusy;
      removeBtn.addEventListener('click', () => removeKey(k.label));

      wrap.append(makeActiveBtn, removeBtn);
      actCell.append(wrap);
      frag.append(tr);
    }

    if (!keys.length) {
      const tr = document.createElement('tr');
      const td = tr.insertCell();
      td.colSpan = 5;
      td.textContent = 'هیچ کلید API ثبت نشده است.';
      frag.append(tr);
    }

    keysRowsEl.replaceChildren(frag);
  }

  async function collectorRequest(path = '', options = {}) {
    const resp = await authFetch('/api/admin/collector' + path, {
      cache: 'no-store',
      signal: AbortSignal.timeout(25000),
      ...options,
    });
    const body = await resp.json().catch(() => null);
    if (!resp.ok) {
      if (body?.snapshot) renderCollector(body.snapshot);
      throw new Error(typeof body?.detail === 'string' ? body.detail : 'درخواست تنظیمات API انجام نشد.');
    }
    return body;
  }

  async function loadCollector() {
    collectorRefreshBtn.disabled = true;
    try {
      const snapshot = await collectorRequest();
      renderCollector(snapshot);
    } catch (err) {
      setCollectorMessage(err.message);
    } finally {
      collectorRefreshBtn.disabled = false;
    }
  }

  async function saveCollectorConfig(payload, successMsg = 'تنظیمات فراخوانی API ذخیره شد.') {
    collectorBusy = true;
    saveSettingsBtn.disabled = true;
    setCollectorMessage('در حال ذخیرهٔ تنظیمات…');
    try {
      const snapshot = await collectorRequest('', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      renderCollector(snapshot);
      setCollectorMessage(successMsg);
    } catch (err) {
      setCollectorMessage(err.message);
    } finally {
      collectorBusy = false;
      saveSettingsBtn.disabled = false;
    }
  }

  async function setPriorityKey(label) {
    if (!currentCollectorSettings || collectorBusy) return;
    await saveCollectorConfig(
      { ...currentCollectorSettings, activeKeyLabel: label },
      `کلید «${label}» به‌عنوان اولویت اول تنظیم شد.`,
    );
  }

  async function removeKey(label) {
    if (collectorBusy) return;
    collectorBusy = true;
    setCollectorMessage(`در حال حذف کلید ${label}…`);
    try {
      const snapshot = await collectorRequest(`/keys/${encodeURIComponent(label)}`, { method: 'DELETE' });
      renderCollector(snapshot);
      setCollectorMessage(`کلید «${label}» حذف شد.`);
    } catch (err) {
      setCollectorMessage(err.message);
    } finally {
      collectorBusy = false;
    }
  }

  settingsForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (collectorBusy) return;
    const payload = {
      pollingEnabled: pollingEnabledEl.checked,
      apiUrl: apiUrlEl.value.trim(),
      activeKeyLabel: activeKeyEl.value,
      collectionIntervalSeconds: Number(latinNumber(intervalEl.value).trim()),
      requestTimeoutMs: Number(latinNumber(timeoutEl.value).trim()),
      sessionRequestTarget: Number(latinNumber(sessionTargetEl.value).trim()),
      primaryCapacity: Number(latinNumber(primaryCapEl.value).trim()),
      backupCapacity: Number(latinNumber(backupCapEl.value).trim()),
    };
    await saveCollectorConfig(payload);
  });

  keyForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (collectorBusy) return;
    const label = keyLabelSelect.value;
    const key = keySecretInput.value.trim();
    if (!key) return;
    collectorBusy = true;
    keySaveBtn.disabled = true;
    setCollectorMessage(`در حال ثبت کلید ${label}…`);
    try {
      const snapshot = await collectorRequest('/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label, key }),
      });
      keySecretInput.value = '';
      renderCollector(snapshot);
      setCollectorMessage(`کلید «${label}» ثبت شد.`);
    } catch (err) {
      setCollectorMessage(err.message);
    } finally {
      collectorBusy = false;
      keySaveBtn.disabled = false;
    }
  });

  collectorFetchNowBtn.addEventListener('click', async () => {
    if (collectorBusy) return;
    collectorBusy = true;
    collectorFetchNowBtn.disabled = true;
    setCollectorMessage('در حال فراخوانی مستقیم API بورس…');
    try {
      const res = await collectorRequest('/fetch-now', { method: 'POST' });
      if (res.snapshot) renderCollector(res.snapshot);
      setCollectorMessage(`دریافت موفق: ${numbers.format(res.count)} نماد به‌روزرسانی شد.`);
    } catch (err) {
      setCollectorMessage(err.message);
    } finally {
      collectorBusy = false;
      collectorFetchNowBtn.disabled = false;
    }
  });

  collectorResetBlocksBtn.addEventListener('click', async () => {
    if (collectorBusy) return;
    collectorBusy = true;
    collectorResetBlocksBtn.disabled = true;
    setCollectorMessage('');
    try {
      const snapshot = await collectorRequest('/reset-blocks', { method: 'POST' });
      renderCollector(snapshot);
      setCollectorMessage('مسدودیت موقت کلیدها و سرویس پاک شد.');
    } catch (err) {
      setCollectorMessage(err.message);
    } finally {
      collectorBusy = false;
      collectorResetBlocksBtn.disabled = false;
    }
  });

  collectorRefreshBtn.addEventListener('click', () => loadCollector());

  // User management
  function renderUsers(users) {
    countEl.textContent = `${numbers.format(users.length)} کاربر`;
    const frag = document.createDocumentFragment();

    for (const u of users) {
      const uid = u.uid || u.id;
      const isSelf = uid === currentUid;
      const isActive = u.status === 'active';
      const isAdmin = u.role === 'admin';

      const tr = document.createElement('tr');

      const nameCell = tr.insertCell();
      const nameStrong = document.createElement('strong');
      nameStrong.textContent = u.displayName || '—';
      nameCell.append(nameStrong);
      if (isSelf) {
        const selfTag = document.createElement('span');
        selfTag.className = 'admin-pill admin-pill-self';
        selfTag.textContent = 'شما';
        nameCell.append(' ', selfTag);
      }

      const emailCell = tr.insertCell();
      emailCell.dir = 'ltr';
      emailCell.textContent = u.email || '—';

      const roleCell = tr.insertCell();
      const rolePill = document.createElement('span');
      rolePill.className = `admin-pill ${isAdmin ? 'admin-pill-admin' : 'admin-pill-user'}`;
      rolePill.textContent = isAdmin ? 'مدیر' : 'کاربر';
      roleCell.append(rolePill);

      const statusCell = tr.insertCell();
      const statusPill = document.createElement('span');
      statusPill.className = `admin-pill ${isActive ? 'admin-pill-active' : 'admin-pill-disabled'}`;
      statusPill.textContent = isActive ? 'فعال' : 'غیرفعال';
      statusCell.append(statusPill);

      const createdCell = tr.insertCell();
      createdCell.textContent = formatTimestamp(u.createdAt);

      const actionsCell = tr.insertCell();
      const actionsWrap = document.createElement('div');
      actionsWrap.className = 'admin-row-actions';

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = isActive ? 'warn-btn' : 'primary';
      toggleBtn.textContent = isActive ? 'غیرفعال کردن' : 'فعال کردن';
      toggleBtn.disabled = isSelf || busy;
      toggleBtn.title = isSelf ? 'مدیر نمی‌تواند حساب خود را غیرفعال کند' : '';
      toggleBtn.addEventListener('click', async () => {
        busy = true;
        setStatus('در حال به‌روزرسانی وضعیت حساب…');
        try {
          await adminSetUserStatus(uid, isActive ? 'disabled' : 'active');
          await loadUsers();
        } catch {
          setStatus('تغییر وضعیت کاربر ممکن نشد.');
        } finally {
          busy = false;
        }
      });

      const roleBtn = document.createElement('button');
      roleBtn.type = 'button';
      roleBtn.textContent = isAdmin ? 'تبدیل به کاربر' : 'ارتقا به مدیر';
      roleBtn.disabled = isSelf || busy;
      roleBtn.addEventListener('click', async () => {
        busy = true;
        setStatus('در حال تغییر نقش کاربر…');
        try {
          await adminSetUserRole(uid, isAdmin ? 'user' : 'admin');
          await loadUsers();
        } catch {
          setStatus('تغییر نقش کاربر ممکن نشد.');
        } finally {
          busy = false;
        }
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'danger-btn';
      delBtn.textContent = 'حذف';
      delBtn.disabled = isSelf || busy;
      delBtn.title = isSelf ? 'حساب خودتان قابل حذف نیست' : '';
      delBtn.addEventListener('click', () => {
        pendingDeleteUser = { uid, label: `${u.displayName || ''} (${u.email || uid})` };
        deleteText.textContent = `آیا از حذف کامل حساب «${pendingDeleteUser.label}» و تمام فیلترها و واچ‌لیست او مطمئن هستید؟ این عملیات قابل بازگشت نیست.`;
        deleteDialog.showModal();
      });

      actionsWrap.append(toggleBtn, roleBtn, delBtn);
      actionsCell.append(actionsWrap);
      frag.append(tr);
    }

    rowsEl.replaceChildren(frag);
    scrollEl.hidden = users.length === 0;
  }

  async function loadUsers() {
    refreshBtn.disabled = true;
    try {
      const users = await adminListUsers();
      renderUsers(users);
      setStatus(users.length ? '' : 'هنوز کاربری ثبت‌نام نکرده است.');
    } catch {
      setStatus('دریافت فهرست کاربران ممکن نشد.');
    } finally {
      refreshBtn.disabled = false;
    }
  }

  deleteCancel.addEventListener('click', () => {
    pendingDeleteUser = null;
    deleteDialog.close();
  });

  deleteConfirm.addEventListener('click', async () => {
    if (!pendingDeleteUser || busy) return;
    const target = pendingDeleteUser;
    busy = true;
    deleteConfirm.disabled = true;
    setStatus('در حال حذف حساب کاربری…');
    try {
      await adminDeleteUser(target.uid);
      pendingDeleteUser = null;
      deleteDialog.close();
      await loadUsers();
    } catch {
      setStatus('حذف حساب کاربری ممکن نشد.');
    } finally {
      busy = false;
      deleteConfirm.disabled = false;
    }
  });

  refreshBtn.addEventListener('click', () => loadUsers());

  (async () => {
    try {
      const ctx = await requireActiveSession({ requireAdmin: true });
      currentUid = ctx.user.uid;
      await Promise.all([loadCollector(), loadUsers()]);
    } catch {
      // Blocked or redirected by requireActiveSession
    }
  })();
})();
