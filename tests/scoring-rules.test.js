/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */
/**
 * The scoring rules added in 0.5.0: accents, bracketed notes, a leading article, British and
 * American spelling, spaces and hyphens, and singular/plural. Each applies to the answer key and
 * to the guesses alike.
 * Run: node --test   (or: npm test)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreRow, normalizationRules, matchingRules } from '../src/index.js';

const rank = (candidate, answers, pos = 'noun') => scoreRow([candidate], { targetId: 'T', pos, answers }).rank;

test('the scoring steps run in the documented order', () => {
  assert.deepEqual(normalizationRules.map((r) => r.id), [
    'lowercase',
    'fold-accents',
    'drop-bracketed-note',
    'strip-punctuation',
    'collapse-whitespace',
    'drop-leading-article',
    'british-american',
    'verb-infinitive',
    'ignore-spaces'
  ]);
  assert.deepEqual(matchingRules.map((r) => r.id), ['singular-plural']);
});

test('accents are ignored', () => {
  assert.equal(rank('fiance', ['fiancé']), 1);
  assert.equal(rank('coup d’état', ["coup d'etat"]), 1);
  assert.equal(rank('Ångström', ['angstrom']), 1);
  assert.equal(rank('encyclopaedia', ['encyclopædia']), 1);
  assert.equal(rank('fiancee', ['fiancé']), null);
});

test('a bracketed note is ignored, and only removed, never read', () => {
  assert.equal(rank('Mercury (planet)', ['Mercury']), 1);
  assert.equal(rank('you (plural)', ['you']), 1);
  assert.equal(rank('to export [computer]', ['to export'], 'action'), 1);
  assert.equal(rank('planet (Mercury)', ['Mercury']), null);
});

test('a leading a, an or the is ignored, on both sides', () => {
  assert.equal(rank('a long time ago', ['long time ago']), 1);
  assert.equal(rank('Nordic countries', ['The Nordic countries']), 1);
  assert.equal(rank('an apple', ['apple']), 1);
  assert.equal(rank('a', ['a']), 1); // a lone article stays
  assert.equal(rank('theatre', ['atre']), null); // only a whole word is an article
});

test('British and American spellings compare as one', () => {
  assert.equal(rank('colored pencil', ['coloured pencil']), 1);
  assert.equal(rank('job center', ['jobcentre']), 1);
  assert.equal(rank('donut', ['doughnut']), 1);
  assert.equal(rank('to evangelize', ['to evangelise'], 'action'), 1);
  assert.equal(rank('organization', ['organisation']), 1);
  assert.equal(rank('anemia', ['anaemia']), 1);
  assert.equal(rank('gray', ['grey']), 1);
  // Exceptions keep words apart that only look like a pattern.
  assert.equal(rank('for', ['four']), null);
  assert.equal(rank('hor', ['hour']), null);
  assert.equal(rank('to', ['toe']), null);
});

test('spaces and hyphens inside an answer are ignored', () => {
  assert.equal(rank('fish bone', ['fishbone']), 1);
  assert.equal(rank('fish-bone', ['fishbone']), 1);
  assert.equal(rank('life jacket', ['life-jacket']), 1);
  assert.equal(rank('all-knowing', ['all knowing'], 'description'), 1);
  assert.equal(rank('recover', ['re-cover']), 1); // the accepted side effect
  assert.equal(rank('to break', ['to break'], 'action'), 1);
  assert.equal(rank('break', ['to break'], 'action'), 1);
});

test('singular and plural count as the same, on the last word, both ways', () => {
  assert.equal(rank('rubber glove', ['rubber gloves']), 1);
  assert.equal(rank('scales', ['scale']), 1);
  assert.equal(rank('boxes', ['box']), 1);
  assert.equal(rank('berries', ['berry']), 1);
  assert.equal(rank('berry', ['berries']), 1);
  assert.equal(rank('read maps', ['to read map'], 'action'), 1);
  assert.equal(rank('cheer', ['cheers']), 1); // accepted although the meaning differs
  assert.equal(rank('gloves rubber', ['rubber glove']), null); // only the last word
  assert.equal(rank('mice', ['mouse']), null); // only regular plurals
});

test('the comparison forms are reported without spaces, plural forms included', () => {
  const r = scoreRow(['Ice-cream', 'x'], { targetId: 'T', pos: 'noun', answers: ['ice cream'] });
  assert.equal(r.rank, 1);
  assert.deepEqual(r.normalizedCandidates, ['icecream', 'x']);
  assert.ok(r.acceptedAnswers.includes('icecream'));
  assert.ok(r.acceptedAnswers.includes('icecreams'));
});
