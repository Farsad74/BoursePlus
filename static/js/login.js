const el = (id) => document.getElementById(id);
const labels = {
  login: 'ورود',
  register: 'ارسال کد تأیید',
  verify: 'تأیید و ساخت حساب',
  forgot: 'ارسال لینک تغییر رمز',
  reset: 'ذخیرهٔ رمز جدید',
};
let token = new URLSearchParams(location.hash.slice(1)).get('reset');
if (token) history.replaceState(null, '', '/login');
let mode;
function message(text) {
  el('auth-message').textContent = text;
  el('auth-message').hidden = !text;
}
function show(next, text = '') {
  mode = next;
  message(text);
  const signup = ['register', 'verify'].includes(mode);
  el('tab-signin').setAttribute('aria-selected', String(!signup));
  el('tab-signup').setAttribute('aria-selected', String(signup));
  el('submit').textContent = labels[mode];
  el('forgot').hidden = mode !== 'login';
  el('email-label').hidden = el('email').disabled = mode === 'reset';
  el('email').readOnly = mode === 'verify';
  el('code-label').hidden = el('code').disabled = mode !== 'verify';
  el('pass-label').hidden = el('password').disabled = [
    'register',
    'forgot',
  ].includes(mode);
  el('password').autocomplete =
    mode === 'login' ? 'current-password' : 'new-password';
  el('pass-title').textContent =
    mode === 'login' ? 'رمز عبور' : 'رمز جدید (حداقل ۱۰ نویسه)';
  el('password').value = el('code').value = '';
  if (mode === 'verify') el('code').focus();
}
el('tab-signin').onclick = () => show('login');
el('tab-signup').onclick = () => show('register');
el('forgot').onclick = () => show('forgot');
show(token ? 'reset' : 'login');
el('auth').onsubmit = async (event) => {
  event.preventDefault();
  const action = mode;
  const body = {
    email: el('email').value,
    password: el('password').value,
    code: el('code').value.replace(/[۰-۹٠-٩]/g, (d) =>
      String('۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩'.indexOf(d) % 10),
    ),
  };
  if (action === 'reset') body.token = token;
  el('submit').disabled = true;
  try {
    const response = await fetch('/api/auth/' + action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Market': '1' },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    const ref = data.ref ? ' شناسه پیگیری ' + data.ref : '';
    if (mode !== action) return;
    if (!response.ok) return message(data.detail);
    if (action === 'login') location.replace('/');
    else if (action === 'register')
      show(
        'verify',
        'اگر این ایمیل آزاد باشد، کد تأیید برای آن ارسال می‌شود. اعتبار کد ۱۰ دقیقه است.' + ref,
      );
    else if (action === 'forgot')
      show(
        'login',
        'اگر حساب فعال باشد، لینک تغییر رمز برای شما ارسال می‌شود. اعتبار لینک ۳۰ دقیقه است.' + ref,
      );
    else
      show(
        'login',
        action === 'verify'
          ? 'حساب ایجاد شد. وارد شوید.'
          : 'رمز تغییر کرد. با رمز جدید وارد شوید.',
      );
  } catch {
    message('ارتباط با سرور برقرار نشد.');
  } finally {
    el('submit').disabled = false;
  }
};
window.addEventListener('hashchange', () => {
  const next = new URLSearchParams(location.hash.slice(1)).get('reset');
  if (next) {
    token = next;
    history.replaceState(null, '', '/login');
    show('reset');
  }
});
