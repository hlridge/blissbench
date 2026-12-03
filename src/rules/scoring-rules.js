/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */
/**
 * Scoring rules: the "comparable result" half of the contract.
 *
 * Three registries, all human-readable and explained:
 *   normalizationRules  how a string is canonicalized before answers/candidates are compared
 *   matchingRules       which other forms of a normalized answer also count as that answer
 *   metrics             what is reported (top-1, top-5, MRR)
 *
 * The scoring pipeline IS the registries: normalizeForScoring() reduces a value through
 * `normalizationRules[].apply`, and scoreRow() adds `matchingRules[].expand` to the accepted
 * answers, so the documented steps and the executed steps are the same objects.
 */

const VERB_PARTS_OF_SPEECH = new Set(['action', 'verb']);
export const isVerbPartOfSpeech = (pos) =>
  VERB_PARTS_OF_SPEECH.has(`${pos || ''}`.trim().toLowerCase());

// British spellings that end like a pattern below but are their own word in both dialects
// ("four" is not "for", "hour" is not "hor"), so the -our pattern leaves them alone.
const OUR_WORDS = new Set([
  'four', 'fours', 'hour', 'hours', 'your', 'yours', 'sour', 'pour', 'pours', 'tour', 'tours',
  'flour', 'dour', 'our', 'ours', 'contour', 'contours', 'detour', 'detours', 'troubadour',
  'paramour', 'velour', 'amour', 'devour', 'devours', 'scour', 'scours', 'glamour'
]);

// British -> American words that no spelling pattern covers.
const BRITISH_TO_AMERICAN_WORDS = new Map(Object.entries({
  grey: 'gray', greys: 'grays', tyre: 'tire', tyres: 'tires', aluminium: 'aluminum',
  pyjamas: 'pajamas', pyjama: 'pajama', mum: 'mom', mummy: 'mommy', plough: 'plow',
  ploughs: 'plows', doughnut: 'donut', doughnuts: 'donuts', moustache: 'mustache',
  sceptic: 'skeptic', sceptical: 'skeptical', aeroplane: 'airplane', aeroplanes: 'airplanes',
  cheque: 'check', cheques: 'checks', kerb: 'curb', programme: 'program', programmes: 'programs',
  storey: 'story', storeys: 'stories', draught: 'draft', draughts: 'drafts', mould: 'mold',
  moulds: 'molds', smoulder: 'smolder', manoeuvre: 'maneuver', judgement: 'judgment',
  ageing: 'aging', cosy: 'cozy', chilli: 'chili', yoghurt: 'yogurt', jewellery: 'jewelry',
  defence: 'defense', offence: 'offense', licence: 'license', pretence: 'pretense',
  practise: 'practice', travelled: 'traveled', travelling: 'traveling', traveller: 'traveler',
  travellers: 'travelers', cancelled: 'canceled', cancelling: 'canceling', labelled: 'labeled',
  labelling: 'labeling', modelling: 'modeling', modelled: 'modeled', marvellous: 'marvelous',
  counsellor: 'counselor', counselling: 'counseling', woollen: 'woolen', fuelled: 'fueled',
  levelled: 'leveled', signalled: 'signaled', quarrelled: 'quarreled', tunnelling: 'tunneling',
  dialled: 'dialed', jeweller: 'jeweler', enrolment: 'enrollment', fulfil: 'fulfill',
  skilful: 'skillful', wilful: 'willful', catalogue: 'catalog', dialogue: 'dialog',
  analogue: 'analog', prologue: 'prolog', monologue: 'monolog', axe: 'ax', gaol: 'jail',
  arse: 'ass', tonne: 'ton', tonnes: 'tons', whisky: 'whiskey', disc: 'disk', discs: 'disks'
}));

// One word in its American form: the word list first, then the patterns, in this order.
const americanSpellingOf = (word) => {
  if (BRITISH_TO_AMERICAN_WORDS.has(word)) return BRITISH_TO_AMERICAN_WORDS.get(word);
  let m;
  // colour -> color, honours -> honors, labourer -> laborer
  if (!OUR_WORDS.has(word) && (m = word.match(/^(.{2,})our(s|ed|ing|ful|less|able|ite|ites|er|ers)?$/))) {
    return `${m[1]}or${m[2] || ''}`;
  }
  // realise -> realize, organisation -> organization
  if ((m = word.match(/^(.{3,})is(e|es|ed|ing|ation|ations|er|ers)$/))) return `${m[1]}iz${m[2]}`;
  // analyse -> analyze
  if ((m = word.match(/^(.{2,})ys(e|es|ed|ing)$/))) return `${m[1]}yz${m[2]}`;
  // centre -> center, fibres -> fibers
  if ((m = word.match(/^(.{2,})(t|b)re(s)?$/))) return `${m[1]}${m[2]}er${m[3] || ''}`;
  // anaemia -> anemia, foetus -> fetus (not toe, shoe, canoe, ... whose oe is the word's own)
  if ((m = word.match(/^(.*)(ae|oe)(.{2,})$/)) && !/^(toe|shoe|hoe|foe|roe|woe|doe|aloe|canoe|oboe)/.test(word)) {
    return `${m[1]}e${m[3]}`;
  }
  return word;
};

// Other regular English number forms of a phrase's last word: s, es, y/ies, in both directions.
const otherNumberForms = (value) => {
  const words = `${value || ''}`.split(' ');
  const last = words.pop();
  const head = words.length ? `${words.join(' ')} ` : '';
  const forms = new Set();
  if (!last) return forms;
  forms.add(`${head}${last}s`);
  if (/(s|x|z|ch|sh)$/.test(last)) forms.add(`${head}${last}es`);
  if (/[^aeiou]y$/.test(last)) forms.add(`${head}${last.slice(0, -1)}ies`);
  if (/ies$/.test(last)) forms.add(`${head}${last.slice(0, -3)}y`);
  if (/(s|x|z|ch|sh)es$/.test(last)) forms.add(`${head}${last.slice(0, -2)}`);
  if (/[^s]s$/.test(last)) forms.add(`${head}${last.slice(0, -1)}`);
  return forms;
};

/**
 * Ordered normalization steps. Each is applied to BOTH the answer key and the
 * model's candidates, so the comparison is apples-to-apples.
 */
export const normalizationRules = [
  {
    id: 'lowercase',
    title: 'Case-insensitive',
    why: 'Capitalization is not part of the meaning; "Drive" and "drive" should match.',
    rule: 'Lowercase the value.',
    apply: (value) => `${value || ''}`.toLowerCase()
  },
  {
    id: 'fold-accents',
    title: 'Accents ignored',
    why:
      'An accent does not change which word is meant: "fiance" and "fiancé", "coup d\'etat" and ' +
      '"coup d\'état" name the same thing. Without this step an accented letter became a space ' +
      '(the next step keeps only a-z and 0-9), so "fiancé" could never match.',
    rule:
      'Remove the accents from letters (é -> e, ö -> o, ñ -> n), and write æ as "ae" and œ as "oe".',
    apply: (value) =>
      value
        .normalize('NFD')
        .replace(/\p{M}/gu, '')
        .replace(/[æÆ]/g, 'ae')
        .replace(/[œŒ]/g, 'oe')
  },
  {
    id: 'drop-bracketed-note',
    title: 'A bracketed note is ignored',
    why:
      'A note in brackets says which sense is meant ("Mercury (planet)", "you (plural)"); it is not ' +
      'part of the word. The answer key already drops its own bracketed notes when it is built, so ' +
      'in effect this treats guesses the same way. A note is only removed, never read, so a guess ' +
      'cannot hide a second guess in it.',
    rule: 'Remove every "(...)" and "[...]" with its contents.',
    apply: (value) => value.replace(/\([^)]*\)/g, ' ').replace(/\[[^\]]*\]/g, ' ')
  },
  {
    id: 'strip-punctuation',
    title: 'Ignore punctuation',
    why:
      'Trailing periods, brackets, quotes etc. are noise ("drive." matches "drive"). An ' +
      'apostrophe joins a word rather than separating it, so it is dropped, not split: ' +
      '"let\'s" matches "lets" and "o\'clock" matches "oclock", not two separate tokens. A hyphen ' +
      'becomes a space here; the last step then ignores spaces altogether.',
    rule:
      'Drop apostrophes, then replace every remaining character except a-z, 0-9 and whitespace ' +
      'with a space.',
    apply: (value) =>
      `${value || ''}`
        .replace(/['’]/g, '')
        .replace(/[^a-z0-9\s]/g, ' ')
  },
  {
    id: 'collapse-whitespace',
    title: 'Collapse whitespace',
    why: 'Spacing differences are not meaningful; "ice  cream" should match "ice cream".',
    rule: 'Collapse runs of whitespace to a single space and trim.',
    apply: (value) => value.replace(/\s+/g, ' ').trim()
  },
  {
    id: 'drop-leading-article',
    title: 'A leading "a", "an" or "the" is ignored',
    why:
      'An article in front does not change the word: "a long time ago" names the same thing as ' +
      '"long time ago", and the key "The Nordic countries" the same as "Nordic countries".',
    rule:
      'Remove one leading "a ", "an " or "the " when a word follows it (a value that is only ' +
      '"a" stays).',
    apply: (value) => value.replace(/^(a|an|the) (?=\S)/, '')
  },
  {
    id: 'british-american',
    title: 'British and American spellings compared as one',
    why:
      'The dictionary leans British ("colour", "centre"), a model may spell the American way, and ' +
      'neither spelling is a different answer. Spelling patterns cover most pairs, a word list ' +
      'covers the rest (grey/gray, doughnut/donut, jewellery/jewelry), and a list of exceptions ' +
      'keeps words apart that only look like a pattern (four is not "for", hour is not "hor"). ' +
      'Both sides are rewritten to the American form, so either spelling matches either. A pattern ' +
      'can still join two different words now and then (a British "storey" and an American "story").',
    rule:
      'Rewrite each word to its American form: the word list first, then -our -> -or ' +
      '(+s/ed/ing/ful/less/able/ite/ites/er/ers, except four, hour, tour, flour and the other listed ' +
      'words), -ise -> -ize (+e/es/ed/ing/ation/ations/er/ers, at least three letters before), ' +
      '-yse -> -yze, -tre/-bre -> -ter/-ber, ae/oe -> e (at least two letters after; not toe, ' +
      'shoe, hoe, foe, roe, woe, doe, aloe, canoe, oboe).',
    apply: (value) => value.split(' ').map(americanSpellingOf).join(' ')
  },
  {
    id: 'verb-infinitive',
    title: 'Verbs compared in "to ..." form',
    why:
      'The dictionary glosses action words as infinitives ("to drive"). Requiring the same form ' +
      'on both sides keeps verb scoring consistent regardless of how a pipeline phrases it.',
    rule:
      'If the target part-of-speech is action/verb, prefix non-empty values that do not ' +
      'already start with "to " with "to ".',
    apply: (value, ctx) => {
      if (!value || !isVerbPartOfSpeech(ctx && ctx.pos)) return value;
      return value.startsWith('to ') ? value : `to ${value}`;
    }
  },
  {
    id: 'ignore-spaces',
    title: 'Spaces and hyphens inside an answer are ignored',
    why:
      'English writes many compounds closed, open or hyphenated ("fishbone", "fish bone", ' +
      '"fish-bone"; "life jacket", "life-jacket") without changing the word. A side effect: ' +
      'phrases that differ only by a space also count as one ("every day" and "everyday", "re-cover" ' +
      'and "recover").',
    rule: 'Remove every space (a hyphen became a space two steps earlier).',
    apply: (value) => value.replace(/ /g, '')
  }
];

/**
 * Applied after normalization, to the answer side only: each rule names other forms of a
 * normalized answer that count as that answer. Expanding the accepted answers (rather than
 * rewriting both sides) keeps a guess's own form, so the tolerance works in both directions.
 */
export const matchingRules = [
  {
    id: 'singular-plural',
    title: 'Singular and plural count as the same',
    why:
      'In Bliss the plural is an indicator, and the English number of a gloss mostly comes from ' +
      'English usage ("gloves", "scales", "sports"), so a guess in the other number is the same ' +
      'concept: "rubber glove" for "rubber gloves", "scale" for "scales". A few words change meaning ' +
      'with their number ("cheers", "twins", "greetings") and are accepted all the same. The rule ' +
      'reads the last word whatever it is, so a verb\'s -s form counts too ("breaks" for "to break").',
    rule:
      'Also accept the regular other number of the answer\'s last word, both ways: add s (or es ' +
      'after s, x, z, ch, sh; y -> ies after a consonant), and remove s, es or ies (-> y).',
    expand: (normalized) => otherNumberForms(normalized)
  }
];

/**
 * Answer-key construction rule (applied earlier, in lib/entry.js#getAnswers):
 * comma/semicolon/pipe separated glosses are ALTERNATIVE answers, any of which
 * counts as correct, not one combined phrase. Documented here for CONTRACT.md.
 */
export const answerKeyRules = [
  {
    id: 'comma-alternatives',
    applies: 'answer-key',
    title: 'Comma-separated glosses are alternatives',
    why:
      'A gloss like "abuse, assault, violence" lists synonyms. Any one of them is a correct ' +
      'interpretation, so they are split into separate acceptable answers.',
    rule: 'Split the gloss on "," ";" "|" into separate answers; matching any one scores.'
  },
  {
    id: 'disambiguator-strip',
    applies: 'answer-key',
    title: 'A bracketed tag is stripped to the bare head (mechanical rule)',
    why:
      'Raw glosses glue a tag onto the head word ("abortion (induced)", "circle (shape)", ' +
      '"yuk - (exclamatory)"). The head is the real meaning, and the tag, a sense, domain, usage ' +
      'label, grammatical sub-sense, a numeric homograph index ("bassoon (1)/(2)" are two spellings ' +
      'of the SAME word), or a direction, is either not recoverable from the symbols or not an ' +
      'English spelling difference. A regex cannot tell a real adjective from a label, so the rule ' +
      'only ever drops to the head (and cleans a stray " - " separator); it never fronts a tag or ' +
      'keeps the "X (Y)" literal. Natural frontings come from the curated layer below.',
    rule:
      'For "X (Y)" accept the bare head "X" (cleaning any stray " - " separator); drop every tag. ' +
      'Word-internal hyphens ("brother-in-law") are preserved.'
  },
  {
    id: 'inflection-both-forms',
    applies: 'answer-key',
    title: 'Singular and plural both accepted for "(s)"',
    why:
      'A "(s)" tag ("breast(s)", "chair(s)") marks an optional plural; both the singular and the ' +
      'plural are correct English answers.',
    rule: 'For "X(s)" / "X(es)" accept both the singular "X" and the plural "Xs" / "Xes".'
  },
  {
    id: 'curated-aliases',
    applies: 'answer-key',
    title: 'Messy glosses get per-entry model judgement, frozen at authoring time',
    why:
      'The mechanical rule is safe but blunt: it cannot decide when fronting a descriptor is natural ' +
      'English ("induced abortion", "dried apricot") versus nonsense ("shape circle"), nor read the ' +
      'more than 300 distinct disambiguator tags. So for every target a rule cannot safely handle (a tag ' +
      'outside numeric/inflection, a stray " - " separator, a "(ly)" suffix), a model read the gloss ' +
      'ONCE at authoring time and decided the clean accepted spellings. Those decisions are frozen in ' +
      'src/rules/answer-alias-curation.js and merged deterministically, the model never runs in the ' +
      'build, so answers.jsonl stays reproducible. A safety net unions back every fully-clean gloss ' +
      'alternative so a correct answer is never dropped.',
    rule:
      'When a target has a curated entry, its model-judged spellings replace the mechanical expansion ' +
      '(clean gloss alternatives still kept); logged with source:"curated" + a rationale in ' +
      'data/answer-aliases.jsonl. Otherwise the mechanical rule applies (source:"rule").'
  },
  {
    id: 'dialect-variants',
    applies: 'answer-key',
    title: 'British and American spellings both accepted',
    why:
      'The dataset leans British ("behaviour", "centre"); a model spelling the American form ' +
      'should not be penalized. The mapping is a small curated table of the stems present, applied ' +
      'whole-word in both directions.',
    rule: 'Add the other-dialect spelling of any answer token in the curated BrE<->AmE table.'
  }
];

export const metrics = [
  {
    id: 'top1',
    title: 'Top-1 accuracy',
    why: 'Did the single best guess match? The strictest, most legible headline number.',
    rule: 'Fraction of targets whose rank-1 candidate matches any accepted answer.'
  },
  {
    id: 'top5',
    title: 'Top-5 accuracy',
    why: 'Did any of the five candidates match? Rewards a correct-but-not-first answer.',
    rule: 'Fraction of targets with a matching answer in candidates 1..5.'
  },
  {
    id: 'mrr',
    title: 'Mean Reciprocal Rank',
    why: 'Rewards ranking the right answer higher; 1/rank averaged over all targets.',
    rule: 'Mean of 1/rank (0 if no candidate in the first 5 matches).'
  }
];

const normalizeForScoring = (value, ctx) =>
  normalizationRules.reduce((acc, rule) => rule.apply(acc, ctx), value);

/**
 * Score one submission row against its answer key.
 * `candidates` is the model's best-first list; only the first 5 are considered.
 * `acceptedAnswers` and `normalizedCandidates` in the result are the comparison forms (after
 * every normalization step, so without spaces, and with the matching rules' forms added to the
 * answers): a candidate matches when its form is in `acceptedAnswers`.
 */
export const scoreRow = (candidates, answerKey) => {
  const ctx = { pos: answerKey.pos };
  const normalizedAnswers = (answerKey.answers || [])
    .map((answer) => normalizeForScoring(answer, ctx))
    .filter(Boolean);
  const accepted = new Set(normalizedAnswers);
  for (const rule of matchingRules) {
    for (const answer of normalizedAnswers) {
      for (const form of rule.expand(answer, ctx)) if (form) accepted.add(form);
    }
  }
  const considered = (candidates || []).slice(0, 5);
  const normalizedCandidates = considered.map((candidate) =>
    normalizeForScoring(candidate, ctx)
  );
  const index = normalizedCandidates.findIndex((candidate) => accepted.has(candidate));
  const rank = index === -1 ? null : index + 1;

  return {
    targetId: answerKey.targetId,
    pos: answerKey.pos || '',
    rank,
    top1: rank === 1,
    top5: rank !== null && rank <= 5,
    reciprocalRank: rank === null ? 0 : 1 / rank,
    acceptedAnswers: [...accepted],
    normalizedCandidates
  };
};

const aggregate = (rows) => {
  const n = rows.length;
  const sum = (values) => values.reduce((acc, value) => acc + value, 0);
  return {
    total: n,
    top1: n === 0 ? 0 : sum(rows.map((s) => (s.top1 ? 1 : 0))) / n,
    top5: n === 0 ? 0 : sum(rows.map((s) => (s.top5 ? 1 : 0))) / n,
    mrr: n === 0 ? 0 : sum(rows.map((s) => s.reciprocalRank)) / n
  };
};

/**
 * Aggregate metrics over all scored rows, plus a `byPos` breakdown. The
 * top-level total/top1/top5/mrr are unchanged (backward-compatible); `byPos`
 * is additive: useful because the eligible set is pos-skewed (mostly nouns),
 * so an aggregate can mask per-part-of-speech performance.
 */
export const summarizeScores = (scores) => {
  const groups = new Map();
  for (const s of scores) {
    const key = s.pos || '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  const byPos = Object.fromEntries(
    [...groups.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([pos, rows]) => [pos, aggregate(rows)])
  );
  return { ...aggregate(scores), byPos };
};
