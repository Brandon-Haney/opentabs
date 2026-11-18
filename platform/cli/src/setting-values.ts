/**
 * Plugin setting values read from text, as the CLI receives them.
 *
 * config.json stores each setting in the shape its configSchema type calls for,
 * and the server ignores a value of any other shape. Text from the command line
 * is therefore turned into that shape here: a boolean for `boolean`, a number
 * for `number`, one of the options for `select`, and a validated URL for each
 * named instance of a `url` setting.
 */

import type { ConfigSettingDefinition } from '@opentabs-dev/shared';

type ParsedSetting<T> = { ok: true; value: T } | { ok: false; error: string };

const TRUE_WORDS = new Set(['yes', 'y', 'true', '1']);
const FALSE_WORDS = new Set(['no', 'n', 'false', '0']);

/** A yes/no answer (`yes`, `y`, `true`, `1` or `no`, `n`, `false`, `0`, any case), or undefined for anything else. */
const parseBooleanText = (text: string): boolean | undefined => {
  const word = text.trim().toLowerCase();
  if (TRUE_WORDS.has(word)) return true;
  if (FALSE_WORDS.has(word)) return false;
  return undefined;
};

/** A finite number, or undefined for anything else. */
const parseNumberText = (text: string): number | undefined => {
  const trimmed = text.trim();
  if (trimmed === '') return undefined;
  const number = Number(trimmed);
  return Number.isFinite(number) ? number : undefined;
};

/** An http(s) URL, or undefined for anything else. */
const parseUrlText = (text: string): string | undefined => {
  const trimmed = text.trim();
  try {
    const { protocol } = new URL(trimmed);
    return protocol === 'http:' || protocol === 'https:' ? trimmed : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The value a setting takes from text. A `url` setting yields one instance's
 * URL; the caller places it in the setting's instance map.
 */
const settingValueFromText = (
  key: string,
  definition: ConfigSettingDefinition,
  text: string,
): ParsedSetting<string | number | boolean> => {
  switch (definition.type) {
    case 'boolean': {
      const value = parseBooleanText(text);
      return value === undefined
        ? { ok: false, error: `"${key}" is a yes/no setting: use true or false (also yes/no, 1/0), not "${text}"` }
        : { ok: true, value };
    }
    case 'number': {
      const value = parseNumberText(text);
      return value === undefined
        ? { ok: false, error: `"${key}" is a number setting, and "${text}" is not a number` }
        : { ok: true, value };
    }
    case 'select': {
      const options = definition.options ?? [];
      return options.includes(text)
        ? { ok: true, value: text }
        : { ok: false, error: `"${key}" must be one of: ${options.join(', ')}` };
    }
    case 'url': {
      const value = parseUrlText(text);
      return value === undefined
        ? { ok: false, error: `"${key}" needs an http(s) URL, such as https://example.com, not "${text}"` }
        : { ok: true, value };
    }
    case 'string':
      return { ok: true, value: text };
  }
};

export { parseBooleanText, parseNumberText, parseUrlText, settingValueFromText };
