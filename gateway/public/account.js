'use strict';

(async () => {
  const list = document.getElementById('passkeys');
  const summary = document.getElementById('summary');
  const addForm = document.getElementById('add-form');
  const addButton = document.getElementById('add-button');
  const nameInput = document.getElementById('name');

  function render({ user, passkeys, password, recovery }) {
    if (user) {
      document.getElementById('title').textContent = user.name;
      document.getElementById('admin-button').hidden = user.role !== 'admin';
      const role = user.role === 'admin' ? 'Admin.' : 'User.';
      summary.textContent = !recovery
        ? `${role} You sign in with your passkeys.`
        : password
          ? passkeys.length
            ? `${role} The recovery password also signs in as you. Remove the AUTH_PASSWORD variable to turn it off.`
            : `${role} Add a passkey, then remove the AUTH_PASSWORD variable to turn off the recovery password.`
          : `${role} The recovery password is off.`;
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
  const printerRouting = document.getElementById('printer-routing');
  const printerButton = document.getElementById('printer-button');
  const disconnectButton = document.getElementById('printer-disconnect');
  printerButton.addEventListener('click', () => location.assign('/printer/connect'));
  disconnectButton.addEventListener('click', async () => {
    showMessage('');
    try {
      renderPrinter(await api('/printer/disconnect', {}));
      showMessage('Printer disconnected.', true);
    } catch (err) {
      showMessage(describeError(err));
    }
  });
  const outcome = {
    connected: ['Printer connected.', true],
    declined: ['Printer connection was cancelled at Epson.'],
    failed: ['Epson did not accept the connection. Check the gateway log.'],
  }[new URLSearchParams(location.search).get('printer')];
  if (outcome) {
    showMessage(...outcome);
    history.replaceState(null, '', '/account');
  }
  function renderPrinter(printer) {
    const queued = printer.queued ? ` ${printer.queued} job(s) waiting to print.` : '';
    printerRouting.textContent = '';
    printerButton.hidden = !printer.configured;
    printerButton.textContent = printer.connected ? 'Connect a different printer' : 'Connect printer';
    disconnectButton.hidden = !printer.connected;
    if (!printer.configured) {
      printerStatus.textContent =
        'Printing is off. Set EPSON_CLIENT_ID, EPSON_CLIENT_SECRET and EPSON_API_KEY to send DHPOS printouts to an Epson Connect printer.';
      return;
    }
    if (printer.connected) {
      printerStatus.textContent =
        `Connected to Epson Connect since ${new Date(printer.connectedAt).toLocaleDateString()}.` +
        (printer.isDefault ? ' This is the default printer.' : '') +
        queued;
      printerRouting.textContent = 'What DHPOS prints while you were the last to use the desktop goes to this printer.';
      return;
    }
    printerStatus.textContent =
      (printer.expiredAt ? 'Your Epson Connect connection expired. Connect again to resume printing.' : 'No printer connected.') +
      queued;
    const fallback = printer.defaultPrinter;
    printerRouting.textContent =
      fallback && fallback.connected
        ? `Until you connect one, what you print goes to the default printer (${fallback.name}'s).`
        : 'There is no working default printer either, so what you print waits in the queue.';
  }

  try {
    renderPrinter(await api('/printer/status'));
  } catch (err) {
    printerStatus.textContent = describeError(err);
  }

  try {
    renderEvents(document.getElementById('activity'), (await api('/auth/log')).events.slice(0, 20), false);
  } catch (err) {
    showMessage(describeError(err));
  }

  document.getElementById('admin-button').addEventListener('click', () => location.assign('/admin'));

  document.getElementById('desktop-button').addEventListener('click', () => location.assign('/'));
  document.getElementById('logout-button').addEventListener('click', async () => {
    await api('/auth/logout', {}).catch(() => {});
    location.assign('/login');
  });
})();
