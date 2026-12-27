import { Check, CodeXml, Copy, createElement, ChevronDown, Orbit, Sparkles, Terminal, UserRound, type IconNode } from 'lucide';

type Child = string | Node | null | false | undefined;
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', ...children: Child[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  for (const child of children) if (child) node.append(child);
  return node;
}

export const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export function icon(glyph: IconNode, size = 17) {
  return createElement(glyph, { width: size, height: size, 'aria-hidden': 'true', 'stroke-width': 1.8 });
}

export function button(name: string, action: () => void, cls = '', glyph?: IconNode) {
  const btn = el('button', cls, glyph && icon(glyph), name);
  btn.type = 'button';
  btn.onclick = action;
  return btn;
}

export function square(label: string, glyph: IconNode, action: () => void) {
  const btn = button('', action, 'square', glyph);
  btn.setAttribute('aria-label', label);
  btn.title = label;
  return btn;
}

export function input(placeholder = '', value = '', max = 200) {
  const field = el('input');
  field.value = value;
  field.placeholder = placeholder;
  field.maxLength = max;
  field.autocomplete = 'off';
  return field;
}

export function field(name: string, control: HTMLElement, hint?: string) {
  return el('label', 'field', el('span', '', name), control, hint && el('small', '', hint));
}

export function select(name: string, values: [string, string][], value = '') {
  const control = el('select');
  control.setAttribute('aria-label', name);
  for (const [key, title] of values) control.add(new Option(title, key, false, key === value));
  return control;
}

export function dropdown(control: HTMLSelectElement, glyph?: IconNode) {
  return el('div', 'dropdown', glyph && icon(glyph), control, icon(ChevronDown, 15));
}

export function stamp(iso: string) {
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function relative(iso: string) {
  const seconds = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  const when = seconds < 60 ? 'Just now' : seconds < 3600 ? Math.floor(seconds / 60) + 'm ago'
    : seconds < 86400 ? Math.floor(seconds / 3600) + 'h ago'
      : seconds < 604800 ? Math.floor(seconds / 86400) + 'd ago'
        : new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  const node = el('time', '', when);
  node.dateTime = iso;
  node.title = stamp(iso);
  return node;
}

const names: Record<string, string> = {
  codex: 'Codex', 'claude-code': 'Claude Code', 'claude-desktop': 'Claude Chat', claude: 'Claude',
  antigravity: 'Antigravity', cursor: 'Cursor', human: 'Human', gemini: 'Gemini',
};
export const agentName = (agent: string) => Object.hasOwn(names, agent) ? names[agent]! : agent;

const circle = Array.from({ length: 12 }, (_, i): IconNode[number] => [
  'path', { d: 'M12 8V2', transform: 'rotate(' + i * 30 + ' 12 12)', 'stroke-width': 2.5 },
]);
const cube: IconNode = [['path', { d: 'M12 2 21 7v10l-9 5-9-5V7zM3 7l9 5 9-5m-9 5v10M3 7l9 15 9-15' }]];

// Distinct silhouettes let readers match map nodes to rows, even without color.
export function agentIcon(agent: string) {
  const known = Object.hasOwn(names, agent);
  const glyph = agent === 'claude-code' || agent === 'claude-desktop' || agent === 'claude' ? circle : agent === 'codex' ? Terminal :
    agent === 'antigravity' ? Orbit : agent === 'cursor' ? cube : agent === 'human' ? UserRound : agent === 'gemini' ? Sparkles : CodeXml;
  return el('span', 'agent-icon ' + (known ? agent : 'other'), icon(glyph, 21));
}

export function avatar(handle: string, name: string | null = null) {
  const initials = (name || handle).split(/\s+/).filter(Boolean).slice(0, 2).map((s) => s.slice(0, 1)).join('');
  const color = Array.from(handle).reduce((sum, c) => sum + c.charCodeAt(0), 0) % 5;
  return el('span', 'avatar shade-' + color, initials.toUpperCase());
}

export const presence = (status: string) => el('span', 'status ' + status, el('i', 'dot'), status === 'online' ? 'Online' : 'Offline');

let timeout: number;
export function toast(message: string) {
  const box = byId('toast');
  window.clearTimeout(timeout);
  box.textContent = message;
  box.hidden = !message;
  timeout = window.setTimeout(() => { box.hidden = true; }, 3500);
}

/** LAN hubs on plain HTTP may lack navigator.clipboard. Keep text selectable. */
export function copyButton(text: string, label = 'Copy') {
  const control = square(label, Copy, async () => {
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
      else {
        const tmp = el('textarea', 'clipboard');
        tmp.value = text;
        (document.querySelector('dialog[open]') || document.body).append(tmp);
        try {
          tmp.select();
          if (!document.execCommand('copy')) throw new Error();
        } finally {
          tmp.remove();
          control.focus();
        }
      }
      control.replaceChildren(icon(Check));
      control.title = 'Copied';
      window.setTimeout(() => { control.replaceChildren(icon(Copy)); control.title = label; }, 2000);
    } catch {
      control.title = 'Copy unavailable. Select the text to copy it.';
      if (!control.nextElementSibling?.classList.contains('copy-error')) {
        control.insertAdjacentElement('afterend', el('small', 'copy-error', 'Select the text to copy it.'));
      }
    }
  });
  return control;
}
