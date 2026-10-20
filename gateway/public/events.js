'use strict';

// Wording for auth-log events, shared by the account and admin pages.
const EVENT_LABELS = {
  'signin.passkey': 'Signed in with a passkey',
  'signin.password': 'Signed in with the recovery password',
  'signin.failed': 'Sign-in failed',
  signout: 'Signed out',
  'passkey.added': 'Passkey added',
  'passkey.removed': 'Passkey removed',
  'invite.created': 'Invite link created',
  'invite.used': 'Invite link used',
  'invite.rejected': 'Invalid invite link used',
  'user.created': 'User created',
  'user.deleted': 'User removed',
  'user.role-changed': 'Role changed',
  'printer.connected': 'Printer connected',
  'printer.disconnected': 'Printer disconnected',
  'printer.expired': 'Printer connection expired',
  'printer.default-changed': 'Default printer changed',
};

// A list item for one event; `withUser` adds who it was about.
function eventItem(event, withUser) {
  const item = document.createElement('li');
  const label = document.createElement('span');
  const detail = document.createElement('small');
  label.textContent = (EVENT_LABELS[event.event] || event.event) + (event.detail ? ` (${event.detail})` : '');
  detail.textContent = [
    new Date(event.at).toLocaleString(),
    withUser ? event.userName || 'unknown user' : null,
    event.ip ? `from ${event.ip}` : null,
  ]
    .filter(Boolean)
    .join(' · ');
  label.append(detail);
  if (event.event === 'signin.failed' || event.event === 'invite.rejected') item.classList.add('warn');
  item.append(label);
  return item;
}

function renderEvents(list, events, withUser) {
  list.replaceChildren(...events.map((event) => eventItem(event, withUser)));
  if (!events.length) {
    const empty = document.createElement('li');
    empty.textContent = 'Nothing yet.';
    list.append(empty);
  }
}
