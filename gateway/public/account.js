'use strict';

(async () => {
  const list = document.getElementById('passkeys');
  const summary = document.getElementById('summary');
  const addForm = document.getElementById('add-form');
  const addButton = document.getElementById('add-button');
  const nameInput = document.getElementById('name');

  function render({ passkeys, password }) {
    if (password !== undefined) {
      summary.textContent = password
        ? passkeys.length
          ? 'Password sign-in is still enabled. Remove the AUTH_PASSWORD variable to make this passkey-only.'
          : 'Add a passkey, then remove the AUTH_PASSWORD variable to make this passkey-only.'
        : 'Passkey-only: password sign-in is disabled.';
    }
    list.replaceChildren(
      ...passkeys.map((passkey) => {
        const item = document.createElement('li');
        const label = document.createElement('span');
        const detail = document.createElement('small');
        label.textContent = passkey.name;
        detail.textContent =
          `Added ${new Date(passkey.createdAt).toLocaleDateString()}` +
          (passkey.lastUsedAt ? `, last used ${new Date(passkey.lastUsedAt).toLocaleDateString()}` : '');
        label.append(detail);
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'secondary small';
        remove.textContent = 'Remove';
        remove.addEventListener('click', async () => {
          showMessage('');
          try {
            render(await api('/auth/passkey/delete', { id: passkey.id }));
          } catch (err) {
            showMessage(describeError(err));
          }
        });
        item.append(label, remove);
        return item;
      }),
    );
    if (!passkeys.length) {
      const empty = document.createElement('li');
      empty.textContent = 'No passkeys yet.';
      list.append(empty);
    }
  }

  try {
    render(await api('/auth/passkeys'));
  } catch (err) {
    showMessage(describeError(err));
  }

  if (!SimpleWebAuthnBrowser.browserSupportsWebAuthn()) {
    addButton.disabled = true;
    showMessage('This browser does not support passkeys.');
  }

  addForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    showMessage('');
    addButton.disabled = true;
    try {
      const { id, options } = await api('/auth/passkey/register/options', {});
      const response = await SimpleWebAuthnBrowser.startRegistration({ optionsJSON: options });
      render(await api('/auth/passkey/register/verify', { id, response, name: nameInput.value }));
      nameInput.value = '';
      showMessage('Passkey added.', true);
    } catch (err) {
      showMessage(describeError(err));
    }
    addButton.disabled = false;
  });

  document.getElementById('desktop-button').addEventListener('click', () => location.assign('/'));
  document.getElementById('logout-button').addEventListener('click', async () => {
    await api('/auth/logout', {}).catch(() => {});
    location.assign('/login');
  });
})();
