'use strict';

(async () => {
  const passkeyButton = document.getElementById('passkey-button');
  const passwordForm = document.getElementById('password-form');
  const passwordInput = document.getElementById('password');
  const passwordButton = document.getElementById('password-button');

  let config;
  try {
    config = await api('/auth/config');
  } catch (err) {
    showMessage(describeError(err));
    return;
  }

  const canUsePasskey = config.passkeys && SimpleWebAuthnBrowser.browserSupportsWebAuthn();
  passkeyButton.hidden = !canUsePasskey;
  passwordForm.hidden = !config.password;
  document.getElementById('divider').hidden = !(canUsePasskey && config.password);
  if (!canUsePasskey && !config.password) {
    showMessage('This browser does not support passkeys, and password sign-in is disabled.');
  }
  if (config.password && !canUsePasskey) passwordInput.focus();

  passkeyButton.addEventListener('click', async () => {
    showMessage('');
    passkeyButton.disabled = true;
    try {
      const { id, options } = await api('/auth/passkey/login/options', {});
      const response = await SimpleWebAuthnBrowser.startAuthentication({ optionsJSON: options });
      const { next } = await api('/auth/passkey/login/verify', { id, response });
      location.assign(next);
    } catch (err) {
      showMessage(describeError(err));
      passkeyButton.disabled = false;
    }
  });

  passwordForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    showMessage('');
    passwordButton.disabled = true;
    try {
      const { next } = await api('/auth/password', { password: passwordInput.value });
      location.assign(next);
    } catch (err) {
      showMessage(describeError(err));
      passwordButton.disabled = false;
      passwordInput.select();
    }
  });
})();
