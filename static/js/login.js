import {
  getUserAccount,
  initFirebase,
  registerUserAccount,
  signInWithGooglePopup,
  signOutUser,
  waitForSignedInUser,
} from './firebase-client.js';

(() => {
  'use strict';

  const tabSignin = document.getElementById('tab-signin');
  const tabSignup = document.getElementById('tab-signup');
  const panelSignin = document.getElementById('panel-signin');
  const panelSignup = document.getElementById('panel-signup');
  const panelComplete = document.getElementById('panel-complete-signup');
  const panelDisabled = document.getElementById('panel-disabled');
  const authMessage = document.getElementById('auth-message');

  const btnGoogleSignin = document.getElementById('btn-google-signin');
  const signupForm = document.getElementById('signup-form');
  const signupName = document.getElementById('signup-name');
  const btnGoogleSignup = document.getElementById('btn-google-signup');
  const completeForm = document.getElementById('complete-signup-form');
  const completeName = document.getElementById('complete-name');
  const btnComplete = document.getElementById('btn-complete-signup');
  const btnSwitchAccount = document.getElementById('btn-switch-account');
  const btnDisabledSignout = document.getElementById('btn-disabled-signout');

  let activeMode = 'signin';
  let pendingUser = null;

  function showMessage(text = '', tone = 'error') {
    authMessage.textContent = text;
    authMessage.dataset.tone = tone;
    authMessage.hidden = !text;
  }

  function setMode(mode) {
    activeMode = mode;
    showMessage('');
    tabSignin.setAttribute('aria-selected', String(mode === 'signin'));
    tabSignup.setAttribute('aria-selected', String(mode === 'signup'));
    panelSignin.hidden = mode !== 'signin';
    panelSignup.hidden = mode !== 'signup';
    panelComplete.hidden = mode !== 'complete';
    panelDisabled.hidden = mode !== 'disabled';
  }

  function setBusy(busy) {
    btnGoogleSignin.disabled = busy;
    btnGoogleSignup.disabled = busy;
    btnComplete.disabled = busy;
    btnSwitchAccount.disabled = busy;
    btnDisabledSignout.disabled = busy;
  }

  async function handlePostAuth(user, isSignupAction, customName = '') {
    pendingUser = user;
    if (isSignupAction) {
      const { account } = await registerUserAccount(user, customName);
      if (!account) {
        showMessage('ساخت حساب کاربری انجام نشد. دوباره تلاش کنید.');
        return;
      }
      if (account.status !== 'active') {
        setMode('disabled');
        return;
      }
      window.location.replace('/');
      return;
    }

    const account = await getUserAccount(user.uid);
    if (!account) {
      completeName.value = user.displayName || user.email?.split('@')[0] || '';
      setMode('complete');
      return;
    }
    if (account.status !== 'active') {
      setMode('disabled');
      return;
    }
    window.location.replace('/');
  }

  tabSignin.addEventListener('click', () => setMode('signin'));
  tabSignup.addEventListener('click', () => setMode('signup'));

  btnGoogleSignin.addEventListener('click', async () => {
    setBusy(true);
    showMessage('');
    try {
      const user = await signInWithGooglePopup();
      await handlePostAuth(user, false);
    } catch (error) {
      if (error?.code !== 'auth/popup-closed-by-user') {
        showMessage('ورود با گوگل انجام نشد. دسترسی پاپ‌آپ را بررسی کنید و دوباره تلاش کنید.');
      }
    } finally {
      setBusy(false);
    }
  });

  signupForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    setBusy(true);
    showMessage('');
    try {
      const user = await signInWithGooglePopup();
      await handlePostAuth(user, true, signupName.value);
    } catch (error) {
      if (error?.code !== 'auth/popup-closed-by-user') {
        showMessage('ثبت‌نام با گوگل انجام نشد. دوباره تلاش کنید.');
      }
    } finally {
      setBusy(false);
    }
  });

  completeForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!pendingUser) return;
    const name = completeName.value.trim();
    if (!name) {
      showMessage('نام نمایشی را وارد کنید.');
      return;
    }
    setBusy(true);
    showMessage('');
    try {
      await handlePostAuth(pendingUser, true, name);
    } catch {
      showMessage('ثبت نهایی حساب کاربری ممکن نشد.');
    } finally {
      setBusy(false);
    }
  });

  async function resetToLogin() {
    setBusy(true);
    try {
      await signOutUser();
      pendingUser = null;
      setMode('signin');
    } finally {
      setBusy(false);
    }
  }

  btnSwitchAccount.addEventListener('click', resetToLogin);
  btnDisabledSignout.addEventListener('click', resetToLogin);

  (async () => {
    const reason = new URLSearchParams(window.location.search).get('reason');
    if (reason === 'deleted') {
      showMessage('حساب کاربری شما حذف شده است. می‌توانید اکانت جدید بسازید.');
    } else if (reason === 'signup') {
      setMode('signup');
      showMessage('برای استفاده از بورس‌یار ابتدا ثبت‌نام کنید.', 'info');
    }

    await initFirebase();
    const existingUser = await waitForSignedInUser();
    if (existingUser) {
      setBusy(true);
      try {
        await handlePostAuth(existingUser, activeMode === 'signup');
      } catch {
        // Stay on login page so user can retry or switch account
      } finally {
        setBusy(false);
      }
    }
  })();
})();
