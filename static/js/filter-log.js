import {monitorAlertNotifications} from './alert-notifications.js';
import {authFetch, requireActiveSession} from './firebase-client.js';

const refresh = document.getElementById('filter-log-refresh');
const status = document.getElementById('filter-log-status');
const table = document.getElementById('filter-log-scroll');
const body = document.getElementById('filter-log-rows');
const heading = document.getElementById('filter-log-columns');
const choice = document.getElementById('filter-log-select');
const download = document.getElementById('filter-log-export');
const count = document.getElementById('filter-log-count');
const notifications = monitorAlertNotifications(text => { status.textContent = text; });
const timeZone = 'Asia/Tehran';
const dates = new Intl.DateTimeFormat('fa-IR', {timeZone, dateStyle: 'long'});
const numbers = new Intl.NumberFormat('fa-IR', {maximumSignificantDigits: 17});
const persianDigits = '۰۱۲۳۴۵۶۷۸۹';
const endpoint = '/api/bourseyar/filter-log';
let selected = new URLSearchParams(location.search).get('filter_id') || 'classic-four';
let pending;
let choicesKey;

function logRow(item, columns) {
  const row = document.createElement('tr');
  const stock = row.insertCell();
  const symbol = document.createElement('strong');
  symbol.textContent = item.symbol;
  stock.append(symbol);
  if (item.name && item.name !== item.symbol) {
    const company = document.createElement('small');
    company.className = 'match-log-company';
    company.textContent = item.name;
    stock.append(company);
  }
  const timestamp = row.insertCell();
  if (item.source_time) {
    const time = document.createElement('time');
    time.dateTime = item.source_time;
    time.dir = 'ltr';
    time.textContent = item.source_time.replace(/[0-9]/g, digit => persianDigits[digit]);
    timestamp.append(time);
  } else {
    timestamp.textContent = '—';
  }
  for (const {field} of columns) {
    const cell = row.insertCell();
    const value = item.values[field];
    if (typeof value === 'number') cell.dataset.numeric = '';
    cell.textContent = value == null ? '—' : typeof value === 'number' ? numbers.format(value) : value;
  }
  return row;
}

function renderLog({date, items, filters, filter, columns}) {
  document.getElementById('filter-log-date').textContent = dates.format(new Date(date + 'T12:00:00+03:30'));
  const key = JSON.stringify(filters);
  if (key !== choicesKey) {
    choicesKey = key;
    choice.replaceChildren(...filters.map(({id, name}) => new Option(name, id)));
  }
  selected = filter?.id || '';
  choice.value = selected;
  choice.disabled = !filter;
  download.hidden = !filter;
  if (filter) download.href = `${endpoint}.csv?filter_id=${encodeURIComponent(selected)}`;

  heading.querySelectorAll('[data-field]').forEach(node => node.remove());
  const headers = document.createDocumentFragment();
  for (const {field, label} of columns) {
    const th = document.createElement('th');
    const code = document.createElement('bdi');
    code.dir = 'ltr';
    code.textContent = field;
    th.scope = 'col';
    th.dataset.field = field;
    th.append(label, code);
    headers.append(th);
  }
  heading.append(headers);
  const rows = document.createDocumentFragment();
  for (const item of items) rows.append(logRow(item, columns));
  body.replaceChildren(rows);
  table.hidden = items.length === 0;
  count.textContent = filter ? `${numbers.format(items.length)} تطابق` : '';
  status.textContent = items.length ? '' : filter ? 'امروز تطابقی برای این فیلتر ثبت نشده است.' : 'فیلتری برای نمایش لاگ وجود ندارد.';
}

async function load(changed = false) {
  if (pending && !changed) return;
  pending?.abort();
  const controller = new AbortController();
  pending = controller;
  const timeout = setTimeout(() => controller.abort(), 15000);
  if (changed) {
    table.hidden = true;
    download.hidden = true;
    count.textContent = '';
    status.textContent = 'در حال دریافت لاگ تطابق…';
  }
  refresh.disabled = true;
  try {
    const response = await authFetch(`${endpoint}?filter_id=${encodeURIComponent(selected)}`, {signal: controller.signal});
    if (!response.ok) throw new Error('Filter log request failed');
    const log = await response.json();
    if (pending === controller) {
      renderLog(log);
      if (changed) table.scrollLeft = 0;
    }
  } catch {
    if (pending === controller) status.textContent = 'دریافت لاگ تطابق ممکن نشد. «تازه‌سازی» را بزنید.';
  } finally {
    clearTimeout(timeout);
    if (pending === controller) {
      pending = null;
      refresh.disabled = false;
    }
  }
}

download.addEventListener('click', async (event) => {
  event.preventDefault();
  try {
    const resp = await authFetch(`${endpoint}.csv?filter_id=${encodeURIComponent(selected)}`);
    if (!resp.ok) throw new Error('CSV download failed');
    const blob = await resp.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `bourseyar-filter-log-${selected || 'all'}.csv`;
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  } catch {
    status.textContent = 'دانلود فایل CSV ممکن نشد.';
  }
});

requireActiveSession().then(() => {
  choice.addEventListener('change', () => {
    selected = choice.value;
    const url = new URL(location.href);
    url.searchParams.set('filter_id', selected);
    history.replaceState(null, '', url);
    load(true);
  });
  refresh.addEventListener('click', () => load());
  load();
  setInterval(() => { if (notifications.soundEnabled) load(); }, 10000);
}).catch(() => {});
