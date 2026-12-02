/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */
/**
 * The word flag is read per export: a snapshot that flags words (`isWord`) keeps its own flags,
 * and with them its frozen target set; an export that flags none, as the dictionary's exports no
 * longer do, makes a word of every entry that is not a character.
 *
 * Run: node --test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDataset, normalizeRawEntry } from '../src/index.js';

const tables = { modifiers: { entries: [], conditionalExceptions: [] }, indicators: { entries: [] } };
const targetIds = (entries) =>
  createDataset({ entries, ...tables }).getEligibleTargets().map((t) => t.targetId);

test('an export without the word flag makes a word of every entry that is not a character', () => {
  const ids = targetIds([
    { id: 1, code: 'B100/B200', gloss: 'word one' },
    { id: 2, code: 'B100/B300', gloss: 'word two' },
    { id: 100, code: 'C8:0,8', gloss: 'glyph', isChar: true }
  ]);
  assert.deepEqual(ids, ['B1', 'B2']);
});

test('an export that flags words keeps its flags: an entry it leaves unflagged is no target', () => {
  const ids = targetIds([
    { id: 1, code: 'B100/B200', gloss: 'word one', isWord: true },
    { id: 2, code: 'B100/B300', gloss: 'word two' }
  ]);
  assert.deepEqual(ids, ['B1']);
});

test('normalizeRawEntry reads the flag unless told the export has none', () => {
  const raw = { id: 1, code: 'B100/B200', gloss: 'word' };
  assert.equal(normalizeRawEntry(raw).isWord, false);
  assert.equal(normalizeRawEntry({ ...raw, isWord: true }).isWord, true);
  assert.equal(normalizeRawEntry(raw, { flagsWords: false }).isWord, true);
  assert.equal(normalizeRawEntry({ ...raw, isChar: true }, { flagsWords: false }).isWord, false);
});
