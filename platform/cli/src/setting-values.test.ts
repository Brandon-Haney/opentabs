import { describe, expect, test } from 'vitest';
import { parseBooleanText, parseNumberText, parseUrlText, settingValueFromText } from './setting-values.js';

describe('parseBooleanText', () => {
  test.each(['yes', 'Y', 'true', 'TRUE', '1', ' yes '])('reads %j as true', text => {
    expect(parseBooleanText(text)).toBe(true);
  });

  test.each(['no', 'N', 'false', '0'])('reads %j as false', text => {
    expect(parseBooleanText(text)).toBe(false);
  });

  test.each(['', 'maybe', 'on', '2'])('reads %j as neither', text => {
    expect(parseBooleanText(text)).toBeUndefined();
  });
});

describe('parseNumberText', () => {
  test('reads integers, decimals and negatives', () => {
    expect([parseNumberText('30'), parseNumberText(' 2.5 '), parseNumberText('-4')]).toEqual([30, 2.5, -4]);
  });

  test.each(['', 'ten', 'Infinity', 'NaN'])('refuses %j', text => {
    expect(parseNumberText(text)).toBeUndefined();
  });
});

describe('parseUrlText', () => {
  test('accepts http and https URLs, trimmed', () => {
    expect(parseUrlText(' https://a.example.com/x ')).toBe('https://a.example.com/x');
    expect(parseUrlText('http://localhost:3000')).toBe('http://localhost:3000');
  });

  test.each(['a.example.com', 'ftp://a.example.com', 'javascript:alert(1)', ''])('refuses %j', text => {
    expect(parseUrlText(text)).toBeUndefined();
  });
});

describe('settingValueFromText', () => {
  test('types each kind of setting', () => {
    expect(settingValueFromText('k', { type: 'boolean', label: 'K' }, 'true')).toEqual({ ok: true, value: true });
    expect(settingValueFromText('k', { type: 'number', label: 'K' }, '7')).toEqual({ ok: true, value: 7 });
    expect(settingValueFromText('k', { type: 'select', label: 'K', options: ['a', 'b'] }, 'b')).toEqual({
      ok: true,
      value: 'b',
    });
    expect(settingValueFromText('k', { type: 'url', label: 'K' }, 'https://x.com')).toEqual({
      ok: true,
      value: 'https://x.com',
    });
    expect(settingValueFromText('k', { type: 'string', label: 'K' }, 'true')).toEqual({ ok: true, value: 'true' });
  });

  test('names the setting and what it expects when the text does not fit', () => {
    expect(settingValueFromText('keepAlive', { type: 'boolean', label: 'K' }, 'maybe')).toEqual({
      ok: false,
      error: '"keepAlive" is a yes/no setting: use true or false (also yes/no, 1/0), not "maybe"',
    });
    expect(settingValueFromText('region', { type: 'select', label: 'R', options: ['us', 'eu'] }, 'asia')).toEqual({
      ok: false,
      error: '"region" must be one of: us, eu',
    });
  });
});
