// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
const WORD_PATTERN = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*(?:['’][\p{L}\p{N}][\p{L}\p{N}\p{M}]*)*/gu;
const PORTER_STEP_2 = [
  ['ational', 'ate'], ['tional', 'tion'], ['enci', 'ence'], ['anci', 'ance'], ['izer', 'ize'],
  ['abli', 'able'], ['alli', 'al'], ['entli', 'ent'], ['eli', 'e'], ['ousli', 'ous'],
  ['ization', 'ize'], ['ation', 'ate'], ['ator', 'ate'], ['alism', 'al'], ['iveness', 'ive'],
  ['fulness', 'ful'], ['ousness', 'ous'], ['aliti', 'al'], ['iviti', 'ive'], ['biliti', 'ble'],
  ['logi', 'log'],
];
const PORTER_STEP_3 = [
  ['icate', 'ic'], ['ative', ''], ['alize', 'al'], ['iciti', 'ic'], ['ical', 'ic'],
  ['ful', ''], ['ness', ''],
];
const PORTER_STEP_4 = [
  'al', 'ance', 'ence', 'er', 'ic', 'able', 'ible', 'ant', 'ement', 'ment', 'ent', 'ion',
  'ou', 'ism', 'ate', 'iti', 'ous', 'ive', 'ize',
];

export const DEFAULT_STOP_WORDS = Object.freeze([
  'a', 'about', 'above', 'after', 'again', 'against', 'all', 'am', 'an', 'and', 'any', 'are',
  'aren', 'as', 'at', 'be', 'because', 'been', 'before', 'being', 'below', 'between', 'both',
  'but', 'by', 'can', 'cannot', 'could', 'did', 'do', 'does', 'doing', 'don', 'down', 'during',
  'each', 'few', 'for', 'from', 'further', 'had', 'has', 'have', 'having', 'he', 'her', 'here',
  'hers', 'herself', 'him', 'himself', 'his', 'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its',
  'itself', 'just', 'me', 'more', 'most', 'my', 'myself', 'no', 'nor', 'not', 'now', 'of', 'off',
  'on', 'once', 'only', 'or', 'other', 'our', 'ours', 'ourselves', 'out', 'over', 'own', 'same',
  'she', 'should', 'so', 'some', 'such', 'than', 'that', 'the', 'their', 'theirs', 'them',
  'themselves', 'then', 'there', 'these', 'they', 'this', 'those', 'through', 'to', 'too', 'under',
  'until', 'up', 'very', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'while', 'who',
  'whom', 'why', 'will', 'with', 'you', 'your', 'yours', 'yourself', 'yourselves',
]);

export const STOP_WORDS = DEFAULT_STOP_WORDS;
export const STOPWORDS = DEFAULT_STOP_WORDS;

/** @typedef {{ term: string, normalized: string, position: number, start: number, end: number }} AnalyzedToken */
/** @typedef {{ lowercase?: boolean, stem?: boolean, stemming?: boolean, normalize?: boolean, stopwords?: Iterable<string> | boolean | null, stopWords?: Iterable<string> | boolean | null }} AnalyzerOptions */

/** @param {unknown} value @param {string} name */
function assertText(value, name) {
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string`);
}

/** @param {unknown} options @returns {AnalyzerOptions} */
function validateOptions(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('analyzer options must be an object');
  }
  return options;
}

/**
 * @param {string} value
 * @param {{ lowercase?: boolean, normalize?: boolean }} [options={}]
 * @returns {string}
 */
export function normalizeToken(value, options = {}) {
  assertText(value, 'token');
  validateOptions(options);
  let normalized = options.normalize === false ? value : value.normalize('NFKC');
  if (options.lowercase !== false) normalized = normalized.toLowerCase();
  return normalized.replaceAll('’', "'");
}

/** @param {string} word @returns {boolean} */
function hasVowel(word) {
  return /[aeiou]/u.test(word) || /[^aeiou]y/u.test(word);
}

/** @param {string} word @returns {number} */
function measure(word) {
  const groups = word.replaceAll(/[aeiou]+/gu, 'V').replaceAll(/(?<=[^aeiouV])y/gu, 'V').replaceAll(/[^V]+/gu, 'C');
  const matches = groups.match(/VC/gu);
  return matches === null ? 0 : matches.length;
}

/** @param {string} word @returns {boolean} */
function endsDoubleConsonant(word) {
  return word.length > 1 && word.at(-1) === word.at(-2) && !/[aeiouy]/u.test(word.at(-1));
}

/** @param {string} word @returns {boolean} */
function endsCvc(word) {
  if (word.length < 3) return false;
  const last = word.at(-1);
  const middle = word.at(-2);
  const first = word.at(-3);
  return !/[aeiouy]/u.test(first) && /[aeiou]/u.test(middle)
    && !/[aeiouywx]/u.test(last);
}

/**
 * Applies the original Porter suffix-stripping algorithm to an English word.
 * Non-ASCII words are returned after normalization without English stemming.
 *
 * @param {string} value
 * @returns {string}
 */
export function porterStem(value) {
  assertText(value, 'word');
  let word = value.toLowerCase().replaceAll('’', "'");
  word = word.replace(/'s$/u, '').replace(/'$/u, '');
  if (word.length <= 2 || !/^[a-z]+$/u.test(word)) return word;

  if (word.endsWith('sses')) word = `${word.slice(0, -2)}`;
  else if (word.endsWith('ies')) word = `${word.slice(0, -2)}`;
  else if (word.endsWith('s') && !word.endsWith('ss')) word = word.slice(0, -1);

  let step1b = false;
  if (word.endsWith('eed')) {
    const stem = word.slice(0, -3);
    if (measure(stem) > 0) word = `${stem}ee`;
  } else if (word.endsWith('ed') && hasVowel(word.slice(0, -2))) {
    word = word.slice(0, -2);
    step1b = true;
  } else if (word.endsWith('ing') && hasVowel(word.slice(0, -3))) {
    word = word.slice(0, -3);
    step1b = true;
  }
  if (step1b) {
    if (word.endsWith('at') || word.endsWith('bl') || word.endsWith('iz')) word = `${word}e`;
    else if (endsDoubleConsonant(word) && !/[lsz]$/u.test(word)) word = word.slice(0, -1);
    else if (measure(word) === 1 && endsCvc(word)) word = `${word}e`;
  }

  if (word.endsWith('y') && hasVowel(word.slice(0, -1))) word = `${word.slice(0, -1)}i`;

  for (const [suffix, replacement] of PORTER_STEP_2) {
    if (!word.endsWith(suffix)) continue;
    const stem = word.slice(0, -suffix.length);
    if (measure(stem) > 0) word = `${stem}${replacement}`;
    break;
  }

  for (const [suffix, replacement] of PORTER_STEP_3) {
    if (!word.endsWith(suffix)) continue;
    const stem = word.slice(0, -suffix.length);
    if (measure(stem) > 0) word = `${stem}${replacement}`;
    break;
  }

  for (const suffix of PORTER_STEP_4) {
    if (!word.endsWith(suffix)) continue;
    const stem = word.slice(0, -suffix.length);
    if (measure(stem) > 1 && (suffix !== 'ion' || stem.endsWith('s') || stem.endsWith('t'))) word = stem;
    break;
  }

  if (word.endsWith('e')) {
    const stem = word.slice(0, -1);
    const m = measure(stem);
    if (m > 1 || (m === 1 && !endsCvc(stem))) word = stem;
  }
  if (word.endsWith('ll') && measure(word) > 1) word = word.slice(0, -1);
  return word;
}

export const stem = porterStem;

/** @param {Iterable<string>} words @returns {Set<string>} */
function normalizeStopWords(words) {
  if (words == null || typeof words === 'string' || typeof words[Symbol.iterator] !== 'function') {
    throw new TypeError('stopwords must be an iterable of strings, false, or null');
  }
  const result = new Set();
  for (const word of words) {
    assertText(word, 'stopword');
    result.add(normalizeToken(word));
  }
  return result;
}

export class Analyzer {
  /** @param {AnalyzerOptions} [options={}] */
  constructor(options = {}) {
    validateOptions(options);
    this.lowercase = options.lowercase !== false;
    this.normalize = options.normalize !== false;
    this.stemming = (options.stem ?? options.stemming) !== false;
    const stopwords = options.stopwords ?? options.stopWords;
    this.stopwords = stopwords === false || stopwords === null
      ? new Set()
      : normalizeStopWords(stopwords ?? DEFAULT_STOP_WORDS);
  }

  /** @param {string} text @returns {AnalyzedToken[]} */
  analyze(text) {
    assertText(text, 'text');
    const tokens = [];
    let position = 0;
    for (const match of text.matchAll(WORD_PATTERN)) {
      const normalized = normalizeToken(match[0], this);
      if (this.stopwords.has(normalized)) {
        position += 1;
        continue;
      }
      const term = this.stemming ? porterStem(normalized) : normalized;
      if (term.length === 0) {
        position += 1;
        continue;
      }
      tokens.push({ term, normalized, position, start: match.index, end: match.index + match[0].length });
      position += 1;
    }
    return tokens;
  }

  /** @param {string} text @returns {AnalyzedToken[]} */
  tokenizeWithOffsets(text) {
    return this.analyze(text);
  }

  /** @param {string} text @returns {string[]} */
  tokenize(text) {
    return this.analyze(text).map((token) => token.term);
  }

  /** @returns {{ lowercase: boolean, normalize: boolean, stemming: boolean, stopwords: string[] }} */
  toJSON() {
    return {
      lowercase: this.lowercase,
      normalize: this.normalize,
      stemming: this.stemming,
      stopwords: [...this.stopwords].sort(),
    };
  }
}

const defaultAnalyzer = new Analyzer();

/** @param {string} text @param {AnalyzerOptions} [options={}] @returns {string[]} */
export function tokenize(text, options = {}) {
  return Object.keys(validateOptions(options)).length === 0
    ? defaultAnalyzer.tokenize(text)
    : new Analyzer(options).tokenize(text);
}

/** @param {string} text @param {AnalyzerOptions} [options={}] @returns {AnalyzedToken[]} */
export function analyze(text, options = {}) {
  return Object.keys(validateOptions(options)).length === 0
    ? defaultAnalyzer.analyze(text)
    : new Analyzer(options).analyze(text);
}

/**
 * Generates Unicode code-point ngrams for a string, or whitespace-joined token
 * ngrams for an array. Pass `{ join: false }` to receive token arrays.
 *
 * @param {string | readonly string[]} input
 * @param {number} [n=3]
 * @param {{ join?: boolean }} [options={}]
 * @returns {string[] | string[][]}
 */
export function generateNGrams(input, n = 3, options = {}) {
  if (!Number.isSafeInteger(n) || n < 1) throw new RangeError('ngram size must be a positive safe integer');
  validateOptions(options);
  if (typeof input === 'string') {
    const characters = Array.from(input);
    const result = [];
    for (let index = 0; index + n <= characters.length; index += 1) {
      result.push(characters.slice(index, index + n).join(''));
    }
    return result;
  }
  if (!Array.isArray(input)) throw new TypeError('ngram input must be a string or an array of strings');
  for (const token of input) assertText(token, 'ngram token');
  const result = [];
  for (let index = 0; index + n <= input.length; index += 1) {
    const gram = input.slice(index, index + n);
    result.push(options.join === false ? gram : gram.join(' '));
  }
  return result;
}

export const ngrams = generateNGrams;
export const ngram = generateNGrams;

/** @param {string} text @param {number} [n=3] @returns {string[]} */
export function characterNGrams(text, n = 3) {
  return /** @type {string[]} */ (generateNGrams(text, n));
}

/** @param {readonly string[]} tokens @param {number} [n=2] @param {{ join?: boolean }} [options={}] @returns {string[] | string[][]} */
export function tokenNGrams(tokens, n = 2, options = {}) {
  return generateNGrams(tokens, n, options);
}
