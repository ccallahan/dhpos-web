'use strict';

(async () => {
  const title = document.getElementById('title');
  const intro = document.getElementById('intro');
  const form = document.getElementById('invite-form');
  const createButton = document.getElementById('create-button');
  const nameInput = document.getElementById('name');

  // The token is in the fragment so it never reaches the server's logs.
  const token = new URLSearchParams(location.hash.slice(1)).get('t') || '';

  let invite;
  try {
    invite = await api('/auth/invite/check', { token });
  } catch (err) {
    title.textContent = 'Invite link';
    intro.textContent = '';
    showMessage(describeError(err));
    return;
  }

  title.textContent = `Welcome, ${invite.name}`;
  intro.textContent = invite.passkeys
    ? 'Create a new passkey on this device to sign in. Your existing passkeys keep working.'
    : 'Create a passkey on this device. You will use it to sign in from now on; there is no password.';
  if (!SimpleWebAuthnBrowser.browserSupportsWebAuthn()) {
    showMessage('This browser does not support passkeys. Open the link in a different browser.');
    return;
  }
  form.hidden = false;
  nameInput.focus();

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    showMessage('');
    createButton.disabled = true;
    try {
      const { id, options } = await api('/auth/invite/options', { token });
      const response = await SimpleWebAuthnBrowser.startRegistration({ optionsJSON: options });
      const { next } = await api('/auth/invite/verify', { token, id, response, name: nameInput.value });
      history.replaceState(null, '', '/invite');
      location.assign(next);
    } catch (err) {
      showMessage(describeError(err));
      createButton.disabled = false;
    }
  });
})();
