import { authFetch } from './session.js';
const { owner, values } = document.getElementById('preferences').dataset;
const state = JSON.parse(values);
const channel =
  typeof BroadcastChannel === 'function'
    ? new BroadcastChannel('alerts-' + owner)
    : null;
if (channel)
  channel.onmessage = ({ data }) => {
    state[data.name] = data.value;
  };
let writing = Promise.resolve();
export const preferences = {
  getItem(name) {
    return state[name] ?? null;
  },
  setItem(name, value) {
    if (state[name] === value) return;
    state[name] = value;
    channel?.postMessage({ name, value });
    writing = writing
      .then(async () => {
        const response = await authFetch('/api/auth/preferences', {
          method: 'PUT',
          keepalive: true,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, value, owner }),
        });
        if (!response.ok) throw Error('Preference update failed');
      })
      .catch(console.error);
  },
};
