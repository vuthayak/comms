import { X } from 'lucide';
import { HubRequestError } from '../src/client.ts';
import { button, byId, el, square } from './elements.ts';

interface Submit {
  label: string;
  save: () => Promise<void>;
  destructive?: boolean;
}

type PanelOptions = { submit?: Submit; wide?: boolean; secret?: boolean; subtitle?: string };

export const dialog = byId<HTMLDialogElement>('dialog');

export function errorText(error: unknown): string {
  if (error instanceof HubRequestError && !error.status) return 'Could not reach the hub. Check your connection and try again.';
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
      const fields = form.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input,select,textarea');
      for (const field of fields) field.disabled = true;
      try {
        await submit.save();
      } catch (reason) {
        error.textContent = errorText(reason);
      } finally {
        form.ariaBusy = 'false';
        save.disabled = cancel.disabled = close.disabled = false;
        for (const field of fields) field.disabled = false;
      }
    };
  } else form.onsubmit = event => event.preventDefault();
  dialog.className = wide ? 'wide' : '';
  dialog.replaceChildren(form);
  dialog.oncancel = event => {
    if (secret || form.ariaBusy === 'true') event.preventDefault();
  };
  dialog.onclick = event => {
    if (event.target === dialog && !secret && form.ariaBusy !== 'true') dismiss();
  };
  dialog.onclose = () => { if (!dialog.open) dialog.replaceChildren(); };
  if (!dialog.open) dialog.showModal();
  const focus = form.querySelector<HTMLElement>('input:not([readonly]),textarea,select') ||
    form.querySelector<HTMLElement>('button');
  focus?.focus({ preventScroll: true });
  return form;
}
