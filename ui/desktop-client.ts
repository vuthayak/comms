import { showDesktop } from './desktop.ts';

const storage = 'comms-desktop';
const fragment = new URLSearchParams(location.hash.slice(1));
if (location.hash) history.replaceState(null, '', location.pathname);
let secret = fragment.get('key');
let launch = fragment.get('launch');

function post(path: string, token: string, body?: string) {
  return fetch(path, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    redirect: 'error', credentials: 'omit', cache: 'no-store', body,
  });
}

void showDesktop(async (action, revision) => {
  if (launch) {
    const claim = await post('/claim', launch);
    if (!claim.ok) throw new Error('This launch link expired. Run comms open for a new link.');
    secret = (await claim.json()).key;
    launch = null;
  }
  try {
    if (secret) sessionStorage.setItem(storage, secret);
    else secret = sessionStorage.getItem(storage);
  } catch { /* The launch URL still works with storage disabled. */ }
  if (!secret) throw new Error('Run comms open on this computer to get a private link.');
  const response = await post('/action', secret, JSON.stringify({ action, revision }));
  if (response.status === 403) throw new Error('This link has expired. Run comms open for a new one.');
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Could not complete the action.');
  return data;
}, undefined, fragment.get('page') === 'routing' ? 'routing' : 'overview');
