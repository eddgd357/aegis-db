import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BM25Index, levenshtein } from '../src/search/bm25-index.mjs';

/** @param {Array<{ id: string | number }>} results */
function ids(results) {
  return results.map((result) => result.id);
}

/** @param {BM25Index} index @param {string} query @param {object} [options={}] */
function searchIds(index, query, options = {}) {
  return ids(index.search(query, { limit: Number.POSITIVE_INFINITY, ...options }));
}

/** @param {BM25Index} index @param {string} phrase @param {object} [options={}] */
function phraseIds(index, phrase, options = {}) {
  return ids(index.searchPhrase(phrase, { limit: Number.POSITIVE_INFINITY, ...options }));
}

/** @param {string} left @param {string} right */
function referenceEditDistance(left, right) {
  const a = Array.from(left);
  const b = Array.from(right);
  const rows = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let row = 0; row <= a.length; row += 1) rows[row][0] = row;
  for (let column = 0; column <= b.length; column += 1) rows[0][column] = column;
  for (let row = 1; row <= a.length; row += 1) {
    for (let column = 1; column <= b.length; column += 1) {
      rows[row][column] = Math.min(
        rows[row - 1][column] + 1,
        rows[row][column - 1] + 1,
        rows[row - 1][column - 1] + (a[row - 1] === b[column - 1] ? 0 : 1),
      );
    }
  }
  return rows[a.length][b.length];
}

test('quoted and direct phrase queries require ordered consecutive analyzed positions', () => {
  const index = new BM25Index();
  index.addDocument('exact', 'The quick brown fox');
  index.addDocument('punctuation', 'Quick, brown!');
  index.addDocument('separated', 'quick red brown fox');
  index.addDocument('reverse', 'brown quick fox');
  index.addDocument('missing', 'quick fox');

  assert.deepEqual(new Set(searchIds(index, '"quick brown"')), new Set(['exact', 'punctuation']));
  assert.deepEqual(new Set(phraseIds(index, 'quick brown')), new Set(['exact', 'punctuation']));
  assert.deepEqual(new Set(phraseIds(index, 'QUICK, BROWN')), new Set(['exact', 'punctuation']));
  assert.deepEqual(phraseIds(index, 'brown quick'), ['reverse']);
  assert.deepEqual(phraseIds(index, 'quick fox'), ['missing', 'reverse']);
  assert.deepEqual(phraseIds(index, 'quick brown missing'), []);
  assert.deepEqual(new Set(searchIds(index, '"quick \\"brown\\""')), new Set(['exact', 'punctuation']));
});

test('phrases preserve stopword position gaps, repetitions, stemming, and single terms', () => {
  const index = new BM25Index();
  index.addDocument('gap', 'quick the fox');
  index.addDocument('different-gap', 'quick a a fox');
  index.addDocument('adjacent', 'quick fox');
  index.addDocument('repeat', 'buffalo buffalo buffalo');
  index.addDocument('single', 'buffalo');
  index.addDocument('running', 'running through forests');
  index.addDocument('runs', 'run through a forest');

  assert.deepEqual(phraseIds(index, 'quick the fox'), ['gap']);
  assert.deepEqual(phraseIds(index, 'quick the the fox'), ['different-gap']);
  assert.deepEqual(phraseIds(index, 'buffalo buffalo'), ['repeat']);
  assert.deepEqual(phraseIds(index, 'buffalo buffalo buffalo buffalo'), []);
  assert.deepEqual(new Set(phraseIds(index, 'buffalo')), new Set(['single', 'repeat']));
  assert.deepEqual(phraseIds(index, 'runs through forest'), ['running']);
  assert.deepEqual(phraseIds(index, 'the and'), []);
});

test('searchPhrase treats operators and fuzzy suffixes as literal phrase text', () => {
  const index = new BM25Index({ stopwords: false, stem: false });
  index.addDocument('phrase', 'quick OR brown');
  index.addDocument('quick', 'quick');
  index.addDocument('brown', 'brown');
  index.addDocument('suffix', 'quick~1 brown');

  assert.deepEqual(phraseIds(index, 'quick OR brown'), ['phrase']);
  assert.deepEqual(phraseIds(index, 'quick~1 brown'), ['suffix']);
  assert.deepEqual(new Set(searchIds(index, 'quick OR brown')), new Set(['phrase', 'suffix', 'brown', 'quick']));
  assert.deepEqual(phraseIds(index, ''), []);
  assert.deepEqual(phraseIds(index, '   '), []);
  assert.deepEqual(new BM25Index().searchPhrase('the and'), []);
});

test('phrase frequency contributes to ranking and updates or deletes remove stale positions', () => {
  const index = new BM25Index({ b: 0 });
  index.addDocument('twice', 'quick brown padding quick brown');
  index.addDocument('once', 'quick brown padding padding padding');
  index.addDocument('other', 'quick red brown');
  assert.deepEqual(phraseIds(index, 'quick brown'), ['twice', 'once']);
  assert.ok(index.searchPhrase('quick brown')[0].score > index.searchPhrase('quick brown')[1].score);

  index.updateDocument('twice', 'quick padding brown');
  assert.deepEqual(phraseIds(index, 'quick brown'), ['once']);
  index.deleteDocument('once');
  assert.deepEqual(phraseIds(index, 'quick brown'), []);
  assert.deepEqual(searchIds(index, '"quick brown"'), []);
});

test('phrase results support pagination, metadata, custom highlighting, and disabled snippets', () => {
  const index = new BM25Index({ b: 0 });
  index.addDocument('a', 'quick brown', { rank: 1 });
  index.addDocument('b', 'quick brown', { rank: 2 });
  const page = index.searchPhrase('quick brown', {
    offset: 1,
    limit: 1,
    highlightTag: 'strong',
  });
  assert.equal(page.length, 1);
  assert.equal(page[0].id, 'b');
  assert.deepEqual(page[0].metadata, { rank: 2 });
  assert.match(page[0].snippet, /<strong>quick<\/strong> <strong>brown<\/strong>/u);
  assert.equal(index.searchPhrase('quick brown', { snippet: false })[0].snippet, undefined);
  assert.deepEqual(ids(index.searchPhrase('quick brown', 1)), ['a']);
});

test('phrase matches and their highlighting survive binary serialization', () => {
  const index = new BM25Index({ k1: 1.4, b: 0.3 });
  index.addDocument('exact', 'A persistent quick brown fox', { saved: true });
  index.addDocument('wrong', 'persistent quick red brown fox');
  index.addDocument('typo', 'quite persistent');
  const expected = index.searchPhrase('persistent quick brown', { highlightTag: 'em' });

  const restored = BM25Index.deserialize(index.serialize());
  assert.deepEqual(restored.searchPhrase('persistent quick brown', { highlightTag: 'em' }), expected);
  assert.deepEqual(phraseIds(restored, 'persistent quick brown'), ['exact']);
  assert.deepEqual(new Set(searchIds(restored, 'quici', { fuzzy: 2 })), new Set(['typo', 'exact', 'wrong']));
  assert.deepEqual(BM25Index.fromBuffer(restored.toBuffer()).searchPhrase('quick brown'), restored.searchPhrase('quick brown'));
});

test('phrase matching and fuzzy options survive save and load reopen', async () => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-bm25-phrase-'));
  const path = join(directory, 'index.agbm');
  try {
    const index = new BM25Index({ fuzzyMaxDistance: 1 });
    index.addDocument('exact', 'reopened quick brown fox', { durable: true });
    index.addDocument('typo', 'reopened qwick fox');
    index.addDocument('wrong', 'reopened brown quick fox');
    await index.save(path);

    const reopened = await BM25Index.load(path);
    assert.deepEqual(phraseIds(reopened, 'quick brown'), ['exact']);
    assert.deepEqual(reopened.searchPhrase('quick brown')[0].metadata, { durable: true });
    assert.deepEqual(new Set(searchIds(reopened, 'quick~1')), new Set(['typo', 'exact', 'wrong']));
    assert.match(reopened.getSnippet('exact', '"quick brown"'), /<mark>quick<\/mark> <mark>brown<\/mark>/u);
    assert.deepEqual(await fs.readdir(directory), ['index.agbm']);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('highlighting HTML-escapes source text without allowing markup injection', () => {
  const index = new BM25Index({ stopwords: false, stem: false });
  const text = '<img src=x onerror=alert(1)> & "quick" \'brown\' <script>alert(1)</script>';
  index.addDocument('unsafe', text);
  const snippet = index.searchPhrase('quick brown')[0].snippet;

  assert.ok(!snippet.includes('<img'));
  assert.ok(!snippet.includes('<script'));
  assert.ok(snippet.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(snippet.includes('&amp;'));
  assert.ok(snippet.includes('&quot;<mark>quick</mark>&quot;'));
  assert.ok(snippet.includes('&#39;<mark>brown</mark>&#39;'));
  assert.ok(snippet.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.equal(index.highlight(text, 'quick', { highlightTag: 'em' }).includes('<em>quick</em>'), true);
});

test('highlight markers are configurable but unsafe tag names are rejected', () => {
  const index = new BM25Index();
  index.addDocument('doc', 'quick brown');
  for (const tag of ['mark', 'em', 'strong', 'span', 'code']) {
    assert.match(index.search('quick', { highlightTag: tag })[0].snippet, new RegExp(`<${tag}>quick</${tag}>`, 'u'));
  }
  for (const tag of ['script', 'style', 'textarea', 'svg', 'mark onmouseover=alert(1)', '', '<em>']) {
    assert.throws(() => index.search('quick', { highlightTag: tag }), RangeError, tag);
  }
});

test('snippet length is bounded in Unicode code points and never splits surrogate pairs', () => {
  const index = new BM25Index();
  const text = `${'🙂'.repeat(40)} quick ${'漢'.repeat(40)}`;
  index.addDocument('unicode', text);
  const snippet = index.search('quick', { snippetLength: 12 })[0].snippet;
  const visible = snippet.replaceAll(/<\/?mark>/gu, '').replaceAll('…', '');

  assert.ok(Array.from(visible).length <= 12);
  assert.ok(snippet.isWellFormed());
  assert.ok(snippet.startsWith('…'));
  assert.ok(snippet.endsWith('…'));
  assert.ok(snippet.includes('<mark>quick</mark>'));
  assert.equal(index.highlight('🙂quick🙂', 'quick', { snippetLength: 5 }).isWellFormed(), true);
  assert.ok(Array.from(index.highlight('abcdef', 'missing', { snippetLength: 1 }).replace('…', '')).length <= 1);
});

test('long matched terms are clipped safely while retaining bounded highlight markers', () => {
  const index = new BM25Index({ stem: false });
  const word = 'x'.repeat(100);
  index.addDocument('long', word);
  const snippet = index.search(word, { snippetLength: 5 })[0].snippet;
  assert.equal(snippet, '<mark>xxxxx</mark>…');
  assert.ok(snippet.isWellFormed());
});

test('phrase excerpts center on an actual phrase occurrence rather than an earlier isolated term', () => {
  const index = new BM25Index();
  const text = `quick ${'padding '.repeat(30)} quick brown ${'suffix '.repeat(30)}`;
  index.addDocument('doc', text);
  const snippet = index.searchPhrase('quick brown', { snippetLength: 30 })[0].snippet;

  assert.ok(snippet.includes('<mark>quick</mark> <mark>brown</mark>'));
  assert.ok(snippet.startsWith('…'));
  assert.ok(snippet.endsWith('…'));
  assert.ok(Array.from(snippet.replaceAll(/<\/?mark>/gu, '').replaceAll('…', '')).length <= 30);
});

test('direct highlighting handles empty text, absent terms, missing documents, and stemming', () => {
  const index = new BM25Index();
  index.addDocument('empty', '');
  index.addDocument('doc', 'Running and runners');

  assert.equal(index.highlight('', ''), '');
  assert.equal(index.highlight('plain & safe', 'missing'), 'plain &amp; safe');
  assert.equal(index.getSnippet('empty', 'quick'), '');
  assert.equal(index.getSnippet('missing', 'quick'), undefined);
  assert.equal(index.highlight('Running and runners', 'running OR runners'), '<mark>Running</mark> and <mark>runners</mark>');
});

test('bounded Levenshtein bands agree with a full-matrix reference at every distance', () => {
  const values = [''];
  for (let length = 1; length <= 4; length += 1) {
    for (let bits = 0; bits < 2 ** length; bits += 1) {
      values.push(bits.toString(2).padStart(length, '0').replaceAll('0', 'a').replaceAll('1', 'b'));
    }
  }
  for (const left of values) {
    for (const right of values) {
      const expected = referenceEditDistance(left, right);
      assert.equal(levenshtein(left, right), expected, `${left} / ${right}`);
      for (let maximum = 0; maximum <= 2; maximum += 1) {
        const actual = levenshtein(left, right, maximum);
        if (expected <= maximum) assert.equal(actual, expected, `${left} / ${right} / ${maximum}`);
        else assert.ok(actual > maximum, `${left} / ${right} / ${maximum}`);
      }
    }
  }
});

test('fuzzy matching recalls one- and two-edit terms with exact matches ranked first', () => {
  const index = new BM25Index();
  index.addDocument('exact', 'quick');
  index.addDocument('one', 'qwick');
  index.addDocument('two', 'quite');
  index.addDocument('far', 'zebra');

  assert.deepEqual(new Set(searchIds(index, 'qick~1')), new Set(['exact', 'one']));
  assert.deepEqual(searchIds(index, 'quici', { fuzzy: 1 }), ['exact']);
  assert.deepEqual(new Set(searchIds(index, 'quici', { fuzzy: 2 })), new Set(['exact', 'one', 'two']));
  assert.deepEqual(new Set(searchIds(index, 'quick~1')), new Set(['exact', 'one']));
  assert.ok(index.search('quick~1')[0].score > index.search('quick~1')[1].score);
  assert.deepEqual(searchIds(index, 'quick', { fuzzy: 0 }), ['exact']);
  assert.deepEqual(searchIds(index, 'absent', { fuzzy: 2 }), []);
});

test('fuzzy expansion is deterministic and obeys the candidate cap', () => {
  const index = new BM25Index();
  for (const term of ['quite', 'quilt', 'quick', 'quack']) index.addDocument(term, term);

  assert.deepEqual(searchIds(index, 'quici', { fuzzy: 2, maxFuzzyExpansions: 1 }), ['quick']);
  assert.deepEqual(new Set(searchIds(index, 'quici', { fuzzy: 2, maxFuzzyExpansions: 2 })), new Set(['quick', 'quack']));
  assert.deepEqual(searchIds(index, 'quici', { fuzzy: 2, maxFuzzyExpansions: 1 }), ['quick']);
  assert.throws(() => index.search('quici', { fuzzy: 2, maxFuzzyExpansions: 0 }), RangeError);
  assert.throws(() => new BM25Index({ maxFuzzyExpansions: 0 }), RangeError);
});

test('fuzzy matching is Unicode code-point aware and highlights the recalled surface form', () => {
  assert.equal(levenshtein('prefix🙂suffix', 'prefix🙃suffix', 1), 1);
  assert.equal(levenshtein('🙂🙂', '🙂', 1), 1);
  assert.equal(levenshtein('same', 'same', 0), 0);

  const index = new BM25Index({ stem: false });
  index.addDocument('accent', 'café');
  index.addDocument('CJK', '東京');
  assert.deepEqual(searchIds(index, 'cafe', { fuzzy: 1 }), ['accent']);
  assert.deepEqual(searchIds(index, '東荩', { fuzzy: 1 }), ['CJK']);
  assert.match(index.search('cafe', { fuzzy: 1 })[0].snippet, /<mark>café<\/mark>/u);
});

test('fuzzy distances above two and malformed fuzzy options are rejected consistently', () => {
  assert.throws(() => new BM25Index({ fuzzyMaxDistance: 3 }), RangeError);
  assert.throws(() => new BM25Index({ fuzzyMaxDistance: -1 }), RangeError);
  const index = new BM25Index();
  index.addDocument('doc', 'quick');
  assert.throws(() => index.search('quick~3'), RangeError);
  assert.throws(() => index.search('quick', { fuzzy: 3 }), RangeError);
  assert.throws(() => index.search('quick', { fuzzy: true, maxEditDistance: 3 }), RangeError);
  assert.throws(() => index.search('quick', { fuzzy: true, fuzzyDistance: 3 }), RangeError);
  assert.throws(() => index.search('quick', { fuzzy: 'yes' }), TypeError);
  assert.throws(() => index.search('quick', { fuzzy: Number.NaN }), RangeError);
});

test('empty and boundary inputs retain predictable phrase and snippet behavior', () => {
  const index = new BM25Index();
  index.addDocument('empty', '');
  index.addDocument('doc', 'quick brown');

  assert.deepEqual(index.search(''), []);
  assert.deepEqual(index.searchPhrase(''), []);
  assert.deepEqual(index.searchPhrase('quick brown', { offset: 100 }), []);
  assert.deepEqual(index.searchPhrase('quick brown', { limit: 0 }), []);
  assert.throws(() => index.searchPhrase(null), TypeError);
  assert.throws(() => index.searchPhrase('quick', null), TypeError);
  assert.throws(() => index.searchPhrase('quick', { snippetLength: 0 }), RangeError);
  assert.throws(() => index.searchPhrase('quick', { snippetLength: 1.5 }), RangeError);
  assert.throws(() => index.search('"unterminated'), SyntaxError);
  assert.throws(() => levenshtein('a', 'b', -1), RangeError);
});
