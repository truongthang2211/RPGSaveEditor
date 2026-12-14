import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { jsonFormat, jsonGameName } from './index';
import { looksLikeJsonSave, parseJsonBytes, parseJsonSave, sameJsonData, serializeJsonBytes, serializeJsonSave } from './save';
import { jsonTree } from './tree';
import { parseDoc } from './doc';
import { assetStrings, GameSource, metadataLiterals, scanCombinations, scanSingles, scanSources, textRuns } from './gameScan';
import { candidatePasswords, decryptEs3, encryptEs3, PasswordRequiredError } from './es3crypto';
import { bytesToBase64, decryptAesCbc, decryptAesEcb, encryptAesCbc, encryptAesEcb, looksLikeAesEcbBase64 } from './aesEcb';
import { findFormat } from '..';
import { TreeNode } from '../types';

type Save = ReturnType<typeof parseJsonSave>;

const sample = {
  day: 2,
  isNight: false,
  currentRoom: 'quarto',
  visitor: null,
  kitchen: { beer: 3, cigarette: 1 },
  guests: [{ id: 'elena', room: 'sala', trust: 0.5 }],
  nested: { deep: { value: 7 } },
};

const path = (save: Save, ...keys: string[]): TreeNode => {
  let nodes = jsonTree.roots(save);
  let found: TreeNode | undefined;
  for (const key of keys) {
    found = nodes.find((n) => n.key === key);
    if (!found) throw new Error(`No "${key}" among ${nodes.map((n) => n.key).join(', ')}`);
    nodes = found.hasChildren ? jsonTree.children(save, found) : [];
  }
  return found!;
};
const names = (save: Save) => jsonFormat.namedVariables!(save).map((v) => v.name);
const variable = (save: Save, name: string) => jsonFormat.namedVariables!(save).find((v) => v.name === name)!.node;
const set = (save: Save, node: TreeNode, value: number | string | boolean) => jsonTree.setValue(save, node, value);
const encode = (value: unknown, indent?: number) => new TextEncoder().encode(JSON.stringify(value, null, indent));
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
// A control character ends each UTF-16 string, like the length bytes in a real file.
const utf16 = (text: string) => Uint8Array.from([...[...text].flatMap((c) => [c.charCodeAt(0), 0]), 1, 0]);
const prefixed = (text: string) => Uint8Array.from([text.length, 0, 0, 0, ...[...text].map((c) => c.charCodeAt(0)), 0, 0, 0]);
const joinBytes = (...parts: Uint8Array[]) => Uint8Array.from(parts.flatMap((part) => [...part]));
const source = (kind: GameSource['kind'], bytes: Uint8Array): GameSource => ({ name: 'file', kind, chunks: async function* () { yield bytes; } });

const pipe = async (bytes: Uint8Array, stream: CompressionStream | DecompressionStream) =>
  new Uint8Array(await new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(stream)).arrayBuffer());

describe('JSON text with positions', () => {
  it('reads valid JSON and refuses invalid JSON', () => {
    expect(parseDoc('{"a": [1, 2.50, true, null, "x"], "b": {"c": -3e2}, "a": 9}').root.k).toBe('object');
    expect(() => parseDoc('{"a": }')).toThrow(/Invalid JSON/);
    expect(() => parseDoc('{"a": 1} x')).toThrow(/unexpected text/);
    expect(() => parseDoc('[1, 2')).toThrow(/Invalid JSON/);
    expect(() => parseDoc('{"a": "unterminated}')).toThrow(/Invalid JSON/);
  });
});

describe('JSON saves', () => {
  it('shows the contents by type, and the top-level values on the Variables page', () => {
    const save = parseJsonSave(JSON.stringify(sample));
    expect(path(save, 'day')).toMatchObject({ type: 'Number', value: 2, editable: 'number' });
    expect(path(save, 'isNight')).toMatchObject({ type: 'Boolean', editable: 'boolean' });
    expect(path(save, 'guests')).toMatchObject({ type: 'Array', summary: 'Array(1)' });
    expect(path(save, 'visitor')).toMatchObject({ type: 'null', hasChildren: false });
    // Two levels into an object (not just one), so a `Dictionary<id, Data>`-style save shows its values too.
    expect(names(save)).toEqual(['day', 'isNight', 'currentRoom', 'kitchen.beer', 'kitchen.cigarette', 'nested.deep.value']);
  });

  it('writes the file back unchanged when nothing was edited, in whatever layout it had', () => {
    for (const text of [
      JSON.stringify(sample),
      JSON.stringify(sample, null, 2),
      JSON.stringify(sample, null, '\t') + '\n',
      '\uFEFF' + JSON.stringify(sample, null, 4).replace(/\n/g, '\r\n') + '\r\n',
    ]) {
      const save = parseJsonSave(text);
      expect(serializeJsonSave(save)).toBe(text);
      const day = path(save, 'day');
      expect(serializeJsonSave(set(set(save, day, 9), day, 2))).toBe(text);
    }
  });

  it('replaces only the edited value in the text: the layout, BOM and line endings stay', () => {
    const text = '\uFEFF' + JSON.stringify(sample, null, '\t').replace(/\n/g, '\r\n') + '\r\n';
    const save = parseJsonSave(text);
    const out = serializeJsonSave(set(save, path(save, 'kitchen', 'beer'), 99));
    expect(out).toBe(text.replace('"beer": 3', '"beer": 99'));
    expect(out.startsWith('\uFEFF')).toBe(true);
  });

  it('keeps how numbers are written, and numbers too large for a double', () => {
    const text = '{"speed": 1.0, "big": 9007199254740993, "exp": 1E3, "n": 5}';
    const save = parseJsonSave(text);
    expect(serializeJsonSave(set(save, path(save, 'n'), 6))).toBe('{"speed": 1.0, "big": 9007199254740993, "exp": 1E3, "n": 6}');
    // Setting a number to what it is changes nothing: 1.0 stays 1.0.
    expect(serializeJsonSave(set(save, path(save, 'speed'), 1))).toBe(text);
    expect(serializeJsonSave(set(save, path(save, 'speed'), 2))).toBe('{"speed": 2, "big": 9007199254740993, "exp": 1E3, "n": 5}');
  });

  it('edits values and rereads them; the saved file differs only by the edit', () => {
    const save = parseJsonSave(JSON.stringify(sample));
    let edited = set(save, path(save, 'day'), 30);
    edited = set(edited, path(save, 'currentRoom'), 'sala "2"');
    edited = set(edited, path(save, 'isNight'), true);
    edited = set(edited, path(save, 'guests', '[0]', 'trust'), 1);
    expect(JSON.parse(serializeJsonSave(edited))).toEqual({
      ...sample,
      day: 30,
      currentRoom: 'sala "2"',
      isNight: true,
      guests: [{ id: 'elena', room: 'sala', trust: 1 }],
    });
    expect(jsonTree.valueOf(save, path(save, 'day'))).toBe(2); // the loaded save is untouched
  });

  it('refuses to change a value into another type or to replace a container', () => {
    const save = parseJsonSave(JSON.stringify(sample));
    expect(() => set(save, path(save, 'day'), 'x')).toThrow();
    expect(() => set(save, path(save, 'day'), Number.NaN)).toThrow();
    expect(() => set(save, path(save, 'visitor'), 1)).toThrow();
    expect(() => set(save, path(save, 'kitchen'), 1)).toThrow();
  });

  it('does not open files that are not an object or a list', () => {
    expect(() => parseJsonSave('hello')).toThrow(/Not a JSON file/);
    expect(() => parseJsonSave('42')).toThrow(/no object or list/);
  });

  it('opens a list at the top level', () => {
    const save = parseJsonSave('[{"hp": 5}, {"hp": 7}]');
    expect(path(save, '[1]', 'hp')).toMatchObject({ value: 7 });
    expect(serializeJsonSave(set(save, path(save, '[1]', 'hp'), 9))).toBe('[{"hp": 5}, {"hp": 9}]');
  });

  it('shows long text by its length and does not edit it', () => {
    const save = parseJsonSave(JSON.stringify({ picture: 'A'.repeat(5000), name: 'x' }));
    expect(path(save, 'picture')).toMatchObject({ type: 'String', summary: '5,000 characters', hasChildren: false });
    expect(path(save, 'picture').editable).toBeUndefined();
    expect(path(save, 'name').editable).toBe('string');
  });

  it('compares saves by value: 1.0 equals 1', () => {
    expect(sameJsonData(parseJsonSave('{"a": 1.0}'), parseJsonSave('{"a": 1}'))).toBe(true);
    expect(sameJsonData(parseJsonSave('{"a": 1.0}'), parseJsonSave('{"a": 2}'))).toBe(false);
  });

  it('recognises .json, .es3, .nson and .bytes files and gets the game name from the folder', () => {
    expect(findFormat('C:/Games/Hero Quest/save.json')?.id).toBe('json');
    expect(findFormat('C:/Games/Hero Quest/GameSave001.nson')?.id).toBe('json');
    expect(findFormat('C:/Users/me/AppData/LocalLow/Studio/Game/SaveFile.es3')?.id).toBe('json');
    expect(findFormat('C:/Users/me/AppData/LocalLow/Studio/Game/saveData/saveData1.bytes')?.id).toBe('json');
    expect(jsonGameName('C:/Games/Hero Quest/saves/slot1.json')).toBe('Hero Quest');
    expect(jsonGameName('/home/me/Downloads/save1.json')).toBe('Downloads');
    expect(jsonGameName('/home/me/SaveFile.es3')).toBe('me');
    expect(looksLikeJsonSave('{"a":1}')).toBe(true);
    expect(looksLikeJsonSave('plain')).toBe(false);
  });
});

describe('JSON inside JSON strings', () => {
  // The state is text in the file: "{\"gold\":100,\"mult\":1.0,...}".
  const state = '{"gold":100,"mult":1.0,"name":"Hero","party":[{"hp":10},{"hp":20}],"inner":' + JSON.stringify('{"deep":5,"flag":true}') + '}';
  const text = JSON.stringify({ title: 'Save', state, notJson: '{oops', list: '[1, 2, 3]' });

  it('shows what a string holds as children of the string', () => {
    const save = parseJsonSave(text);
    expect(path(save, 'state')).toMatchObject({ type: 'JSON text', summary: '5 keys', hasChildren: true });
    expect(path(save, 'state', 'gold')).toMatchObject({ type: 'Number', value: 100, editable: 'number' });
    expect(path(save, 'state', 'party', '[1]', 'hp').value).toBe(20);
    expect(path(save, 'state', 'inner', 'flag')).toMatchObject({ type: 'Boolean', value: true });
    expect(path(save, 'list')).toMatchObject({ type: 'JSON text', summary: 'Array(3)' });
    expect(path(save, 'notJson')).toMatchObject({ type: 'String', value: '{oops' });
    expect(path(save, 'state').editable).toBeUndefined();
  });

  it('writes an edit back into the string, leaving the rest of the JSON as it was', () => {
    const save = parseJsonSave(text);
    const edited = set(save, path(save, 'state', 'gold'), 99999);
    expect(JSON.parse(serializeJsonSave(edited)).state).toBe(state.replace('"gold":100', '"gold":99999')); // mult stays 1.0
    const deep = set(save, path(save, 'state', 'inner', 'deep'), 6);
    expect(JSON.parse(JSON.parse(serializeJsonSave(deep)).state).inner).toBe('{"deep":6,"flag":true}');
    expect(path(deep, 'state', 'inner', 'deep').value).toBe(6);
    expect(serializeJsonSave(set(edited, path(edited, 'state', 'gold'), 100))).toBe(text);
  });

  it('compares saves by what the strings hold', () => {
    const a = parseJsonSave(JSON.stringify({ s: '{"x":1.0}' }));
    const b = parseJsonSave(JSON.stringify({ s: '{"x":1}' }));
    expect(sameJsonData(a, b)).toBe(true);
    expect(sameJsonData(a, parseJsonSave(JSON.stringify({ s: '{"x":2}' })))).toBe(false);
  });

  it("lists a string's own fields on the Variables page, the same as a real object (Utage's save system keeps part of the save this way)", () => {
    const save = parseJsonSave(JSON.stringify({ playerData: JSON.stringify({ Name: 'Hero', Hp: 50 }), timeData: JSON.stringify({ Day: 1 }), version: '1.5' }));
    expect(names(save)).toEqual(['playerData.Name', 'playerData.Hp', 'timeData.Day', 'version']);
    expect(variable(save, 'playerData.Hp')).toMatchObject({ value: 50, editable: 'number' });
  });

  it('reaches into a Dictionary<id, Data> (an object of objects, keyed by ID) one level further than a plain object', () => {
    const costData = { 1: { id: 1, haveAmount: 3 }, 2: { id: 2, haveAmount: 1000 } };
    const save = parseJsonSave(JSON.stringify({ costData: JSON.stringify(costData), simple: { a: 1 } }));
    expect(names(save)).toEqual(['costData.1.id', 'costData.1.haveAmount', 'costData.2.id', 'costData.2.haveAmount', 'simple.a']);
  });

  it('leaves out a whole key whose Dictionary has too many entries to list one by one, not just the extra ones', () => {
    const huge: Record<string, { v: number }> = {};
    for (let i = 0; i < 101; i++) huge[`e${i}`] = { v: i };
    const save = parseJsonSave(JSON.stringify({ huge: JSON.stringify(huge), small: { a: 1 } }));
    expect(names(save)).toEqual(['small.a']);
  });
});

describe('Easy Save (.es3) saves', () => {
  const es3 = {
    gold: { __type: 'int', value: 100 },
    playerName: { __type: 'string', value: 'Hero' },
    hardMode: { __type: 'bool', value: false },
    player: { __type: 'Player,Assembly-CSharp', hp: 50, mp: 20, name: 'Hero' },
    level: 7,
    stats: { __type: 'Stats,Assembly-CSharp', value: { str: 3, dex: 4 } },
  };

  it('lists each key by name: a value under its key, an object by its fields, never the type marker', async () => {
    const save = await parseJsonBytes(encode(es3, 2));
    expect(names(save)).toEqual(['gold', 'playerName', 'hardMode', 'player.hp', 'player.mp', 'player.name', 'level', 'stats.str', 'stats.dex']);
    expect(variable(save, 'gold')).toMatchObject({ value: 100, editable: 'number' });
  });

  it('writes the bytes back unchanged, and an edit changes only that value', async () => {
    const bytes = encode(es3, 2);
    const save = await parseJsonBytes(bytes);
    expect(await serializeJsonBytes(save)).toBe(bytes);
    const out = decode(await serializeJsonBytes(set(save, variable(save, 'gold'), 99999)));
    expect(out).toBe(JSON.stringify({ ...es3, gold: { __type: 'int', value: 99999 } }, null, 2));
  });

  it('reads the items of a list that Easy Save writes without a key (`"__type" : "float"1`)', async () => {
    const text = [
      '{',
      '	"Key" : {',
      '		"__type" : "System.Collections.Generic.List`1[[System.Object, mscorlib]],mscorlib",',
      '		"value" : [',
      '			{',
      '				"__type" : "float"1',
      '			},{',
      '				"__type" : "bool"true',
      '			},{',
      '				"__type" : "string""abc"',
      '			}',
      '		]',
      '	}',
      '}',
    ].join('\r\n');
    const bytes = new TextEncoder().encode(text);
    const save = await parseJsonBytes(bytes);
    expect(await serializeJsonBytes(save)).toBe(bytes);

    const item = (i: number) => jsonTree.children(save, jsonTree.children(save, jsonTree.roots(save)[0]).find((n) => n.key === 'value')!)[i];
    const count = jsonTree.children(save, item(0)).find((n) => n.key === 'value')!;
    expect(jsonTree.valueOf(save, count)).toBe(1);
    const edited = set(save, count, 5);
    expect(decode(await serializeJsonBytes(edited))).toBe(text.replace('"float"1', '"float"5'));
  });

  it('opens gzip-compressed saves and compresses them again when edited', async () => {
    const packed = await pipe(encode(es3), new CompressionStream('gzip'));
    const save = await parseJsonBytes(packed);
    expect(save.compression).toBe('gzip');
    expect(names(save)).toContain('gold');
    expect(await serializeJsonBytes(save)).toBe(packed);

    const out = await serializeJsonBytes(set(save, variable(save, 'gold'), 5));
    expect([out[0], out[1]]).toEqual([0x1f, 0x8b]);
    expect(JSON.parse(serializeJsonSave(await parseJsonBytes(out))).gold.value).toBe(5);
  });

  it('keeps a BOM, and explains files that are encrypted or not JSON', async () => {
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...encode(es3)]);
    const bom = await parseJsonBytes(withBom);
    expect(await serializeJsonBytes(bom)).toBe(withBom);
    expect((await serializeJsonBytes(set(bom, variable(bom, 'gold'), 1))).slice(0, 3)).toEqual(new Uint8Array([0xef, 0xbb, 0xbf]));

    const encrypted = Uint8Array.from({ length: 64 }, (_, i) => (i * 73 + 41) & 0xff);
    await expect(parseJsonBytes(encrypted)).rejects.toBeInstanceOf(PasswordRequiredError);
    await expect(parseJsonBytes(new TextEncoder().encode('<?xml version="1.0"?><a/>'))).rejects.toThrow(/isn't JSON text/);
    await expect(parseJsonBytes(Uint8Array.from([0x1f, 0x8b, 1, 2, 3]))).rejects.toThrow(/compressed/);
  });
});

describe('encrypted Easy Save saves', () => {
  const plain = encode({ gold: { __type: 'int', value: 100 } }, 2);

  it('encrypts and decrypts with the password, and refuses another one', async () => {
    const locked = await encryptEs3(plain, 'hunter2!');
    expect(locked.length % 16).toBe(0);
    expect(await decryptEs3(locked, 'hunter2!')).toEqual(plain);
    // A wrong password passes the padding check about 1 time in 256 (by chance), but never decrypts to the real plaintext.
    expect(await decryptEs3(locked, 'hunter3!')).not.toEqual(plain);
  });

  it('finds a usual password by itself, the game name in the path too', async () => {
    const byDefault = await parseJsonBytes(await encryptEs3(plain, 'password'));
    expect(byDefault.password).toBe('password');
    expect(names(byDefault)).toEqual(['gold']);

    const named = await encryptEs3(plain, 'MyStudioGame');
    const found = await parseJsonBytes(named, { filePath: 'C:/Users/me/AppData/LocalLow/Studio/MyStudioGame/SaveFile.es3' });
    expect(found.password).toBe('MyStudioGame');
  });

  it('asks for the password when it is not a usual one, and says when the given one is wrong', async () => {
    const locked = await encryptEs3(plain, 'X7#qz-unusual');
    await expect(parseJsonBytes(locked)).rejects.toMatchObject({ wrongPassword: false });
    await expect(parseJsonBytes(locked, { password: 'nope' })).rejects.toMatchObject({ wrongPassword: true });
    const save = await parseJsonBytes(locked, { password: 'X7#qz-unusual' });
    expect(await serializeJsonBytes(save)).toBe(locked);
  });

  it('keeps the save encrypted, with the same password, and compressed when it was', async () => {
    for (const compressed of [false, true]) {
      const inner = compressed ? await pipe(plain, new CompressionStream('gzip')) : plain;
      const save = await parseJsonBytes(await encryptEs3(inner, 'Zq9!pass'), { password: 'Zq9!pass' });
      const out = await serializeJsonBytes(set(save, variable(save, 'gold'), 7));
      const reopened = await parseJsonBytes(out, { password: 'Zq9!pass' });
      expect(reopened.compression).toBe(compressed ? 'gzip' : undefined);
      expect(variable(reopened, 'gold')).toMatchObject({ value: 7 });
    }
  });

  it('tries what worked before first, then the names in the path, then the usual ones', () => {
    const list = candidatePasswords('/home/me/LocalLow/Studio/Game/Save.es3', ['mine']);
    expect(list.slice(0, 3)).toEqual(['mine', 'Studio', 'studio']);
    expect(list).toContain('Game');
    expect(list).toContain('password');
    expect(new Set(list).size).toBe(list.length);
  });
});

describe('XML property-list saves (some Unity games write these instead of JSON)', () => {
  const xml = [
    '<plist version="1.0">',
    '  <Dictionary>',
    '    <key>playerName</key>',
    '    <string>Ann &amp; Co</string>',
    '    <key>day</key>',
    '    <int>12</int>',
    '    <key>speed</key>',
    '    <float>0.5</float>',
    '    <key>met</key>',
    '    <true />',
    '    <key>note</key>',
    '    <null />',
    '    <key>pos</key>',
    '    <Vector3>1,2,3</Vector3>',
    '    <key>empty</key>',
    '    <List />',
    '    <key>bag</key>',
    '    <Dictionary>',
    '      <key>apples</key>',
    '      <int>3</int>',
    '    </Dictionary>',
    '  </Dictionary>',
    '</plist>',
  ].join('\r\n');

  it('lists its values by name, with their XML types', () => {
    const save = parseJsonSave(xml);
    expect(looksLikeJsonSave(xml)).toBe(true);
    expect(names(save)).toEqual(['playerName', 'day', 'speed', 'met', 'bag.apples']);
    expect(variable(save, 'playerName')).toMatchObject({ value: 'Ann & Co', type: 'String' });
    expect(variable(save, 'day')).toMatchObject({ value: 12, type: 'Integer', integer: true });
    expect(variable(save, 'speed')).toMatchObject({ value: 0.5, type: 'Float' });
    const pos = jsonTree.roots(save).find((node) => node.key === 'pos');
    expect(pos).toMatchObject({ type: 'Vector3', value: '1,2,3' });
    expect(pos?.editable).toBeUndefined(); // shown, not edited
  });

  it('replaces just the edited elements, escaping text, and keeps <int> a whole C# int', () => {
    const save = parseJsonSave(xml);
    let edited = set(save, variable(save, 'day'), 99);
    edited = set(edited, variable(edited, 'met'), false);
    edited = set(edited, variable(edited, 'playerName'), 'a<b>');
    edited = set(edited, variable(edited, 'bag.apples'), 7);
    const text = serializeJsonSave(edited);
    expect(text).toBe(
      xml.replace('<int>12</int>', '<int>99</int>').replace('<true />', '<false />').replace('Ann &amp; Co', 'a&lt;b&gt;').replace('<int>3</int>', '<int>7</int>'),
    );
    expect(variable(parseJsonSave(text), 'playerName').value).toBe('a<b>');
    expect(() => set(save, variable(save, 'day'), 1.5)).toThrow(/whole number/);
    expect(() => set(save, variable(save, 'day'), 2 ** 31)).toThrow(/whole number/);
    expect(serializeJsonSave(set(edited, variable(edited, 'playerName'), 'Ann & Co'))).toContain('Ann &amp; Co'); // the file's own text back
  });

  it('opens one encrypted with AES-CBC (the key as the IV too), and writes it back encrypted', async () => {
    const KEY = 'Xk3!qRzN8pL1maYt';
    const plain = new TextEncoder().encode(xml);
    const locked = encryptAesCbc(plain, KEY);
    expect(decryptAesCbc(locked, KEY)).toEqual(plain);
    expect(decryptAesCbc(locked, 'not-the-key-used!')).toBeNull();
    expect(jsonFormat.sniff!(locked)).toBe(true); // recognised by its content, whatever its extension
    await expect(parseJsonBytes(locked)).rejects.toBeInstanceOf(PasswordRequiredError);

    const save = await parseJsonBytes(locked, { password: KEY });
    expect(save.cipher).toBe('aesCbc');
    expect(await serializeJsonBytes(save)).toBe(locked);
    const reopened = await parseJsonBytes(await serializeJsonBytes(set(save, variable(save, 'day'), 5)), { password: KEY });
    expect(variable(reopened, 'day').value).toBe(5);
  });

  it('opens raw AES-ECB (no Base64) holding gzip of a MessagePack string, and writes the new length back', async () => {
    const KEY = '(H+MbQeThWmZq4t7';
    const json = JSON.stringify({ day: 3, note: 'x'.repeat(20000) }); // > 255 bytes: a str16 header
    const text = new TextEncoder().encode(json);
    const prefixed = new Uint8Array([0xda, text.length >> 8, text.length & 0xff, ...text]);
    const locked = encryptAesEcb(new Uint8Array(gzipSync(prefixed)), KEY);
    expect(jsonFormat.sniff!(locked)).toBe(true);

    const save = await parseJsonBytes(locked, { password: KEY });
    expect(save.cipher).toBe('aesEcbBin');
    expect(save.messagePack).toBe(true);
    expect(await serializeJsonBytes(save)).toBe(locked); // untouched: the file's own bytes

    const edited = await serializeJsonBytes(set(save, variable(save, 'day'), 123456));
    const inner = gunzipSync(decryptAesEcb(edited, KEY)!);
    const newText = new TextDecoder().decode(inner.subarray(3));
    expect(newText).toContain('"day":123456');
    expect(inner[0]).toBe(0xda);
    expect((inner[1] << 8) | inner[2]).toBe(inner.length - 3); // the length matches the new text
    expect(variable(await parseJsonBytes(edited, { password: KEY }), 'day').value).toBe(123456);
  });

  it('leaves gzip JSON without a MessagePack header alone', async () => {
    const save = await parseJsonBytes(new Uint8Array(gzipSync('{"a":1}')));
    expect(save.messagePack).toBeUndefined();
  });

  it('finds the key among the strings of the game code', async () => {
    const KEY = 'Xk3!qRzN8pL1maYt';
    const dll = new Uint8Array([...'xx' + KEY + 'yy'].flatMap((char) => (char === 'x' || char === 'y' ? [0x01, 0x01] : [char.charCodeAt(0), 0])));
    const source: GameSource = { name: 'Assembly-CSharp.dll', kind: 'dll', chunks: async function* () { yield dll; } };
    const { password } = await scanSingles(encryptAesCbc(new TextEncoder().encode(xml), KEY), [source]);
    expect(password).toBe(KEY);
  });

  it('does not take a text file of a fitting length for an encrypted save', () => {
    expect(jsonFormat.sniff!(new TextEncoder().encode('just some notes!'))).toBe(false);
  });
});

describe('AES-ECB saves (a hand-rolled scheme some games use instead of Easy Save)', () => {
  const plain = encode({ hp: { __type: 'int', value: 50 } }, 2);
  const KEY = 'Xk3!qRzN8pL1maYt'; // 16 characters: games hardcode a key exactly this long for this scheme

  it('encrypts and decrypts with the key, and refuses another one, or one that is too short', async () => {
    const locked = await encryptAesEcb(plain, KEY);
    expect(locked.length % 16).toBe(0);
    expect(decryptAesEcb(locked, KEY)).toEqual(plain);
    expect(decryptAesEcb(locked, 'not-the-key-used!')).toBeNull();
    expect(decryptAesEcb(locked, 'short')).toBeNull(); // under 16 characters: not even a full key
  });

  it('recognises the Base64 text (with or without a BOM) and opens it with the key', async () => {
    const base64 = bytesToBase64(await encryptAesEcb(plain, KEY));
    const bytes = new TextEncoder().encode(base64);
    expect(looksLikeAesEcbBase64(base64)).toBe(true);
    expect(looksLikeAesEcbBase64('not base64 at all!')).toBe(false);

    const save = await parseJsonBytes(bytes, { password: KEY });
    expect(save.cipher).toBe('aesEcb');
    expect(names(save)).toEqual(['hp']);
    expect(await serializeJsonBytes(save)).toEqual(bytes);

    const withBom = new TextEncoder().encode('﻿' + base64);
    const bomSave = await parseJsonBytes(withBom, { password: KEY });
    expect(await serializeJsonBytes(bomSave)).toEqual(withBom);
  });

  it('asks for the key like any other encrypted save, and keeps it (and the BOM) when edited', async () => {
    const base64 = bytesToBase64(await encryptAesEcb(plain, KEY));
    const bytes = new TextEncoder().encode('﻿' + base64);
    await expect(parseJsonBytes(bytes)).rejects.toBeInstanceOf(PasswordRequiredError);

    const save = await parseJsonBytes(bytes, { password: KEY });
    const edited = set(save, variable(save, 'hp'), 99);
    const out = await serializeJsonBytes(edited);
    expect(out[0]).toBe(0xef); // BOM kept
    const reopened = await parseJsonBytes(out, { password: KEY });
    expect(variable(reopened, 'hp')).toMatchObject({ value: 99 });
  });

  it('is found by scanning the game files too, the same way as Easy Save', async () => {
    const locked = await encryptAesEcb(plain, KEY);
    const bytes = new TextEncoder().encode(bytesToBase64(locked));
    const dll = source('dll', utf16(KEY));
    expect(await scanSources(bytes, [dll], { combinations: false })).toBe(KEY);
  });
});

describe('finding the password in the game files', () => {
  it('reads strings: UTF-16 text, plain text, and the length-prefixed ones of Unity data', () => {
    expect(textRuns(joinBytes(Uint8Array.of(1, 2, 3), utf16('Secret99'), Uint8Array.of(0, 7), utf16('ab')), true)).toEqual(['Secret99']);
    expect(textRuns(joinBytes(Uint8Array.of(0, 9), new TextEncoder().encode('hunter22'), Uint8Array.of(0)), false)).toEqual(['hunter22']);
    expect(assetStrings(joinBytes(Uint8Array.of(9, 9, 9), prefixed('MyKey#42'), prefixed('x'), Uint8Array.of(77, 0, 0, 0, 1, 2)))).toEqual(['MyKey#42', 'x']);
  });

  it('finds the password among the strings of the game, in each kind of file', async () => {
    const plain = encode({ gold: { __type: 'int', value: 100 } }, 2);
    const locked = await encryptEs3(plain, 'Tr0ub4dor&3');
    const noise = ['alpha', 'Beta', 'Gamma_delta', 'Epsilon9'];
    const dll = joinBytes(...noise.map(utf16), utf16('Tr0ub4dor&3'));
    const assets = joinBytes(...noise.map(prefixed), prefixed('Tr0ub4dor&3'));
    const text = joinBytes(...noise.map((w) => Uint8Array.of(...new TextEncoder().encode(w), 0)), new TextEncoder().encode('Tr0ub4dor&3'));
    for (const [kind, bytes] of [['dll', dll], ['assets', assets], ['text', text]] as const) {
      expect(await scanSources(locked, [source(kind, bytes)])).toBe('Tr0ub4dor&3');
    }
    expect(await scanSources(locked, [source('dll', joinBytes(...noise.map(utf16)))])).toBeNull();
  });

  it('reads the string constants of an IL2CPP metadata file, and finds a password made of two of them', async () => {
    const literals = ['alpha', 'Zx!9', 'beta', 'q#r', 'gamma'];
    const text = new TextEncoder().encode(literals.join(''));
    const header = new DataView(new ArrayBuffer(256));
    header.setUint32(0, 0xfab11baf, true);
    header.setInt32(8, 256, true); // the list of (length, position)
    header.setInt32(12, literals.length * 8, true);
    const dataAt = 256 + literals.length * 8;
    header.setInt32(16, dataAt, true);
    header.setInt32(20, text.length, true);
    const entries = new DataView(new ArrayBuffer(literals.length * 8));
    let position = 0;
    literals.forEach((word, i) => {
      entries.setUint32(i * 8, word.length, true);
      entries.setUint32(i * 8 + 4, position, true);
      position += word.length;
    });
    const metadata = joinBytes(new Uint8Array(header.buffer), new Uint8Array(entries.buffer), text);
    expect(metadataLiterals(metadata)).toEqual(literals);
    expect(metadataLiterals(Uint8Array.of(1, 2, 3))).toBeNull();

    const locked = await encryptEs3(encode({ a: 1 }), 'Zx!9q#r');
    expect(await scanSources(locked, [source('text', metadata)], { combinations: false })).toBeNull();
    expect(await scanSources(locked, [source('text', metadata)])).toBe('Zx!9q#r');
  });

  it('runs the two passes separately, so the pieces of a first (quick) pass can be reused by a second one without reading the files again', async () => {
    // textRuns (the 'dll' kind) only keeps runs of 4+ characters, so both pieces need to be that long.
    const locked = await encryptEs3(encode({ a: 1 }), 'Zx!9q#rZ');
    const metadata = source('dll', joinBytes(...['alpha', 'Zx!9', 'beta', 'q#rZ', 'gamma'].map(utf16)));

    const singles = await scanSingles(locked, [metadata]);
    expect(singles.password).toBeNull(); // the password needs two of them put together
    expect(singles.pieces.sort()).toEqual(['Zx!9', 'q#rZ']);

    // The combinations pass takes the pieces directly: no GameSource, so nothing to read.
    expect(await scanCombinations(locked, singles.pieces)).toBe('Zx!9q#rZ');
    expect(await scanCombinations(locked, [])).toBeNull();

    // scanSources (both passes together) agrees.
    expect(await scanSources(locked, [metadata])).toBe('Zx!9q#rZ');
  });

  it('stops when asked, and reports its progress', async () => {
    const locked = await encryptEs3(encode({ a: 1 }), 'Zz-not-there-1');
    const words = joinBytes(...Array.from({ length: 200 }, (_, i) => utf16(`candidate${i}`)));
    const seen: number[] = [];
    expect(await scanSources(locked, [source('dll', words)], { onProgress: ({ tried }) => seen.push(tried) })).toBeNull();
    expect(seen[seen.length - 1]).toBe(200);
    const abort = new AbortController();
    abort.abort();
    const none: number[] = [];
    expect(await scanSources(locked, [source('dll', words)], { signal: abort.signal, onProgress: ({ tried }) => none.push(tried) })).toBeNull();
    expect(none).toEqual([]);
  });
});

describe('Naninovel saves', () => {
  const states: [string, string][] = [
    [
      'Naninovel.CustomVariableManager+GameState, Elringus.Naninovel.Runtime, Version=0.0.0.0',
      JSON.stringify({
        LocalVariables: [
          { name: 'Affection', scope: 0, value: { type: 1, stringValue: '', numericValue: 4, booleanValue: false } },
          { name: 'DoorOpen', scope: 0, value: { type: 2, stringValue: '', numericValue: 0, booleanValue: true } },
          { name: 'Mode', scope: 0, value: { type: 0, stringValue: 'Win', numericValue: 0, booleanValue: false } },
        ],
      }),
    ],
    ['Money.MoneyService+State, Assembly-CSharp', '{"balance":1099131,"min":0,"max":2147483647,"globalMult":1.0}'],
    ['Naninovel.UI.CustomUI+GameState, Elringus.Naninovel.Runtime', '{"Visible":false}'],
    ['Naninovel.UI.CustomUI+GameState, Elringus.Naninovel.Runtime', '{"Visible":true}'],
    ['Naninovel.ActorManager`4+GameState, X', '{"actorsJsonMap":{"keys":["A"],"values":[]}}'],
  ];
  const naninovel = {
    objectJsonMap: { keys: states.map(([key]) => key), values: states.map(([, value]) => value) },
    playbackSpot: { scriptPath: 'Main', lineIndex: 7, inlineIndex: 0 },
    playerRollbackAllowed: false,
    saveDateTime: '2026-09-18 10:22:08',
    thumbnailBase64: 'A'.repeat(3000),
    rollbackStackJson: '',
  };
  const text = JSON.stringify(naninovel);

  it('lists the story variables by name, then the values of the game states', () => {
    const save = parseJsonSave(text);
    expect(names(save)).toEqual([
      'Affection', 'DoorOpen', 'Mode',
      'Money.MoneyService+State.balance', 'Money.MoneyService+State.min', 'Money.MoneyService+State.max', 'Money.MoneyService+State.globalMult',
      'Naninovel.UI.CustomUI+GameState#1.Visible', 'Naninovel.UI.CustomUI+GameState#2.Visible',
    ]);
    expect(variable(save, 'Affection')).toMatchObject({ type: 'Number', value: 4, editable: 'number' });
    expect(variable(save, 'DoorOpen')).toMatchObject({ type: 'Boolean', value: true, editable: 'boolean' });
    expect(variable(save, 'Mode')).toMatchObject({ type: 'String', value: 'Win', editable: 'string' });
  });

  it('edits a story variable and a state value inside their JSON text', () => {
    const save = parseJsonSave(text);
    let edited = set(save, variable(save, 'Affection'), 99);
    edited = set(edited, variable(edited, 'Money.MoneyService+State.balance'), 5000000);
    edited = set(edited, variable(edited, 'DoorOpen'), false);
    const out = JSON.parse(serializeJsonSave(edited));
    expect(out.objectJsonMap.values[1]).toBe('{"balance":5000000,"min":0,"max":2147483647,"globalMult":1.0}'); // 1.0 stays
    expect(JSON.parse(out.objectJsonMap.values[0]).LocalVariables.map((v: any) => v.value)).toEqual([
      { type: 1, stringValue: '', numericValue: 99, booleanValue: false },
      { type: 2, stringValue: '', numericValue: 0, booleanValue: false },
      { type: 0, stringValue: 'Win', numericValue: 0, booleanValue: false },
    ]);
    expect(out.playbackSpot).toEqual(naninovel.playbackSpot);
    expect(out.thumbnailBase64).toBe(naninovel.thumbnailBase64);
  });

  it('opens .nson files (JSON deflated without a header) and writes them the same way', async () => {
    const packed = await pipe(new TextEncoder().encode('\uFEFF' + text), new CompressionStream('deflate-raw'));
    const save = await parseJsonBytes(packed);
    expect(save).toMatchObject({ compression: 'deflate', bom: true });
    expect(await serializeJsonBytes(save)).toBe(packed);
    const out = await serializeJsonBytes(set(save, variable(save, 'Affection'), 7));
    const back = await parseJsonBytes(out);
    expect(back.compression).toBe('deflate');
    expect(variable(back, 'Affection').value).toBe(7);
    const inflated = await pipe(out, new DecompressionStream('deflate-raw'));
    expect([inflated[0], inflated[1], inflated[2]]).toEqual([0xef, 0xbb, 0xbf]);
  });
});

// Real saves dropped into save_files/ (git-ignored): .json, Naninovel's .nson, Easy Save's .es3 and Unity .bytes.
// An encrypted one opens with the key in `<file>.key` next to it, when there is one.
const dir = join(process.cwd(), 'save_files');
const realSaves = existsSync(dir) ? readdirSync(dir).filter((f) => /\.(json|nson|es3|bytes)$/i.test(f)) : [];
const keyFor = (file: string) => (existsSync(join(dir, `${file}.key`)) ? readFileSync(join(dir, `${file}.key`), 'utf8').trim() : undefined);

describe.skipIf(realSaves.length === 0)('real JSON saves', () => {
  it.each(realSaves)('%s: writes back unchanged, and an edit changes only that value', async (file) => {
    const bytes = new Uint8Array(readFileSync(join(dir, file)));
    // A save locked with a password the app can't find is asked for in the app.
    const password = keyFor(file);
    const save = await parseJsonBytes(bytes, { password }).catch((error) => (error instanceof PasswordRequiredError ? null : Promise.reject(error)));
    if (!save) return;
    expect(await serializeJsonBytes(save)).toEqual(bytes);

    const target = jsonFormat.namedVariables!(save).find((v) => v.node.editable === 'number');
    if (!target) return;
    const value = target.node.value as number;
    const edited = set(save, target.node, value + 1);
    const before = save.doc.text;
    const after = edited.doc.text;
    // Everything but the one number is the same text: find the part that differs.
    let start = 0;
    while (start < before.length && before[start] === after[start]) start++;
    let endBefore = before.length;
    let endAfter = after.length;
    while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
      endBefore--;
      endAfter--;
    }
    expect(before.slice(start, endBefore).length).toBeLessThan(25);
    expect(after.slice(start, endAfter).length).toBeLessThan(25);
    const back = await parseJsonBytes(await serializeJsonBytes(edited), { password });
    expect(variable(back, target.name).value).toBe(value + 1);
    const reverted = set(edited, variable(edited, target.name), value);
    expect(serializeJsonSave(reverted)).toBe(serializeJsonSave(save));
    expect(await serializeJsonBytes(reverted)).toEqual(bytes); // encrypted again exactly as the file was
  });
});
