import { describe, expect, it } from 'vitest';
import { type KeyLike, speakerForKey } from './live-keys';

const key = (k: string, extra: Partial<KeyLike> = {}): KeyLike => ({
  key: k,
  repeat: false,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  targetTag: 'BODY',
  targetEditable: false,
  ...extra,
});

describe('speakerForKey', () => {
  it('maps R to the rep and P to the prospect, either case', () => {
    expect(speakerForKey(key('r'))).toBe('rep');
    expect(speakerForKey(key('R'))).toBe('rep');
    expect(speakerForKey(key('p'))).toBe('prospect');
    expect(speakerForKey(key('P'))).toBe('prospect');
    expect(speakerForKey(key('x'))).toBeNull();
  });

  it('ignores typing in a field', () => {
    for (const targetTag of ['INPUT', 'TEXTAREA', 'SELECT']) {
      expect(speakerForKey(key('p', { targetTag }))).toBeNull();
    }
    expect(speakerForKey(key('p', { targetTag: 'DIV', targetEditable: true }))).toBeNull();
  });

  it('ignores browser shortcuts and held keys', () => {
    expect(speakerForKey(key('r', { ctrlKey: true }))).toBeNull(); // reload
    expect(speakerForKey(key('p', { metaKey: true }))).toBeNull(); // print
    expect(speakerForKey(key('p', { altKey: true }))).toBeNull();
    expect(speakerForKey(key('p', { repeat: true }))).toBeNull();
  });
});
