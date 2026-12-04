import type { Speaker } from '@cue/shared';

/** The fields of a keyboard event that decide a hotkey (so it can be tested without a DOM). */
export interface KeyLike {
  key: string;
  repeat: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  /** The focused element's tag (INPUT, TEXTAREA, SELECT, …) and whether it is editable. */
  targetTag: string | null;
  targetEditable: boolean;
}

/**
 * Live mode hotkeys: R = speaking as the rep, P = speaking as the prospect.
 * Ignored while typing in a field, when held down (repeat) and with modifiers
 * (so Ctrl+R still reloads and Ctrl+P still prints).
 */
export function speakerForKey(e: KeyLike): Speaker | null {
  if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return null;
  if (e.targetEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.targetTag ?? '')) return null;
  const k = e.key.toLowerCase();
  if (k === 'r') return 'rep';
  if (k === 'p') return 'prospect';
  return null;
}
