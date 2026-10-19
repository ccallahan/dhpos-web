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

  const printerStatus = document.getElementById('printer-status');
  const printerButton = document.getElementById('printer-button');
  printerButton.addEventListener('click', () => location.assign('/printer/connect'));
  const outcome = {
    connected: ['Printer connected.', true],
    declined: ['Printer connection was cancelled at Epson.'],
    failed: ['Epson did not accept the connection. Check the gateway log.'],
  }[new URLSearchParams(location.search).get('printer')];
  if (outcome) {
    showMessage(...outcome);
    history.replaceState(null, '', '/account');
  }
  try {
    const printer = await api('/printer/status');
    const queued = printer.queued ? ` ${printer.queued} job(s) waiting to print.` : '';
    if (!printer.configured) {
      printerStatus.textContent =
        'Printing is off. Set EPSON_CLIENT_ID, EPSON_CLIENT_SECRET and EPSON_API_KEY to send DHPOS printouts to an Epson Connect printer.';
    } else if (printer.connected) {
      printerStatus.textContent = `Connected to Epson Connect since ${new Date(printer.connectedAt).toLocaleDateString()}.${queued}`;
      printerButton.textContent = 'Connect a different printer';
      printerButton.hidden = false;
    } else {
      printerStatus.textContent =
        (printer.expiredAt ? 'The Epson Connect connection expired. Connect again to resume printing.' : 'No printer connected yet.') +
        queued;
      printerButton.hidden = false;
    }
  } catch (err) {
    printerStatus.textContent = describeError(err);
  }

  document.getElementById('desktop-button').addEventListener('click', () => location.assign('/'));
  document.getElementById('logout-button').addEventListener('click', async () => {
    await api('/auth/logout', {}).catch(() => {});
    location.assign('/login');
  });
})();
