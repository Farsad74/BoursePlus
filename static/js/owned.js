import {monitorAlertNotifications} from './alert-notifications.js';
import {authFetch, requireActiveSession} from './session.js';

(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const notifications = monitorAlertNotifications(status);
  const endpoint = '/api/market/owned';
  const numberFormat = new Intl.NumberFormat('fa-IR', {maximumFractionDigits: 2});
  const dates = new Intl.DateTimeFormat('fa-IR-u-ca-persian', {timeZone: 'Asia/Tehran', month: 'short', day: 'numeric'});
  const times = new Intl.DateTimeFormat('fa-IR', {timeZone: 'Asia/Tehran', hour: '2-digit', minute: '2-digit'});
  const number = value => Number.isFinite(value) ? numberFormat.format(value) : '—';
  const rials = value => Number.isFinite(value) ? number(value) + ' ریال' : '—';
  const signed = value => Number.isFinite(value) ? (value > 0 ? '+' : '') + number(value) : '—';
  const percent = value => Number.isFinite(value) ? signed(value) + '٪' : '—';
  const dayLabel = value => dates.format(new Date(value + 'T12:00:00+03:30'));
  const tone = value => value > 0 ? 'up' : value < 0 ? 'down' : 'flat';

  let selected = new URLSearchParams(location.search).get('symbol');
  let items = [];
  let stock = null;
  let listSignature = '';
  let snapshotVersion = '';
  let detailVersion = null;
  let detailRequest;
  let refreshing = false;
  let period = 'day';
  let mode = 'line';
  let retailIndicator = 'net';
  let noteDirty = false;
  let modalChart = null;
  let pinned = null;
  function el(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  async function request(path = '', options = {}) {
    const timeout = AbortSignal.timeout(12000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const response = await authFetch(endpoint + path, {cache: 'no-store', ...options, signal});
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      throw new Error(typeof body?.detail === 'string' ? body.detail : 'دریافت یا ذخیرهٔ اطلاعات ممکن نشد.');
    }
    return response.json();
  }

  function status(text) {
    $('owned-status').textContent = text;
    $('owned-status').hidden = !text;
  }

  function facts(id, pairs) {
    $(id).replaceChildren(...pairs.map(([label, value]) => {
      const fact = el('div');
      fact.append(el('dt', label), el('dd', value ?? '—'));
      return fact;
    }));
  }

  function table(title, columns, rows, footer) {
    const container = el('div', undefined, 'owned-table-wrap');
    const grid = el('table', undefined, 'owned-table');
    grid.setAttribute('aria-label', title);
    const head = grid.createTHead().insertRow();
    for (const label of columns) {
      const cell = el('th', label);
      cell.scope = 'col';
      head.append(cell);
    }
    const body = grid.createTBody();
    for (const row of rows) {
      const line = body.insertRow();
      for (const value of row) line.insertCell().textContent = value;
    }
    if (footer) {
      const line = grid.createTFoot().insertRow();
      for (const value of footer) line.insertCell().textContent = value;
    }
    container.append(grid);
    return container;
  }

  function bookTables(book) {
    const grid = el('div', undefined, 'owned-book-grid');
    for (const [side, label] of [['bid', 'تقاضا'], ['ask', 'عرضه']]) {
      const panel = el('div', undefined, 'owned-depth-' + side);
      const {levels, volume, count} = book[side];
      const rows = levels.map(level => [number(level.price), number(level.volume), number(level.count)]);
      panel.append(el('h3', label),
        table(label, ['قیمت (ریال)', 'حجم', 'تعداد'], rows, ['جمع', number(volume), number(count)]));
      grid.append(panel);
    }
    return grid;
  }

  function renderList() {
    const ordered = [...items].sort((left, right) => Number(right.id === pinned) - Number(left.id === pinned));
    const signature = JSON.stringify([ordered, selected, pinned]);
    if (signature === listSignature) return;
    listSignature = signature;
    $('owned-count').textContent = number(ordered.length);
    $('owned-empty').hidden = ordered.length > 0;
    const host = $('owned-items');
    const buttons = new Map([...host.children].map(button => [button.dataset.id, button]));
    const ids = new Set(ordered.map(item => item.id));
    for (const [id, button] of buttons) if (!ids.has(id)) button.remove();
    ordered.forEach((item, index) => {
      let button = buttons.get(item.id);
      if (!button) {
        button = el('button', undefined, 'owned-choice');
        button.type = 'button';
        button.dataset.id = item.id;
        button.setAttribute('aria-controls', 'owned-panel');
        button.append(el('strong'), el('span'), el('small'), el('span'));
        button.addEventListener('click', () => select(item.id, true));
      }
      button.setAttribute('aria-pressed', String(item.id === selected));
      const [symbol, price, company, change] = button.children;
      symbol.textContent = item.id === pinned ? '★ ' + item.symbol : item.symbol;
      price.textContent = number(item.last_price);
      company.textContent = item.name;
      change.textContent = percent(item.change_pct);
      change.dataset.tone = tone(item.change_pct);
      if (host.children[index] !== button) host.insertBefore(button, host.children[index] || null);
    });
  }

  async function select(id, moveToPanel = false) {
    if (selected !== id) {
      selected = id;
      stock = null;
      noteDirty = false;
      $('note-status').textContent = '';
      $('owned-more').open = false;
      if ($('owned-dialog').open) $('owned-dialog').close();
      detailVersion = null;
      const url = new URL(location.href);
      if (id) url.searchParams.set('symbol', id);
      else url.searchParams.delete('symbol');
      history.replaceState(null, '', url);
    }
    renderList();
    $('owned-panel').hidden = !stock;
    $('owned-placeholder').hidden = Boolean(stock);
    if (!id) {
      detailRequest?.abort();
      return;
    }
    const version = snapshotVersion;
    if (detailVersion === version) return;
    detailRequest?.abort();
    const controller = new AbortController();
    detailRequest = controller;
    try {
      const result = await request('/' + encodeURIComponent(id), {signal: controller.signal});
      if (controller.signal.aborted || id !== selected) return;
      stock = result;
      detailVersion = version;
      renderPanel();
      if (moveToPanel && matchMedia('(max-width: 47rem)').matches) {
        $('owned-panel').scrollIntoView({block: 'start'});
      }
    } catch (error) {
      if (!controller.signal.aborted) status(error.message);
    } finally {
      if (detailRequest === controller) detailRequest = null;
    }
  }

  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    try {
      const result = await request();
      items = result.items;
      snapshotVersion = JSON.stringify([result.received_at, result.revision]);
      status('');
      await select(items.some(item => item.id === selected) ? selected : null);
    } catch (error) {
      status(error.message);
    } finally {
      refreshing = false;
    }
  }

  function renderRange(quote) {
    facts('range-facts', [
      ['اولین قیمت', rials(quote.open_price)], ['کمترین روز', rials(quote.day_low)],
      ['بیشترین روز', rials(quote.day_high)], ['آخرین', rials(quote.last_price)],
      ['پایانی دیروز', rials(quote.previous_close)], ['حد پایین مجاز', rials(quote.allowed_low)],
      ['حد بالای مجاز', rials(quote.allowed_high)],
    ]);
    const low = quote.allowed_low ?? quote.day_low;
    const high = quote.allowed_high ?? quote.day_high;
    $('price-track').hidden = ![low, high].every(Number.isFinite) || high <= low;
    if ($('price-track').hidden) return;
    const position = value => Math.max(0, Math.min(100, 100 * (value - low) / (high - low)));
    $('range-low').textContent = rials(low);
    $('range-high').textContent = rials(high);
    const band = $('range-session');
    band.hidden = ![quote.day_low, quote.day_high].every(Number.isFinite);
    if (!band.hidden) {
      band.style.left = position(quote.day_low) + '%';
      band.style.width = Math.max(0, position(quote.day_high) - position(quote.day_low)) + '%';
    }
    const last = $('range-last');
    last.hidden = !Number.isFinite(quote.last_price);
    if (!last.hidden) last.style.left = position(quote.last_price) + '%';
  }

  function cutoff(days) {
    const date = new Date(stock.date + 'T12:00:00Z');
    date.setUTCDate(date.getUTCDate() - days + 1);
    return date.toISOString().slice(0, 10);
  }

  function barsForPeriod() {
    if (!stock) return [];
    if (period === 'day') return stock.intraday;
    const first = cutoff(Number(period));
    return stock.history.filter(bar => bar.day >= first);
  }

  function renderPanel() {
    $('owned-panel').hidden = false;
    $('owned-placeholder').hidden = true;
    const quote = stock.quote || {};
    const lastBar = stock.history.at(-1);
    $('selected-symbol').textContent = stock.symbol;
    $('selected-company').textContent = stock.name;
    $('selected-price').textContent = rials(quote.last_price ?? lastBar?.close);
    $('selected-change').textContent = Number.isFinite(quote.last_pct)
      ? signed(quote.last_change) + ' (' + percent(quote.last_pct) + ')' : '—';
    $('selected-change').dataset.tone = tone(quote.last_pct);
    const pin = $('pin-symbol');
    pin.textContent = stock.id === pinned ? '★' : '☆';
    pin.setAttribute('aria-pressed', String(stock.id === pinned));
    facts('selected-facts', [
      ['قیمت پایانی', rials(quote.close_price ?? lastBar?.settlement)],
      ['تغییر پایانی', percent(quote.close_pct)], ['حجم روز', number(quote.volume ?? lastBar?.volume)],
      ['آخرین ثبت', stock.received_at ? times.format(new Date(stock.received_at)) : lastBar ? dayLabel(lastBar.day) : '—'],
    ]);
    renderRange(stock.quote ? quote : {day_low: lastBar?.low, day_high: lastBar?.high,
      last_price: lastBar?.close, open_price: lastBar?.open});
    const hasBook = Boolean(quote.book && (quote.book.bid.levels.length || quote.book.ask.levels.length));
    $('book-tables').replaceChildren(...(hasBook ? [bookTables(quote.book)] : []));
    $('book-empty').hidden = hasBook;
    $('show-book').disabled = $('show-depth').disabled = !hasBook;
    const participants = quote.participants || {};
    $('participant-table').replaceChildren(table('حقیقی و حقوقی', ['نوع', 'حجم خرید', 'حجم فروش', 'خریدار', 'فروشنده'],
      [['حقیقی', participants.retail], ['حقوقی', participants.institutional]].map(([label, group]) =>
        [label, number(group?.buy_volume), number(group?.sell_volume), number(group?.buy_count), number(group?.sell_count)])));
    const mean = count => stock.history.length >= count
      ? stock.history.slice(-count).reduce((sum, bar) => sum + bar.close, 0) / count : null;
    facts('evaluation-facts', [['P/E', number(quote.pe)], ['EPS', rials(quote.eps)],
      ['میانگین قیمت ۵ جلسه', rials(mean(5))], ['میانگین قیمت ۲۰ جلسه', rials(mean(20))]]);
    facts('return-facts', [[30, 'یک‌ماهه'], [90, 'سه‌ماهه'], [365, 'یک‌ساله']].map(([days, label]) => {
      const first = cutoff(days);
      const reference = stock.history.findLast(bar => bar.day <= first) ||
        stock.history.find(bar => bar.day >= first && Date.parse(bar.day) - Date.parse(first) <= 7 * 86400000);
      return [label, percent(reference?.close && lastBar ? 100 * (lastBar.close / reference.close - 1) : null)];
    }));
    facts('extra-facts', [['بازار', quote.market], ['صنعت', quote.industry], ['وضعیت', quote.status],
      ['شناسهٔ ISIN', quote.isin], ['ارزش بازار', rials(quote.market_value)], ['حجم مبنا', number(quote.base_volume)],
      ['ارزش معاملات', rials(quote.value ?? lastBar?.value)], ['تعداد معاملات', number(quote.trades ?? lastBar?.trades)]]);
    $('trade-table').replaceChildren(table('سابقهٔ معاملات روزانه', ['روز', 'اولین', 'بیشترین', 'کمترین', 'آخرین', 'پایانی', 'حجم'],
      stock.history.slice(-30).reverse().map(bar =>
        [dayLabel(bar.day), number(bar.open), number(bar.high), number(bar.low), number(bar.close),
          number(bar.settlement), number(bar.volume)])));
    if (!noteDirty) $('note-text').value = stock.note;
    const codal = new URL('https://www.codal.ir/ReportList.aspx');
    codal.searchParams.set('search', '');
    codal.searchParams.set('Symbol', stock.symbol);
    $('owned-codal').href = codal.href;
    const tse = $('owned-tse');
    tse.href = /^\d+$/.test(stock.id) ? 'https://www.tsetmc.com/instInfo/' + stock.id : 'https://www.tsetmc.com/';
    renderCharts();
  }

  function plot(canvas, series, style = 'line') {
    if (!canvas.clientWidth || !series.length) return;
    const width = canvas.clientWidth, height = canvas.clientHeight, scale = devicePixelRatio || 1;
    canvas.width = width * scale;
    canvas.height = height * scale;
    const ctx = canvas.getContext('2d');
    ctx.scale(scale, scale);
    const left = 12, right = width - 79, top = 14, bottom = height - 30;
    const points = series.flatMap(item => item.points);
    const low = Math.min(...points.map(p => p.low ?? p.close), ...(style === 'bars' || style === 'depth' ? [0] : []));
    const high = Math.max(...points.map(p => p.high ?? p.close), ...(style === 'bars' ? [0] : []));
    const min = low === high ? low - Math.max(1, Math.abs(low) * .01) : low - (high - low) * .06;
    const max = low === high ? high + Math.max(1, Math.abs(high) * .01) : high + (high - low) * .06;
    const y = value => bottom - (value - min) / (max - min) * (bottom - top);
    const xLow = Math.min(...points.map(p => p.x)), xHigh = Math.max(...points.map(p => p.x));
    const x = value => xHigh === xLow ? (right + left) / 2 : left + (value - xLow) / (xHigh - xLow) * (right - left);
    ctx.font = '11px Vazirmatn, sans-serif';
    ctx.textAlign = 'left';
    for (let index = 0; index <= 4; index++) {
      const value = min + (max - min) * index / 4;
      const vertical = y(value);
      ctx.strokeStyle = '#2a3745';
      ctx.beginPath(); ctx.moveTo(left, vertical); ctx.lineTo(right, vertical); ctx.stroke();
      ctx.fillStyle = '#9fb0c1';
      ctx.fillText(number(value), right + 6, vertical + 3, 69);
    }
    ctx.textAlign = 'center';
    const labels = [...new Map(points.map(point => [point.x, point.label])).entries()].sort(([a], [b]) => a - b);
    const ticks = width < 420 ? 3 : 5;
    for (const index of new Set(Array.from({length: ticks}, (_, i) => Math.round(i * (labels.length - 1) / (ticks - 1))))) {
      const [value, label] = labels[index];
      ctx.fillText(label, Math.max(22, Math.min(right - 12, x(value))), bottom + 20, 64);
    }
    for (const {points: values, color} of series) {
      const barWidth = Math.min(12, Math.max(1.5, (right - left) / values.length * .55));
      if (style === 'candles' || style === 'bars') {
        for (const point of values) {
          const horizontal = x(point.x);
          const start = style === 'candles' ? y(point.open) : y(0);
          const end = y(point.close);
          ctx.fillStyle = ctx.strokeStyle = (style === 'candles' ? point.close >= point.open : point.close >= 0) ? '#bef39d' : '#ffadb9';
          if (style === 'candles') {
            ctx.beginPath(); ctx.moveTo(horizontal, y(point.low)); ctx.lineTo(horizontal, y(point.high)); ctx.stroke();
          }
          ctx.fillRect(horizontal - barWidth / 2, Math.min(start, end), barWidth, Math.max(2, Math.abs(start - end)));
        }
      } else {
        ctx.strokeStyle = ctx.fillStyle = color;
        ctx.lineWidth = 2;
        ctx.beginPath();
        for (const [index, point] of values.entries()) {
          if (index === 0) ctx.moveTo(x(point.x), y(point.close));
          else {
            if (style === 'depth') ctx.lineTo(x(point.x), y(values[index - 1].close));
            ctx.lineTo(x(point.x), y(point.close));
          }
        }
        ctx.stroke();
        if (values.length === 1) {
          ctx.beginPath(); ctx.arc(x(values[0].x), y(values[0].close), 3, 0, 2 * Math.PI); ctx.fill();
        }
      }
    }
  }

  function pricePlot(canvas) {
    const bars = barsForPeriod();
    if (!bars.length) return;
    const points = bars.map((bar, index) => {
      if (bar.day) return {...bar, x: index, label: dayLabel(bar.day)};
      const [hour, minute] = bar.time.split(':').map(Number);
      return {...bar, x: hour * 60 + minute, label: bar.time};
    });
    plot(canvas, [{color: '#bef39d', points}], mode);
  }

  function renderCharts() {
    if (!stock) return;
    const bars = barsForPeriod();
    $('price-chart').hidden = !bars.length;
    $('chart-empty').hidden = bars.length > 0;
    $('show-chart').disabled = !bars.length;
    $('chart-caption').textContent = period === 'day'
      ? 'کندل‌های یک‌دقیقه‌ای بر اساس قیمت‌های ثبت‌شدهٔ امروز'
      : 'خلاصه‌های روزانه از زمان ثبت نماد در فهرست خریداری‌شده';
    pricePlot($('price-chart'));
    const points = stock.history.filter(bar => Number.isFinite(bar[retailIndicator])).slice(-30)
      .map((bar, index) => ({x: index, label: dayLabel(bar.day), close: bar[retailIndicator]}));
    $('retail-chart').hidden = !points.length;
    $('retail-empty').hidden = points.length > 0;
    if (points.length) plot($('retail-chart'), [{points}], 'bars');
    if (modalChart?.isConnected) pricePlot(modalChart);
  }

  function dialog(title, content) {
    $('dialog-heading').textContent = title;
    $('dialog-content').replaceChildren(content);
    $('owned-dialog').showModal();
  }

  for (const [id, attr, update] of [
    ['chart-periods', 'period', value => { period = value; }],
    ['chart-modes', 'mode', value => { mode = value; }],
    ['retail-modes', 'indicator', value => { retailIndicator = value; }],
  ]) {
    const buttons = $(id).querySelectorAll('[data-' + attr + ']');
    for (const button of buttons) button.addEventListener('click', () => {
      update(button.dataset[attr]);
      for (const item of buttons) item.setAttribute('aria-pressed', String(item === button));
      renderCharts();
    });
  }
  $('owned-more').addEventListener('click', event => {
    const target = event.target.closest('a');
    if (!target) return;
    $('owned-more').open = false;
    if (target.hash && target.pathname === location.pathname) {
      const section = $(target.hash.slice(1));
      if (section instanceof HTMLDetailsElement) section.open = true;
    }
  });
  $('show-book').addEventListener('click', () => {
    const book = stock.quote.book;
    const content = el('div');
    content.append(el('p', 'همهٔ ردیف‌های موجود در آخرین دریافت دیده‌بان بازار، تا پنج مظنه در هر سمت.', 'owned-muted'),
      bookTables(book));
    dialog('همهٔ مظنه‌های ثبت‌شدهٔ ' + stock.symbol, content);
  });
  $('show-depth').addEventListener('click', () => {
    const canvas = el('canvas');
    const content = el('div');
    content.append(el('p', 'سبز: تقاضا · قرمز: عرضه · محور عمودی: حجم تجمعی', 'owned-muted'), canvas);
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', 'نمودار عمق عرضه و تقاضا');
    dialog('نمودار عمق ' + stock.symbol, content);
    const series = [['bid', '#bef39d', -1], ['ask', '#ffadb9', 1]].map(([side, color, direction]) => {
      let volume = 0;
      const points = [...stock.quote.book[side].levels].sort((a, b) => direction * (a.price - b.price))
        .map(level => ({x: level.price, label: number(level.price), close: volume += level.volume}));
      return {color, points: points.sort((a, b) => a.x - b.x)};
    }).filter(item => item.points.length);
    plot(canvas, series, 'depth');
  });
  $('show-chart').addEventListener('click', () => {
    modalChart = el('canvas');
    modalChart.setAttribute('role', 'img');
    modalChart.setAttribute('aria-label', 'نمای بزرگ نمودار قیمت');
    dialog('نمودار قیمت ' + stock.symbol, modalChart);
    pricePlot(modalChart);
  });
  $('owned-dialog').addEventListener('close', () => {
    modalChart = null;
    $('dialog-content').replaceChildren();
  });
  $('pin-symbol').addEventListener('click', async () => {
    const next = pinned === selected ? null : selected;
    try {
      const response = await authFetch('/api/auth/pin', {method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({pinned:next})});
      if(!response.ok) throw Error();
      pinned = next;
    } catch { window.alert('ذخیرهٔ نماد سنجاق‌شده انجام نشد.'); return; }
    renderList();
    renderPanel();
  });
  $('note-text').addEventListener('input', () => { noteDirty = true; $('note-status').textContent = ''; });
  $('note-form').addEventListener('submit', async event => {
    event.preventDefault();
    const id = selected;
    const field = $('note-text');
    const button = $('note-form').querySelector('button');
    if (button.disabled) return;
    const note = field.value;
    button.disabled = true;
    try {
      await request('/' + encodeURIComponent(id) + '/note', {
        method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({note}),
      });
      if (selected !== id) return;
      stock.note = note;
      noteDirty = field.value !== note;
      $('note-status').textContent = noteDirty ? 'یادداشت قبلی ذخیره شد.' : 'ذخیره شد.';
    } catch (error) {
      if (selected === id) $('note-status').textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
  $('owned-refresh').addEventListener('click', () => { detailVersion = null; refresh(); });
  $('owned-chart').addEventListener('toggle', renderCharts);
  $('owned-retail').addEventListener('toggle', renderCharts);
  let frame;
  const observer = new ResizeObserver(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(renderCharts);
  });
  observer.observe($('owned-panel'));
  requireActiveSession().then(({account}) => {
    pinned = account.pinned;
    refresh();
    setInterval(() => { if (!document.hidden || notifications.soundEnabled) refresh(); }, 10000);
  }).catch(() => {});
})();
