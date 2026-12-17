import {preferences} from "./preferences.js";
import {createAlertSound} from './alert-sound.js';
import {authFetch, requireActiveSession} from './session.js';

const numbers = new Intl.NumberFormat('fa-IR', {maximumFractionDigits: 2});
const matchBatchKey = 'market-last-match-notification';
const declinePopupKey = 'market-shown-declining-alerts';

export function createAlertNotifications(onError) {
  const host = document.getElementById('market-toasts');
  const matchTemplate = document.getElementById('market-match-popup');
  const dropDialog = document.getElementById('market-sell-dialog');
  const dropTitle = dropDialog.querySelector('#sell-title');
  const dropLabel = dropDialog.querySelector('.sell-label');
  const dropBody = dropDialog.querySelector('.sell-body');
  const sellTitle = dropTitle.textContent;
  const sellLabel = dropLabel.textContent;
  const sound = createAlertSound(onError);
  const supportsPopover = typeof host.showPopover === 'function';
  const savedScroll = new WeakMap();
  const shownDeclines = new Set();
  let activeDrops = new Set();
  let lastMatchBatch;
  try {
    lastMatchBatch = preferences.getItem(matchBatchKey);
    const saved = JSON.parse(preferences.getItem(declinePopupKey) || '[]');
    if (Array.isArray(saved)) for (const id of saved) shownDeclines.add(id);
  } catch {}

  if (!supportsPopover) host.removeAttribute('popover');
  document.getElementById('market-sell-close').addEventListener('click', () => dropDialog.close());
  dropDialog.addEventListener('close', () => {
    if (!dropDialog.open) placeToasts(false);
  });

  function placeToasts(inDropDialog) {
    // A modal makes everything outside it inert, including open popovers.
    if (inDropDialog) {
      host.removeAttribute('popover');
      dropDialog.prepend(host);
      dropDialog.showModal();
    } else {
      dropDialog.before(host);
      if (supportsPopover) {
        host.setAttribute('popover', 'manual');
        if (host.children.length) host.showPopover();
      }
    }
    for (const list of host.querySelectorAll('.match-toast-symbols')) {
      list.scrollTop = savedScroll.get(list) ?? 0;
    }
  }

  function showDropDialog(content, sell = false) {
    dropTitle.textContent = sell ? sellTitle : 'افت قیمت در سهم‌های من';
    dropLabel.textContent = sell ? sellLabel : 'هشدار ریزش';
    dropBody.replaceChildren(...content);
    dropDialog.querySelector('.sell-advice').hidden = !sell;
    document.getElementById('market-sell-remove').hidden = !sell;
    if (!dropDialog.open) placeToasts(true);
  }

  function showDrops(alerts, displayedSellId) {
    const remaining = alerts.filter(row => String(row.id) !== displayedSellId);
    const content = remaining.map(row => {
      const item = document.createElement('div');
      const symbol = document.createElement('div');
      symbol.className = 'sell-symbol';
      symbol.textContent = row.symbol;
      item.append(symbol);
      if (Number.isFinite(row.change_pct)) {
        const change = document.createElement('div');
        change.className = 'sell-price';
        change.textContent = `افت ${numbers.format(Math.abs(row.change_pct))}٪`;
        item.append(change);
      }
      if (row.filter_name) {
        const reason = document.createElement('span');
        reason.className = 'stock-tag sell-filter';
        reason.textContent = row.filter_name;
        item.append(reason);
      }
      return item;
    });
    if (displayedSellId) dropBody.append(...content);
    else showDropDialog(content);
  }

  function show(node, close, duration) {
    let timer;
    const dismiss = () => {
      clearTimeout(timer);
      node.classList.remove('show');
      setTimeout(() => {
        node.remove();
        if (supportsPopover && !host.children.length && host.matches(':popover-open')) host.hidePopover();
      }, 240);
    };
    const schedule = () => {
      clearTimeout(timer);
      if (close === node || !node.matches(':hover, :focus-within')) timer = setTimeout(dismiss, duration);
    };
    if (close !== node) {
      const pause = () => clearTimeout(timer);
      node.addEventListener('mouseenter', pause);
      node.addEventListener('focusin', pause);
      node.addEventListener('mouseleave', schedule);
      node.addEventListener('focusout', () => requestAnimationFrame(schedule));
      node.addEventListener('scroll', schedule, {capture: true, passive: true});
    }
    close.addEventListener('click', dismiss, {once: true});
    host.append(node);
    while (host.children.length > 4) host.firstElementChild.remove();
    if (host.hasAttribute('popover') && !host.matches(':popover-open')) host.showPopover();
    requestAnimationFrame(() => node.classList.add('show'));
    schedule();
  }

  function toast(text, tone) {
    const node = document.createElement('div');
    node.className = 'toast';
    node.textContent = text;
    if (tone) node.dataset.tone = tone;
    show(node, node, 5400);
  }

  function isNewMatchBatch(id) {
    if (!lastMatchBatch) return true;
    const [day, number] = id.split(':');
    const [lastDay, lastNumber] = lastMatchBatch.split(':');
    return day > lastDay || (day === lastDay && Number(number) > Number(lastNumber));
  }

  function showMatches(activity) {
    const batches = activity?.alert_batches ?? (activity?.live_id ? [{id: activity.live_id, matches: activity.live}] : []);
    const fresh = batches.filter(batch => isNewMatchBatch(batch.id));
    if (!fresh.length) return;
    lastMatchBatch = fresh.at(-1).id;
    try { preferences.setItem(matchBatchKey, lastMatchBatch); } catch {}

    const matches = new Map();
    for (const batch of fresh) {
      for (const row of batch.matches) {
        if (!matches.has(row.id)) matches.set(row.id, {symbol: row.symbol, filters: new Set()});
        for (const name of row.filters) matches.get(row.id).filters.add(name);
      }
    }
    if (!matches.size) return;

    const node = matchTemplate.content.firstElementChild.cloneNode(true);
    const symbols = node.querySelector('.match-toast-symbols');
    symbols.addEventListener('scroll', () => savedScroll.set(symbols, symbols.scrollTop), {passive: true});
    node.querySelector('.match-toast-count').textContent = `${numbers.format(matches.size)} نماد`;
    for (const row of matches.values()) {
      const item = document.createElement('li');
      const symbol = document.createElement('strong');
      symbol.textContent = row.symbol;
      const filters = document.createElement('ul');
      filters.className = 'match-toast-filters';
      for (const name of row.filters) {
        const filter = document.createElement('li');
        filter.textContent = name;
        filters.append(filter);
      }
      item.append(symbol, filters);
      symbols.append(item);
    }
    show(node, node.querySelector('.match-toast-close'), 7000);
    sound.play('match', fresh.filter(batch => batch.matches.length).map(batch => `match:${batch.id}`));
  }

  return {
    get soundEnabled() { return sound.enabled; },
    toast,
    showSellDialog(...content) { showDropDialog(content, true); },
    update({filter_activity, alerts = []}, {id: displayedSellId, dailyDropEvents = []} = {}) {
      const current = new Set();
      const eventIds = [...dailyDropEvents];
      let sawDecline = false;
      const entered = alerts.filter(row => {
        const moveKey = `move:${row.id}`;
        if (!row.filter_event_id || row.event_id !== row.filter_event_id) current.add(moveKey);
        if (row.filter_event_id) {
          if (shownDeclines.has(row.filter_event_id)) return false;
          shownDeclines.add(row.filter_event_id);
          sawDecline = true;
          eventIds.push(row.filter_event_id);
          return true;
        }
        if (activeDrops.has(moveKey)) return false;
        if (row.event_id) eventIds.push(row.event_id);
        return true;
      });
      activeDrops = current;
      if (sawDecline) {
        while (shownDeclines.size > 200) shownDeclines.delete(shownDeclines.values().next().value);
        try { preferences.setItem(declinePopupKey, JSON.stringify([...shownDeclines])); } catch {}
      }
      if (entered.length) showDrops(entered, displayedSellId);
      sound.play('drop', eventIds);
      showMatches(filter_activity);
    },
  };
}

export function monitorAlertNotifications(onError) {
  const notifications = createAlertNotifications(onError);
  let pending = false;

  async function check() {
    if (pending || (document.hidden && !notifications.soundEnabled)) return;
    pending = true;
    try {
      await requireActiveSession();
      const response = await authFetch('/api/market/notifications', {signal: AbortSignal.timeout(15000)});
      if (response.ok) notifications.update(await response.json());
    } catch {
      // The next check retries without replaying alerts from the last successful response.
    } finally {
      pending = false;
    }
  }

  requireActiveSession().then(() => {
    document.addEventListener('visibilitychange', check);
    setInterval(check, 5000);
    check();
  }).catch(() => {});
  return notifications;
}
