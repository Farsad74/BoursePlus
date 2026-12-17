/* Compact market views, editable filters, closable stock tabs and watchlist alerts. */
import {createAlertNotifications} from './alert-notifications.js';

(() => {
  'use strict';

  const $ = name => document.getElementById('bourseyar-' + name);
  const notifications = createAlertNotifications(text => message('message', text));
  const {toast} = notifications;
  const endpoint = '/api/bourseyar';
  const numbers = new Intl.NumberFormat('fa-IR', {maximumFractionDigits: 2});
  const times = new Intl.DateTimeFormat('fa-IR', {timeZone: 'Asia/Tehran', hour: '2-digit', minute: '2-digit', second: '2-digit'});
  const number = value => Number.isFinite(value) ? numbers.format(value) : '—';
  const percent = value => Number.isFinite(value) ? (value > 0 ? '+' : '') + number(value) + '٪' : '—';
  const copy = value => JSON.parse(JSON.stringify(value));
  const kinds = {watch: 'زیر نظر', owned: 'خریداری‌شده'};
  const limits = {growth: 6, falling: 6};
  const marketSections = ['growth', 'falling', 'recommendations'];
  const marketSignals = Object.fromEntries(marketSections.map(section => [section, new Map()]));
  const QUOTE_FRESHNESS_MS = 60_000; // The market API's quote freshness window.
  const MAX_STOCK_TABS = 5;

  let data = null;
  let saved = null;
  let offline = false;
  let operations = Promise.resolve();
  let reading = null;
  let pollTimer;
  let searchTimer;
  let searchVersion = 0;
  let searchController;
  let pollingLoop = false;
  let stockSnapshot = new Map();
  let signalDay = null;
  let signalFilterSignature = '';
  let liveSignature = '';
  let recentSignature = '';
  let collectionInterval = Number($('collection-interval').value);

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function button(text, action, className) {
    const node = element('button', text, className);
    node.type = 'button';
    node.addEventListener('click', action);
    return node;
  }

  function message(name, text = '') {
    const node = $(name);
    if (!node) return;
    node.textContent = text;
    node.hidden = !text;
  }

  function enqueue(task) {
    const pending = operations.then(task);
    operations = pending.catch(() => {});
    return pending;
  }

  async function request(path = '', options = {}) {
    const controller = new AbortController();
    const {signal, ...fetchOptions} = options;
    const abort = () => controller.abort();
    if (signal?.aborted) controller.abort();
    signal?.addEventListener('abort', abort, {once: true});
    const timeout = setTimeout(() => controller.abort(), 15000);
    let response, result;
    try {
      response = await fetch(endpoint + path, {cache: 'no-store', signal: controller.signal, ...fetchOptions});
      result = await response.json();
    } catch {
      throw new Error('ارتباط با سامانه برقرار نشد؛ دوباره تلاش کن.');
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
    }
    if (!response.ok) {
      if (response.status === 401) window.location.replace('/login');
      const detail = Array.isArray(result.detail) ? result.detail.map(item => item.msg).join(' · ') : result.detail;
      const error = new Error(typeof detail === 'string' && /[\u0600-\u06ff]/.test(detail)
        ? detail.replace(/^Value error, /, '') : 'درخواست انجام نشد؛ ورودی‌ها را بررسی کن.');
      error.status = response.status;
      throw error;
    }
    return result;
  }

  function sourceTime(value) {
    if (!value) return '—';
    const stamp = Date.parse(value);
    if (value.includes('T') && Number.isFinite(stamp)) return times.format(stamp);
    return String(value).replace(/\d/g, digit => numbers.format(Number(digit)));
  }

  // ============ Page views: dashboard, filters and watchlist ============
  const views = ['dashboard', 'filters', 'watchlist'];
  let view = 'dashboard';

  function setView(name) {
    if (!views.includes(name)) return;
    view = name;
    for (const item of views) $('view-' + item).hidden = item !== name;
    document.getElementById('market').classList.toggle('dashboard-frame', name === 'dashboard');
    for (const node of document.querySelectorAll('.view-button')) {
      node.setAttribute('aria-pressed', String(node.dataset.view === name));
    }
    for (const node of document.querySelectorAll('.toolbar-link[data-view]')) {
      if (node.dataset.view === name) node.setAttribute('aria-current', 'page');
      else node.removeAttribute('aria-current');
    }
    if (name === 'filters') {
      syncFilterEditor();
      renderFilterPage();
    }
    if (name === 'watchlist') renderHoldings();
  }

  function activityRow(row, includeDetails) {
    const item = element('li', undefined, 'activity-stock');
    item.append(element('strong', row.symbol));
    if (includeDetails) {
      const time = element('time', sourceTime(row.matched_at));
      time.dateTime = row.matched_at;
      item.append(time, element('small', row.filters.join('، ')));
    } else {
      const filters = element('span', undefined, 'activity-filters');
      filters.append(...row.filters.map(name => element('span', name, 'activity-filter')));
      item.append(filters);
    }
    return item;
  }

  function renderLiveMatches(rows) {
    const signature = JSON.stringify(rows.map(row => [row.id, row.symbol, row.filters]));
    if (signature === liveSignature) return;
    liveSignature = signature;
    const host = $('live-matches');
    const items = rows.map(row => activityRow(row, false));
    host.replaceChildren(...(items.length ? items : [element('li', 'در این دریافت سهمی با فیلترها تطابق ندارد.', 'activity-empty')]));
  }

  function renderFilterActivity(activity) {
    if (!activity) return;
    const signature = JSON.stringify(activity.recent);
    if (signature !== recentSignature) {
      recentSignature = signature;
      $('recent-matches').replaceChildren(...activity.recent.map(row => activityRow(row, true)));
      $('recent-matches-empty').hidden = activity.recent.length > 0;
    }
    $('recent-matches-more').hidden = activity.recent_count <= 10;
  }

  function renderStatus() {
    const state = offline ? 'offline' : data?.fresh ? 'fresh' : 'stale';
    $('status').closest('.market-status').dataset.state = state;
    $('status').textContent = offline ? 'ارتباط قطع است' : data?.poll_id == null ? 'در انتظار داده'
      : !data.market_open ? 'خارج از ساعت بازار' : data.fresh ? 'دادهٔ تازهٔ بازار' : 'آخرین داده قدیمی است';
    $('updated').dateTime = data?.received_at || '';
    $('updated').textContent = data?.received_at ? sourceTime(data.received_at) : '';
  }

  // Unknown quota values stay unknown; zero is a valid reported count.
  function renderUsage() {
    const usage = data?.usage;
    const count = key => Number.isFinite(usage?.[key]) && usage[key] >= 0 ? usage[key] : null;
    const used = count('used_this_session');
    const target = count('session_target');
    const remaining = count('remaining');
    for (const [name, value] of [['used', used], ['target', target], ['remaining', remaining]]) {
      $('quota-' + name).textContent = number(value);
    }
    const progress = $('quota-progress');
    // Native progress requires a positive maximum, including a zero-capacity session.
    progress.max = target > 0 ? target : 1;
    if (used === null || target === null) progress.removeAttribute('value');
    else progress.value = target > 0 ? Math.min(used, target) : 0;
    const summary = 'مصرف جلسه: ' + (used === null ? 'نامشخص' : number(used))
      + ' درخواست از ' + (target === null ? 'ظرفیت نامشخص' : number(target))
      + '؛ سهمیهٔ باقی‌مانده: ' + (remaining === null ? 'نامشخص' : number(remaining));
    progress.setAttribute('aria-label', 'مصرف سهمیهٔ درخواست');
    progress.setAttribute('aria-live', 'polite');
    progress.setAttribute('aria-atomic', 'true');
    if (progress.getAttribute('aria-valuetext') !== summary) progress.setAttribute('aria-valuetext', summary);
  }

  // Every row the market currently shows, deduplicated by symbol id.
  function allRows() {
    if (!data) return [];
    const seen = new Set();
    const rows = [];
    for (const row of [...(data.recommendations || []), ...(data.growth || []), ...(data.falling || [])]) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      rows.push(row);
    }
    return rows;
  }

  // An unchanged quote can be absent from the direction arrays on the next capture.
  function updateMarketSignals(result) {
    const day = result.received_at?.slice(0, 10) ?? null;
    if (!result.market_open || day !== signalDay) {
      for (const section of marketSections) marketSignals[section].clear();
    }
    signalDay = day;
    const filters = JSON.stringify(result.settings.filters.filter(rule => rule.enabled));
    if (filters !== signalFilterSignature) marketSignals.recommendations.clear();
    signalFilterSignature = filters;
    if (!result.market_open || !result.fresh) return;

    const capturedAt = Date.parse(result.received_at);
    const offset = /(?:Z|[+-]\d{2}:\d{2})$/.exec(result.received_at)?.[0] || '';
    const observations = new Map(
      [...(result.filter_matches || []), ...allRows()].map(row => [row.id, row]),
    );
    for (const section of marketSections) {
      const signals = marketSignals[section];
      const incoming = new Map((result[section] || []).map(row => [row.id, row]));
      for (const [id, signal] of signals) {
        if (incoming.has(id)) continue;
        const observed = observations.get(id);
        if (capturedAt - signal.observedAt > QUOTE_FRESHNESS_MS || Number.isFinite(observed?.change_pct)) {
          signals.delete(id);
        } else if (section === 'recommendations' && observed?.filters?.length) {
          signal.row = {...signal.row, filters: observed.filters};
        }
      }
      for (const [id, row] of incoming) {
        const time = (row.source_time || '').split(':').map(part => part.padStart(2, '0')).join(':');
        const observedAt = Date.parse(day + 'T' + time + offset);
        signals.set(id, {row, observedAt: Number.isFinite(observedAt) ? observedAt : capturedAt});
      }
    }
  }

  function marketRows(section) {
    const rows = Array.from(marketSignals[section].values(), signal => signal.row);
    return rows.sort((left, right) => Math.abs(right.change_pct) - Math.abs(left.change_pct)
      || left.symbol.localeCompare(right.symbol) || String(left.id).localeCompare(String(right.id)));
  }

  // Cards keep stable nodes; only their plain-text values change during polling.
  function updateCard(node, row, section) {
    node.marketRow = row;
    node.dataset.direction = row.direction || 'unknown';
    node.querySelector('.stock-symbol').textContent = row.symbol;
    node.querySelector('.stock-name').textContent = row.name || '';
    node.querySelector('.stock-price').textContent = number(row.last_price) + ' ریال';
    const filterDrop = section === 'alerts' && row.basis === 'filter';
    node.dataset.alertBasis = filterDrop ? 'filter' : '';
    node.querySelector('.stock-change').textContent = filterDrop ? 'تطابق فیلتر' : percent(row.change_pct);
    node.title = row.source_time ? 'زمان ثبت تغییر: ' + sourceTime(row.source_time) : '';
    const tags = node.querySelector('.stock-tags');
    const values = [];
    // In the combined view each matching group stays a small chip; its own tab needs no labels.
    if (section === 'recommendations' && recoTab === 'all') values.push(...(row.filters || []));
    if (section === 'alerts') {
      values.push(kinds[row.kind] || 'سهم من');
      if (Number.isFinite(row.window_seconds)) values.push('افت ' + number(row.window_seconds) + ' ثانیه‌ای');
      if (row.filter_name) values.push(row.filter_name);
    }
    tags.replaceChildren(...values.filter(Boolean).map(value => element('span', value, 'stock-tag')));
    tags.hidden = !values.length;
    const detail = filterDrop ? row.filter_name : 'تغییر ' + percent(row.change_pct);
    node.setAttribute('aria-label', row.symbol + '؛ ' + detail + '؛ افزودن به واچ‌لیست');
  }

  function newCard(row) {
    const node = element('button', undefined, 'stock-card');
    node.type = 'button';
    node.dataset.id = String(row.id);
    node.append(element('strong', '', 'stock-symbol'), element('span', '', 'stock-name'),
      element('span', '', 'stock-price'), element('span', '', 'stock-change'), element('span', '', 'stock-tags'));
    node.addEventListener('click', () => openWatchlist(node.marketRow));
    return node;
  }

  function renderCards(section, rows, options = {}) {
    const container = $(section);
    $(section + '-count').textContent = number(options.count ?? rows.length);
    const visible = limits[section] ? rows.slice(0, limits[section]) : rows;
    const more = $(section + '-more');
    if (more) {
      more.hidden = visible.length >= rows.length;
      more.textContent = 'نمایش ' + number(Math.min(6, rows.length - visible.length)) + ' مورد دیگر';
    }
    if (!visible.length) {
      const text = options.empty ?? (section === 'recommendations' ? 'پیشنهاد خرید فعالی نیست.'
        : section === 'alerts' ? 'هشدار ریزش فعالی نیست.' : 'نمادی با تغییر تازه در این جهت نیست.');
      if (container.firstElementChild?.textContent !== text || container.children.length !== 1) {
        container.replaceChildren(element('p', text, 'empty'));
      }
      return;
    }
    container.querySelector('.empty')?.remove();
    const existing = new Map([...container.children].map(node => [node.dataset.id, node]));
    const keep = new Set(visible.map(row => String(row.id)));
    for (const [id, node] of existing) if (!keep.has(id)) node.remove();
    visible.forEach((row, index) => {
      const node = existing.get(String(row.id)) || newCard(row);
      updateCard(node, row, section);
      if (section === 'alerts') {
        if (container.children[index] !== node) container.insertBefore(node, container.children[index] || null);
      } else if (!node.parentNode) {
        container.append(node);
      }
    });
  }

  // Every enabled filter gets its own results tab beside the combined view.
  let recoTab = 'all';
  let recoSignature = '';

  function renderRecommendations() {
    const rows = marketRows('recommendations');
    const enabled = (saved?.filters || []).filter(rule => rule.enabled);
    const names = new Map(enabled.map(rule => [rule.id, rule.name]));
    if (recoTab !== 'all' && !names.has(recoTab)) recoTab = 'all';
    const signature = enabled.map(rule => rule.id + '\n' + rule.name).join('|');
    const host = $('reco-tabs');
    if (signature !== recoSignature) {
      recoSignature = signature;
      host.replaceChildren(...[
        {id: 'all', name: 'همه'},
        ...enabled.map(rule => ({id: rule.id, name: rule.name})),
      ].map(chip => {
        const node = button(chip.name, () => {
          recoTab = chip.id;
          renderRecommendations();
        }, 'reco-tab');
        node.dataset.tab = chip.id;
        node.setAttribute('aria-pressed', 'false');
        return node;
      }));
    }
    for (const node of host.children) {
      const id = node.dataset.tab;
      const count = id === 'all' ? rows.length
        : rows.filter(row => (row.filters || []).includes(names.get(id))).length;
      let badge = node.querySelector('.tab-count');
      if (!badge) {
        badge = element('span', '', 'tab-count');
        node.append(badge);
      }
      badge.textContent = number(count);
      node.setAttribute('aria-pressed', String(id === recoTab));
    }
    const active = recoTab === 'all' ? rows
      : rows.filter(row => (row.filters || []).includes(names.get(recoTab)));
    renderCards('recommendations', active, {
      count: rows.length,
      empty: recoTab === 'all' ? undefined : 'در تب «' + names.get(recoTab) + '» فعلاً پیشنهادی نیست.',
    });
  }

  function accept(result) {
    data = result;
    saved = copy(result.settings);
    offline = false;
    renderStatus();
    renderUsage();
    syncCollectionInterval(result.collection_interval_seconds);
    renderLiveMatches(data.filter_matches || []);
    renderFilterActivity(data.filter_activity);
    updateMarketSignals(result);
    for (const section of ['growth', 'falling']) renderCards(section, marketRows(section));
    renderCards('alerts', data.alerts || []);
    renderRecommendations();
    $('alert-panel').hidden = !data.alerts?.length;
    stockSnapshot = new Map();
    for (const row of [...(data.filter_matches || []), ...allRows(), ...(data.holdings || []), ...(data.alerts || [])]) {
      stockSnapshot.set(row.id, row);
    }
    $('holdings-count').textContent = saved.holdings.length ? number(saved.holdings.length) : '';
    renderHoldings();
    const sellNotice = updateSellSignals();
    notifications.update(data.market_open ? data : {}, sellNotice);
    syncFilterEditor();
    renderFilterPage();
  }

  function syncCollectionInterval(seconds) {
    if (!Number.isInteger(seconds)) return;
    const input = $('collection-interval');
    if (Number(latinNumber(input.value)) === collectionInterval) input.value = String(seconds);
    collectionInterval = seconds;
  }

  $('collection-form').addEventListener('submit', async event => {
    event.preventDefault();
    const input = $('collection-interval');
    const save = $('collection-save');
    if (save.disabled) return;
    const digits = latinNumber(input.value).trim();
    const seconds = Number(digits);
    if (!/^\d+$/.test(digits) || seconds < 2 || seconds > 86400) {
      message('collection-message', 'فاصله را به‌صورت عدد صحیح بین ۲ و ۸۶٬۴۰۰ ثانیه وارد کنید.');
      return;
    }
    input.disabled = save.disabled = true;
    message('collection-message');
    try {
      await enqueue(async () => {
        const result = await request('/collection-interval', {
          method: 'POST', headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({interval_seconds: seconds}),
        });
        collectionInterval = result.interval_seconds;
        input.value = String(collectionInterval);
        message('collection-message', 'فاصلهٔ دریافت ذخیره شد.');
      });
    } catch (error) {
      message('collection-message', error.message);
    } finally {
      input.disabled = save.disabled = false;
    }
  });

  function load() {
    if (reading) return reading;
    reading = enqueue(async () => {
      try {
        accept(await request());
        message('message', data.settings_warning || '');
      } catch (error) {
        offline = true;
        renderStatus();
        $('alert-panel').hidden = true;
        message('message', error.message);
        throw error;
      }
    }).finally(() => { reading = null; });
    return reading;
  }

  // ============ Watchlist: add, signals, remove ============

  // Selection changes merge with the latest saved revision, never a stale copy.
  async function changeHolding(id, kind, symbolHint) {
    const symbol = symbolHint || data?.holdings?.find(item => item.id === String(id))?.symbol || String(id);
    try {
      await enqueue(async () => {
        for (let attempt = 0; attempt < 2; attempt++) {
          if (!saved) accept(await request());
          const settings = copy(saved);
          settings.holdings = settings.holdings.filter(item => item.id !== String(id));
          if (kind) settings.holdings.push({id: String(id), kind});
          try {
            accept(await request('/settings', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(settings)}));
            message('holdings-message', kind ? 'سهم ذخیره شد.' : 'سهم از واچ‌لیست حذف شد.');
            toast(kind ? '«' + symbol + '» به واچ‌لیست اضافه شد.' : '«' + symbol + '» از واچ‌لیست حذف شد.', kind ? 'up' : 'down');
            if (!kind && sellRow?.row?.id === String(id) && $('sell-dialog').open) $('sell-dialog').close();
            return;
          } catch (error) {
            if (error.status !== 409 || attempt) throw error;
            accept(await request());
          }
        }
      });
    } catch (error) {
      message('holdings-message', error.message);
      renderHoldings();
    }
  }

  // Sell direction: filters whose id or name point at selling (e.g. فروش بزرگ).
  function sellFilterNames() {
    return new Set((saved?.filters || [])
      .filter(rule => rule.enabled && (/sell/.test(rule.id) || rule.name.includes('فروش')))
      .map(rule => rule.name));
  }

  function holdingSignals(row, alertRow, sellNames, dropPct) {
    const buy = Number.isFinite(row.change_pct) && row.change_pct > 0 && (row.filters || []).length > 0;
    const reasons = [];
    const matchedSell = (row.filters || []).filter(name => sellNames.has(name));
    if (matchedSell.length) reasons.push(matchedSell.join('، '));
    if (alertRow?.filter_name) reasons.push(alertRow.filter_name);
    if (alertRow && Number.isFinite(alertRow.change_pct)) {
      reasons.push('افت ' + percent(alertRow.change_pct) + ' در ' + number(alertRow.window_seconds) + ' ثانیه');
    }
    const dailyDrop = Number.isFinite(row.daily_pct) && Number.isFinite(dropPct) && row.daily_pct <= -dropPct;
    if (dailyDrop) {
      reasons.push('افت روزانه ' + percent(row.daily_pct));
    }
    return {buy, sell: reasons.length > 0, dailyDrop, reasons};
  }

  function renderHoldings() {
    if (!data) return;
    const rows = data.holdings || [];
    const alertsById = new Map((data.alerts || []).map(item => [item.id, item]));
    const sellNames = sellFilterNames();
    const dropPct = saved?.drop_pct ?? 2;
    const container = $('holdings-list');
    $('watchlist-count').textContent = rows.length ? number(rows.length) : '';
    if (!rows.length) {
      container.replaceChildren(element('p', 'هنوز سهمی اضافه نکرده‌ای؛ نام یا نماد را جست‌وجو کن.', 'empty'));
      return;
    }
    container.replaceChildren(...rows.map(row => {
      const signals = holdingSignals(row, alertsById.get(row.id), sellNames, dropPct);
      const item = element('div', undefined, 'holding-row');
      item.dataset.direction = row.direction || 'unknown';
      const facts = element('div', undefined, 'holding-facts');
      const symbol = element(row.kind === 'owned' ? 'a' : 'strong', row.symbol, 'stock-symbol');
      if (row.kind === 'owned') symbol.href = '/owned?symbol=' + encodeURIComponent(row.id);
      facts.append(symbol, element('p', row.name || '', 'stock-name'),
        element('p', number(row.last_price) + ' ریال · ' + percent(row.change_pct), 'stock-change'),
        element('p', 'آخرین رشد: ' + sourceTime(row.rise_at) + ' · آخرین افت: ' + sourceTime(row.fall_at), 'stock-tag'));
      const side = element('div', undefined, 'holding-signals');
      const badgeBuy = element('span', signals.buy ? 'فرصت ریختن' : 'بدون فرصت خرید', 'signal-badge');
      badgeBuy.dataset.signal = signals.buy ? 'buy' : 'none';
      const badgeSell = element('span', signals.sell ? 'سیگنال فروش!' : 'بدون سیگنال فروش', 'signal-badge');
      badgeSell.dataset.signal = signals.sell ? 'sell' : 'none';
      const select = element('select');
      select.setAttribute('aria-label', 'وضعیت ' + row.symbol);
      for (const [kind, label] of Object.entries(kinds)) {
        const option = element('option', label);
        option.value = kind;
        select.append(option);
      }
      select.value = row.kind;
      select.addEventListener('change', () => { select.disabled = true; changeHolding(row.id, select.value); });
      side.append(badgeBuy, badgeSell, select, button('حذف', () => changeHolding(row.id, null)));
      item.append(facts, side);
      return item;
    }));
  }

  // The loud, noticeable sell notice; it stays open until the user closes it.
  let announcedSells = new Set();
  let sellRow = null;

  function updateSellSignals() {
    if (!data?.fresh || !data.market_open) return;
    const rows = data.holdings || [];
    const alertsById = new Map((data.alerts || []).map(item => [item.id, item]));
    const sellNames = sellFilterNames();
    const dropPct = saved?.drop_pct ?? 2;
    const flagged = rows
      .filter(row => !alertsById.get(row.id)?.filter_event_id)
      .map(row => ({row, ...holdingSignals(row, alertsById.get(row.id), sellNames, dropPct)}))
      .filter(item => item.sell);
    const entering = flagged.filter(item => {
      const signature = item.row.id + ':' + (item.row.source_time || '');
      if (announcedSells.has(signature)) return false;
      announcedSells.add(signature);
      return true;
    });
    if (announcedSells.size > 400) announcedSells = new Set([...announcedSells].slice(-200));
    if (!entering.length) return;
    const names = entering.map(item => item.row.symbol).join('، ');
    $('announcer').textContent = 'سیگنال فروش برای سهم‌های من: ' + names;
    sellRow = entering[0];
    renderSellDialog(sellRow);
    const day = data.received_at.slice(0, 10);
    const dailyDropEvents = entering.filter(item => item.dailyDrop)
      .map(item => `daily-drop:${day}:${item.row.id}`);
    if (entering.length > 1 && !dailyDropEvents.length && !entering.some(item => alertsById.has(item.row.id))) {
      toast('سیگنال فروش: ' + names, 'down');
    }
    return {id: String(sellRow.row.id), dailyDropEvents};
  }

  function renderSellDialog(item) {
    const row = item.row;
    const reasons = element('div', undefined, 'sell-reasons');
    const values = item.reasons.length ? item.reasons : ['شرط فروش برقرار شد'];
    reasons.append(...values.map(reason => element('span', reason, 'stock-tag')));
    notifications.showSellDialog(
      element('span', row.symbol + (row.name ? ' — ' + row.name : ''), 'sell-symbol'),
      element('span', 'قیمت: ' + number(row.last_price) + ' ریال · تغییر روزانه: ' + percent(row.daily_pct), 'sell-price'),
      element('span', 'تغییر بازهٔ اخیر: ' + percent(row.change_pct), 'sell-price'),
      reasons,
    );
  }

  function renderSearch(rows) {
    const container = $('symbol-results');
    container.replaceChildren(...rows.map(row => {
      const node = element('div', undefined, 'symbol-result');
      const name = element('div');
      name.append(element('strong', row.symbol), element('p', row.name || '', 'stock-name'));
      node.append(name, button('افزودن', () => changeHolding(row.id, $('watch-kind').value, row.symbol)));
      return node;
    }));
    if (!rows.length) container.append(element('p', 'نمادی پیدا نشد.', 'empty'));
  }

  function searchSymbols() {
    clearTimeout(searchTimer);
    searchController?.abort();
    const version = ++searchVersion;
    const query = $('symbol-search').value.trim();
    if (!query) { $('symbol-results').replaceChildren(); return; }
    searchTimer = setTimeout(async () => {
      searchController = new AbortController();
      try {
        const result = await request('/symbols?q=' + encodeURIComponent(query), {signal: searchController.signal});
        if (version === searchVersion && view === 'watchlist') renderSearch(result.items || []);
      } catch (error) {
        if (version === searchVersion && !searchController.signal.aborted) message('holdings-message', error.message);
      }
    }, 250);
  }

  function openWatchlist(row) {
    message('holdings-message');
    setView('watchlist');
    if (row) {
      clearTimeout(searchTimer);
      searchController?.abort();
      searchVersion++;
      $('symbol-search').value = row.symbol;
      $('watch-kind').value = (saved?.holdings || []).find(item => item.id === String(row.id))?.kind || 'watch';
      renderSearch([row]);
    } else {
      $('symbol-search').focus();
    }
  }

  // ============ Filter page: one tab per filter with everything inside ============
  let draft = null;
  let draftBase = '';
  let draftDirty = false;
  let editVersion = 0;
  let savingFilters = false;
  const filterPanels = new Map();
  let historyVersion;
  let historyPending = false;
  let historyByFilter = new Map();
  let historyByLegacyName = new Map();
  const filterSignature = settings => JSON.stringify([settings.filters, settings.drop_pct]);
  const latinNumber = value => String(value).replace(/[۰-۹٠-٩]/g, digit =>
    String(digit.charCodeAt(0) - (digit >= '٠' && digit <= '٩' ? 1632 : 1776)))
    .replace(/٫/g, '.').replace(/[٬,]/g, '').trim();

  function markDraft() {
    draftDirty = true;
    editVersion++;
    message('filter-message', 'تغییرها هنوز ذخیره نشده‌اند.');
  }

  function labeled(text, control) {
    const label = element('label', text);
    label.append(control);
    return label;
  }

  // Each condition keeps its draft object and DOM node while neighbors change.
  function conditionEditor(rule) {
    const section = element('div');
    const list = element('div', undefined, 'condition-list');
    const actions = element('div', undefined, 'condition-actions');
    const add = button('+ شرط', () => {
      if (rule.conditions.length >= 6) return;
      const condition = {expression: 'interval_pct > 0.2', enabled: true};
      rule.conditions.push(condition);
      markDraft();
      list.append(conditionRow(condition));
      updateControls();
      list.lastElementChild.querySelector('.condition-expression').focus();
    });

    function updateControls() {
      add.disabled = rule.conditions.length >= 6;
      [...list.children].forEach((node, index) => {
        node.querySelector('.condition-expression').setAttribute('aria-label', 'فرمول شرط ' + number(index + 1));
        node.querySelector('input[type="checkbox"]').setAttribute('aria-label', 'فعال‌سازی شرط ' + number(index + 1));
        const remove = node.querySelector('.condition-remove');
        remove.disabled = rule.conditions.length <= 1;
        remove.setAttribute('aria-label', 'حذف شرط ' + number(index + 1));
      });
    }

    function conditionRow(condition) {
      const row = element('div', undefined, 'condition-row');
      const enabled = element('input');
      enabled.type = 'checkbox';
      enabled.checked = condition.enabled;
      const toggle = labeled('فعال ', enabled);
      toggle.className = 'condition-toggle';
      const expression = element('input', undefined, 'condition-expression');
      expression.type = 'text';
      expression.dir = 'ltr';
      expression.spellcheck = false;
      expression.maxLength = 240;
      expression.required = true;
      expression.value = condition.expression;
      row.dataset.enabled = String(condition.enabled);
      enabled.addEventListener('change', () => {
        condition.enabled = enabled.checked;
        row.dataset.enabled = String(condition.enabled);
        markDraft();
      });
      expression.addEventListener('input', () => { condition.expression = expression.value; markDraft(); });
      const remove = button('حذف', () => {
        if (rule.conditions.length <= 1) return;
        rule.conditions.splice(rule.conditions.indexOf(condition), 1);
        row.remove();
        markDraft();
        updateControls();
      }, 'condition-remove');
      row.append(toggle, expression, remove);
      return row;
    }

    list.append(...rule.conditions.map(conditionRow));
    actions.append(add);
    section.append(element('p', 'شرط‌های این فیلتر'), list, actions);
    updateControls();
    return section;
  }

  // Changeable parameters become one labeled input each (e.g. عدد ۲ یا ۲۰٬۰۰۰٬۰۰۰).
  function parameterEditor(rule) {
    const section = element('div');
    const grid = element('div', undefined, 'param-grid');
    const add = button('+ پارامتر', () => {
      const keys = Object.keys(rule.parameters);
      if (keys.length >= 8) return;
      let index = 1;
      let name;
      do { name = 'param' + index++; } while (Object.hasOwn(rule.parameters, name));
      rule.parameters[name] = '';
      markDraft();
      grid.append(paramRow(name));
      add.disabled = Object.keys(rule.parameters).length >= 8;
      grid.lastElementChild.querySelector('.param-name').focus();
    }, 'param-add');

    function paramRow(key) {
      const row = element('div', undefined, 'param-row');
      const name = element('input', undefined, 'param-name');
      name.type = 'text';
      name.dir = 'ltr';
      name.spellcheck = false;
      name.maxLength = 24;
      name.value = key;
      name.setAttribute('aria-label', 'نام پارامتر');
      name.addEventListener('input', () => {
        const next = name.value.trim();
        if (next === key) return;
        if (next && (Object.hasOwn(rule.parameters, next) || !/^[a-z][a-z0-9_]{0,23}$/.test(next))) {
          message('filter-message', 'نام پارامتر انگلیسی، یکتا و با حرف کوچک باشد.');
          name.value = key;
          return;
        }
        const entries = Object.entries(rule.parameters).map(([existing, value]) => [existing === key ? next : existing, value]);
        rule.parameters = Object.fromEntries(entries);
        key = next;
        markDraft();
      });
      const value = element('input');
      value.type = 'text';
      value.dir = 'ltr';
      value.spellcheck = false;
      value.maxLength = 100;
      value.value = String(rule.parameters[key] ?? '');
      value.placeholder = 'مثلاً 2 یا 20000000';
      value.setAttribute('aria-label', 'مقدار پارامتر ' + key);
      value.addEventListener('input', () => { rule.parameters[key] = value.value; markDraft(); });
      const remove = button('حذف', () => {
        const entries = Object.entries(rule.parameters).filter(([existing]) => existing !== key);
        rule.parameters = Object.fromEntries(entries);
        row.remove();
        add.disabled = Object.keys(rule.parameters).length >= 8;
        markDraft();
      }, 'condition-remove');
      remove.setAttribute('aria-label', 'حذف پارامتر ' + key);
      row.append(name, value, remove);
      return row;
    }

    grid.append(...Object.keys(rule.parameters).map(paramRow));
    add.disabled = Object.keys(rule.parameters).length >= 8;
    section.append(
      element('p', 'پارامترهای قابل تغییر'),
      grid,
      element('p', 'این نام‌ها همان‌هایی هستند که در شرط‌ها نوشته‌ای؛ مقدارشان را همین‌جا عوض کن.', 'hint'),
      add,
    );
    return section;
  }

  function renderFilterEditor(panel) {
    const rule = panel.rule;
    if (panel.editedRule === rule) return;
    panel.editedRule = rule;
    const editor = element('fieldset', undefined, 'filter-editor');
    editor.dataset.rule = rule.id;
    const heading = element('div', undefined, 'editor-row');
    const enabled = element('input');
    enabled.type = 'checkbox';
    enabled.checked = rule.enabled;
    enabled.setAttribute('aria-label', 'فعال‌سازی فیلتر');
    enabled.addEventListener('change', () => {
      rule.enabled = enabled.checked;
      markDraft();
      renderFilterPage();
    });
    heading.append(labeled('فعال ', enabled), button('حذف فیلتر', () => {
      draft.filters = draft.filters.filter(item => item.id !== rule.id);
      markDraft();
      renderFilterPage();
    }));
    const name = element('input');
    name.type = 'text';
    name.maxLength = 60;
    name.required = true;
    name.value = rule.name;
    name.setAttribute('aria-label', 'نام فیلتر');
    name.addEventListener('input', () => {
      rule.name = name.value;
      panel.name.textContent = rule.name;
      markDraft();
    });
    const description = element('textarea', undefined, 'filter-description');
    description.rows = 3;
    description.maxLength = 500;
    description.spellcheck = false;
    description.placeholder = 'توضیح فیلتر؛ مثلاً منطق انتخاب یا فرمول‌هایش';
    description.value = rule.description || '';
    description.setAttribute('aria-label', 'توضیح فیلتر');
    description.addEventListener('input', () => { rule.description = description.value; markDraft(); });
    const mode = element('select');
    for (const [value, text] of [['all', 'همهٔ شرط‌ها برقرار باشند'], ['any', 'حداقل یک شرط برقرار باشد']]) {
      const option = element('option', text);
      option.value = value;
      mode.append(option);
    }
    mode.value = rule.mode;
    mode.addEventListener('change', () => { rule.mode = mode.value; markDraft(); });
    editor.append(
      heading,
      labeled('نام فیلتر', name),
      labeled('توضیح فیلتر (فرمول یا توضیح متنی)', description),
      conditionEditor(rule),
      labeled('ترکیب شرط‌ها', mode),
      parameterEditor(rule),
    );
    panel.editor.replaceChildren(editor);
  }

  function currentRules() {
    return draft?.filters || saved?.filters || [];
  }

  function newFilterPanel(rule) {
    const node = element('article', undefined, 'filter-panel');
    node.dataset.filterId = rule.id;
    const settings = element('details', undefined, 'filter-settings');
    const name = element('summary', rule.name);
    const editor = element('div');
    settings.append(name, editor);
    const heading = element('div', undefined, 'panel-heading');
    const count = element('span', '', 'badge');
    heading.append(element('h3', 'سهم‌های منطبق'), count);
    const results = element('div', undefined, 'stock-list filter-results');
    const matches = element('div');
    matches.append(heading, results);
    const history = element('details', undefined, 'filter-history');
    const historyStatus = element('p', '', 'empty');
    historyStatus.setAttribute('role', 'status');
    const entries = element('ul', undefined, 'filter-history-list');
    history.append(element('summary', 'تاریخچهٔ تطابق سهم‌ها'), historyStatus, entries);
    node.append(settings, matches, history);
    const panel = {node, rule, name, settings, editor, count, results, history, historyStatus, entries};
    settings.addEventListener('toggle', () => {
      if (settings.open) renderFilterEditor(panel);
    });
    history.addEventListener('toggle', () => {
      if (history.open) renderFilterHistories();
    });
    return panel;
  }

  function renderFilterResults(panel, rows) {
    panel.count.textContent = rows.length ? number(rows.length) : '';
    const container = panel.results;
    if (!rows.length) {
      const message = panel.rule.enabled ? 'فعلاً سهم منطبقی وجود ندارد.' : 'فیلتر خاموش است.';
      if (container.firstElementChild?.textContent !== message) {
        container.replaceChildren(element('p', message, 'empty'));
      }
      return;
    }
    container.querySelector('.empty')?.remove();
    const existing = new Map([...container.children].map(node => [node.dataset.id, node]));
    const keep = new Set(rows.map(row => row.id));
    for (const [id, node] of existing) if (!keep.has(id)) node.remove();
    rows.forEach((row, index) => {
      const node = existing.get(row.id) || newFilterResult(row);
      updateFilterResult(node, row);
      if (container.children[index] !== node) container.insertBefore(node, container.children[index] || null);
    });
  }

  function renderFilterHistories() {
    if (view !== 'filters') return;
    const panels = [...filterPanels.values()].filter(panel => panel.history.open);
    if (!panels.length) return;
    const version = data?.filter_activity?.history_version;
    if (version && version === historyVersion) {
      const savedNames = new Map((saved?.filters || []).map(rule => [rule.id, rule.name]));
      for (const panel of panels) {
        const {id, name} = panel.rule;
        const legacyName = savedNames.get(id) || name;
        if (panel.renderedHistory === version && panel.legacyName === legacyName) continue;
        panel.renderedHistory = version;
        panel.legacyName = legacyName;
        const entries = [...(historyByFilter.get(id) || []), ...(historyByLegacyName.get(legacyName) || [])]
          .sort((left, right) => right.matched_at.localeCompare(left.matched_at));
        const rows = document.createDocumentFragment();
        for (const entry of entries) {
          const row = element('li');
          const time = element('time', sourceTime(entry.matched_at));
          time.dateTime = entry.matched_at;
          row.append(element('strong', entry.symbol), element('span', number(entry.price) + ' ریال'), time);
          rows.append(row);
        }
        panel.entries.replaceChildren(rows);
        panel.historyStatus.textContent = entries.length ? '' : 'امروز تطابقی برای این فیلتر ثبت نشده است.';
        panel.historyStatus.hidden = Boolean(entries.length);
      }
      return;
    }
    for (const panel of panels) {
      panel.entries.replaceChildren();
      panel.historyStatus.hidden = false;
      panel.historyStatus.textContent = 'در حال دریافت تاریخچه…';
    }
    if (!version || historyPending) return;
    historyPending = true;
    request('/filter-history').then(({items}) => {
      historyByFilter = new Map();
      historyByLegacyName = new Map();
      for (const item of items) {
        const group = item.filter_id ? historyByFilter : historyByLegacyName;
        const key = item.filter_id || item.filter_name;
        if (!group.has(key)) group.set(key, []);
        group.get(key).push(item);
      }
      historyVersion = version;
      historyPending = false;
      renderFilterHistories();
    }).catch(() => {
      historyPending = false;
      for (const panel of filterPanels.values()) {
        if (panel.history.open) panel.historyStatus.textContent = 'دریافت تاریخچه ممکن نشد.';
      }
    });
  }

  function newFilterResult(row) {
    const node = element('button', undefined, 'filter-result');
    node.type = 'button';
    node.dataset.id = row.id;
    node.append(element('strong', '', 'stock-symbol'), element('span', '', 'stock-price'), element('span', '', 'stock-change'));
    node.addEventListener('click', () => openStockTab(node.marketRow));
    return node;
  }

  function updateFilterResult(node, row) {
    node.marketRow = row;
    node.dataset.direction = row.direction || 'unknown';
    node.querySelector('.stock-symbol').textContent = row.symbol;
    node.querySelector('.stock-price').textContent = number(row.last_price) + ' ریال';
    node.querySelector('.stock-change').textContent = percent(row.change_pct);
    node.setAttribute('aria-label', 'جزئیات ' + row.symbol + '؛ تغییر ' + percent(row.change_pct));
  }

  // ============ Closable per-stock detail tabs ============
  let openStocks = [];
  let activeStock = null;

  function openStockTab(row) {
    if (!row) return;
    openStocks = openStocks.filter(id => id !== row.id);
    openStocks.push(row.id);
    if (openStocks.length > MAX_STOCK_TABS) openStocks.shift();
    activeStock = row.id;
    $('stock-tabs-host').hidden = false;
    renderStockTabs();
    $('stock-tabs-host').scrollIntoView({block: 'nearest'});
  }

  function closeStockTab(id) {
    openStocks = openStocks.filter(item => item !== id);
    if (activeStock === id) activeStock = openStocks.at(-1) || null;
    renderStockTabs();
  }

  function renderStockTabs() {
    const host = $('stock-tabs-host');
    host.hidden = !openStocks.length;
    $('stock-tabs').replaceChildren(...openStocks.map(id => {
      const row = stockSnapshot.get(id) || {id, symbol: id};
      const chip = element('div', undefined, 'reco-tab stock-tab');
      chip.dataset.active = String(activeStock === id);
      const open = button(row.symbol || id, () => {
        activeStock = id;
        renderStockTabs();
      });
      open.setAttribute('aria-pressed', String(activeStock === id));
      const close = button('×', () => closeStockTab(id), 'stock-tab-close');
      close.setAttribute('aria-label', 'بستن جزئیات ' + (row.symbol || id));
      chip.append(open, close);
      return chip;
    }));
    renderStockDetail();
  }

  function renderStockDetail() {
    const host = $('stock-detail');
    const row = stockSnapshot.get(activeStock);
    if (!row) {
      host.replaceChildren(element('p', 'داده‌ای برای این سهم نیست.', 'empty'));
      return;
    }
    const direction = value => !Number.isFinite(value) ? 'flat' : value > 0 ? 'up' : value < 0 ? 'down' : 'flat';
    const head = element('div', undefined, 'detail-head');
    const change = element('span', percent(row.change_pct), 'stock-change');
    change.dataset.direction = row.direction || 'unknown';
    head.append(element('strong', row.symbol, 'stock-symbol'), element('span', row.name || '', 'stock-name'),
      element('span', row.industry || '', 'stock-industry'), change);
    const items = [
      ['آخرین قیمت', number(row.last_price) + ' ریال', direction(row.change_pct)],
      ['تغییر روزانه', percent(row.daily_pct), direction(row.daily_pct)],
      ['تغییر بازهٔ اخیر', percent(row.change_pct), direction(row.change_pct)],
      ['بازهٔ تغییر', Number.isFinite(row.window_seconds) ? number(row.window_seconds) + ' ثانیه' : '—', 'flat'],
      ['قیمت پایانی', number(row.close_price), 'flat'],
      ['قیمت دیروز', number(row.yesterday_price), 'flat'],
      ['اولین قیمت روز', number(row.open_price), 'flat'],
      ['کف روز', number(row.low), 'flat'],
      ['سقف روز', number(row.high), 'flat'],
      ['حجم بازه', number(row.volume), 'flat'],
      ['ارزش بازه', Number.isFinite(row.value) ? number(row.value) + ' ریال' : '—', 'flat'],
      ['تعداد معاملات', number(row.trades), 'flat'],
      ['بزرگ‌ترین مظنهٔ خرید', Number.isFinite(row.buy_value) ? number(row.buy_value) + ' ریال' : '—', 'flat'],
      ['بزرگ‌ترین مظنهٔ فروش', Number.isFinite(row.sell_value) ? number(row.sell_value) + ' ریال' : '—', 'flat'],
      ['زمان داده', sourceTime(row.source_time), 'flat'],
    ];
    const grid = element('div', undefined, 'detail-grid');
    grid.append(...items.map(([label, value, tone]) => {
      const item = element('div', undefined, 'detail-item');
      item.dataset.direction = tone;
      item.append(element('span', label, 'detail-label'), element('span', value, 'detail-value'));
      return item;
    }));
    const host2 = element('div');
    if ((row.filters || []).length) {
      const filters = element('div', undefined, 'detail-filters');
      filters.append(...row.filters.map(name => element('span', name, 'stock-tag')));
      host2.append(element('p', 'فیلترهای منطبق'), filters);
    }
    const actions = element('div', undefined, 'detail-actions');
    const tracked = (saved?.holdings || []).some(item => item.id === row.id);
    if (tracked) {
      actions.append(element('span', 'این سهم در واچ‌لیست است.', 'hint'));
    } else {
      const select = element('select');
      select.setAttribute('aria-label', 'افزودن به');
      for (const [kind, label] of Object.entries(kinds)) {
        const option = element('option', label);
        option.value = kind;
        select.append(option);
      }
      actions.append(select, button('افزودن به واچ‌لیست', () => changeHolding(row.id, select.value, row.symbol)));
    }
    host.replaceChildren(head, host2, grid, actions);
  }

  function renderFilterPage() {
    if (view !== 'filters') return;
    const rules = currentRules();
    const host = $('filter-panels');
    $('add-filter').disabled = !draft || !data?.new_filter_template || rules.length >= 20;
    if ($('add-filter').disabled) closeFilterPicker();
    const ids = new Set(rules.map(rule => rule.id));
    for (const [id, panel] of filterPanels) {
      if (!ids.has(id)) {
        panel.node.remove();
        filterPanels.delete(id);
      }
    }
    const savedNames = new Map((saved?.filters || []).map(rule => [rule.id, rule.name]));
    const matches = new Map();
    for (const row of data?.filter_matches || []) {
      for (const name of row.filters) {
        if (!matches.has(name)) matches.set(name, []);
        matches.get(name).push(row);
      }
    }
    rules.forEach((rule, index) => {
      const panel = filterPanels.get(rule.id) || newFilterPanel(rule);
      filterPanels.set(rule.id, panel);
      panel.rule = rule;
      panel.name.textContent = rule.name;
      if (host.children[index] !== panel.node) host.insertBefore(panel.node, host.children[index] || null);
      if (panel.settings.open) renderFilterEditor(panel);
      renderFilterResults(panel, rule.enabled ? matches.get(savedNames.get(rule.id)) || [] : []);
    });
    $('filter-empty').hidden = Boolean(rules.length);
    renderFilterHistories();
    renderStockTabs();
  }

  // The editor owns a separate draft, so polling and holdings never overwrite input.
  function editableRule(rule) {
    const copyOfRule = copy(rule);
    copyOfRule.conditions = rule.expressions.map((expression, index) => ({
      expression,
      enabled: !rule.disabled_conditions.includes(index),
    }));
    return copyOfRule;
  }

  function syncFilterEditor() {
    if (!saved || draftDirty || savingFilters) return;
    const signature = filterSignature(saved);
    if (draft && signature === draftBase) return;
    draftBase = signature;
    draft = {
      drop: String(saved.drop_pct),
      filters: saved.filters.map(editableRule),
    };
    $('drop-pct').value = draft.drop;
  }

  function convertParameterValue(raw) {
    const text = String(raw).trim();
    if (!text) return null;
    const numeric = latinNumber(text);
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(numeric)) {
      const value = Number(numeric);
      return Number.isFinite(value) ? value : null;
    }
    if (text.startsWith('"')) {
      try {
        const parsed = JSON.parse(text);
        if (typeof parsed === 'string') return parsed;
      } catch { return null; }
      return null;
    }
    return text;
  }

  function readDraft() {
    if (!draft) throw new Error('ابتدا منتظر خواندن تنظیمات بمان.');
    const drop = Number(latinNumber(draft.drop));
    if (!Number.isFinite(drop) || drop <= 0 || drop > 100) throw new Error('آستانهٔ ریزش باید بیشتر از صفر و حداکثر ۱۰۰ درصد باشد.');
    const filters = draft.filters.map(rule => {
      const expressions = rule.conditions.map(condition => condition.expression.trim());
      if (!expressions.length || expressions.length > 6 || expressions.some(line => !line || line.length > 240)) {
        throw new Error('هر فیلتر باید ۱ تا ۶ شرط داشته باشد؛ هر شرط حداکثر ۲۴۰ نویسه.');
      }
      const description = String(rule.description || '').trim();
      if (description.length > 500) throw new Error('توضیح فیلتر حداکثر ۵۰۰ نویسه است.');
      const parameters = {};
      for (const [name, raw] of Object.entries(rule.parameters || {})) {
        if (!/^[a-z][a-z0-9_]{0,23}$/.test(name)) throw new Error('نام پارامترها انگلیسی، یکتا و با حرف کوچک باشد.');
        const value = convertParameterValue(raw);
        if (value === null) throw new Error('مقدار پارامتر «' + name + '» را عدد یا متن درست بنویس.');
        parameters[name] = value;
      }
      return {id: rule.id, name: rule.name.trim(), description, enabled: rule.enabled, mode: rule.mode,
        expressions, disabled_conditions: rule.conditions.flatMap((condition, index) => condition.enabled ? [] : [index]),
        parameters};
    });
    return {filters, drop_pct: drop};
  }

  async function saveFilters(event) {
    event.preventDefault();
    if (savingFilters) return;
    let fields;
    try { fields = readDraft(); } catch (error) { message('filter-message', error.message); return; }
    const version = editVersion;
    savingFilters = true;
    $('save').disabled = true;
    $('save').textContent = 'در حال ذخیره…';
    try {
      await enqueue(async () => {
        if (!saved) accept(await request());
        if (filterSignature(saved) !== draftBase) {
          draftBase = filterSignature(saved);
          throw new Error('فیلترهای ذخیره‌شده تغییر کرده‌اند؛ تغییرهای خودت را بررسی کن و برای جایگزینی دوباره ذخیره را بزن.');
        }
        const wasEnabled = new Map(saved.filters.map(rule => [rule.id, rule.enabled]));
        let enabledNames = [];
        try {
          const result = await request('/settings', {method: 'POST', headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({...copy(saved), ...fields})});
          enabledNames = (result.settings.filters || [])
            .filter(rule => rule.enabled && wasEnabled.get(rule.id) !== true)
            .map(rule => rule.name);
          accept(result);
          draftBase = filterSignature(saved);
        } catch (error) {
          if (error.status === 409) {
            accept(await request());
            draftBase = filterSignature(saved);
            throw new Error('تنظیمات هم‌زمان تغییر کرده‌اند؛ تغییرهای خودت حفظ شده‌اند. بررسی کن و دوباره ذخیره را بزن.');
          }
          throw error;
        }
        if (version === editVersion) {
          draftDirty = false;
          draft = null;
          message('filter-message', 'ذخیره شد.');
          if (enabledNames.length === 1) toast('فیلتر «' + enabledNames[0] + '» فعال شد.', 'up');
          else if (enabledNames.length > 1) toast('این فیلترها فعال شدند: ' + enabledNames.join('، '), 'up');
        } else message('filter-message', 'نسخهٔ قبلی ذخیره شد؛ تغییرهای جدید هنوز ذخیره نشده‌اند.');
      });
    } catch (error) { message('filter-message', error.message); }
    finally {
      savingFilters = false;
      $('save').disabled = false;
      $('save').textContent = 'ذخیره';
      syncFilterEditor();
      renderFilterPage();
    }
  }

  function closeFilterPicker() {
    $('filter-choices').hidden = true;
    $('add-filter').setAttribute('aria-expanded', 'false');
  }

  function addFilter(template) {
    const rule = editableRule(template);
    closeFilterPicker();
    draft.filters.push(rule);
    markDraft();
    renderFilterPage();
    const panel = filterPanels.get(rule.id);
    panel.settings.open = true;
    renderFilterEditor(panel);
    panel.editor.querySelector('input[type="text"]')?.focus();
  }

  $('save').addEventListener('click', saveFilters);
  $('drop-pct').addEventListener('input', () => { if (draft) { draft.drop = $('drop-pct').value; markDraft(); } });
  $('add-filter').addEventListener('click', () => {
    const choices = $('filter-choices');
    if (!choices.hidden) { closeFilterPicker(); return; }
    const custom = button('فیلتر سفارشی', () => {
      let index = 1;
      let name;
      do { name = 'فیلتر جدید ' + number(index++); } while (draft.filters.some(rule => rule.name === name));
      addFilter({...data.new_filter_template, id: 'custom-' + crypto.randomUUID(), name, enabled: false});
    });
    const presets = (data.filter_presets || []).map(template => {
      const option = button(template.name, () => addFilter(template));
      option.disabled = draft.filters.some(rule => rule.id === template.id || rule.name.trim() === template.name);
      return option;
    });
    choices.replaceChildren(...presets, custom);
    choices.hidden = false;
    $('add-filter').setAttribute('aria-expanded', 'true');
    choices.querySelector('button:not(:disabled)').focus();
  });
  $('filter-picker').addEventListener('keydown', event => {
    if (event.key !== 'Escape' || $('filter-choices').hidden) return;
    closeFilterPicker();
    $('add-filter').focus();
  });
  document.addEventListener('click', event => {
    if (!$('filter-choices').hidden && !$('filter-picker').contains(event.target)) closeFilterPicker();
  });

  $('sell-remove').addEventListener('click', () => {
    if (sellRow) changeHolding(sellRow.row.id, null);
    $('sell-dialog').close();
  });
  $('sell-dialog').addEventListener('close', () => { sellRow = null; });

  $('symbol-search').addEventListener('input', searchSymbols);
  for (const node of document.querySelectorAll('.view-button')) {
    node.addEventListener('click', () => setView(node.dataset.view));
  }
  for (const section of ['growth', 'falling']) $(section + '-more').addEventListener('click', () => {
    limits[section] += 6;
    renderCards(section, marketRows(section));
  });
  $('refresh').addEventListener('click', () => load().catch(() => {}));
  function schedulePoll(delay) {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(poll, delay);
  }
  async function poll() {
    clearTimeout(pollTimer);
    if (pollingLoop) { schedulePoll(5000); return; }
    pollingLoop = true;
    try {
      if (!document.hidden || notifications.soundEnabled) await load().catch(() => {});
    } finally {
      pollingLoop = false;
      schedulePoll(5000);
    }
  }
  document.addEventListener('visibilitychange', () => {
    schedulePoll(document.hidden && !notifications.soundEnabled ? 5000 : 0);
  });
  const requestedView = new URLSearchParams(window.location.search).get('view');
  setView(views.includes(requestedView) ? requestedView : 'dashboard');
  poll();
})();
