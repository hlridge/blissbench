/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */
/**
 * blissbench: the shared, frozen benchmark kit.
 *
 * Public surface. Two halves of the contract live here:
 *   - eligibility rules  ("what we test")   -> eligibilityRules, evaluateEligibility
 *   - scoring rules       ("how we score")  -> normalizationRules, metrics, scoreRow
 * plus the query layer used to build context.
 *
 * Typical use:
 *   import { loadKit } from 'blissbench';
 *   const kit = await loadKit();                  // reads bundled data/
 *   for (const t of kit.dataset.getEligibleTargets()) {
 *     // buildContext() is the leak-free, blessed path: spelling + curated modifiers
 *     // + curated indicators + subword helpers + siblings (no target-private data).
 *     const ctx = kit.dataset.buildContext(t.targetId);
 *     // ...build YOUR prompt from ctx, call YOUR model, emit a submission row...
 *   }
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createDataset } from './query/dataset.js';

export const KIT_VERSION = '0.4.0';

const KIT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const paths = {
  root: KIT_ROOT,
  data: resolve(KIT_ROOT, 'data'),
  defaultSource: resolve(KIT_ROOT, 'data/blissary-bliss-dictionary-export-2026-05-23.json'),
  modifiers: resolve(KIT_ROOT, 'data/modifiers.json'),
  indicators: resolve(KIT_ROOT, 'data/indicators.json')
};

// The 2026-05-23 snapshot, which the published sets were built from (data/manifest.json). Its
// sets were frozen while a spelling with a kerning mark did not parse, which left its 168 kerned
// words out of the sets and out of every context, so it is still read that way. Every other
// snapshot is read past its kerning marks (see createDataset's skipKerningMarks).
const SNAPSHOT_2026_05_23_SHA256 = 'b54a1ec3bf215f3d85de3a44daf0f6de4fda173d7d74707ad787fe5e6ecfa164';

const readJson = async (filePath) => JSON.parse(await readFile(filePath, 'utf8'));

/**
 * Load the bundled dataset + modifier reference into a ready dataset.
 * Override `sourcePath`/`modifiersPath` to point at a different snapshot.
 */
export const loadKit = async (options = {}) => {
  const sourcePath = options.sourcePath || paths.defaultSource;
  const modifiersPath = options.modifiersPath || paths.modifiers;
  const indicatorsPath = options.indicatorsPath || paths.indicators;
  const sourceBuffer = await readFile(sourcePath);
  const source = JSON.parse(sourceBuffer.toString('utf8'));
  const modifiers = await readJson(modifiersPath);
  const indicators = await readJson(indicatorsPath);
  const entries = Array.isArray(source) ? source : source.data;
  if (!Array.isArray(entries)) {
    throw new Error(`Expected ${sourcePath} to be an array or an object with a "data" array.`);
  }
  const sourceSha256 = createHash('sha256').update(sourceBuffer).digest('hex');
  const skipKerningMarks = sourceSha256 !== SNAPSHOT_2026_05_23_SHA256;
  const dataset = createDataset({ entries, modifiers, indicators, skipKerningMarks });
  return {
    dataset,
    modifiers,
    indicators,
    source: { path: sourcePath, license: source.license, attribution: source.attribution },
    version: KIT_VERSION
  };
};

export { createDataset } from './query/dataset.js';
export {
  eligibilityRules,
  evaluateEligibility
} from './rules/eligibility-rules.js';
export {
  normalizationRules,
  answerKeyRules,
  metrics,
  scoreRow,
  summarizeScores,
  isVerbPartOfSpeech
} from './rules/scoring-rules.js';
export { createReport, formatReport } from './report.js';
export { buildRunRecord, writeRunRecord, recordRun, runRecordBaseName } from './lib/run-record.js';
export {
  parseBCodeWord,
  normalizeSpelling,
  buildContiguousSpans,
  isBCodeWordSpelling
} from './lib/bcode.js';
export {
  getAnswers,
  getAnswerKey,
  getExplanation,
  normalizeRawEntry,
  withoutKerningMarks
} from './lib/entry.js';
export { expandAnswerKey, needsCuration, DIALECT_PAIRS } from './rules/answer-aliases.js';
export { CURATED_ALIASES, CURATION_META } from './rules/answer-alias-curation.js';
export {
  findModifierMatches,
  findLeadingModifierRun,
  findFullModifierMatch,
  setModifierReference
} from './modifiers/match.js';
