import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import { crc32, crc32c, crc32cByte, createCrc32cHasher } from '../src/storage/crc32.mjs';
import { ConsistentHashRing, fnv1a32, murmur3_32 } from '../src/raft/consistent-hash.mjs';
import { Analyzer, porterStem } from '../src/search/analyzer.mjs';
import {
  cosineDistance,
  cosineDistanceFloat32,
  dotProduct,
  dotProductDistance,
  dotProductDistanceFloat32,
  euclideanDistance,
  euclideanDistanceFloat32,
  squaredL2Distance,
  squaredL2DistanceFloat32,
  toFloat32Array,
} from '../src/vector/distance.mjs';

/** @param {number} seed */
function randomSource(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x100000000;
  };
}

/** @param {number[]} values */
function median(values) {
  return [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)];
}

/** @param {number} polynomial */
function legacyTable(polynomial) {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let crc = index;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) === 1 ? (crc >>> 1) ^ polynomial : crc >>> 1;
    }
    table[index] = crc >>> 0;
  }
  return table;
}

const LEGACY_IEEE_TABLE = legacyTable(0xedb88320);
const LEGACY_CASTAGNOLI_TABLE = legacyTable(0x82f63b78);
const textEncoder = new TextEncoder();

/** @param {Uint8Array|string} input @param {number} seed @param {Uint32Array} table */
function legacyCrc(input, seed, table) {
  const bytes = typeof input === 'string' ? textEncoder.encode(input) : input;
  let crc = (seed ^ 0xffffffff) >>> 0;
  for (let index = 0; index < bytes.length; index += 1) {
    crc = (table[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

test('CRC32 slicing retains exact digests at every boundary, offset, seed, and chunking', () => {
  assert.equal(crc32('123456789'), 0xcbf43926);
  assert.equal(crc32c('123456789'), 0xe3069283);
  const random = randomSource(0xc17a);
  const lengths = Array.from({ length: 80 }, (_unused, index) => index);
  for (let round = 0; round < 180; round += 1) lengths.push(Math.floor(random() * 9000));
  for (const length of lengths) {
    const storage = new Uint8Array(length + 11);
    for (let index = 0; index < storage.length; index += 1) storage[index] = Math.floor(random() * 256);
    const input = storage.subarray(5, 5 + length);
    const snapshot = storage.slice();
    const seed = [0, 1, 0xffffffff, Math.floor(random() * 0x100000000)][length % 4];
    assert.equal(crc32(input, seed), legacyCrc(input, seed, LEGACY_IEEE_TABLE), `CRC32 length ${length}`);
    assert.equal(crc32c(input, seed), legacyCrc(input, seed, LEGACY_CASTAGNOLI_TABLE), `CRC32C length ${length}`);
    assert.deepEqual(storage, snapshot);

    const hasher = createCrc32cHasher();
    let offset = 0;
    while (offset < input.length) {
      const size = Math.min(input.length - offset, 1 + Math.floor(random() * 23));
      hasher.update(input.subarray(offset, offset + size));
      offset += size;
    }
    assert.equal(hasher.digest(), crc32c(input));
    assert.equal(hasher.digest(), crc32c(input));
    assert.equal(hasher.reset().digest(), 0);

    let byteDigest = 0;
    for (const byte of input) byteDigest = crc32cByte(byte, byteDigest);
    assert.equal(byteDigest, crc32c(input));
  }
  for (const value of ['', 'a', '123456789', 'héllo 世界 🚀', '\ud800', 'x'.repeat(8193)]) {
    assert.equal(crc32(value), legacyCrc(value, 0, LEGACY_IEEE_TABLE));
    assert.equal(crc32c(value), legacyCrc(value, 0, LEGACY_CASTAGNOLI_TABLE));
  }
});

/** @param {Map<string, {id: string|number, replicas: number}>} nodes
 * @param {(value: unknown) => number} hashFunction */
function modelPoints(nodes, hashFunction) {
  const points = [];
  for (const node of nodes.values()) {
    const key = `${typeof node.id}:${String(node.id)}`;
    for (let replica = 0; replica < node.replicas; replica += 1) {
      points.push({ hash: hashFunction(`${key}#${replica}`) >>> 0, nodeId: node.id, replica, key });
    }
  }
  points.sort((left, right) => left.hash - right.hash
    || (left.key < right.key ? -1 : left.key > right.key ? 1 : 0)
    || left.replica - right.replica);
  return points;
}

/** @param {Array<{hash: number, nodeId: string|number, replica: number, key: string}>} points
 * @param {number} hash */
function modelNode(points, hash) {
  if (points.length === 0) return null;
  let low = 0;
  let high = points.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (points[middle].hash < hash) low = middle + 1;
    else high = middle;
  }
  return points[low === points.length ? 0 : low].nodeId;
}

/** @param {ConsistentHashRing} ring @param {Map<string, {id: string|number, replicas: number}>} model
 * @param {(value: unknown) => number} hashFunction */
function assertRing(ring, model, hashFunction) {
  const points = modelPoints(model, hashFunction);
  assert.deepEqual(ring.points, points.map(({ hash, nodeId, replica }) => ({ hash, nodeId, replica })));
  assert.deepEqual(ring.nodes, [...model.values()].map((node) => node.id));
  assert.equal(ring.size, model.size);
  for (const key of ['', 'key', 'héllo', 0, -0, 17, '__proto__']) {
    assert.equal(ring.getNode(key), modelNode(points, hashFunction(key) >>> 0));
    const target = Math.min(4, model.size);
    const expected = [];
    if (points.length > 0) {
      let index = points.findIndex((point) => point.hash >= (hashFunction(key) >>> 0));
      if (index < 0) index = 0;
      const seen = new Set();
      for (let offset = 0; offset < points.length && expected.length < target; offset += 1) {
        const point = points[(index + offset) % points.length];
        if (seen.has(point.key)) continue;
        seen.add(point.key);
        expected.push(point.nodeId);
      }
    }
    assert.deepEqual(ring.getPreferenceList(key, 4), expected);
  }
}

test('consistent-hash additions and removals exactly match full deterministic rebuilds', () => {
  const random = randomSource(0xc17b);
  const ids = ['node-0', 'node-1', 'node-2', '1', 1, 0, -0, '__proto__', 'é', 'e\u0301'];
  for (const [hashName, hashFunction] of [['murmur3', murmur3_32], ['fnv1a', fnv1a32]]) {
    const ring = new ConsistentHashRing({ replicas: 7, hash: hashName });
    const model = new Map();
    for (let round = 0; round < 240; round += 1) {
      const id = ids[Math.floor(random() * ids.length)];
      const key = `${typeof id}:${String(id)}`;
      if (random() < 0.58) {
        const replicas = 1 + Math.floor(random() * 13);
        const duplicate = model.has(key);
        assert.equal(ring.addNode(id, replicas), duplicate ? false : ring);
        if (!duplicate) model.set(key, { id, replicas });
      } else {
        assert.equal(ring.removeNode(id), model.delete(key));
      }
      assertRing(ring, model, hashFunction);
    }
  }

  const collisions = new ConsistentHashRing({ replicas: 5, hashFunction: () => 42 });
  const collisionModel = new Map();
  for (const id of ['b', 'a', 1, '1', 'c']) {
    const key = `${typeof id}:${String(id)}`;
    collisions.addNode(id);
    collisionModel.set(key, { id, replicas: 5 });
    assertRing(collisions, collisionModel, () => 42);
  }

  const atomic = new ConsistentHashRing(['safe'], { replicas: 4 });
  const beforeNodes = atomic.nodes;
  const beforePoints = atomic.points;
  atomic.hashFunction = () => { throw new Error('injected hash failure'); };
  assert.throws(() => atomic.addNode('rejected'), /injected hash failure/u);
  assert.deepEqual(atomic.nodes, beforeNodes);
  assert.deepEqual(atomic.points, beforePoints);
  assert.equal(atomic.hasNode('rejected'), false);
});

/** @param {string} word */
function legacyHasVowel(word) {
  return /[aeiou]/u.test(word) || /[^aeiou]y/u.test(word);
}

/** @param {string} word */
function legacyMeasure(word) {
  const groups = word.replaceAll(/[aeiou]+/gu, 'V').replaceAll(/(?<=[^aeiouV])y/gu, 'V').replaceAll(/[^V]+/gu, 'C');
  return groups.match(/VC/gu)?.length ?? 0;
}

/** @param {string} word */
function legacyDoubleConsonant(word) {
  return word.length > 1 && word.at(-1) === word.at(-2) && !/[aeiouy]/u.test(word.at(-1));
}

/** @param {string} word */
function legacyCvc(word) {
  if (word.length < 3) return false;
  const last = word.at(-1);
  return !/[aeiouy]/u.test(word.at(-3)) && /[aeiou]/u.test(word.at(-2)) && !/[aeiouywx]/u.test(last);
}

/** @param {string} value */
function legacyPorterStem(value) {
  let word = value.toLowerCase().replaceAll('’', "'");
  word = word.replace(/'s$/u, '').replace(/'$/u, '');
  if (word.length <= 2 || !/^[a-z]+$/u.test(word)) return word;
  if (word.endsWith('sses')) word = word.slice(0, -2);
  else if (word.endsWith('ies')) word = word.slice(0, -2);
  else if (word.endsWith('s') && !word.endsWith('ss')) word = word.slice(0, -1);
  let step1b = false;
  if (word.endsWith('eed')) {
    const stem = word.slice(0, -3);
    if (legacyMeasure(stem) > 0) word = `${stem}ee`;
  } else if (word.endsWith('ed') && legacyHasVowel(word.slice(0, -2))) {
    word = word.slice(0, -2);
    step1b = true;
  } else if (word.endsWith('ing') && legacyHasVowel(word.slice(0, -3))) {
    word = word.slice(0, -3);
    step1b = true;
  }
  if (step1b) {
    if (word.endsWith('at') || word.endsWith('bl') || word.endsWith('iz')) word = `${word}e`;
    else if (legacyDoubleConsonant(word) && !/[lsz]$/u.test(word)) word = word.slice(0, -1);
    else if (legacyMeasure(word) === 1 && legacyCvc(word)) word = `${word}e`;
  }
  if (word.endsWith('y') && legacyHasVowel(word.slice(0, -1))) word = `${word.slice(0, -1)}i`;
  const step2 = [
    ['ational', 'ate'], ['tional', 'tion'], ['enci', 'ence'], ['anci', 'ance'], ['izer', 'ize'],
    ['abli', 'able'], ['alli', 'al'], ['entli', 'ent'], ['eli', 'e'], ['ousli', 'ous'],
    ['ization', 'ize'], ['ation', 'ate'], ['ator', 'ate'], ['alism', 'al'], ['iveness', 'ive'],
    ['fulness', 'ful'], ['ousness', 'ous'], ['aliti', 'al'], ['iviti', 'ive'], ['biliti', 'ble'],
    ['logi', 'log'],
  ];
  for (const [suffix, replacement] of step2) {
    if (!word.endsWith(suffix)) continue;
    const stem = word.slice(0, -suffix.length);
    if (legacyMeasure(stem) > 0) word = `${stem}${replacement}`;
    break;
  }
  const step3 = [
    ['icate', 'ic'], ['ative', ''], ['alize', 'al'], ['iciti', 'ic'], ['ical', 'ic'],
    ['ful', ''], ['ness', ''],
  ];
  for (const [suffix, replacement] of step3) {
    if (!word.endsWith(suffix)) continue;
    const stem = word.slice(0, -suffix.length);
    if (legacyMeasure(stem) > 0) word = `${stem}${replacement}`;
    break;
  }
  const step4 = [
    'al', 'ance', 'ence', 'er', 'ic', 'able', 'ible', 'ant', 'ement', 'ment', 'ent', 'ion',
    'ou', 'ism', 'ate', 'iti', 'ous', 'ive', 'ize',
  ];
  for (const suffix of step4) {
    if (!word.endsWith(suffix)) continue;
    const stem = word.slice(0, -suffix.length);
    if (legacyMeasure(stem) > 1 && (suffix !== 'ion' || stem.endsWith('s') || stem.endsWith('t'))) word = stem;
    break;
  }
  if (word.endsWith('e')) {
    const stem = word.slice(0, -1);
    const measure = legacyMeasure(stem);
    if (measure > 1 || (measure === 1 && !legacyCvc(stem))) word = stem;
  }
  if (word.endsWith('ll') && legacyMeasure(word) > 1) word = word.slice(0, -1);
  return word;
}

const PORTER_FIXTURES = {
  caresses: 'caress', ponies: 'poni', ties: 'ti', caress: 'caress', cats: 'cat',
  feed: 'feed', agreed: 'agre', plastered: 'plaster', bled: 'bled', motoring: 'motor',
  sing: 'sing', conflated: 'conflat', troubled: 'troubl', sized: 'size', hopping: 'hop',
  tanned: 'tan', falling: 'fall', hissing: 'hiss', fizzed: 'fizz', failing: 'fail',
  filing: 'file', happy: 'happi', sky: 'sky', relational: 'relat', conditional: 'condit',
  rational: 'ration', valenci: 'valenc', hesitanci: 'hesit', digitizer: 'digit',
  conformabli: 'conform', radicalli: 'radic', differentli: 'differ', vileli: 'vile',
  analogousli: 'analog', vietnamization: 'vietnam', predication: 'predic', operator: 'oper',
  feudalism: 'feudal', decisiveness: 'decis', hopefulness: 'hope', callousness: 'callous',
  formaliti: 'formal', sensitiviti: 'sensit', sensibiliti: 'sensibl', triplicate: 'triplic',
  formative: 'form', formalize: 'formal', electriciti: 'electr', electrical: 'electr',
  hopeful: 'hope', goodness: 'good', revival: 'reviv', allowance: 'allow', inference: 'infer',
  airliner: 'airlin', gyroscopic: 'gyroscop', adjustable: 'adjust', defensible: 'defens',
  irritant: 'irrit', replacement: 'replac', adjustment: 'adjust', dependent: 'depend',
  adoption: 'adopt', homologou: 'homolog', communism: 'commun', activate: 'activ',
  angulariti: 'angular', homologous: 'homolog', effective: 'effect', bowdlerize: 'bowdler',
  probate: 'probat', rate: 'rate', cease: 'ceas', controll: 'control', roll: 'roll',
};

test('Porter stemming is byte-for-byte compatible after sharing suffix tables', () => {
  for (const [word, expected] of Object.entries(PORTER_FIXTURES)) assert.equal(porterStem(word), expected, word);
  const suffixes = [
    '', 's', 'sses', 'ies', 'eed', 'ed', 'ing', 'y', 'ational', 'tional', 'enci', 'anci',
    'izer', 'abli', 'alli', 'entli', 'eli', 'ousli', 'ization', 'ation', 'ator', 'alism',
    'iveness', 'fulness', 'ousness', 'aliti', 'iviti', 'biliti', 'logi', 'icate', 'ative',
    'alize', 'iciti', 'ical', 'ful', 'ness', 'al', 'ance', 'ence', 'er', 'ic', 'able',
    'ible', 'ant', 'ement', 'ment', 'ent', 'ion', 'ou', 'ism', 'ate', 'iti', 'ous', 'ive',
    'ize', 'e', 'll',
  ];
  const random = randomSource(0xc17c);
  for (let round = 0; round < 3000; round += 1) {
    const length = Math.floor(random() * 12);
    let root = '';
    for (let index = 0; index < length; index += 1) root += String.fromCharCode(97 + Math.floor(random() * 26));
    const word = root + suffixes[Math.floor(random() * suffixes.length)];
    assert.equal(porterStem(word), legacyPorterStem(word), word);
  }
  for (const word of ['', 'a', 'as', "O'NEILL", '世界', 'naïve', 'A\u0301', "'s", "’"]) {
    assert.equal(porterStem(word), legacyPorterStem(word));
  }
  const analyzer = new Analyzer({ stopwords: false });
  assert.deepEqual(analyzer.tokenize('Relational conditional ponies'), ['relat', 'condit', 'poni']);
  assert.deepEqual(analyzer.toJSON().stopwords, []);
});

const DISTANCES = [
  [dotProduct, (left, right) => {
    const a = toFloat32Array(left);
    const b = toFloat32Array(right);
    if (a.length !== b.length) throw new RangeError('Vector dimensions must match');
    let result = 0;
    for (let index = 0; index < a.length; index += 1) result += a[index] * b[index];
    return result;
  }],
  [dotProductDistance, dotProductDistanceFloat32],
  [squaredL2Distance, squaredL2DistanceFloat32],
  [euclideanDistance, euclideanDistanceFloat32],
  [cosineDistance, cosineDistanceFloat32],
];

/** @param {Function} kernel @param {any} left @param {any} right */
function legacyDistance(kernel, left, right) {
  const pair = [toFloat32Array(left), toFloat32Array(right)];
  if (pair[0].length !== pair[1].length) throw new RangeError('Vector dimensions must match');
  return kernel(pair[0], pair[1]);
}

test('public vector distances avoid pair arrays without changing values or validation', () => {
  const random = randomSource(0xc17d);
  const special = [0, -0, 1, -1, Math.PI, Number.MIN_VALUE, 3.4028234663852886e38];
  for (let round = 0; round < 300; round += 1) {
    const length = Math.floor(random() * 100);
    const left = Array.from({ length }, () => special[Math.floor(random() * special.length)]
      ?? (random() - 0.5) * 1000);
    const right = Array.from({ length }, () => (random() - 0.5) * 1000);
    for (const [actual, legacy] of DISTANCES) {
      assert.equal(actual(left, right), legacyDistance(legacy, left, right), `${actual.name} round ${round}`);
      assert.equal(actual(new Float32Array(left), new Float32Array(right)),
        legacyDistance(legacy, new Float32Array(left), new Float32Array(right)));
    }
  }
  for (const [actual] of DISTANCES) {
    assert.throws(() => actual([1], [1, 2]), new RangeError('Vector dimensions must match'));
    assert.throws(() => actual([NaN], [1]), /finite numbers/u);
    assert.throws(() => actual([1], [Infinity]), /finite numbers/u);
    assert.throws(() => actual(null, [1]), /array or array-like/u);
  }
  let reads = 0;
  const unreadRight = { get length() { reads += 1; throw new Error('right read'); } };
  assert.throws(() => dotProduct([NaN], unreadRight), /finite numbers/u);
  assert.equal(reads, 0);

  let nested;
  const reentrant = {
    length: 2,
    get 0() {
      nested = dotProduct([2, 3], [4, 5]);
      return 7;
    },
    1: 11,
  };
  assert.equal(dotProduct([5, 13], reentrant), 178);
  assert.equal(nested, 23);
  assert.equal(dotProduct([], []), 0);
  assert.equal(cosineDistance([], []), 0);
});

test('Cycle 17 microbenchmarks measure checksum, ring, stemming, and distance hot paths', (t) => {
  const checksumBytes = new Uint8Array(256 * 1024);
  const checksumRandom = randomSource(0xc17e);
  for (let index = 0; index < checksumBytes.length; index += 1) checksumBytes[index] = Math.floor(checksumRandom() * 256);
  const byteCrcTimes = [];
  const slicedCrcTimes = [];
  for (let round = 0; round < 7; round += 1) {
    let started = performance.now();
    for (let run = 0; run < 24; run += 1) legacyCrc(checksumBytes, run, LEGACY_CASTAGNOLI_TABLE);
    byteCrcTimes.push(performance.now() - started);
    started = performance.now();
    for (let run = 0; run < 24; run += 1) crc32c(checksumBytes, run);
    slicedCrcTimes.push(performance.now() - started);
  }

  const baseIds = Array.from({ length: 160 }, (_unused, index) => `base-${index}`);
  const addedIds = Array.from({ length: 32 }, (_unused, index) => `added-${index}`);
  const legacyRebuild = (ring) => {
    ring._points = [];
    for (const node of ring._nodes.values()) {
      const key = `${typeof node.id}:${String(node.id)}`;
      for (let replica = 0; replica < node.replicas; replica += 1) {
        ring._points.push({ hash: ring.hash(`${key}#${replica}`), nodeId: node.id, replica, key });
      }
    }
    ring._points.sort((left, right) => left.hash - right.hash
      || (left.key < right.key ? -1 : left.key > right.key ? 1 : 0) || left.replica - right.replica);
  };
  const legacyAddTimes = [];
  const mergedAddTimes = [];
  for (let round = 0; round < 7; round += 1) {
    let legacy = new ConsistentHashRing(baseIds, { replicas: 16 });
    let started = performance.now();
    for (const id of addedIds) {
      legacy._nodes.set(`string:${id}`, { id, replicas: 16 });
      legacyRebuild(legacy);
    }
    legacyAddTimes.push(performance.now() - started);
    const merged = new ConsistentHashRing(baseIds, { replicas: 16 });
    started = performance.now();
    for (const id of addedIds) merged.addNode(id, 16);
    mergedAddTimes.push(performance.now() - started);
  }

  const words = Array.from({ length: 6000 }, (_unused, index) => {
    const root = `abcdefghijklm`.slice(0, 3 + index % 10);
    return root + Object.keys(PORTER_FIXTURES)[index % Object.keys(PORTER_FIXTURES).length];
  });
  const allocatingStemTimes = [];
  const sharedStemTimes = [];
  for (let round = 0; round < 7; round += 1) {
    let started = performance.now();
    for (let run = 0; run < 12; run += 1) for (const word of words) legacyPorterStem(word);
    allocatingStemTimes.push(performance.now() - started);
    started = performance.now();
    for (let run = 0; run < 12; run += 1) for (const word of words) porterStem(word);
    sharedStemTimes.push(performance.now() - started);
  }

  const left = Float32Array.from({ length: 64 }, (_unused, index) => index * 0.125 - 3);
  const right = Float32Array.from({ length: 64 }, (_unused, index) => 2 - index * 0.0625);
  const pairArrayTimes = [];
  const directDistanceTimes = [];
  for (let round = 0; round < 7; round += 1) {
    let started = performance.now();
    for (let run = 0; run < 30_000; run += 1) legacyDistance(cosineDistanceFloat32, left, right);
    pairArrayTimes.push(performance.now() - started);
    started = performance.now();
    for (let run = 0; run < 30_000; run += 1) cosineDistance(left, right);
    directDistanceTimes.push(performance.now() - started);
  }

  t.diagnostic(`24 CRC32C checksums of 256 KiB, byte table / slicing-by-4: ${median(byteCrcTimes).toFixed(3)} / ${median(slicedCrcTimes).toFixed(3)} ms`);
  t.diagnostic(`32 additions to a 160-node ring, full rebuild / sorted merge: ${median(legacyAddTimes).toFixed(3)} / ${median(mergedAddTimes).toFixed(3)} ms`);
  t.diagnostic(`12 stemming passes over 6,000 words, per-call / shared suffix tables: ${median(allocatingStemTimes).toFixed(3)} / ${median(sharedStemTimes).toFixed(3)} ms`);
  t.diagnostic(`30,000 cosine distances over 64 dimensions, pair array / direct locals: ${median(pairArrayTimes).toFixed(3)} / ${median(directDistanceTimes).toFixed(3)} ms`);
});
