// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
/** @typedef {Float32Array | number[] | ArrayLike<number>} VectorInput */
/** @typedef {{ data: Int8Array, quantized: Int8Array, scale: number }} SQ8Vector */

/**
 * Converts an array-like vector to Float32 precision and validates every value.
 * Existing Float32Arrays are returned without copying.
 *
 * @param {VectorInput} input
 * @returns {Float32Array}
 */
export function toFloat32Array(input) {
  if (input instanceof Float32Array) {
    for (let index = 0; index < input.length; index += 1) {
      if (!Number.isFinite(input[index])) {
        throw new TypeError('Vector components must be finite numbers');
      }
    }
    return input;
  }
  if (input === null || input === undefined || typeof input === 'string'
    || (typeof input !== 'object' && !Array.isArray(input))) {
    throw new TypeError('Vector must be an array or array-like object');
  }
  const length = input.length;
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new RangeError('Vector length must be a non-negative safe integer');
  }
  const output = new Float32Array(length);
  for (let index = 0; index < length; index += 1) {
    const value = input[index];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new TypeError('Vector components must be finite numbers');
    }
    output[index] = value;
    if (!Number.isFinite(output[index])) {
      throw new TypeError('Vector components must be representable as finite Float32 values');
    }
  }
  return output;
}

/** @param {VectorInput} left @param {VectorInput} right @returns {number} */
export function dotProduct(left, right) {
  const a = toFloat32Array(left);
  const b = toFloat32Array(right);
  if (a.length !== b.length) throw new RangeError('Vector dimensions must match');
  let result = 0;
  for (let index = 0; index < a.length; index += 1) result += a[index] * b[index];
  return result;
}

/** @param {VectorInput} left @param {VectorInput} right @returns {number} */
export function dotProductDistance(left, right) {
  const a = toFloat32Array(left);
  const b = toFloat32Array(right);
  if (a.length !== b.length) throw new RangeError('Vector dimensions must match');
  return dotProductDistanceFloat32(a, b);
}

/** @param {VectorInput} left @param {VectorInput} right @returns {number} */
export function squaredL2Distance(left, right) {
  const a = toFloat32Array(left);
  const b = toFloat32Array(right);
  if (a.length !== b.length) throw new RangeError('Vector dimensions must match');
  return squaredL2DistanceFloat32(a, b);
}

/** @param {VectorInput} left @param {VectorInput} right @returns {number} */
export function euclideanDistance(left, right) {
  const a = toFloat32Array(left);
  const b = toFloat32Array(right);
  if (a.length !== b.length) throw new RangeError('Vector dimensions must match');
  return euclideanDistanceFloat32(a, b);
}

/** @param {VectorInput} left @param {VectorInput} right @returns {number} */
export function cosineDistance(left, right) {
  const a = toFloat32Array(left);
  const b = toFloat32Array(right);
  if (a.length !== b.length) throw new RangeError('Vector dimensions must match');
  return cosineDistanceFloat32(a, b);
}

/**
 * Distance kernels for vectors whose dimensions and finite Float32 components
 * have already been validated by an index.
 * @internal
 * @param {Float32Array} left @param {Float32Array} right @returns {number}
 */
export function dotProductDistanceFloat32(left, right) {
  let result = 0;
  for (let index = 0; index < left.length; index += 1) result += left[index] * right[index];
  return -result;
}

/** @internal @param {Float32Array} left @param {Float32Array} right @returns {number} */
export function squaredL2DistanceFloat32(left, right) {
  let result = 0;
  for (let index = 0; index < left.length; index += 1) {
    const difference = left[index] - right[index];
    result += difference * difference;
  }
  return result;
}

/** @internal @param {Float32Array} left @param {Float32Array} right @returns {number} */
export function euclideanDistanceFloat32(left, right) {
  return Math.sqrt(squaredL2DistanceFloat32(left, right));
}

/** @internal @param {Float32Array} left @param {Float32Array} right @returns {number} */
export function cosineDistanceFloat32(left, right) {
  let product = 0;
  let leftSquared = 0;
  let rightSquared = 0;
  for (let index = 0; index < left.length; index += 1) {
    product += left[index] * right[index];
    leftSquared += left[index] * left[index];
    rightSquared += right[index] * right[index];
  }
  if (leftSquared === 0 && rightSquared === 0) return 0;
  if (leftSquared === 0 || rightSquared === 0) return 1;
  return 1 - product / Math.sqrt(leftSquared * rightSquared);
}

/** @param {VectorInput} input @returns {Float32Array} */
export function normalize(input) {
  const vector = toFloat32Array(input);
  let squared = 0;
  for (const value of vector) squared += value * value;
  const output = new Float32Array(vector.length);
  if (squared === 0) return output;
  const magnitude = Math.sqrt(squared);
  for (let index = 0; index < vector.length; index += 1) output[index] = vector[index] / magnitude;
  return output;
}

/**
 * Symmetrically quantizes a vector to signed bytes. A scale of zero represents
 * an all-zero vector and decodes to zero regardless of the quantized values.
 *
 * @param {VectorInput} input
 * @returns {SQ8Vector}
 */
export function encodeSQ8(input) {
  const vector = toFloat32Array(input);
  if (vector.length === 0) throw new RangeError('Cannot quantize an empty vector');
  let maximum = 0;
  for (const value of vector) maximum = Math.max(maximum, Math.abs(value));
  const scale = maximum / 127;
  const data = new Int8Array(vector.length);
  if (scale !== 0) {
    for (let index = 0; index < vector.length; index += 1) {
      data[index] = Math.max(-127, Math.min(127, Math.round(vector[index] / scale)));
    }
  }
  return { data, quantized: data, scale };
}

/**
 * @param {SQ8Vector | Int8Array} encoded
 * @param {number} [scale]
 * @returns {Float32Array}
 */
export function decodeSQ8(encoded, scale) {
  const data = encoded instanceof Int8Array ? encoded : encoded?.data;
  const actualScale = encoded instanceof Int8Array ? scale : encoded?.scale;
  if (!(data instanceof Int8Array)) throw new TypeError('SQ8 data must be an Int8Array');
  if (typeof actualScale !== 'number' || !Number.isFinite(actualScale)) {
    throw new RangeError('SQ8 scale must be a finite non-negative number');
  }
  if (actualScale < 0) throw new RangeError('SQ8 scale must be a finite non-negative number');
  const output = new Float32Array(data.length);
  if (actualScale === 0) return output;
  for (let index = 0; index < data.length; index += 1) output[index] = data[index] * actualScale;
  return output;
}
