const accountScope = document.documentElement.dataset.owner + ':';
const legacyDropKey = accountScope + 'bourseyar-alert-sound';
const playedAlertsKey = accountScope + 'bourseyar-played-alerts';
const pendingAlertsKey = accountScope + 'bourseyar-pending-alert-sounds';
const soundLifetime = 60_000;

export function createAlertSound(onError) {
  const buttons = [...document.querySelectorAll('[data-alert-sound]')];
  const enabled = {match: false, drop: false};
  const pending = {match: new Map(), drop: new Map()};
  let audio;
  let playedHere = [];
  let nextToneAt = 0;
  let flushing = false;

  function showSoundState() {
    for (const button of buttons) {
      const kind = button.dataset.alertSound;
      const label = button.getAttribute('aria-label');
      button.title = enabled[kind] && audio?.state !== 'running'
        ? `${label} · برای آماده شدن صدا یک بار داخل صفحه کلیک کنید.` : label;
    }
  }

  function setEnabled(button, value) {
    enabled[button.dataset.alertSound] = value;
    button.setAttribute('aria-pressed', String(value));
    showSoundState();
  }

  function audioError(error) {
    if (error.name === 'NotAllowedError') return;
    onError('پخش صدای هشدار ممکن نشد. تنظیمات صدای مرورگر را بررسی کنید.');
  }

  function resumeAudio() {
    if ((!enabled.match && !enabled.drop) || audio?.state === 'running') return;
    try {
      const Audio = window.AudioContext || window.webkitAudioContext;
      if (!Audio) throw new Error('AudioContext unavailable');
      if (!audio) {
        audio = new Audio();
        audio.addEventListener('statechange', audioStateChanged);
      }
      audioStateChanged();
      if (audio.state !== 'running' && navigator.userActivation?.hasBeenActive !== false) {
        audio.resume().then(audioStateChanged, audioError);
      }
    } catch (error) {
      audioError(error);
    }
  }

  function audioStateChanged() {
    showSoundState();
    flush();
  }

  function key(button) {
    return accountScope + `bourseyar-alert-sound-${button.dataset.alertSound}`;
  }

  function restorePreference() {
    try {
      for (const button of buttons) {
        const saved = document.documentElement.dataset.sounds;
        const preference = saved === undefined ? sessionStorage.getItem(key(button)) :
          String(saved.split(' ').includes(button.dataset.alertSound));
        setEnabled(button, (preference ?? (
          button.dataset.alertSound === 'drop' ? sessionStorage.getItem(legacyDropKey) : null
        )) === 'true');
      }
    } catch {}
  }

  function restorePending() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(pendingAlertsKey) || '{}');
      for (const kind of Object.keys(pending)) {
        if (!enabled[kind] || !Array.isArray(saved[kind])) continue;
        for (const [id, expires] of saved[kind]) if (expires > Date.now()) pending[kind].set(id, expires);
      }
    } catch {}
  }

  function savePending() {
    try {
      sessionStorage.setItem(pendingAlertsKey, JSON.stringify({match: [...pending.match], drop: [...pending.drop]}));
    } catch {}
  }

  for (const button of buttons) {
    button.addEventListener('click', () => {
      const value = !enabled[button.dataset.alertSound];
      setEnabled(button, value);
      try { sessionStorage.setItem(key(button), String(value)); } catch {}
      fetch('/api/preferences/sound/'+button.dataset.alertSound+'/'+value,{method:'PUT'})
        .then(r=>{if(!r.ok)throw Error()}).catch(()=>onError('ذخیرهٔ تنظیم صدا انجام نشد.'));
      if (!value) {
        pending[button.dataset.alertSound].clear();
        savePending();
      }
    });
  }
  // Browsers require a user gesture before an AudioContext can play.
  document.addEventListener('click', resumeAudio);
  document.addEventListener('keydown', resumeAudio);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) resumeAudio(); });
  window.addEventListener('pageshow', () => { restorePreference(); restorePending(); resumeAudio(); });
  restorePreference();
  restorePending();
  resumeAudio();

  function playTone(frequency, start, volume, duration, endFrequency) {
    const oscillator = audio.createOscillator();
    const gain = audio.createGain();
    oscillator.frequency.setValueAtTime(frequency, start);
    if (endFrequency) oscillator.frequency.exponentialRampToValueAtTime(endFrequency, start + .22);
    gain.gain.setValueAtTime(.001, start);
    gain.gain.exponentialRampToValueAtTime(volume, start + .02);
    gain.gain.exponentialRampToValueAtTime(.001, start + duration - .01);
    oscillator.connect(gain);
    gain.connect(audio.destination);
    oscillator.start(start);
    oscillator.stop(start + duration);
    oscillator.addEventListener('ended', () => {
      oscillator.disconnect();
      gain.disconnect();
    }, {once: true});
  }

  function flush() {
    if (flushing || audio?.state !== 'running' || !(pending.match.size || pending.drop.size)) return;
    flushing = true;
    const playOnce = () => {
      if (audio?.state !== 'running') return;
      const played = new Set(playedHere);
      try {
        const shared = JSON.parse(localStorage.getItem(playedAlertsKey) || '[]');
        if (Array.isArray(shared)) for (const id of shared) played.add(id);
      } catch {}
      for (const kind of ['drop', 'match']) {
        const queue = pending[kind];
        const fresh = [...queue].filter(([id, expires]) => !played.has(id) && expires > Date.now());
        if (enabled[kind] && fresh.length) {
          try {
            const start = Math.max(audio.currentTime, nextToneAt);
            if (kind === 'match') playTone(480, start, .11, .26, 760);
            else playTone(660, start, .12, .26, 440);
            nextToneAt = start + .34;
            for (const [id] of fresh) played.add(id);
          } catch (error) {
            audioError(error);
          }
        }
        queue.clear();
      }
      playedHere = [...played].slice(-512);
      try { localStorage.setItem(playedAlertsKey, JSON.stringify(playedHere)); } catch {}

      savePending();
    };
    // Two tabs may receive the same event before either has started its audio.
    const playback = navigator.locks?.request ? navigator.locks.request(playedAlertsKey, playOnce)
      : Promise.resolve().then(playOnce);
    playback.then(() => {
      flushing = false;
      flush();
    }, error => {
      flushing = false;
      audioError(error);
    });
  }

  function play(kind, eventIds) {
    if (!enabled[kind] || !eventIds.length) return;
    const now = Date.now();
    for (const [id, expires] of pending[kind]) if (expires <= now) pending[kind].delete(id);
    for (const id of eventIds) if (!pending[kind].has(id)) pending[kind].set(id, now + soundLifetime);
    savePending();
    flush();
  }

  return {
    get enabled() { return enabled.match || enabled.drop; },
    play,
  };
}
