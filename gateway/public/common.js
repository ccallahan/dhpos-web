'use strict';

async function api(path, body) {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function showMessage(text, ok) {
  const el = document.getElementById('message');
  el.textContent = text || '';
  el.classList.toggle('ok', Boolean(ok));
}

// Dismissing the browser's passkey prompt is not worth an error message.
function describeError(err) {
  if (err && (err.name === 'NotAllowedError' || err.name === 'AbortError')) return '';
  return (err && err.message) || 'Something went wrong.';
}
