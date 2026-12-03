/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */
/**
 * How the kit reads a spelling: from `spellingCode` (exports since 2026-12-02) or `code` (older
 * ones), and past its kerning marks, except in the 2026-05-23 snapshot, whose sets were frozen
 * while a kerned spelling did not parse.
 *
 * Run: node --test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDataset, loadKit, withoutKerningMarks } from '../src/index.js';

const tables = { modifiers: { entries: [], conditionalExceptions: [] }, indicators: { entries: [] } };
const entries = [
  { id: 1, spellingCode: 'B100/AK:1.5/B200', gloss: 'word one' },
  { id: 2, spellingCode: 'B100/B300', gloss: 'word two' },
  { id: 100, spellingCode: 'C8:0,8', gloss: 'glyph', isChar: true }
];
const targetsOf = (dataset) => dataset.getEligibleTargets().map((t) => `${t.targetId} ${t.spelling}`);

test('an export that gives the spelling under spellingCode has targets', () => {
  const dataset = createDataset({ entries, ...tables });
  assert.deepEqual(targetsOf(dataset), ['B1 B100/B200', 'B2 B100/B300']);
});

test('the older key code is read the same way', () => {
  const old = entries.map(({ spellingCode, ...rest }) => ({ ...rest, code: spellingCode }));
  assert.deepEqual(targetsOf(createDataset({ entries: old, ...tables })), ['B1 B100/B200', 'B2 B100/B300']);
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

test('with skipKerningMarks off, a kerned word is neither a target nor found', () => {
  const dataset = createDataset({ entries, ...tables, skipKerningMarks: false });
  assert.deepEqual(targetsOf(dataset), ['B2 B100/B300']);
  assert.deepEqual(dataset.findBySpelling('B100/B200'), []);
  assert.throws(() => dataset.buildContextFromSpelling('B100/AK:3/B200'), /Not a B-code word spelling/);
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

test('loadKit reads the 2026-05-23 snapshot as its sets were frozen: kerned words stay out', async () => {
  const kit = await loadKit();
  const targets = kit.dataset.getEligibleTargets();
  assert.equal(targets.length, 4186);
  assert.equal(kit.dataset.getEntry('B1170').spelling, 'B313/RK:-2/B516/B1162');
  assert.ok(!targets.some((t) => t.targetId === 'B1170'));
});

test('loadKit reads any other snapshot past its kerning marks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'blissbench-'));
  try {
    const sourcePath = join(dir, 'export.json');
    await writeFile(sourcePath, JSON.stringify({ data: entries }), 'utf8');
    const kit = await loadKit({ sourcePath });
    assert.deepEqual(targetsOf(kit.dataset), ['B1 B100/B200', 'B2 B100/B300']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
