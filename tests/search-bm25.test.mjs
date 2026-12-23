import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  Analyzer,
  DEFAULT_STOP_WORDS,
  analyze,
  characterNGrams,
  generateNGrams,
  normalizeToken,
  porterStem,
  stem,
  tokenNGrams,
  tokenize,
} from '../src/search/analyzer.mjs';
import {
  BM25Index,
  editDistance,
  levenshtein,
} from '../src/search/bm25-index.mjs';

/** @param {Array<{ id: string | number }>} results @returns {Array<string | number>} */
function ids(results) {
  return results.map((result) => result.id);
}

/** @param {BM25Index} index @param {string} query @param {object} [options={}] @returns {Array<string | number>} */
function searchIds(index, query, options = {}) {
  return ids(index.search(query, { limit: Number.POSITIVE_INFINITY, ...options }));
}

/** @param {number} seed @returns {() => number} */
function randomGenerator(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

test('analyzer tokenizes Unicode, normalizes case, removes stopwords, stems, and retains offsets', () => {
  assert.deepEqual(tokenize('The RUNNING runners and relational cats'), ['run', 'runner', 'relat', 'cat']);
  assert.deepEqual(tokenize('CAFÉ naïve 中文 Ελληνικά'), ['café', 'naïve', '中文', 'ελληνικά']);
  assert.deepEqual(tokenize('the quick fox', { stopwords: false, stem: false }), ['the', 'quick', 'fox']);
  assert.deepEqual(tokenize('RUNNING', { lowercase: false, stem: false }), ['RUNNING']);
  assert.equal(normalizeToken('ＦＯＯ'), 'foo');
  assert.equal(normalizeToken('CAFÉ', { lowercase: false }), 'CAFÉ');

  const tokens = analyze('The quick, running!');
  assert.deepEqual(tokens.map(({ term, position, start, end }) => ({ term, position, start, end })), [
    { term: 'quick', position: 1, start: 4, end: 9 },
    { term: 'run', position: 2, start: 11, end: 18 },
  ]);
  assert.equal(tokens[0].normalized, 'quick');
  assert.ok(DEFAULT_STOP_WORDS.includes('the'));
  assert.throws(() => tokenize(null), TypeError);
  assert.throws(() => new Analyzer({ stopwords: 'not-a-set' }), TypeError);
});

test('Porter-style stemmer handles standard suffix cases without stemming non-English words', () => {
  const vectors = new Map([
    ['caresses', 'caress'], ['ponies', 'poni'], ['ties', 'ti'], ['caress', 'caress'], ['cats', 'cat'],
    ['feed', 'feed'], ['agreed', 'agre'], ['plastered', 'plaster'], ['motoring', 'motor'],
    ['sing', 'sing'], ['conflated', 'conflat'], ['troubled', 'troubl'], ['sized', 'size'],
    ['hopping', 'hop'], ['tanned', 'tan'], ['falling', 'fall'], ['hissing', 'hiss'],
    ['failing', 'fail'], ['filing', 'file'], ['happy', 'happi'], ['sky', 'sky'],
    ['relational', 'relat'], ['conditional', 'condit'], ['rational', 'ration'],
    ['digitizer', 'digit'], ['operator', 'oper'], ['feudalism', 'feudal'],
    ['decisiveness', 'decis'], ['hopefulness', 'hope'], ['formaliti', 'formal'],
    ['triplicate', 'triplic'], ['formative', 'form'], ['formalize', 'formal'],
    ['electriciti', 'electr'], ['electrical', 'electr'], ['goodness', 'good'],
    ['revival', 'reviv'], ['allowance', 'allow'], ['inference', 'infer'],
    ['adjustable', 'adjust'], ['defensible', 'defens'], ['irritant', 'irrit'],
    ['replacement', 'replac'], ['adjustment', 'adjust'], ['dependent', 'depend'],
    ['adoption', 'adopt'], ['communism', 'commun'], ['activate', 'activ'],
    ['effective', 'effect'], ['bowdlerize', 'bowdler'], ['probate', 'probat'],
    ['rate', 'rate'], ['cease', 'ceas'], ['controll', 'control'], ['roll', 'roll'],
  ]);
  for (const [word, expected] of vectors) assert.equal(porterStem(word), expected, word);
  assert.equal(stem('RUNNING'), 'run');
  assert.equal(porterStem('中文'), '中文');
  assert.equal(porterStem("runner's"), 'runner');
});

test('ngram generator supports Unicode characters and token sequences', () => {
  assert.deepEqual(generateNGrams('abcdef', 3), ['abc', 'bcd', 'cde', 'def']);
  assert.deepEqual(characterNGrams('a🙂b', 2), ['a🙂', '🙂b']);
  assert.deepEqual(generateNGrams('abc', 4), []);
  assert.deepEqual(generateNGrams(['quick', 'brown', 'fox'], 2), ['quick brown', 'brown fox']);
  assert.deepEqual(tokenNGrams(['quick', 'brown', 'fox'], 2, { join: false }), [['quick', 'brown'], ['brown', 'fox']]);
  assert.throws(() => generateNGrams('abc', 0), RangeError);
  assert.throws(() => generateNGrams(null), TypeError);
});

test('BM25 ranks term frequency and shorter matching documents above weaker matches', () => {
  const index = new BM25Index();
  index.addDocument('frequent', 'cat cat dog');
  index.addDocument('single', 'cat dog bird fish');
  index.addDocument('none', 'bird fish otter');
  const results = index.search('cat');
  assert.deepEqual(ids(results), ['frequent', 'single']);
  assert.ok(results[0].score > results[1].score);
  assert.ok(results[0].score > 0);

  const expectedIdf = Math.log(1 + (3 - 2 + 0.5) / (2 + 0.5));
  const averageLength = 10 / 3;
  const normalization = 1 - 0.75 + 0.75 * (3 / averageLength);
  const expected = expectedIdf * (2 * 2.2) / (2 + 1.2 * normalization);
  assert.ok(Math.abs(results[0].score - expected) < 1e-12);

  const lengthInsensitive = new BM25Index({ b: 0 });
  lengthInsensitive.addDocument('a', 'cat cat');
  lengthInsensitive.addDocument('b', 'cat dog bird fish');
  assert.ok(lengthInsensitive.search('cat')[0].score > lengthInsensitive.search('cat')[1].score);
});

test('BM25 OR queries reward rare terms and multiple matching clauses', () => {
  const index = new BM25Index({ defaultOperator: 'OR' });
  index.addDocument('a', 'rare common');
  index.addDocument('b', 'common zebra zebra zebra zebra zebra');
  index.addDocument('c', 'other thing');
  index.addDocument('d', 'rare extra');
  const results = index.search('rare common');
  assert.deepEqual(ids(results), ['a', 'd', 'b']);
  assert.ok(results[0].score > results[1].score);
  assert.ok(results[1].score > results[2].score);
  assert.deepEqual(searchIds(index, 'common', { offset: 1, limit: 1 }), ['b']);
  assert.deepEqual(index.search('common', { limit: 0 }), []);
});

test('phrase queries require analyzed positional adjacency and support stopword gaps and repeated terms', () => {
  const index = new BM25Index();
  index.addDocument('exact', 'The quick brown fox');
  index.addDocument('separated', 'quick red brown fox');
  index.addDocument('reverse', 'brown quick fox');
  index.addDocument('repeat', 'buffalo buffalo buffalo');
  index.addDocument('single', 'buffalo');
  index.addDocument('gap', 'quick the fox');
  index.addDocument('no-gap', 'quick fox');

  assert.deepEqual(searchIds(index, '"quick brown"'), ['exact']);
  assert.deepEqual(searchIds(index, '"quick brown fox"'), ['exact']);
  assert.deepEqual(searchIds(index, '"buffalo buffalo"'), ['repeat']);
  assert.deepEqual(new Set(searchIds(index, '"quick the fox"')), new Set(['gap', 'exact']));
  assert.deepEqual(new Set(searchIds(index, '"quick fox"')), new Set(['no-gap', 'reverse']));
  assert.deepEqual(searchIds(index, '"quick missing"'), []);
  assert.deepEqual(searchIds(index, '"the and"'), []);
});

test('boolean AND OR NOT, implicit operators, parentheses, and precedence compose correctly', () => {
  const index = new BM25Index();
  index.addDocument('a', 'quick brown fox');
  index.addDocument('b', 'quick brown dog');
  index.addDocument('c', 'quick hare');
  index.addDocument('d', 'brown fox');
  index.addDocument('e', 'unrelated words');

  assert.deepEqual(new Set(searchIds(index, 'quick AND brown')), new Set(['a', 'b']));
  assert.deepEqual(new Set(searchIds(index, 'quick brown')), new Set(['a', 'b']));
  assert.deepEqual(new Set(searchIds(index, 'quick OR fox')), new Set(['a', 'b', 'c', 'd']));
  assert.deepEqual(searchIds(index, 'quick AND NOT brown'), ['c']);
  assert.deepEqual(new Set(searchIds(index, 'NOT quick')), new Set(['d', 'e']));
  assert.deepEqual(new Set(searchIds(index, '(quick OR fox) AND NOT dog')), new Set(['a', 'c', 'd']));
  assert.deepEqual(new Set(searchIds(index, 'quick AND (brown OR hare)')), new Set(['a', 'b', 'c']));
  assert.deepEqual(searchIds(index, '"quick brown" AND fox'), ['a']);
  assert.deepEqual(searchIds(index, ''), []);
  assert.deepEqual(searchIds(index, 'the'), []);
  assert.throws(() => index.search('(quick'), SyntaxError);
  assert.throws(() => index.search('quick OR'), SyntaxError);
  assert.throws(() => index.search('"quick'), SyntaxError);
  assert.throws(() => index.search('quick AND OR fox'), SyntaxError);
});

test('fuzzy Levenshtein expansion finds typo variants with deterministic distance weighting', () => {
  assert.equal(levenshtein('kitten', 'sitting'), 3);
  assert.equal(levenshtein('flaw', 'lawn'), 2);
  assert.equal(levenshtein('', 'abc'), 3);
  assert.equal(levenshtein('same', 'same'), 0);
  assert.equal(levenshtein('a🙂b', 'a🙃b'), 1);
  assert.equal(editDistance('abc', 'xyz', 1), 2);

  const index = new BM25Index();
  index.addDocument('quick', 'quick fox');
  index.addDocument('quite', 'quite fox');
  index.addDocument('other', 'completely different');
  assert.deepEqual(searchIds(index, 'qick'), []);
  assert.deepEqual(searchIds(index, 'qick~1'), ['quick']);
  assert.deepEqual(searchIds(index, 'quici', { fuzzy: true }), ['quick', 'quite']);
  assert.deepEqual(searchIds(index, 'quici', { fuzzy: 1 }), ['quick']);
  assert.ok(index.search('quici~2')[0].score > index.search('quici~2')[1].score);
  assert.deepEqual(new Set(searchIds(index, 'quikc~2')), new Set(['quick', 'quite']));
  assert.deepEqual(searchIds(index, 'zzzz', { fuzzy: 2 }), []);
  assert.deepEqual(searchIds(index, 'quici', { fuzzy: 2, maxFuzzyExpansions: 1 }), ['quick']);
  const configured = new BM25Index({ fuzzyMaxDistance: 1 });
  configured.addDocument('quick', 'quick');
  configured.addDocument('quite', 'quite');
  assert.deepEqual(searchIds(configured, 'quici~'), ['quick']);
  assert.throws(() => levenshtein('a', 'b', -1), RangeError);
});

test('delete and update remove stale postings, maintain lengths, and preserve tombstones', () => {
  const index = new BM25Index();
  index.addDocument(1, 'old searchable text', { version: 1 });
  index.addDocument('1', 'other document');
  assert.equal(index.documentCount, 2);
  assert.equal(index.updateDocument(1, 'new replacement text', { version: 2 }), 1);
  assert.deepEqual(searchIds(index, 'old'), []);
  assert.deepEqual(searchIds(index, 'new'), [1]);
  assert.deepEqual(index.getDocument(1), { id: 1, text: 'new replacement text', metadata: { version: 2 } });
  assert.equal(index.stats().totalLength, 4);

  assert.equal(index.deleteDocument(1), true);
  assert.equal(index.deleteDocument(1), false);
  assert.equal(index.hasDocument(1), false);
  assert.equal(index.getDocument(1), undefined);
  assert.deepEqual(searchIds(index, 'new'), []);
  assert.equal(index.tombstones.has(1), true);
  assert.equal(index.stats().tombstones, 1);
  assert.equal(index.stats().totalLength, 1);
  assert.deepEqual(searchIds(index, 'document'), ['1']);

  index.addDocument(1, 'restored');
  assert.equal(index.tombstones.has(1), false);
  assert.deepEqual(searchIds(index, 'restored'), [1]);
  assert.equal(index.remove('missing'), false);
  assert.equal(index.tombstones.has('missing'), true);
  assert.equal(index.stats().postings, [...index.postings.values()].reduce((sum, posting) => sum + posting.size, 0));
});

test('snippets highlight original surface forms for stemmed, phrase, and fuzzy matches', () => {
  const index = new BM25Index();
  const text = 'A prefix with enough words to make a window. Running quickly through the quick brown forest, then a long suffix with more words to truncate.';
  index.addDocument('doc', text, { title: 'Example' });
  index.addDocument('negative', 'nothing relevant');
  const result = index.search('run', { snippetLength: 75 })[0];
  assert.equal(result.id, 'doc');
  assert.equal(result.metadata.title, 'Example');
  assert.match(result.snippet, /<mark>Running<\/mark>/u);
  assert.ok(result.snippet.startsWith('…'));
  assert.ok(result.snippet.endsWith('…'));
  assert.match(index.highlight('Running and runners', 'running OR runners'), /<mark>Running<\/mark> and <mark>runners<\/mark>/u);
  assert.match(index.highlight('A quick fox', 'qick', { fuzzy: 1 }), /<mark>quick<\/mark>/u);
  assert.equal(index.getSnippet('negative', 'NOT quick'), 'nothing relevant');
  assert.equal(index.getSnippet('missing', 'quick'), undefined);
  assert.equal(index.search('quick', { snippet: false })[0].snippet, undefined);
  assert.match(index.search('"quick brown"', { snippetLength: 180, highlightTag: 'em' })[0].snippet, /<em>quick<\/em> <em>brown<\/em>/u);
});

test('custom analyzer options control stopwords and stemming', () => {
  const index = new BM25Index({ stopwords: false, stem: false, k1: 1.5, b: 0.2 });
  index.addDocument('running', 'the running');
  index.addDocument('run', 'the run');
  assert.deepEqual(searchIds(index, 'the'), ['run', 'running']);
  assert.deepEqual(searchIds(index, 'running'), ['running']);
  assert.deepEqual(searchIds(index, 'run'), ['run']);
  assert.equal(index.k1, 1.5);
  assert.equal(index.b, 0.2);
  assert.throws(() => new BM25Index({ b: 2 }), RangeError);
  assert.throws(() => new BM25Index({ k1: -1 }), RangeError);
  assert.throws(() => new BM25Index({ defaultOperator: 'XOR' }), RangeError);
});

test('CRC32C binary serialization roundtrips documents, options, rankings, and tombstones', () => {
  const index = new BM25Index({ k1: 1.7, b: 0.4, stopwords: ['the'], defaultOperator: 'OR' });
  index.addDocument('a', 'The quick brown fox', { rank: 1, unicode: '日本語' });
  index.addDocument(2, 'Quick quick hare', null);
  index.addDocument('empty', '');
  index.addDocument('deleted', 'obsolete');
  index.deleteDocument('deleted');
  index.deleteDocument('missing');
  const expected = index.search('quick OR brown', { fuzzy: 1, limit: 20 });

  const encoded = index.serialize();
  const padded = new Uint8Array(encoded.length + 7);
  padded.set(encoded, 3);
  const decoded = BM25Index.deserialize(padded.subarray(3, 3 + encoded.length));
  assert.equal(decoded.k1, 1.7);
  assert.equal(decoded.b, 0.4);
  assert.equal(decoded.defaultOperator, 'OR');
  assert.deepEqual(decoded.search('quick OR brown', { fuzzy: 1, limit: 20 }), expected);
  assert.deepEqual(decoded.getDocument('a'), index.getDocument('a'));
  assert.equal(decoded.size, 3);
  assert.equal(decoded.averageDocumentLength, index.averageDocumentLength);
  assert.deepEqual([...decoded.tombstones], ['deleted', 'missing']);
  assert.deepEqual(BM25Index.fromBuffer(decoded.toBuffer()).serialize(), encoded);
  assert.deepEqual(BM25Index.deserialize(new BM25Index().serialize()).stats(), new BM25Index().stats());
});

test('deserialization rejects bad magic, versions, flags, truncation, trailing bytes, and checksum corruption', () => {
  const index = new BM25Index();
  for (let id = 0; id < 20; id += 1) index.addDocument(id, `document ${id} quick brown fox`);
  const encoded = index.serialize();
  for (const offset of [0, 4, 5, 8, 16, 20, encoded.length - 5, encoded.length - 1]) {
    const corrupted = encoded.slice();
    corrupted[offset] ^= 0x01;
    assert.throws(() => BM25Index.deserialize(corrupted), /magic|version|flags|length|checksum|payload/iu, `offset ${offset}`);
  }
  for (const length of [0, 3, 15, 16, encoded.length - 1]) {
    assert.throws(() => BM25Index.deserialize(encoded.slice(0, length)), /truncated|length|checksum/iu);
  }
  const trailing = new Uint8Array(encoded.length + 1);
  trailing.set(encoded);
  assert.throws(() => BM25Index.deserialize(trailing), /length/iu);
  assert.throws(() => BM25Index.deserialize('not bytes'), TypeError);
});

test('save and load persist the checked binary format using a real file', async () => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-bm25-'));
  const path = join(directory, 'search.agbm');
  try {
    const index = new BM25Index();
    index.addDocument('doc', 'persistent quick brown fox', { saved: true });
    index.addDocument('gone', 'deleted');
    index.delete('gone');
    await index.save(path);
    const restored = await BM25Index.load(path);
    assert.deepEqual(restored.search('quick'), index.search('quick'));
    assert.deepEqual([...restored.tombstones], ['gone']);
    assert.deepEqual(await fs.readdir(directory), ['search.agbm']);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('object documents, aliases, metadata, validation, and deterministic tie ordering work', () => {
  const index = new BM25Index();
  index.add({ id: 'b', text: 'shared tokens', metadata: { source: 'object' } });
  index.add('a', 'shared tokens');
  assert.deepEqual(searchIds(index, 'shared'), ['a', 'b']);
  assert.equal(index.get('b').metadata.source, 'object');
  assert.equal(index.update('a', 'changed'), 'a');
  assert.deepEqual(searchIds(index, 'shared'), ['b']);
  assert.deepEqual(searchIds(index, 'changed'), ['a']);
  assert.throws(() => index.addDocument('', 'text'), RangeError);
  assert.throws(() => index.addDocument(1.5, 'text'), TypeError);
  assert.throws(() => index.addDocument('id', null), TypeError);
  assert.throws(() => index.search('text', { limit: -1 }), RangeError);
  assert.throws(() => index.search('shared', { snippetLength: 0 }), RangeError);
});

test('5,000-document ingest, phrase, fuzzy, boolean, update, delete, and ranking stress', () => {
  const index = new BM25Index({ defaultOperator: 'OR' });
  const random = randomGenerator(0xb25c1);
  let expectedPostings = 0;
  const vocabulary = [
    'alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta', 'iota', 'kappa',
    'lambda', 'mu', 'nu', 'xi', 'omicron', 'pi', 'rho', 'sigma', 'tau', 'upsilon',
  ];
  for (let id = 0; id < 5000; id += 1) {
    const words = [];
    for (let position = 0; position < 14; position += 1) {
      words.push(vocabulary[Math.floor(random() * vocabulary.length)]);
    }
    if (id % 500 === 0) words.push('neptune', 'constellation');
    const text = `document ${id} ${words.join(' ')}`;
    expectedPostings += new Set(index.analyzer.analyze(text).map((token) => token.term)).size;
    index.addDocument(id, text, { group: id % 10 });
  }
  assert.equal(index.size, 5000);
  assert.equal(index.stats().postings, expectedPostings);
  assert.deepEqual(searchIds(index, '"neptune constellation"'), [0, 500, 1000, 1500, 2000, 2500, 3000, 3500, 4000, 4500]);
  assert.equal(index.search('neptune', { limit: 5 }).length, 5);
  assert.equal(searchIds(index, 'neptun~1').length, 10);
  assert.equal(searchIds(index, 'neptune AND NOT constellation').length, 0);
  assert.equal(searchIds(index, 'neptune OR constellation').length, 10);

  const ranked = index.search('alpha beta gamma', { limit: 50 });
  assert.equal(ranked.length, 50);
  for (let position = 1; position < ranked.length; position += 1) {
    assert.ok(ranked[position - 1].score >= ranked[position].score);
    assert.match(ranked[position].snippet, /<mark>/u);
  }

  for (let id = 0; id < 500; id += 1) assert.equal(index.deleteDocument(id), true);
  assert.equal(index.size, 4500);
  assert.equal(searchIds(index, 'neptune').length, 9);
  for (let id = 500; id < 600; id += 1) index.updateDocument(id, 'replacement uniqueword');
  assert.equal(searchIds(index, 'uniqueword').length, 100);
  assert.equal(searchIds(index, 'uniqueword AND replacement').length, 100);
  assert.equal(searchIds(index, 'uniqueword AND alpha').length, 0);
  assert.equal(index.stats().tombstones, 500);

  const restored = BM25Index.deserialize(index.serialize());
  assert.equal(restored.size, 4500);
  assert.deepEqual(restored.search('neptune', { limit: 20 }), index.search('neptune', { limit: 20 }));
  assert.deepEqual(restored.search('uniqueword', { limit: 20 }), index.search('uniqueword', { limit: 20 }));
});
