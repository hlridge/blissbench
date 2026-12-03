/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */
/**
 * Dataset & querying layer.
 *
 * Environment-agnostic: give it the raw entry array and the modifier reference,
 * get back an indexed dataset with efficient lookups. File loading lives in
 * src/index.js (loadKit) so this module stays pure and testable.
 *
 * This is the surface used to ASSEMBLE context however the caller likes, the kit
 * does not dictate prompt shape, only provides the building blocks.
 */
import {
  parseBCodeWord,
  normalizeSpelling
} from '../lib/bcode.js';
import {
  normalizeRawEntry,
  withoutKerningMarks,
  getAnswers,
  getAnswerKey,
  getExplanation
} from '../lib/entry.js';
import { evaluateEligibility } from '../rules/eligibility-rules.js';
import {
  setModifierReference,
  findModifierMatches,
  findLeadingModifierRun,
  findFullModifierMatch
} from '../modifiers/match.js';

const canonicalSpellingsOf = (entry) => {
  const spellings = [entry.id];
  try {
    spellings.push(normalizeSpelling(entry.spelling));
  } catch {
    // shape/primitive codes are not word spellings; addressable only by B{id}
  }
  return [...new Set(spellings)];
};

// Base-character sequence of a spelling: each character's `baseSpelling` joined,
// with ALL indicators stripped: both the true-character sense markers
// (;B97 concrete / ;B6436 abstract) and word-level grammatical indicators
// (;;B81 action, ;;B86 description, ...). This is the key for indicator-AGNOSTIC
// subword/helper matching: "to murder" and "murder" share base B206/B259/B532.
// Returns null for shape/primitive codes that are not B-code word spellings.
const baseArrayOf = (spelling) => {
  try {
    return parseBCodeWord(spelling).characters.map((c) => c.baseSpelling);
  } catch {
    return null;
  }
};

const baseSequenceOf = (spelling) => {
  const arr = baseArrayOf(spelling);
  return arr ? arr.join('/') : null;
};

// --- Neighbour helpers (the third match group: shared-affix words) -----------
// Longest-shared-affix model: a shared-START neighbour shares a leading run with
// the target then diverges/extends by at most MAX_START_TAIL glyphs; a shared-END
// neighbour shares a trailing run with a head of at most MAX_END_HEAD glyphs. The
// bounds keep neighbours "near" the target; see docs/DECISIONS.md "Neighbours".
const MAX_START_TAIL = 3;
const MAX_END_HEAD = 2;
// buildContext keeps only the top neighbours of each group (the full, uncapped
// set is always available via neighboursOf). Neighbours are sorted deepest-shared
// first, so this keeps essentially all high-signal matches and trims the long
// single-glyph tail; an `omitted` count makes the truncation explicit, not silent.
const NEIGHBOUR_CONTEXT_LIMIT = 8;

const commonPrefixLen = (a, b) => {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a[i] === b[i]) i += 1;
  return i;
};

const commonSuffixLen = (a, b) => {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a[a.length - 1 - i] === b[b.length - 1 - i]) i += 1;
  return i;
};

// Every contiguous span (incl. the full word) of a base array, as joined strings.
// A neighbour whose base is in this set is a subword (any span) or the target's
// sibling (the full span), excluded so the three match groups stay disjoint.
const spanBaseSet = (baseArr) => {
  const set = new Set();
  for (let start = 0; start < baseArr.length; start += 1) {
    for (let end = start + 1; end <= baseArr.length; end += 1) {
      set.add(baseArr.slice(start, end).join('/'));
    }
  }
  return set;
};

/**
 * @param {object} options
 * @param {boolean} [options.skipKerningMarks=true] - read every spelling, the entries' and the
 *   caller's, without its kerning marks. Off, a kerned spelling does not parse, so its word is
 *   neither a target nor a related word: how the snapshot of the published sets was read
 *   (loadKit turns it off for that snapshot only).
 */
export const createDataset = ({ entries, modifiers, indicators, skipKerningMarks = true }) => {
  setModifierReference(modifiers);
  const readSpelling = (spelling) => (skipKerningMarks ? withoutKerningMarks(spelling) : spelling);
  // Curated indicator meaning (authoritative; NOT the dictionary gloss).
  const indicatorByCode = new Map(((indicators && indicators.entries) || []).map((e) => [e.code, e]));

  // A `;`-attached code that is NOT a curated indicator is a SUB-CHARACTER glyph
  // (composition/derivation, e.g. "change" B213 = "B423;B695" = life + water), which makes
  // the entry an atomic character. Curated indicators (;B97 concrete, ;B81 action, …) are
  // diacritics, not sub-glyphs. We classify by the indicator SET, never by the isChar/isWord
  // flags (unreliable in the snapshot: contradictory or missing on hundreds of entries).
  const hasSubglyphDerivation = (spelling) => {
    try {
      return parseBCodeWord(spelling).characters.some((c) =>
        c.indicators.some((code) => !indicatorByCode.has(code))
      );
    } catch {
      return false;
    }
  };
  // The full spelling to SHOW for an entry: base glyphs with their indicators kept inline
  // (e.g. "B655;B97" = the concrete "clock" reading of "time" B655), so a helper found by
  // the indicator-AGNOSTIC search still carries the exact spelling its gloss refers to. An
  // atomic character (sub-glyph derivation, or a shape-primitive code) shows as its own id.
  const spellingOf = (entry) => {
    if (hasSubglyphDerivation(entry.spelling)) return entry.id;
    try {
      return normalizeSpelling(entry.spelling);
    } catch {
      return entry.id;
    }
  };
  // The indicator-STRIPPED base-glyph sequence of an entry (the indicator-agnostic
  // search key). Mirrors spellingOf's fallback exactly: an atomic character (sub-glyph
  // derivation or shape-primitive code) has no decomposable spelling, so it shows as
  // its own id — identical to its spelling. So spelling === baseSpelling whenever there
  // are no indicators to strip (and both equal the id for an atomic glyph).
  const baseSpellingOf = (entry) => {
    if (hasSubglyphDerivation(entry.spelling)) return entry.id;
    try {
      return baseSequenceOf(entry.spelling) || entry.id;
    } catch {
      return entry.id;
    }
  };

  // The word flag is read per export, not per entry: a snapshot that flags words leaves the flag
  // off the entries it does not count as words, so only an export that flags none at all (as the
  // dictionary's exports no longer do) makes a word of every entry that is not a character.
  const flagsWords = entries.some((raw) => raw.isWord !== undefined);
  const normalized = entries.map((raw) => normalizeRawEntry(raw, { flagsWords, skipKerningMarks }));
  const byId = new Map();
  const bySpelling = new Map();
  const byBaseSpelling = new Map();
  // Neighbour indexes (preferred-only): first/last BASE glyph -> [{ entry, baseArr }].
  const byLeadingBaseChar = new Map();
  const byTrailingBaseChar = new Map();

  const pushTo = (map, key, entry) => {
    if (!key) return;
    const bucket = map.get(key) || [];
    bucket.push(entry);
    map.set(key, bucket);
  };

  for (const entry of normalized) {
    byId.set(entry.id, entry);
    // Non-preferred entries are deprecated/alternative spellings. Never offer them
    // as helper subwords or indicator meanings (rule: exclude-non-preferred applies
    // to HELP subjects too, not just targets).
    if (entry.isNonPreferred) continue;
    for (const spelling of canonicalSpellingsOf(entry)) {
      pushTo(bySpelling, spelling, entry);
    }
    // Indicator-AGNOSTIC index. Addressable by id AND by glyph sequence (so grammatical/
    // sense variants of the same glyphs match regardless of indicators). A composite
    // CHARACTER (sub-glyph derivation, §17) is atomic — its sequence is just its own id, so
    // "change" (B423;B695) never lands in the "B423" (life) bucket; only real glyph
    // sequences decompose. A Set dedups when id and sequence coincide.
    const cleanBase = hasSubglyphDerivation(entry.spelling) ? null : baseArrayOf(entry.spelling);
    const baseArr = cleanBase && cleanBase.length ? cleanBase : [entry.id];
    for (const key of new Set([entry.id, baseArr.join('/')])) {
      pushTo(byBaseSpelling, key, entry);
    }
    // Neighbour indexes: bucket by first/last glyph so shared-affix lookups only scan words
    // sharing the target's leading/trailing glyph. Only real glyph sequences are neighbour
    // candidates (a composite character or a shape-primitive code is not a neighbour-word).
    if (cleanBase && cleanBase.length > 0) {
      pushTo(byLeadingBaseChar, cleanBase[0], { entry, baseArr: cleanBase });
      pushTo(byTrailingBaseChar, cleanBase[cleanBase.length - 1], { entry, baseArr: cleanBase });
    }
  }

  const resolveId = (idOrCode) => {
    if (idOrCode && typeof idOrCode === 'object') return idOrCode.id;
    const value = `${idOrCode}`.trim();
    if (/^\d+$/.test(value)) return `B${Number(value)}`;
    if (/^B\d+$/i.test(value)) return `B${Number(value.slice(1))}`;
    return value;
  };

  const getEntry = (idOrCode) => byId.get(resolveId(idOrCode)) || null;

  const findBySpelling = (spelling) => {
    try {
      return bySpelling.get(normalizeSpelling(readSpelling(spelling))) || [];
    } catch {
      return [];
    }
  };

  // Indicator-AGNOSTIC lookup: preferred entries whose BASE character sequence
  // matches `spelling` ignoring all indicators (sense + grammatical). So
  // findByBaseSpelling('B206/B259/B532') returns both the noun and the verb form.
  const findByBaseSpelling = (spelling) =>
    byBaseSpelling.get(baseSequenceOf(readSpelling(spelling))) || [];

  // A word's OWN indicators (curated meaning), so a helper that is the ACTION or
  // DESCRIPTION form is shown as such — "how its meaning came to be". Matching is
  // indicator-agnostic, so one base returns every indicator variant (fear / to fear /
  // afraid); this is what tells them apart, instead of inferring it from gloss wording.
  // A composite character contributes none (its `;`-glyph is a sub-part, not a diacritic),
  // and we never surface that sub-glyph as a bogus empty-meaning "indicator".
  const ownIndicators = (entry) => {
    if (hasSubglyphDerivation(entry.spelling)) return [];
    try {
      return indicatorsOf(entry.spelling);
    } catch {
      return [];
    }
  };

  const helperView = (entry) => ({
    id: entry.id,
    // The full spelling with its indicators kept (e.g. "B655;B97" for the concrete
    // "clock" reading of "time"), so a helper found by the indicator-agnostic search
    // still shows WHICH form it is, paired with the indicator-stripped base sequence
    // that search actually matched on. Equal when there's nothing to strip.
    spelling: spellingOf(entry),
    baseSpelling: baseSpellingOf(entry),
    gloss: entry.gloss,
    pos: entry.pos,
    indicators: ownIndicators(entry),
    answers: getAnswers(entry),
    explanation: getExplanation(entry)
  });

  // Distinct preferred entries sharing a base sequence, excluding the target,
  // as helper views. Shared by subwordsOf (per span) and siblingsOf (full word).
  const helpersForBase = (base, selfId) => {
    const seen = new Set();
    const helpers = [];
    for (const candidate of byBaseSpelling.get(base) || []) {
      if (candidate.id === selfId || seen.has(candidate.id)) continue;
      seen.add(candidate.id);
      helpers.push(helperView(candidate));
    }
    return helpers;
  };

  /**
   * Contiguous PROPER subwords of a target that exist as their own dictionary
   * entries. Matching is indicator-AGNOSTIC (on the base character sequence), so
   * a fragment matches grammatical/sense variants of those glyphs regardless of
   * indicators. The full word is excluded here (see siblingsOf); self is excluded.
   */
  const subwordSpansFor = (spelling, selfId) => {
    let chars;
    try {
      chars = parseBCodeWord(spelling).characters;
    } catch {
      return [];
    }
    const spans = [];
    for (let start = 0; start < chars.length; start += 1) {
      for (let end = start + 1; end <= chars.length; end += 1) {
        if (start === 0 && end === chars.length) continue; // proper subwords only
        const slice = chars.slice(start, end);
        // Both flavours of this contiguous span as it sits in the target: `spelling`
        // keeps each character's indicators, `baseSpelling` strips them (the key the
        // indicator-agnostic helper search matches on). Equal when the span has none.
        const baseSpelling = slice.map((c) => c.baseSpelling).join('/');
        const spelling = slice.map((c) => c.spelling).join('/');
        spans.push({ span: [start, end], spelling, baseSpelling, length: end - start, helpers: helpersForBase(baseSpelling, selfId) });
      }
    }
    return spans;
  };

  const subwordsOf = (idOrCode) => {
    const entry = getEntry(idOrCode);
    return entry ? subwordSpansFor(entry.spelling, entry.id) : [];
  };

  /**
   * Full-base inflectional/sense SIBLINGS: other entries whose ENTIRE base
   * sequence equals the target's, differing only by indicators (e.g. target
   * "to murder" B206/B259/B532;;B81 ↔ sibling "murder" B206/B259/B532, or
   * concrete X;B97 ↔ abstract X;B6436). Self excluded. Fair game as helpers.
   */
  const siblingHelpersFor = (spelling, selfId) => {
    const base = baseSequenceOf(spelling);
    return base ? helpersForBase(base, selfId) : [];
  };

  const siblingsOf = (idOrCode) => {
    const entry = getEntry(idOrCode);
    return entry ? siblingHelpersFor(entry.spelling, entry.id) : [];
  };

  // Neighbour view: a helper view PLUS how much it shares with the target (longest
  // shared affix, as a base-glyph sequence). Fair game like any helper: it is ANOTHER
  // preferred entry, never the target's own (sealed) data. Carries both spelling
  // flavours like every other entry — `spelling` (indicators kept), `baseSpelling`
  // (the indicator-agnostic key the affix match ran on).
  const neighbourView = (entry, sharedLen, sharedBaseSpelling) => ({
    id: entry.id,
    spelling: spellingOf(entry),
    baseSpelling: baseSpellingOf(entry),
    sharedLen,
    // The shared affix is the indicator-AGNOSTIC overlap: the two words may differ on
    // indicators within it, so there is no single full spelling for it — base-only.
    sharedBaseSpelling,
    gloss: entry.gloss,
    pos: entry.pos,
    indicators: ownIndicators(entry),
    answers: getAnswers(entry),
    explanation: getExplanation(entry)
  });

  const sortNeighbours = (found) =>
    found.sort(
      (a, b) =>
        b.sharedLen - a.sharedLen || // most-shared first
        a.total - b.total || // then the tightest match (fewest extra glyphs)
        a.entry.id.localeCompare(b.entry.id, 'en', { numeric: true }) // stable order
    );

  /**
   * SHARED-START neighbours: other preferred entries that share a leading run with
   * the target then diverge or extend (non-shared tail <= MAX_START_TAIL glyphs).
   * Matching is indicator-AGNOSTIC (base sequences). Disjoint from subwords and
   * siblings: any entry whose base is a contiguous span of the target is skipped.
   * Ordered most-shared-first (longest shared affix), then tightest, then by id.
   */
  const sharedStartFor = (spelling, selfId) => {
    const target = baseArrayOf(spelling);
    if (!target || target.length === 0) return [];
    const spans = spanBaseSet(target);
    const found = [];
    for (const { entry: candidate, baseArr } of byLeadingBaseChar.get(target[0]) || []) {
      if (candidate.id === selfId) continue;
      if (spans.has(baseArr.join('/'))) continue; // a subword span or the sibling
      const shared = commonPrefixLen(target, baseArr);
      const tail = baseArr.length - shared;
      if (tail < 1 || tail > MAX_START_TAIL) continue;
      found.push({ entry: candidate, sharedLen: shared, sharedBaseSpelling: target.slice(0, shared).join('/'), total: baseArr.length });
    }
    return sortNeighbours(found).map((f) => neighbourView(f.entry, f.sharedLen, f.sharedBaseSpelling));
  };

  const sharedStartOf = (idOrCode) => {
    const entry = getEntry(idOrCode);
    return entry ? sharedStartFor(entry.spelling, entry.id) : [];
  };

  /**
   * SHARED-END neighbours: other preferred entries that share a trailing run with
   * the target but lead with a different, short head (<= MAX_END_HEAD glyphs).
   * Indicator-agnostic; disjoint from subwords and siblings (see sharedStartOf).
   */
  const sharedEndFor = (spelling, selfId) => {
    const target = baseArrayOf(spelling);
    if (!target || target.length === 0) return [];
    const spans = spanBaseSet(target);
    const found = [];
    for (const { entry: candidate, baseArr } of byTrailingBaseChar.get(target[target.length - 1]) || []) {
      if (candidate.id === selfId) continue;
      if (spans.has(baseArr.join('/'))) continue;
      const shared = commonSuffixLen(target, baseArr);
      const head = baseArr.length - shared;
      if (head < 1 || head > MAX_END_HEAD) continue;
      found.push({ entry: candidate, sharedLen: shared, sharedBaseSpelling: target.slice(target.length - shared).join('/'), total: baseArr.length });
    }
    return sortNeighbours(found).map((f) => neighbourView(f.entry, f.sharedLen, f.sharedBaseSpelling));
  };

  const sharedEndOf = (idOrCode) => {
    const entry = getEntry(idOrCode);
    return entry ? sharedEndFor(entry.spelling, entry.id) : [];
  };

  /**
   * NEIGHBOURS: the third match group, bundling shared-start + shared-end. A
   * neighbour shares an AFFIX with the target (the same leading run of glyphs,
   * which often carries the head/classifier, or a shared tail) but is neither a
   * contiguous fragment (subword) nor a
   * same-base variant (sibling). Compositional evidence, especially for spellings
   * not in the snapshot, where subwords/siblings may be thin.
   */
  const neighboursFor = (spelling, selfId) => ({
    sharedStart: sharedStartFor(spelling, selfId),
    sharedEnd: sharedEndFor(spelling, selfId)
  });

  const neighboursOf = (idOrCode) => {
    const entry = getEntry(idOrCode);
    return entry ? neighboursFor(entry.spelling, entry.id) : { sharedStart: [], sharedEnd: [] };
  };

  // The buildContext view of neighbours: each group capped to the top `limit`
  // (deepest-shared first), plus how many were omitted. `limit` is supplied by
  // assembleBlocks (defaulting to NEIGHBOUR_CONTEXT_LIMIT); callers can widen or
  // narrow it per build via the `neighbourLimit` option.
  const capNeighbours = ({ sharedStart, sharedEnd }, limit) => ({
    sharedStart: sharedStart.slice(0, limit),
    sharedEnd: sharedEnd.slice(0, limit),
    omitted: {
      sharedStart: Math.max(0, sharedStart.length - limit),
      sharedEnd: Math.max(0, sharedEnd.length - limit)
    }
  });

  /**
   * Decode the SHOWN neighbours: the dictionary words found inside each neighbour's
   * NON-SHARED portion (the glyph(s) that differ from the target), as single glyphs
   * AND multi-glyph contiguous sequences, exactly like subwords decode the target.
   * So a neighbour B1/B2/B5/B6 of target B1/B2/B3/B4 contributes B5, B6 and (if it is
   * a word) B5/B6, not just an opaque code. Deduped across neighbours, and excluding
   * any part the target's own subwords already explain, so nothing is repeated.
   * Leak-safe: every part is ANOTHER preferred entry (selfId is never offered); the
   * target's sealed gloss is untouched. Only the capped neighbours are decoded, so
   * the work is tiny: each non-shared part is <= MAX_START_TAIL / MAX_END_HEAD glyphs.
   */
  const legendFor = (spelling, selfId, capped) => {
    const targetSpans = spanBaseSet(baseArrayOf(spelling) || []); // already shown via subwords
    const seenPart = new Set();
    const legend = [];
    const harvest = (neighbours, side) => {
      for (const nb of neighbours) {
        const baseChars = (nb.baseSpelling || '').split('/').filter(Boolean);
        if (!baseChars.length) continue;
        // Per-character indicator-bearing forms, aligned 1:1 with baseChars (so a part
        // can be shown WITH its indicators, not just as a stripped key). Falls back to
        // the base glyphs when the full spelling can't be reparsed (atomic / shape codes).
        let spellingChars = baseChars;
        try {
          const parsed = parseBCodeWord(nb.spelling).characters.map((c) => c.spelling);
          if (parsed.length === baseChars.length) spellingChars = parsed;
        } catch {
          // keep spellingChars = baseChars
        }
        // The non-shared region (glyphs that differ from the target): the tail after the
        // shared prefix (start) or the head before the shared suffix (end).
        const lo = side === 'start' ? nb.sharedLen : 0;
        const hi = side === 'start' ? baseChars.length : baseChars.length - nb.sharedLen;
        // Every contiguous span inside that region, decoded into the words it contains.
        for (let s = lo; s < hi; s += 1) {
          for (let e = s + 1; e <= hi; e += 1) {
            const baseSpelling = baseChars.slice(s, e).join('/');
            if (targetSpans.has(baseSpelling) || seenPart.has(baseSpelling)) continue;
            seenPart.add(baseSpelling);
            const spelling = spellingChars.slice(s, e).join('/');
            for (const h of helpersForBase(baseSpelling, selfId)) {
              legend.push({ spelling, baseSpelling, length: e - s, id: h.id, gloss: h.gloss, pos: h.pos });
            }
          }
        }
      }
    };
    harvest(capped.sharedStart, 'start');
    harvest(capped.sharedEnd, 'end');
    // Longest sequences first (the most informative), then stable by base spelling + id.
    return legend.sort(
      (a, b) =>
        b.length - a.length ||
        a.baseSpelling.localeCompare(b.baseSpelling, 'en', { numeric: true }) ||
        a.id.localeCompare(b.id, 'en', { numeric: true })
    );
  };

  const modifiersOf = (spelling) => {
    const parsed = parseBCodeWord(readSpelling(spelling));
    return {
      matches: findModifierMatches(parsed),
      leadingRun: findLeadingModifierRun(parsed),
      full: findFullModifierMatch(parsed)
    };
  };

  /**
   * Indicators present in a spelling, resolved to their CURATED meaning
   * (data/indicators.json, the kit's authoritative reference, not the BCI-AV
   * dictionary, which under-explains indicators and mis-marks some).
   */
  const indicatorsOf = (spelling) => {
    const parsed = parseBCodeWord(readSpelling(spelling));
    return parsed.indicators.map((indicator) => {
      const ref = indicatorByCode.get(indicator.spelling);
      return {
        spelling: indicator.spelling,
        scope: indicator.scope,
        ...(indicator.characterIndex === undefined
          ? {}
          : { characterIndex: indicator.characterIndex }),
        name: ref ? ref.name : '',
        group: ref ? ref.group : '',
        purpose: ref ? ref.purpose : ''
      };
    });
  };

  // WARNING: a target's own derivationParts describe how THIS word was built
  // ("force + intensity"), a direct tell. Do not feed derivationOf(target) into a
  // prompt. Kept for inspection only; buildContext() never uses it.
  const derivationOf = (idOrCode) => {
    const entry = getEntry(idOrCode);
    if (!entry) return [];
    return entry.derivationParts.map((part) => ({
      id: part.id,
      code: part.code,
      gloss: part.gloss,
      bciAvId: part.bciAvId
    }));
  };

  // The shared building blocks for a spelling (modifiers / indicators / subwords /
  // siblings / neighbours). `selfId` is the entry excluded as its own helper, the
  // target's id for buildContext, or null for an arbitrary spelling with no "self".
  // `options.neighbourLimit` caps each neighbour group (default NEIGHBOUR_CONTEXT_LIMIT;
  // Infinity = all). Presentation-only — it never affects eligibility / answers / snapshot.
  const assembleBlocks = (spelling, selfId, { neighbourLimit = NEIGHBOUR_CONTEXT_LIMIT } = {}) => {
    const parsed = parseBCodeWord(spelling);
    // Normalize the knob: Infinity = all; any finite value is floored at 0; anything
    // else (NaN/garbage) falls back to the default. The legend is built from the capped
    // set below, so it shrinks/grows in lockstep with no extra work.
    const limit = neighbourLimit === Infinity
      ? Infinity
      : Number.isFinite(neighbourLimit) ? Math.max(0, Math.trunc(neighbourLimit)) : NEIGHBOUR_CONTEXT_LIMIT;
    const neighbours = capNeighbours(neighboursFor(spelling, selfId), limit);
    return {
      spelling,
      // The same word with all indicators stripped (the indicator-agnostic key the
      // subword/sibling/neighbour searches run on). Equal to `spelling` when there's
      // nothing to strip.
      baseSpelling: parsed.characters.map((c) => c.baseSpelling).join('/'),
      charCount: parsed.characters.length,
      // Pre-head operator sequences, each with two readings: `gloss` (the symbol's
      // own dictionary gloss, its recorded standalone sense, data-driven) and
      // `asPrefix` (how it reads when prefixing what follows, a list). `tier` (a
      // head-selection concern) is intentionally not surfaced: internal to the matcher.
      modifiers: findModifierMatches(parsed).map((m) => ({
        spelling: m.spelling,
        codes: m.codes,
        gloss: m.gloss,
        asPrefix: m.asPrefix,
        category: m.category,
        span: m.span
      })),
      indicators: indicatorsOf(spelling),
      subwords: subwordSpansFor(spelling, selfId).filter((s) => s.helpers.length > 0),
      siblings: siblingHelpersFor(spelling, selfId),
      // Third match group: shared-affix words (same leading run, which often carries
      // the head/classifier, or shared tail), capped per group with an `omitted`
      // count, full set via neighboursOf.
      neighbours,
      // Decoded parts of those neighbours: dictionary words inside each neighbour's
      // non-shared portion (single glyphs AND multi-glyph sequences, like subwords),
      // so the codes that differ from the target are not opaque. Deduped; leak-safe.
      legend: legendFor(spelling, selfId, neighbours)
    };
  };

  /**
   * Leak-free context for a TARGET (by id/code): the shared building blocks, with the
   * target's OWN entry sealed: excluded as its own helper/sibling, and none of its
   * gloss / explanation / derivation / part-of-speech is read. Anything in the target
   * entry could be a tell. This is the blessed benchmark path for building prompts.
   * `options.neighbourLimit` (default 8, `Infinity` = all) caps how many shared-affix
   * neighbours each group surfaces; it is presentation-only and never affects scoring.
   */
  const buildContext = (idOrCode, options = {}) => {
    const entry = getEntry(idOrCode);
    if (!entry) return null;
    return { targetId: entry.id, ...assembleBlocks(normalizeSpelling(entry.spelling), entry.id, options) };
  };

  /**
   * Context for an ARBITRARY raw spelling that need not be a dictionary entry: the
   * real goal: interpret an unseen Bliss word from its parts. Same building blocks as
   * buildContext, computed from the spelling alone (no "self" to seal), PLUS
   * `exactMatch`: known word(s) whose canonical spelling equals this one, empty when
   * the spelling is genuinely novel (a real interpretation, not just a lookup).
   * Throws if the input is not a B-code word spelling.
   */
  const buildContextFromSpelling = (rawSpelling, options = {}) => {
    let spelling;
    try {
      spelling = normalizeSpelling(readSpelling(rawSpelling));
    } catch {
      throw new Error(`Not a B-code word spelling: ${JSON.stringify(rawSpelling)}`);
    }
    const exactMatch = findBySpelling(spelling).map((e) => ({
      id: e.id,
      spelling: normalizeSpelling(e.spelling),
      baseSpelling: baseSpellingOf(e),
      pos: e.pos,
      gloss: e.gloss,
      answers: getAnswers(e),
      explanation: getExplanation(e)
    }));
    return { ...assembleBlocks(spelling, null, options), exactMatch };
  };

  const answerKeyOf = (idOrCode) => {
    const entry = getEntry(idOrCode);
    if (!entry) return null;
    return {
      targetId: entry.id,
      spelling: normalizeSpelling(entry.spelling),
      pos: entry.pos,
      answers: getAnswers(entry),
      explanation: getExplanation(entry)
    };
  };

  /**
   * Transparent record of how a target's accepted-answer set was expanded beyond
   * its raw gloss: `base` (the gloss alternatives), `added` (extra accepted spellings
   * each with a reason). Feeds `data/answer-aliases.jsonl`. Returns null for entries
   * with no expansion (so the emitted file lists only the targets that changed).
   */
  const answerAliasOf = (idOrCode) => {
    const entry = getEntry(idOrCode);
    if (!entry) return null;
    const { base, answers, added, source, note } = getAnswerKey(entry);
    // Log a row when the answer set was widened, OR whenever a human/model judged it
    // (a curated entry is worth showing even if it only cleaned, adding nothing).
    if (added.length === 0 && source !== 'curated') return null;
    const row = { targetId: entry.id, source, base, answers, added };
    if (note) row.note = note;
    return row;
  };

  /**
   * The frozen eligible target set, in stable B-id order. These are the words
   * every run tests. No answers here: those live in the hidden key.
   */
  const getEligibleTargets = () => {
    const targets = [];
    for (const entry of normalized) {
      const verdict = evaluateEligibility(entry);
      if (!verdict.eligible) continue;
      // Sealed: targets expose ONLY spelling-derived facts, never the target
      // entry's gloss / pos / explanation (those live in the hidden answer key).
      targets.push({
        targetId: entry.id,
        spelling: normalizeSpelling(entry.spelling),
        charCount: verdict.parsed.characters.length
      });
    }
    return targets.sort((a, b) => a.targetId.localeCompare(b.targetId, 'en', { numeric: true }));
  };

  const eligibilityReport = () => {
    const counts = { total: normalized.length, eligible: 0, byFailedRule: {}, byRuleIndependent: {} };
    for (const entry of normalized) {
      const verdict = evaluateEligibility(entry);
      if (verdict.eligible) {
        counts.eligible += 1;
        continue;
      }
      // byFailedRule: attribute each excluded entry to its FIRST failed rule, so
      // the buckets PARTITION the excluded set (they sum to total - eligible).
      const firstFailed = verdict.failed[0];
      counts.byFailedRule[firstFailed] = (counts.byFailedRule[firstFailed] || 0) + 1;
      // byRuleIndependent: how many entries fail each rule regardless of order
      // (these overlap, so they sum to MORE than the excluded count).
      for (const ruleId of verdict.failed) {
        counts.byRuleIndependent[ruleId] = (counts.byRuleIndependent[ruleId] || 0) + 1;
      }
    }
    return counts;
  };

  return {
    entries: normalized,
    size: normalized.length,
    getEntry,
    findBySpelling,
    findByBaseSpelling,
    subwordsOf,
    siblingsOf,
    sharedStartOf,
    sharedEndOf,
    neighboursOf,
    modifiersOf,
    indicatorsOf,
    derivationOf,
    buildContext,
    buildContextFromSpelling,
    answerKeyOf,
    answerAliasOf,
    getEligibleTargets,
    eligibilityReport
  };
};
