function wireHeader(user, account) {
  const badge = document.getElementById('header-user-badge');
  if (badge) {
    badge.textContent = account.displayName || user.email || '';
    badge.hidden = false;
  }
  const adminLink = document.getElementById('header-admin-link');
  if (adminLink) {
    adminLink.hidden = account.role !== 'admin';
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

export async function authFetch(url, options = {}) {
  const headers = new Headers(options.headers);
  headers.set('X-Market', '1');
  const response = await fetch(url, { ...options, headers });
  if (response.status === 401) location.replace('/login');
  return response;
}
async function request(url, method = 'GET', body) {
  const response = await authFetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw Error(data.detail);
  return data;
}
const signOutUser = () => request('/api/auth/logout', 'POST');
export async function requireActiveSession({ requireAdmin = false } = {}) {
  const account = await request('/api/auth/me');
  if (requireAdmin && account.role !== 'admin') {
    location.replace('/');
    throw Error('Forbidden');
  }
  wireHeader(account, account);
  return { user: account, account };
}
const users = '/api/admin/users';
export const adminListUsers = () => request(users);
export const adminSetUserRole = (uid, role) =>
  request(users + '/' + uid, 'PATCH', { role });
export const adminSetUserStatus = (uid, status) =>
  request(users + '/' + uid, 'PATCH', { status });
export const adminDeleteUser = (uid) => request(users + '/' + uid, 'DELETE');
