import { TreeValue } from '../types';
import { JDoc, JNode } from './doc';

/**
 * An XML save in the shape of a property list, as some Unity games write
 * them with their own serializer: `<plist version="1.0">` around one value,
 * where a value is `<Dictionary>` (`<key>` and value pairs), `<List>`,
 * `<string>`, `<int>`, `<float>`, `<double>`, `<true />`, `<false />` or
 * `<null />`. Other elements holding just text (`<Vector3>1,2,3</Vector3>`)
 * are shown but not edited.
 *
 * It is read into the same nodes as a JSON document (each spanning its whole
 * element), so the tree, the Variables page and the text-replacing edits of
 * JSON saves work on it too: an edit replaces just that element's text.
 */
const TAG = /<([A-Za-z_][\w.-]*)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/y;
const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const NUMBER_TAGS = new Set(['int', 'float', 'double']);
const INT32 = { min: -2147483648, max: 2147483647 };

const decode = (raw: string) =>
  raw.includes('&')
    ? raw.replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, (match, entity: string) =>
        entity[0] === '#' ? String.fromCodePoint(entity[1] === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10)) : (ENTITIES[entity] ?? match))
    : raw;

const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Whether `text` (its BOM already stripped) is such an XML property list. */
export const looksLikePlist = (text: string) => /^\s*(?:<\?xml[^>]*\?>\s*)?<plist[\s>]/.test(text);

export function parsePlistDoc(text: string): JDoc {
  let pos = 0;

  const fail = (what: string): never => {
    throw new Error(`Invalid XML at position ${pos}: ${what}`);
  };
  /** Whitespace, comments and the `<?xml ...?>` declaration. */
  const skip = () => {
    for (;;) {
      while (pos < text.length && /\s/.test(text[pos])) pos++;
      const ender = text.startsWith('<?', pos) ? '?>' : text.startsWith('<!--', pos) ? '-->' : null;
      if (!ender) return;
      const end = text.indexOf(ender, pos);
      if (end < 0) fail('unterminated declaration or comment');
      pos = end + ender.length;
    }
  };
  const open = () => {
    skip();
    TAG.lastIndex = pos;
    const match = TAG.exec(text);
    if (!match) return fail('expected an element');
    pos = TAG.lastIndex;
    return { name: match[1], empty: match[3] === '/' };
  };
  const close = (name: string) => {
    skip();
    if (!text.startsWith(`</${name}`, pos)) fail(`expected </${name}>`);
    pos += name.length + 2;
    while (/\s/.test(text[pos] ?? '')) pos++;
    if (text[pos] !== '>') fail(`expected > to close </${name}`);
    pos++;
  };
  /** The text of an element whose start tag was just read. */
  const content = (name: string, empty: boolean): string => {
    if (empty) return '';
    const end = text.indexOf(`</${name}`, pos);
    if (end < 0) fail(`unterminated <${name}>`);
    const raw = text.slice(pos, end);
    if (raw.includes('<')) fail(`unexpected element inside <${name}>`);
    pos = end;
    close(name);
    return decode(raw);
  };
  /** Values up to the end tag of `name` (nothing for `<name />`). */
  const until = (name: string, empty: boolean, each: () => void) => {
    if (empty) return;
    for (;;) {
      skip();
      if (text.startsWith('</', pos)) return close(name);
      each();
    }
  };

  function value(): JNode {
    skip();
    const start = pos;
    const { name, empty } = open();
    if (name === 'Dictionary') {
      const members: { key: string; value: JNode }[] = [];
      until(name, empty, () => {
        const key = open();
        if (key.name !== 'key') fail('expected <key>');
        members.push({ key: content('key', key.empty), value: value() });
      });
      return { k: 'object', start, end: pos, members };
    }
    if (name === 'List') {
      const items: JNode[] = [];
      until(name, empty, () => items.push(value()));
      return { k: 'array', start, end: pos, items };
    }
    if (name === 'true' || name === 'false' || name === 'null') {
      until(name, empty, () => fail(`unexpected content in <${name}>`));
      return name === 'null' ? { k: 'null', start, end: pos } : { k: 'boolean', start, end: pos, value: name === 'true' };
    }
    const body = content(name, empty);
    const number = Number(body.trim());
    if (NUMBER_TAGS.has(name) && body.trim() !== '' && Number.isFinite(number)) return { k: 'number', start, end: pos, value: number, tag: name };
    // A string, or text the app shows without editing (a Vector3, a float written as NaN...).
    return { k: 'string', start, end: pos, value: body, ...(name === 'string' ? {} : { tag: name }) };
  }

  const root = open();
  if (root.name !== 'plist' || root.empty) fail('expected <plist>');
  const top = value();
  close('plist');
  skip();
  if (pos !== text.length) fail('unexpected text after </plist>');
  return { text, root: top, syntax: 'plist' };
}

/** The element replacing `old` with `value`, keeping its type; throws when `value` doesn't fit it. */
export function plistLiteral(old: JNode, value: TreeValue, key: string): string {
  if (old.k === 'number' && typeof value === 'number' && Number.isFinite(value)) {
    // <int> is a C# int: anything else fails the game's int.Parse.
    if (old.tag === 'int' && (!Number.isInteger(value) || value < INT32.min || value > INT32.max)) {
      throw new Error(`${key} must be a whole number from ${INT32.min} to ${INT32.max}`);
    }
    return `<${old.tag}>${value}</${old.tag}>`;
  }
  if (old.k === 'boolean' && typeof value === 'boolean') return value ? '<true />' : '<false />';
  if (old.k === 'string' && !old.tag && typeof value === 'string') return `<string>${escape(value)}</string>`;
  throw new Error(`Cannot set ${key} (${old.k}) to ${JSON.stringify(value)}`);
}
