import {monitorAlertNotifications} from './alert-notifications.js';
import {authFetch, requireActiveSession} from './firebase-client.js';

(() => {
  'use strict';

  const refresh = document.getElementById('history-refresh');
  const status = document.getElementById('history-status');
  const notifications = monitorAlertNotifications(text => { status.textContent = text; });
  const table = document.getElementById('history-scroll');
  const body = document.getElementById('history-rows');
  const numbers = new Intl.NumberFormat('fa-IR', {maximumFractionDigits: 2});
  const tehran = {timeZone: 'Asia/Tehran'};
  const times = new Intl.DateTimeFormat('fa-IR', {...tehran, hour: '2-digit', minute: '2-digit', second: '2-digit'});
  const dates = new Intl.DateTimeFormat('fa-IR', {...tehran, dateStyle: 'long'});

  function historyRow(item) {
    const row = document.createElement('tr');
    row.insertCell().textContent = item.symbol;
    row.insertCell().textContent = numbers.format(item.price);
    const time = document.createElement('time');
    time.dateTime = item.matched_at;
    time.dir = 'ltr';
    time.textContent = times.format(new Date(item.matched_at));
    row.insertCell().append(time);
    row.insertCell().textContent = item.filter_name;

    const rules = document.createElement('div');
    rules.className = 'history-rules';
    row.insertCell().append(rules);
    if (item.conditions.length > 1) {
      const mode = document.createElement('small');
      mode.textContent = item.mode === 'all' ? 'همهٔ شرط‌ها' : 'حداقل یکی از شرط‌ها';
      rules.append(mode);
    }
    for (const condition of item.conditions) {
      const code = document.createElement('code');
      code.dir = 'ltr';
      code.textContent = condition;
      rules.append(code);
    }
    const parameters = Object.entries(item.parameters);
    if (parameters.length) {
      const values = document.createElement('small');
      values.dir = 'ltr';
      values.textContent = parameters.map(([name, value]) => `${name} = ${value}`).join(' · ');
      rules.append(values);
    }
    return row;
  }

  async function load() {
    if (refresh.disabled) return;
    refresh.disabled = true;
    try {
      const response = await authFetch('/api/bourseyar/filter-history', {signal: AbortSignal.timeout(15000)});
      if (!response.ok) throw new Error('History request failed');
      const {date, items} = await response.json();
      document.getElementById('history-date').textContent = dates.format(new Date(`${date}T12:00:00+03:30`));
      const rows = document.createDocumentFragment();
      for (const item of items) rows.append(historyRow(item));
      body.replaceChildren(rows);
      table.hidden = items.length === 0;
      status.textContent = items.length ? '' : 'هنوز تطابقی برای امروز ثبت نشده است.';
    } catch {
      status.textContent = 'دریافت تاریخچه ممکن نشد. دوباره تلاش کنید.';
    } finally {
      refresh.disabled = false;
    }
  }

  requireActiveSession().then(() => {
    refresh.addEventListener('click', load);
    load();
    setInterval(() => { if (notifications.soundEnabled) load(); }, 10000);
  }).catch(() => {});
})();
