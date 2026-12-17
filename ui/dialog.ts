import { X } from 'lucide';
import { HubRequestError } from '../src/client.ts';
import { button, byId, el, square } from './elements.ts';
import { enter } from './motion.ts';

interface Submit {
  label: string;
  save: () => Promise<void>;
  destructive?: boolean;
}

type PanelOptions = { submit?: Submit; wide?: boolean; secret?: boolean; subtitle?: string; session?: string };

export const dialog = byId<HTMLDialogElement>('dialog');

export function errorText(error: unknown): string {
  if (error instanceof HubRequestError && error.code === 'unreachable') return 'Could not reach the hub. Check your connection and try again.';
  return error instanceof Error ? error.message : 'Something went wrong. Please try again.';
}

export function dismiss() {
  dialog.close();
  dialog.replaceChildren();
}

export function panel(title: string, content: HTMLElement[], options: PanelOptions = {}) {
  const { submit, wide, secret, subtitle } = options;
  const heading = el('h2', '', title);
  heading.id = 'dialog-title';
  const form = el('form');
  const error = el('p', 'error');
  error.setAttribute('role', 'alert');
  const close = square('Close', X, dismiss);
  const header = el('div', 'dialog-head', heading, !secret && close);
  form.append(header, el('div', 'dialog-body', subtitle && el('p', 'description', subtitle), ...content, error));
  if (secret) form.append(el('div', 'dialog-foot', button('Done', dismiss, 'primary')));
  if (submit) {
    const cancel = button('Cancel', dismiss, 'secondary');
    const save = el('button', submit.destructive ? 'danger' : 'primary', submit.label);
    save.type = 'submit';
    form.append(el('div', 'dialog-foot', cancel, save));
    form.onsubmit = async event => {
      event.preventDefault();
      if (save.disabled) return;
      error.textContent = '';
      form.ariaBusy = 'true';
      save.disabled = cancel.disabled = close.disabled = true;
      const fields = form.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | HTMLButtonElement>(
        'input:enabled,select:enabled,textarea:enabled,button:enabled');
      for (const field of fields) field.disabled = true;
      try {
        await submit.save();
      } catch (reason) {
        error.textContent = errorText(reason);
        if (error.isConnected) error.scrollIntoView({ block: 'nearest' });
      } finally {
        form.ariaBusy = 'false';
        save.disabled = cancel.disabled = close.disabled = false;
        for (const field of fields) field.disabled = false;
      }
    };
  } else form.onsubmit = event => event.preventDefault();
  const openingSession = options.session && (!dialog.open || dialog.dataset.session !== options.session);
  dialog.className = options.session ? 'inspector' : wide ? 'wide' : '';
  if (options.session) dialog.dataset.session = options.session;
  else delete dialog.dataset.session;
  for (const row of document.querySelectorAll<HTMLElement | SVGElement>('.network [data-session]')) {
    row.classList.toggle('selected', row.dataset.session === options.session);
  }
  dialog.replaceChildren(form);
  dialog.oncancel = event => {
    if (secret || form.ariaBusy === 'true') event.preventDefault();
  };
  dialog.onclick = event => {
    if (event.target === dialog && !secret && form.ariaBusy !== 'true') dismiss();
  };
  dialog.onclose = () => {
    if (dialog.open) return;
    delete dialog.dataset.session;
    dialog.replaceChildren();
    for (const node of document.querySelectorAll('.network .selected')) node.classList.remove('selected');
  };
  if (!dialog.open) dialog.showModal();
  if (openingSession) enter(dialog, true);
  const focus = form.querySelector<HTMLElement>('input:not([readonly]),textarea,select') ||
    form.querySelector<HTMLElement>('button');
  focus?.focus({ preventScroll: true });
  return form;
}
