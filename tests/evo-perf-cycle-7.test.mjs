import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { TransactionManager } from '../src/storage/mvcc.mjs';
import { SSTableBuilder, SSTableReader } from '../src/storage/sstable.mjs';
import { compileGlob, globMatch } from '../src/server/resp-server.mjs';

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

/** @param {Map<string, Array<{sequence: number, value: Buffer|null}>>} model @param {number} sequence */
function modelEntries(model, sequence) {
  const entries = [];
  for (const [key, versions] of model) {
    const version = versions.findLast((candidate) => candidate.sequence <= sequence);
    if (version?.value != null) entries.push([Buffer.from(key), Buffer.from(version.value)]);
  }
  return entries.sort((left, right) => left[0].compare(right[0]));
}

test('append-only MVCC histories preserve every snapshot, tombstone, scan, and phantom conflict', async () => {
  const random = randomSource(0xc7a11);
  const manager = new TransactionManager();
  const model = new Map();
  const snapshots = [{ sequence: 0, snapshot: manager.createSnapshot() }];

  for (let operation = 1; operation <= 240; operation += 1) {
    const key = `key:${Math.floor(random() * 7)}`;
    const deleted = random() < 0.22;
    const value = deleted ? null : Buffer.from([operation & 0xff, 0, 255, operation >>> 8]);
    const sequence = deleted
      ? await manager.delete(key)
      : await manager.put(key, value);
    assert.equal(sequence, operation);
    if (!model.has(key)) model.set(key, []);
    model.get(key).push({ sequence, value: value === null ? null : Buffer.from(value) });

    const record = [...manager._versions.values()].find((candidate) => candidate.key.toString() === key);
    const versions = record.versions;
    assert.equal(versions.at(-1).sequence, sequence);
    for (let index = 1; index < versions.length; index += 1) {
      assert.ok(versions[index - 1].sequence < versions[index].sequence);
    }
    if (operation % 11 === 0) {
      snapshots.push({ sequence, snapshot: manager.createSnapshot() });
    }
  }

  snapshots.push({ sequence: manager.snapshots.currentSequence, snapshot: manager.createSnapshot() });
  for (const { sequence, snapshot } of snapshots) {
    assert.equal(snapshot.sequence, sequence);
    const expected = modelEntries(model, sequence);
    const actual = await manager.scan('key:0', 'key:9', { snapshotSeq: sequence });
    assert.deepEqual(actual, expected, `full scan at sequence ${sequence}`);
    for (const [key, versions] of model) {
      const visible = versions.findLast((candidate) => candidate.sequence <= sequence);
      assert.deepEqual(
        await manager.get(key, { snapshotSeq: sequence }),
        visible?.value == null ? null : Buffer.from(visible.value),
        `${key} at sequence ${sequence}`,
      );
    }
    const reversed = await manager.scan('key:1', 'key:6', {
      snapshotSeq: sequence, inclusiveEnd: true, reverse: true, limit: 3,
    });
    const expectedReversed = expected
      .filter(([key]) => key.toString() >= 'key:1' && key.toString() <= 'key:6')
      .reverse()
      .slice(0, 3);
    assert.deepEqual(reversed, expectedReversed);
    snapshot.release();
  }

  const serializable = new TransactionManager({ isolation: 'SERIALIZABLE' });
  await serializable.put('a', 'initial');
  const reader = serializable.beginTransaction();
  await reader.scan('a', 'z');
  let latestSequence = 0;
  for (const value of ['one', 'two', 'three']) {
    latestSequence = await serializable.put('b', value);
  }
  await reader.put('reader-write', 'value');
  await assert.rejects(reader.commit(), (error) => {
    assert.equal(error.reason, 'phantom-read-write');
    assert.equal(error.conflictSeq, latestSequence);
    return true;
  });
});

/** @param {string} path @param {Array<[Buffer, Buffer]>} entries @param {object} options */
async function buildTable(path, entries, options) {
  const builder = new SSTableBuilder(path, options);
  for (const [key, value] of entries) builder.add(key, value);
  await builder.finish();
}

test('SSTable prefix decoding retains exact bytes and independent result ownership', async (t) => {
  const root = await fs.mkdtemp(join(tmpdir(), 'aegis-perf-c7-sstable-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const entries = Array.from({ length: 360 }, (_, index) => [
    Buffer.from(`shared/${'p'.repeat(index % 41)}/records/${String(index).padStart(5, '0')}`),
    index % 13 === 0 ? Buffer.alloc(0) : Buffer.from([index & 0xff, 0, 255, ...Buffer.from(`value-${index}`)]),
  ]).sort((left, right) => left[0].compare(right[0]));
  entries.unshift([Buffer.alloc(0), Buffer.from([0, 255])]);

  for (const restartInterval of [1, 3, 16]) {
    for (const compression of ['none', 'deflate']) {
      const name = `restart-${restartInterval}-${compression}.sst`;
      const path = join(root, name);
      await buildTable(path, entries, {
        blockSize: 1024, restartInterval, compression,
      });
      const reader = await SSTableReader.open(path);
      assert.equal(await reader.verifyChecksum(), true, name);
      for (const [key, value] of entries) {
        assert.deepEqual(await reader.get(key), value, `${name}: ${key.toString()}`);
      }
      const scanned = [];
      for await (const entry of reader.range()) scanned.push(entry);
      assert.deepEqual(scanned, entries, name);

      const [firstKey, firstValue] = scanned[0];
      firstKey.fill(99);
      firstValue.fill(88);
      assert.deepEqual(await reader.get(entries[0][0]), entries[0][1]);
      const repeated = await reader.get(entries[1][0]);
      assert.notEqual(repeated, entries[1][1]);
      assert.deepEqual(repeated, entries[1][1]);
      await reader.close();
    }
  }
});

/** @param {Buffer} pattern @param {Buffer} value */
function referenceGlob(pattern, value) {
  const source = [...pattern.toString()];
  const subject = [...value.toString()];
  const tokens = [];
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (character === '*') {
      if (tokens.at(-1)?.type !== 'anySequence') tokens.push({ type: 'anySequence' });
    } else if (character === '?') tokens.push({ type: 'anyCharacter' });
    else if (character === '\\') {
      tokens.push({ type: 'literal', value: source[index + 1] ?? '\\' });
      index += index + 1 < source.length ? 1 : 0;
    } else if (character === '[') {
      const close = source.indexOf(']', index + 1);
      if (close < 0) {
        tokens.push({ type: 'literal', value: '[' });
        continue;
      }
      const content = source.slice(index + 1, close);
      const negated = content[0] === '^';
      if (negated) content.shift();
      tokens.push({
        type: 'class',
        test(candidate) {
          let matched = false;
          for (let position = 0; position < content.length; position += 1) {
            let first = content[position];
            if (first === '\\' && position + 1 < content.length) first = content[++position];
            if (content[position + 1] === '-' && position + 2 < content.length) {
              let lastIndex = position + 2;
              if (content[lastIndex] === '\\' && lastIndex + 1 < content.length) lastIndex += 1;
              const last = content[lastIndex];
              if (first <= candidate && candidate <= last) matched = true;
              position = lastIndex;
            } else if (first === candidate) matched = true;
          }
          return negated ? !matched : matched;
        },
      });
      index = close;
    } else tokens.push({ type: 'literal', value: character });
  }

  let patternIndex = 0;
  let valueIndex = 0;
  let starIndex = -1;
  let starValueIndex = 0;
  while (valueIndex < subject.length) {
    const token = tokens[patternIndex];
    if (token !== undefined && (token.type === 'anyCharacter'
      || (token.type === 'literal' && token.value === subject[valueIndex])
      || (token.type === 'class' && token.test(subject[valueIndex])))) {
      patternIndex += 1;
      valueIndex += 1;
    } else if (token?.type === 'anySequence') {
      starIndex = patternIndex;
      patternIndex += 1;
      starValueIndex = valueIndex;
    } else if (starIndex >= 0) {
      patternIndex = starIndex + 1;
      starValueIndex += 1;
      valueIndex = starValueIndex;
    } else return false;
  }
  while (tokens[patternIndex]?.type === 'anySequence') patternIndex += 1;
  return patternIndex === tokens.length;
}

test('compiled RESP glob matchers agree with the legacy parser across randomized Unicode patterns', () => {
  const explicit = [
    '', '*', '**', '?', '\\', '\\*', '[', '[]', '[^a]', '[a-z]', '[a\\-z]',
    'a*[0-9]?', '😀?', 'tenant/[a-z]*/shard-??/*.bin',
  ];
  const subjects = ['', 'a', '*', '\\', '[', 'abc', 'a5', '😀', '😀x', 'tenant/abc/shard-09/value.bin'];
  for (const pattern of explicit) {
    const matcher = compileGlob(Buffer.from(pattern));
    for (const subject of subjects) {
      const value = Buffer.from(subject);
      const expected = referenceGlob(Buffer.from(pattern), value);
      assert.equal(matcher(value), expected, `${JSON.stringify(pattern)} / ${JSON.stringify(subject)}`);
      assert.equal(globMatch(Buffer.from(pattern), value), expected);
    }
  }

  const random = randomSource(0xc7b12);
  const patternAlphabet = ['a', 'b', '0', '-', '^', '*', '?', '\\', '[', ']', '😀'];
  const subjectAlphabet = ['a', 'b', '0', '-', '*', '?', '\\', '[', ']', '😀', 'é'];
  const makeText = (alphabet, maximum) => Array.from(
    { length: Math.floor(random() * (maximum + 1)) },
    () => alphabet[Math.floor(random() * alphabet.length)],
  ).join('');
  for (let patternIndex = 0; patternIndex < 250; patternIndex += 1) {
    const pattern = makeText(patternAlphabet, 10);
    const matcher = compileGlob(Buffer.from(pattern));
    for (let subjectIndex = 0; subjectIndex < 30; subjectIndex += 1) {
      const subject = makeText(subjectAlphabet, 10);
      const expected = referenceGlob(Buffer.from(pattern), Buffer.from(subject));
      assert.equal(matcher(Buffer.from(subject)), expected, `${JSON.stringify(pattern)} / ${JSON.stringify(subject)}`);
    }
  }
});

/** @param {number[]} values */
function median(values) {
  return values.sort((left, right) => left - right)[Math.floor(values.length / 2)];
}

test('Cycle 7 microbenchmark reports version, block, and glob timings', async (t) => {
  const mvccTimings = [];
  for (let round = 0; round < 3; round += 1) {
    const manager = new TransactionManager();
    const started = performance.now();
    for (let index = 0; index < 8000; index += 1) await manager.put('hot-key', `value-${index}`);
    mvccTimings.push(performance.now() - started);
    assert.equal((await manager.get('hot-key')).toString(), 'value-7999');
  }

  const root = await fs.mkdtemp(join(tmpdir(), 'aegis-perf-c7-profile-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const path = join(root, 'profile.sst');
  const entries = Array.from({ length: 4000 }, (_, index) => [
    Buffer.from(`organizations/engineering/services/database/records/${String(index).padStart(8, '0')}`),
    Buffer.from(`value-${index}-${'x'.repeat(index % 61)}`),
  ]);
  await buildTable(path, entries, {
    blockSize: 1024 * 1024, restartInterval: 16, compression: 'none',
  });
  const reader = await SSTableReader.open(path);
  const blockTimings = [];
  for (let round = 0; round < 5; round += 1) {
    const started = performance.now();
    for (let index = 0; index < 60; index += 1) await reader._readDataBlock(0);
    blockTimings.push(performance.now() - started);
  }
  await reader.close();

  const pattern = Buffer.from('tenant/[a-z]*/shard-??/*.bin');
  const keys = Array.from({ length: 3000 }, (_, index) => (
    Buffer.from(`tenant/abc/shard-${String(index % 100).padStart(2, '0')}/value-${index}.bin`)
  ));
  const legacyGlobTimings = [];
  const compiledGlobTimings = [];
  for (let round = 0; round < 7; round += 1) {
    let started = performance.now();
    for (const key of keys) assert.equal(globMatch(pattern, key), true);
    legacyGlobTimings.push(performance.now() - started);
    const matcher = compileGlob(pattern);
    started = performance.now();
    for (const key of keys) assert.equal(matcher(key), true);
    compiledGlobTimings.push(performance.now() - started);
  }

  t.diagnostic(`8000 MVCC puts: ${median(mvccTimings).toFixed(3)} ms; 60 SSTable block decodes: ${median(blockTimings).toFixed(3)} ms`);
  t.diagnostic(`3000 glob matches, compile per key / compiled once: ${median(legacyGlobTimings).toFixed(3)} / ${median(compiledGlobTimings).toFixed(3)} ms`);
});
