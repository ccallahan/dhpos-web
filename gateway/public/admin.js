'use strict';

(async () => {
  const usersList = document.getElementById('users');
  const addForm = document.getElementById('add-form');
  const addButton = document.getElementById('add-button');
  const nameInput = document.getElementById('name');
  const roleSelect = document.getElementById('role');
  const inviteBox = document.getElementById('invite');
  const inviteLink = document.getElementById('invite-link');
  const defaultPrinter = document.getElementById('default-printer');
  const logFilter = document.getElementById('log-filter');
  const logList = document.getElementById('log');

  let self = null;

  const date = (value) => new Date(value).toLocaleDateString();

  // Runs an admin action and re-renders from the user list it returns.
  async function act(path, body, okMessage) {
    showMessage('');
    try {
      const result = await api(path, body);
      render(result);
      if (okMessage) showMessage(okMessage, true);
      loadLog();
      return result;
    } catch (err) {
      showMessage(describeError(err));
      // Put back what the refused change altered on the page (e.g. a role select).
      api('/admin/users').then(render, () => {});
      return null;
    }
  }

  function showInvite(invite) {
    if (!invite) return;
    document.getElementById('invite-label').textContent = `Invite link for ${invite.name}`;
    inviteLink.value = invite.link;
    inviteBox.hidden = false;
    inviteLink.select();
  }

  function userItem(user) {
    const item = document.createElement('li');
    const label = document.createElement('span');
    const detail = document.createElement('small');
    label.textContent = user.name + (user.id === self ? ' (you)' : '');
    detail.textContent = [
      `${user.passkeys} passkey(s)`,
      user.lastSignInAt ? `last signed in ${date(user.lastSignInAt)}` : 'never signed in',
      user.printer === 'connected' ? 'printer connected' : user.printer === 'expired' ? 'printer expired' : 'no printer',
      user.inviteExpiresAt ? `invite open until ${new Date(user.inviteExpiresAt).toLocaleString()}` : null,
    ]
      .filter(Boolean)
      .join(' · ');
    label.append(detail);

    const actions = document.createElement('span');
    actions.className = 'actions';

    const role = document.createElement('select');
    role.className = 'small';
    role.setAttribute('aria-label', `Role for ${user.name}`);
    for (const value of ['user', 'admin']) {
      const option = new Option(value === 'admin' ? 'Admin' : 'User', value, false, user.role === value);
      role.append(option);
    }
    role.addEventListener('change', () => act('/admin/users/role', { userId: user.id, role: role.value }));

    const invite = document.createElement('button');
    invite.type = 'button';
    invite.className = 'secondary small';
    invite.textContent = 'New invite link';
    invite.title = 'For a new user who lost their link, or anyone who lost their passkeys';
    invite.addEventListener('click', async () => showInvite((await act('/admin/users/invite', { userId: user.id }))?.invite));

    actions.append(role, invite);

    if (user.id !== self) {
      // Two clicks instead of a confirm() dialog.
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'secondary small';
      remove.textContent = 'Remove';
      remove.addEventListener('click', () => {
        if (remove.dataset.armed) return act('/admin/users/delete', { userId: user.id }, `${user.name} removed.`);
        remove.dataset.armed = '1';
        remove.textContent = 'Click again to remove';
        remove.classList.add('danger');
      });
      actions.append(remove);
    }

    item.append(label, actions);
    return item;
  }

  function render({ users, self: selfId }) {
    if (selfId) self = selfId;
    usersList.replaceChildren(...users.map(userItem));

    defaultPrinter.replaceChildren(new Option('None: jobs wait until their user connects a printer', ''));
    for (const user of users.filter((u) => u.printer)) {
      const label = `${user.name}'s printer` + (user.printer === 'expired' ? ' (expired)' : '');
      defaultPrinter.append(new Option(label, user.id, false, user.defaultPrinter));
    }

    const filtered = logFilter.value;
    logFilter.replaceChildren(new Option('Everyone', ''));
    for (const user of users) logFilter.append(new Option(user.name, user.id, false, user.id === filtered));
  }

  async function loadLog() {
    try {
      const query = logFilter.value ? `?userId=${encodeURIComponent(logFilter.value)}` : '';
      renderEvents(logList, (await api(`/admin/log${query}`)).events, !logFilter.value);
    } catch (err) {
      showMessage(describeError(err));
    }
  }

  try {
    render(await api('/admin/users'));
  } catch (err) {
    showMessage(describeError(err));
    return;
  }
  loadLog();

  addForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    addButton.disabled = true;
    const result = await act('/admin/users/create', { name: nameInput.value, role: roleSelect.value });
    if (result) {
      nameInput.value = '';
      showInvite(result.invite);
    }
    addButton.disabled = false;
  });

  document.getElementById('copy-button').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(inviteLink.value);
      showMessage('Invite link copied.', true);
    } catch {
      inviteLink.select();
      showMessage('Copy the selected link.', true);
    }
  });

  defaultPrinter.addEventListener('change', () =>
    act('/admin/printer/default', { userId: defaultPrinter.value || null }, 'Default printer saved.'),
  );
  logFilter.addEventListener('change', loadLog);
  document.getElementById('account-button').addEventListener('click', () => location.assign('/account'));
  document.getElementById('desktop-button').addEventListener('click', () => location.assign('/'));
})();
