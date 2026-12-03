/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */
/**
 * How the kit reads a spelling: from `spellingCode` (exports since 2026-12-02) or `code` (older
 * ones), and past its layout marks: kerning marks between characters ("RK:-2", "AK:1.5") and
 * the "^" after a character, which places an indicator. Neither changes what a word means.
 *
 * Run: node --test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createDataset,
  loadKit,
  spellingOfRawEntry,
  withoutKerningMarks,
  withoutLayoutMarks
} from '../src/index.js';

// B86 and B97 are indicators here, so the words that carry them are words, not compound characters.
const tables = {
  modifiers: { entries: [], conditionalExceptions: [] },
  indicators: {
    entries: [
      { code: 'B86', group: 'Adjectival', name: 'description', purpose: 'description' },
      { code: 'B97', group: 'Nominal', name: 'thing', purpose: 'concrete thing' }
    ]
  }
};
const entries = [
  { id: 1, spellingCode: 'B100/AK:1.5/B200', gloss: 'word one' },
  { id: 2, spellingCode: 'B100/B300', gloss: 'word two' },
  { id: 3, spellingCode: 'B400/B500;B86^', gloss: 'word three' },
  { id: 4, spellingCode: 'B600;B97^/B700', gloss: 'word four' },
  { id: 100, spellingCode: 'C8:0,8', gloss: 'glyph', isChar: true }
];
const expectedTargets = ['B1 B100/B200', 'B2 B100/B300', 'B3 B400/B500;B86', 'B4 B600;B97/B700'];
const targetsOf = (dataset) => dataset.getEligibleTargets().map((t) => `${t.targetId} ${t.spelling}`);

test('an export that gives the spelling under spellingCode has targets', () => {
  const dataset = createDataset({ entries, ...tables });
  assert.deepEqual(targetsOf(dataset), expectedTargets);
});

test('the older key code is read the same way', () => {
  const old = entries.map(({ spellingCode, ...rest }) => ({ ...rest, code: spellingCode }));
  assert.deepEqual(targetsOf(createDataset({ entries: old, ...tables })), expectedTargets);
});

test('a kerned word is found by its spelling, with or without the marks', () => {
  const dataset = createDataset({ entries, ...tables });
  const ids = (found) => found.map((e) => e.id);
  assert.deepEqual(ids(dataset.findBySpelling('B100/B200')), ['B1']);
  assert.deepEqual(ids(dataset.findBySpelling('B100/RK:-2/B200')), ['B1']);
  assert.deepEqual(ids(dataset.findByBaseSpelling('B100/AK:1.5/B200')), ['B1']);
  assert.deepEqual(
    dataset.buildContextFromSpelling('B100/AK:3/B200').exactMatch.map((e) => e.id),
    ['B1']
  );
});

test('a word with a ^ is found by its spelling, with or without the mark', () => {
  const dataset = createDataset({ entries, ...tables });
  const ids = (found) => found.map((e) => e.id);
  assert.deepEqual(ids(dataset.findBySpelling('B400/B500;B86')), ['B3']);
  assert.deepEqual(ids(dataset.findBySpelling('B400/B500;B86^')), ['B3']);
  assert.deepEqual(ids(dataset.findByBaseSpelling('B600^/B700')), ['B4']);
  assert.deepEqual(
    dataset.buildContextFromSpelling('B600;B97^/B700').exactMatch.map((e) => e.id),
    ['B4']
  );
});

test('a context never shows a layout mark', () => {
  const dataset = createDataset({ entries, ...tables });
  for (const id of ['B1', 'B3', 'B4']) {
    const text = JSON.stringify(dataset.buildContext(id));
    assert.ok(!/\^|AK:|RK:/.test(text), `${id}: ${text}`);
  }
});

test('withoutKerningMarks drops the marks and leaves everything else as given', () => {
  assert.equal(withoutKerningMarks('B313/RK:-2/B516/B1162'), 'B313/B516/B1162');
  assert.equal(withoutKerningMarks('B1/AK:.5/B2;;B81'), 'B1/B2;;B81');
  assert.equal(withoutKerningMarks('B1/ak:+2/B2'), 'B1/B2');
  assert.equal(withoutKerningMarks('B100/B200;;B81'), 'B100/B200;;B81');
  assert.equal(withoutKerningMarks('C8:0,8;DOT:4,12'), 'C8:0,8;DOT:4,12');
  assert.equal(withoutKerningMarks('B1/AK:x/B2'), 'B1/AK:x/B2');
  assert.equal(withoutKerningMarks(undefined), undefined);
});

test('withoutLayoutMarks also drops a ^ that ends a character', () => {
  assert.equal(withoutLayoutMarks('B100/B513^'), 'B100/B513');
  assert.equal(withoutLayoutMarks('B158/B655;B86^'), 'B158/B655;B86');
  assert.equal(withoutLayoutMarks('B402;B97^/B288'), 'B402;B97/B288');
  assert.equal(withoutLayoutMarks('B1^;B86/B2'), 'B1;B86/B2');
  assert.equal(withoutLayoutMarks('B313/AK:0/B516^/B1162'), 'B313/B516/B1162');
  assert.equal(withoutLayoutMarks('B100/B200;;B81'), 'B100/B200;;B81');
  assert.equal(withoutLayoutMarks('C8:0,8;DOT:4,12'), 'C8:0,8;DOT:4,12');
  assert.equal(withoutLayoutMarks(undefined), undefined);
});

test('spellingOfRawEntry reads spellingCode, else code, past the layout marks', () => {
  assert.equal(spellingOfRawEntry({ spellingCode: 'B100/B513^', code: 'B9' }), 'B100/B513');
  assert.equal(spellingOfRawEntry({ code: 'B313/RK:-2/B516' }), 'B313/B516');
  assert.equal(spellingOfRawEntry({}), undefined);
});

test('loadKit reads the pinned snapshot past its layout marks: kerned and ^ words are targets', async () => {
  const kit = await loadKit();
  const ids = new Set(kit.dataset.getEligibleTargets().map((t) => t.targetId));
  assert.equal(kit.dataset.getEntry('B1170').spelling, 'B313/B516/B1162'); // B313/AK:0/B516/B1162
  assert.equal(kit.dataset.getEntry('B1212').spelling, 'B100/B513'); // B100/B513^
  assert.equal(kit.dataset.getEntry('B2175').spelling, 'B402;B97/B288'); // B402;B97^/B288
  for (const id of ['B1170', 'B1212', 'B1581', 'B2175']) assert.ok(ids.has(id), id);
});

test('loadKit reads another snapshot the same way', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'blissbench-'));
  try {
    const sourcePath = join(dir, 'export.json');
    await writeFile(sourcePath, JSON.stringify({ data: entries }), 'utf8');
    const kit = await loadKit({ sourcePath });
    assert.deepEqual(targetsOf(kit.dataset), expectedTargets);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
