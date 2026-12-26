import { h, icon, type IconName } from '../dom';
import type { Store } from '../app';
import type { PreviewState } from '../../protocol';
import { copy } from './copy';
export const button = (text: string, run: () => void, cls = ''): HTMLButtonElement => h('button', { class: 'studio-btn ' + cls, text, attrs: { type: 'button' }, on: { click: run } });
export const iconButton = (label: string, image: IconName, run: () => void): HTMLButtonElement => h('button', { class: 'studio-btn studio-icon-btn', attrs: { type: 'button', title: label, 'aria-label': label }, on: { click: run } }, [icon(image)]);
export const title = (text: string, sub?: string): HTMLElement => h('div', { class: 'studio-heading' }, [h('h2', { text }), ...(sub ? [h('small', { text: sub })] : [])]);
export const note = (text: string, cls = ''): HTMLElement => h('p', { class: 'studio-note ' + cls, text });
export const fileUrl = (file: string): string => '/project/' + file.replace(/^\.\//, '').split('/').map(encodeURIComponent).join('/');
export const download = (text: string, name: string): void => { const url = URL.createObjectURL(new Blob([text], { type: 'application/json' })); const a = h('a', { attrs: { href: url, download: name } }); a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); };
let notifyTimer: ReturnType<typeof setTimeout> | undefined;
export const notify = (store: Store, message: string): void => { const root = document.getElementById('studio-message'); if (root) { root.textContent = message; root.classList.add('visible'); if (notifyTimer) clearTimeout(notifyTimer); notifyTimer = setTimeout(() => { root.classList.remove('visible'); notifyTimer = undefined; }, 6000); } else store.set({ pageError: message }); };
const LAYOUT_VARS = ['--left-width', '--right-width', '--timeline-height'] as const;

export const readStorage = (key: string): string | null => {
 try { return window.localStorage.getItem(key); } catch { return null; }
};
export const writeStorage = (key: string, value: string): void => {
 try { window.localStorage.setItem(key, value); } catch { /* sandboxed iframe or disabled storage */ }
};
const parseSavedLayout = (raw: string | null): Map<string, string> => {
 const map = new Map<string, string>();
 if (!raw) return map;
 for (const part of raw.split(';')) {
  const idx = part.indexOf(':');
  if (idx < 0) continue;
  const name = part.slice(0, idx).trim();
  const val = part.slice(idx + 1).trim();
  if ((LAYOUT_VARS as readonly string[]).includes(name) && /^\d+(?:\.\d+)?px$/.test(val)) {
   map.set(name, val);
  }
 }
 return map;
};
export const persistLayout = (): void => {
 const style = document.documentElement.style;
 const merged = parseSavedLayout(readStorage('popost-studio-layout'));
 for (const name of LAYOUT_VARS) {
  const val = style.getPropertyValue(name).trim();
  if (/^\d+(?:\.\d+)?px$/.test(val)) merged.set(name, val);
 }
 writeStorage('popost-studio-layout', [...merged.entries()].map(([k, v]) => `${k}: ${v}`).join('; '));
};
export const applySavedLayout = (narrow: boolean): void => {
 const style = document.documentElement.style;
 const saved = parseSavedLayout(readStorage('popost-studio-layout'));
 const timelineHeight = saved.get('--timeline-height');
 if (timelineHeight) style.setProperty('--timeline-height', timelineHeight);
 if (narrow) {
  style.removeProperty('--left-width');
  style.removeProperty('--right-width');
  return;
 }
 for (const name of ['--left-width', '--right-width'] as const) {
  const val = saved.get(name);
  if (val) style.setProperty(name, val);
 }
};

export const request = async <T>(url: string, body?: unknown): Promise<T> => {
 const r = await fetch(url, { ...(body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), cache: 'no-store' });
 const raw = await r.text();
 let result: (T & { ok?: boolean; code?: string; error?: string | { code?: string; message?: string }; problems?: { message: string }[] }) | undefined;
 if (raw.trim()) {
  try {
   result = JSON.parse(raw) as T & { ok?: boolean; code?: string; error?: string | { code?: string; message?: string }; problems?: { message: string }[] };
  } catch {
   if (!r.ok) throw new Error('Request failed: ' + r.status);
   throw new Error('Invalid JSON response (' + r.status + ')');
  }
 }
 if (!r.ok || !result || result.ok === false) {
  const code = typeof result?.code === 'string' && result.code ? result.code : typeof result?.error === 'object' && typeof result.error?.code === 'string' && result.error.code ? result.error.code : undefined;
  const errMsg = typeof result?.error === 'string' ? result.error : typeof result?.error === 'object' && typeof result.error?.message === 'string' ? result.error.message : undefined;
  const err = new Error(result?.problems?.[0]?.message ?? errMsg ?? 'Request failed: ' + r.status);
  throw code ? Object.assign(err, { code }) : err;
 }
 return result;
};
export const mutate = async (store: Store, path: string, body: unknown): Promise<void> => {
 try { const r = await request<{ state?: PreviewState }>(path, body); if (r.state) store.set({ state: r.state }); }
 catch (e) { notify(store, e instanceof Error ? e.message : copy(store, 'error')); }
};
export const object = (v: unknown): Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
export const rows = (v: unknown): Record<string, unknown>[] => Array.isArray(v) ? v.map(object) : [];
export const input = (value: string, label: string, change?: (value: string) => void): HTMLInputElement => {
 const el = h('input', { attrs: { type: 'text', 'aria-label': label }, class: 'studio-input' }); el.value = value;
 if (change) el.addEventListener('change', () => change(el.value)); return el;
};
export const select = (values: readonly [string, string][], value: string, label: string, change: (v: string) => void): HTMLSelectElement => {
 const el = h('select', { class: 'studio-input', attrs: { 'aria-label': label } }, values.map(([v, text]) => h('option', { text, attrs: { value: v } }))); el.value = value;
 el.addEventListener('change', () => change(el.value)); return el;
};
export const field = (label: string, element: HTMLElement): HTMLElement => h('label', { class: 'studio-field' }, [h('span', { text: label }), element]);
export const thumbnail = (frame: number, generation: number): HTMLImageElement => h('img', { class: 'studio-thumb', attrs: { src: '/api/thumbnail?frame=' + Math.floor(frame) + '&g=' + generation, loading: 'lazy', alt: '' } });
export const timecode = (frame: number, fps: number): string => { const seconds = Math.floor(frame / fps); return [Math.floor(seconds / 60), seconds % 60, frame % Math.round(fps)].map(x => Math.floor(x).toString().padStart(2, '0')).join(':'); };
