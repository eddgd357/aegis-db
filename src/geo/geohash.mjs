// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
export const EARTH_RADIUS_METERS = 6371008.8;
export const EARTH_RADIUS_M = EARTH_RADIUS_METERS;
export const WGS84_SEMI_MAJOR_METERS = 6378137;
export const WGS84_SEMI_MINOR_METERS = 6356752.314245179;
export const GEOHASH_ALPHABET = '0123456789bcdefghjkmnpqrstuvwxyz';
export const DEFAULT_GEOHASH_PRECISION = 12;
export const MAX_GEOHASH_PRECISION = 64;

const DEGREES = Math.PI / 180;
const RADIANS = 180 / Math.PI;
const WGS84_FLATTENING = 1 / 298.257223563;
const DIRECTIONS = Object.freeze({
  n: [0, 1], ne: [1, 1], e: [1, 0], se: [1, -1],
  s: [0, -1], sw: [-1, -1], w: [-1, 0], nw: [-1, 1],
});

/**
 * @typedef {[number, number] | { lat: number, lon: number } |
 *   { latitude: number, longitude: number }} GeoPoint
 * @typedef {{ minLat: number, minLon: number, maxLat: number, maxLon: number }} GeoBBox
 */

/** @param {unknown} value @param {string} name @returns {number} */
function finiteNumber(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${name} must be a finite number`);
  }
  return value;
}

/** @param {unknown} value @param {string} [name] @returns {number} */
export function normalizeLongitude(value, name = 'longitude') {
  const longitude = finiteNumber(value, name);
  if (longitude >= -180 && longitude <= 180) return longitude;
  const normalized = ((longitude + 180) % 360 + 360) % 360 - 180;
  return normalized === -180 && longitude > 0 ? 180 : normalized;
}

/** @param {unknown} value @returns {number} */
export function normalizeLatitude(value) {
  const latitude = finiteNumber(value, 'latitude');
  if (latitude < -90 || latitude > 90) throw new RangeError('latitude must be between -90 and 90');
  return latitude;
}

/**
 * Arrays use GeoJSON's [longitude, latitude] order.
 * @param {GeoPoint} point @returns {{ lat: number, lon: number }}
 */
export function toLonLat(point) {
  if (Array.isArray(point)) {
    if (point.length < 2) throw new TypeError('point arrays must contain longitude and latitude');
    return { lat: normalizeLatitude(point[1]), lon: normalizeLongitude(point[0]) };
  }
  if (point === null || typeof point !== 'object') {
    throw new TypeError('point must be a [longitude, latitude] array or a coordinate object');
  }
  const candidate = /** @type {Record<string, unknown>} */ (point);
  const latitude = candidate.lat ?? candidate.latitude;
  const longitude = candidate.lon ?? candidate.lng ?? candidate.longitude;
  return {
    lat: normalizeLatitude(/** @type {number} */ (latitude)),
    lon: normalizeLongitude(/** @type {number} */ (longitude)),
  };
}

/** @param {unknown} value @param {string} name @returns {number} */
function precisionValue(value, name) {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_GEOHASH_PRECISION) {
    throw new RangeError(`${name} must be an integer between 1 and ${MAX_GEOHASH_PRECISION}`);
  }
  return value;
}

/** @param {unknown} value @returns {string} */
function validateHash(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_GEOHASH_PRECISION) {
    throw new TypeError(`geohash must contain between 1 and ${MAX_GEOHASH_PRECISION} characters`);
  }
  const hash = value.toLowerCase();
  for (const character of hash) {
    if (!GEOHASH_ALPHABET.includes(character)) {
      throw new RangeError(`invalid geohash character: ${character}`);
    }
  }
  return hash;
}

/**
 * @param {number | GeoPoint} latitude @param {number} [longitude]
 * @param {number} [precision] @returns {string}
 */
export function encodeGeohash(latitude, longitude, precision = DEFAULT_GEOHASH_PRECISION) {
  let lat;
  let lon;
  let length;
  if (typeof latitude === 'object' || Array.isArray(latitude)) {
    const point = toLonLat(latitude);
    lat = point.lat;
    lon = point.lon;
    length = precisionValue(longitude ?? DEFAULT_GEOHASH_PRECISION, 'precision');
  } else {
    lat = normalizeLatitude(latitude);
    lon = normalizeLongitude(longitude);
    length = precisionValue(precision, 'precision');
  }
  if (lon === 180) lon = -180;
  let minLat = -90;
  let maxLat = 90;
  let minLon = -180;
  let maxLon = 180;
  let even = true;
  let hash = '';
  let bits = 0;
  let character = 0;
  while (hash.length < length) {
    if (even) {
      const middle = (minLon + maxLon) / 2;
      if (lon >= middle) {
        character = character * 2 + 1;
        minLon = middle;
      } else {
        character *= 2;
        maxLon = middle;
      }
    } else {
      const middle = (minLat + maxLat) / 2;
      if (lat >= middle) {
        character = character * 2 + 1;
        minLat = middle;
      } else {
        character *= 2;
        maxLat = middle;
      }
    }
    even = !even;
    bits += 1;
    if (bits === 5) {
      hash += GEOHASH_ALPHABET[character];
      bits = 0;
      character = 0;
    }
  }
  return hash;
}

/** @param {string} hash @returns {GeoBBox} */
export function geohashBounds(hash) {
  const value = validateHash(hash);
  let minLat = -90;
  let maxLat = 90;
  let minLon = -180;
  let maxLon = 180;
  let even = true;
  for (const character of value) {
    const code = GEOHASH_ALPHABET.indexOf(character);
    for (const mask of [16, 8, 4, 2, 1]) {
      if (even) {
        const middle = (minLon + maxLon) / 2;
        if (code & mask) minLon = middle;
        else maxLon = middle;
      } else {
        const middle = (minLat + maxLat) / 2;
        if (code & mask) minLat = middle;
        else maxLat = middle;
      }
      even = !even;
    }
  }
  return { minLat, minLon, maxLat, maxLon };
}

/** @param {string} hash */
export function decodeGeohash(hash) {
  const bounds = geohashBounds(hash);
  const latitude = (bounds.minLat + bounds.maxLat) / 2;
  const longitude = (bounds.minLon + bounds.maxLon) / 2;
  return {
    latitude,
    longitude,
    lat: latitude,
    lon: longitude,
    error: {
      latitude: (bounds.maxLat - bounds.minLat) / 2,
      longitude: (bounds.maxLon - bounds.minLon) / 2,
    },
    bounds,
  };
}

/** @param {number} latitude @param {number} longitude @returns {[number, number]} */
function reflectAtPole(latitude, longitude) {
  let lat = latitude;
  let lon = longitude;
  if (lat > 90) {
    lat = 180 - lat;
    lon += 180;
  } else if (lat < -90) {
    lat = -180 - lat;
    lon += 180;
  }
  return [lat, lon];
}

/**
 * @param {string} hash
 * @param {keyof typeof DIRECTIONS | 'north' | 'south' | 'east' | 'west' |
 *   'northeast' | 'northwest' | 'southeast' | 'southwest' | [number, number]} direction
 */
export function neighborGeohash(hash, direction) {
  const value = validateHash(hash);
  const bounds = geohashBounds(value);
  let offset;
  if (Array.isArray(direction)) {
    if (direction.length !== 2 || !Number.isSafeInteger(direction[0]) || !Number.isSafeInteger(direction[1])) {
      throw new TypeError('neighbor offset must be a pair of integers');
    }
    offset = direction;
  } else {
    const names = {
      north: 'n', northeast: 'ne', east: 'e', southeast: 'se',
      south: 's', southwest: 'sw', west: 'w', northwest: 'nw',
    };
    const key = typeof direction === 'string' ? direction.toLowerCase() : '';
    const abbreviated = names[key] ?? key;
    offset = DIRECTIONS[abbreviated];
    if (offset === undefined) throw new RangeError(`unknown neighbor direction: ${direction}`);
  }
  const latHeight = bounds.maxLat - bounds.minLat;
  const lonWidth = bounds.maxLon - bounds.minLon;
  const centerLat = (bounds.minLat + bounds.maxLat) / 2;
  const centerLon = (bounds.minLon + bounds.maxLon) / 2;
  const [latitude, longitude] = reflectAtPole(
    centerLat + offset[1] * latHeight,
    centerLon + offset[0] * lonWidth,
  );
  return encodeGeohash(latitude, normalizeLongitude(longitude + 180) - 180, value.length);
}

/** @param {string} hash */
export function neighborGeohashes(hash) {
  return Object.fromEntries(Object.keys(DIRECTIONS).map((direction) => [
    direction, neighborGeohash(hash, /** @type {keyof typeof DIRECTIONS} */ (direction)),
  ]));
}

/** @param {number} value @returns {number} */
function clampLatitude(value) {
  return Math.max(-90, Math.min(90, value));
}

/** @param {number} value @returns {number} */
function clampLongitude(value) {
  return ((value + 180) % 360 + 360) % 360 - 180;
}

/** @param {number} left @param {number} right @returns {number} */
export function longitudeDelta(left, right) {
  return clampLongitude(finiteNumber(left, 'left longitude') - finiteNumber(right, 'right longitude'));
}

/** @param {number} latitude @returns {number} */
function sinLatitude(latitude) {
  if (latitude === 90) return 1;
  if (latitude === -90) return -1;
  return Math.sin(latitude * DEGREES);
}

/** @param {number} latitude @returns {number} */
function cosLatitude(latitude) {
  if (latitude === 90 || latitude === -90) return 0;
  return Math.cos(latitude * DEGREES);
}

/** @param {{ lat: number, lon: number }} from @param {{ lat: number, lon: number }} to */
function haversinePoints(from, to) {
  const deltaLat = (to.lat - from.lat) * DEGREES;
  const deltaLon = longitudeDelta(to.lon, from.lon) * DEGREES;
  const fromCos = cosLatitude(from.lat);
  const toCos = cosLatitude(to.lat);
  const a = Math.sin(deltaLat / 2) ** 2
    + fromCos * toCos * Math.sin(deltaLon / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(Math.max(0, a))));
}

/**
 * Accepts either two points or latitude1, longitude1, latitude2, longitude2.
 * @param {GeoPoint | number} from @param {GeoPoint | number} to
 * @param {number} [otherLatitude] @param {number} [otherLongitude]
 */
export function haversineDistance(from, to, otherLatitude, otherLongitude) {
  if (typeof from === 'number') {
    return haversinePoints(
      { lat: normalizeLatitude(from), lon: normalizeLongitude(to) },
      { lat: normalizeLatitude(otherLatitude), lon: normalizeLongitude(otherLongitude) },
    );
  }
  return haversinePoints(toLonLat(from), toLonLat(/** @type {GeoPoint} */ (to)));
}

/**
 * WGS84 Vincenty inverse distance. The spherical result is used only for the
 * nearly antipodal case where the inverse iteration does not converge.
 * @param {GeoPoint | number} from @param {GeoPoint | number} to
 * @param {number} [otherLatitude] @param {number} [otherLongitude]
 */
export function vincentyDistance(from, to, otherLatitude, otherLongitude) {
  let start;
  let end;
  if (typeof from === 'number') {
    start = { lat: normalizeLatitude(from), lon: normalizeLongitude(to) };
    end = { lat: normalizeLatitude(otherLatitude), lon: normalizeLongitude(otherLongitude) };
  } else {
    start = toLonLat(from);
    end = toLonLat(/** @type {GeoPoint} */ (to));
  }
  if (start.lat === end.lat && (start.lon === end.lon || cosLatitude(start.lat) === 0 && cosLatitude(end.lat) === 0)) {
    return 0;
  }
  const a = WGS84_SEMI_MAJOR_METERS;
  const b = WGS84_SEMI_MINOR_METERS;
  const f = WGS84_FLATTENING;
  const L = longitudeDelta(end.lon, start.lon) * DEGREES;
  const U1 = Math.atan((1 - f) * Math.tan(start.lat * DEGREES));
  const U2 = Math.atan((1 - f) * Math.tan(end.lat * DEGREES));
  const sinU1 = Math.sin(U1);
  const cosU1 = Math.cos(U1);
  const sinU2 = Math.sin(U2);
  const cosU2 = Math.cos(U2);
  let lambda = L;
  let sinSigma = 0;
  let cosSigma = 1;
  let sigma = 0;
  let cosSqAlpha = 0;
  let cos2SigmaM = 0;
  let converged = false;
  for (let iteration = 0; iteration < 200; iteration += 1) {
    const sinLambda = Math.sin(lambda);
    const cosLambda = Math.cos(lambda);
    const x = cosU2 * sinLambda;
    const y = cosU1 * sinU2 - sinU1 * cosU2 * cosLambda;
    sinSigma = Math.hypot(x, y);
    if (sinSigma === 0) return 0;
    cosSigma = sinU1 * sinU2 + cosU1 * cosU2 * cosLambda;
    sigma = Math.atan2(sinSigma, cosSigma);
    const sinAlpha = cosU1 * cosU2 * sinLambda / sinSigma;
    cosSqAlpha = Math.max(0, 1 - sinAlpha * sinAlpha);
    cos2SigmaM = cosSqAlpha === 0 ? 0 : cosSigma - 2 * sinU1 * sinU2 / cosSqAlpha;
    const C = f / 16 * cosSqAlpha * (4 + f * (4 - 3 * cosSqAlpha));
    const previous = lambda;
    lambda = L + (1 - C) * f * sinAlpha * (sigma + C * sinSigma
      * (cos2SigmaM + C * cosSigma * (-1 + 2 * cos2SigmaM * cos2SigmaM)));
    if (Math.abs(lambda - previous) <= 1e-13) {
      converged = true;
      break;
    }
    if (!Number.isFinite(lambda) || Math.abs(lambda) > Math.PI * 2) break;
  }
  if (!converged) return haversinePoints(start, end);
  const uSq = cosSqAlpha * (a * a - b * b) / (b * b);
  const A = 1 + uSq / 16384 * (4096 + uSq * (-768 + uSq * (320 - 175 * uSq)));
  const B = uSq / 1024 * (256 + uSq * (-128 + uSq * (74 - 47 * uSq)));
  const deltaSigma = B * sinSigma * (cos2SigmaM + B / 4 * (cosSigma
    * (-1 + 2 * cos2SigmaM * cos2SigmaM) - B / 6 * cos2SigmaM
    * (-3 + 4 * sinSigma * sinSigma) * (-3 + 4 * cos2SigmaM * cos2SigmaM)));
  return b * A * (sigma - deltaSigma);
}

/** @param {unknown} candidate @returns {GeoBBox} */
function boundingBox(candidate) {
  if (Array.isArray(candidate)) {
    if (candidate.length !== 4) throw new TypeError('bounding box arrays must have four numbers');
    return boundingBox({ minLon: candidate[0], minLat: candidate[1], maxLon: candidate[2], maxLat: candidate[3] });
  }
  if (candidate === null || typeof candidate !== 'object') throw new TypeError('bounding box must be an object or array');
  const box = /** @type {Record<string, unknown>} */ (candidate);
  const minLat = normalizeLatitude(/** @type {number} */ (box.minLat ?? box.minY ?? box.south));
  const maxLat = normalizeLatitude(/** @type {number} */ (box.maxLat ?? box.maxY ?? box.north));
  const minLon = normalizeLongitude(/** @type {number} */ (box.minLon ?? box.minX ?? box.west), 'minLon');
  const maxLon = normalizeLongitude(/** @type {number} */ (box.maxLon ?? box.maxX ?? box.east), 'maxLon');
  if (minLat > maxLat) throw new RangeError('bounding box minLat must not exceed maxLat');
  return { minLat, minLon, maxLat, maxLon };
}

/** @param {GeoBBox} box @param {number} longitude @returns {boolean} */
function containsLongitude(box, longitude) {
  if (box.minLon <= box.maxLon) return longitude >= box.minLon && longitude <= box.maxLon;
  return longitude >= box.minLon || longitude <= box.maxLon;
}

/** @param {number} query @param {number} start @param {number} end @returns {number} */
function nearestLongitudeOnArc(query, start, end) {
  const span = (end - start + 360) % 360;
  const offset = (query - start + 360) % 360;
  if (offset <= span) return query;
  const startDistance = Math.min(offset, 360 - offset);
  const endOffset = (query - end + 360) % 360;
  const endDistance = Math.min(endOffset, 360 - endOffset);
  return startDistance <= endDistance ? start : end;
}

/**
 * Exact minimum spherical distance to a longitude/latitude rectangle. A
 * minimum occurs on one of its four edges unless the point is inside it.
 * @param {GeoPoint} point @param {GeoBBox | number[]} box
 */
export function distanceToBoundingBox(point, box) {
  const query = toLonLat(point);
  const bounds = boundingBox(box);
  if (query.lat >= bounds.minLat && query.lat <= bounds.maxLat
    && containsLongitude(bounds, query.lon)) return 0;
  const candidates = [];
  for (const latitude of [bounds.minLat, bounds.maxLat]) {
    const longitude = containsLongitude(bounds, query.lon)
      ? query.lon : nearestLongitudeOnArc(query.lon, bounds.minLon, bounds.maxLon);
    candidates.push({ lat: latitude, lon: normalizeLongitude(longitude) });
  }
  for (const longitude of [bounds.minLon, bounds.maxLon]) {
    const deltaCos = Math.cos(longitudeDelta(query.lon, longitude) * DEGREES);
    let latitude;
    if (query.lat === 90 || query.lat === -90 || deltaCos === 0) {
      latitude = query.lat < 0 ? bounds.minLat : bounds.maxLat;
    } else {
      const optimal = Math.atan(Math.tan(query.lat * DEGREES) / deltaCos) * RADIANS;
      latitude = Math.max(bounds.minLat, Math.min(bounds.maxLat, optimal));
    }
    candidates.push({ lat: latitude, lon: longitude });
  }
  let minimum = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) minimum = Math.min(minimum, haversinePoints(query, candidate));
  return minimum;
}

/** @param {GeoBBox} left @param {GeoBBox} right */
function boxesOverlap(left, right) {
  if (left.maxLat < right.minLat || right.maxLat < left.minLat) return false;
  const intervals = (box) => box.minLon <= box.maxLon
    ? [[box.minLon, box.maxLon]]
    : [[box.minLon, 180], [-180, box.maxLon]];
  for (const a of intervals(left)) {
    for (const b of intervals(right)) {
      if (a[0] <= b[1] && b[0] <= a[1]) return true;
    }
  }
  return false;
}

/** @param {{ lat: number, lon: number }} center @param {GeoBBox} box */
function boxOutsideRadius(center, box, radius) {
  return distanceToBoundingBox(center, box) > radius;
}

/** @param {{ lat: number, lon: number }} center @param {GeoBBox} box @param {number} radius */
function boxInsideRadius(center, box, radius) {
  if (box.minLon === -180 && box.maxLon === 180 && radius < Math.PI * EARTH_RADIUS_METERS) return false;
  for (const lat of [box.minLat, box.maxLat]) {
    for (const lon of [box.minLon, box.maxLon]) {
      if (haversinePoints(center, { lat, lon }) > radius) return false;
    }
  }
  return true;
}

/**
 * Returns geohash prefixes whose boxes cover a spherical radius. Prefixes may
 * have different lengths when an entire parent cell fits inside the radius.
 * @param {GeoPoint | number} center @param {number} longitudeOrRadius
 * @param {number} [radiusOrPrecision] @param {number} [requestedPrecision]
 */
export function geohashesForRadius(center, longitudeOrRadius, radiusOrPrecision, requestedPrecision) {
  let point;
  let radius;
  let precision;
  if (typeof center === 'number') {
    point = { lat: normalizeLatitude(center), lon: normalizeLongitude(longitudeOrRadius) };
    radius = finiteNumber(radiusOrPrecision, 'radius');
    precision = requestedPrecision;
  } else {
    point = toLonLat(center);
    radius = finiteNumber(longitudeOrRadius, 'radius');
    precision = radiusOrPrecision;
  }
  if (radius < 0) throw new RangeError('radius must be non-negative');
  if (precision !== undefined) precisionValue(precision, 'precision');
  if (radius >= Math.PI * EARTH_RADIUS_METERS) return [''];
  let target = precision;
  if (target === undefined) {
    target = DEFAULT_GEOHASH_PRECISION;
    for (let length = 1; length <= DEFAULT_GEOHASH_PRECISION; length += 1) {
      const box = geohashBounds(encodeGeohash(point, length));
      const diagonal = haversinePoints(
        { lat: box.minLat, lon: box.minLon },
        { lat: box.maxLat, lon: box.maxLon },
      );
      if (diagonal <= Math.max(radius, 1)) {
        target = length;
        break;
      }
    }
  }
  const found = new Set();
  const visit = (prefix) => {
    const box = geohashBounds(prefix);
    if (boxOutsideRadius(point, box, radius)) return;
    if (prefix.length === target || boxInsideRadius(point, box, radius)) {
      found.add(prefix);
      return;
    }
    for (const character of GEOHASH_ALPHABET) visit(prefix + character);
  };
  for (const character of GEOHASH_ALPHABET) visit(character);
  return [...found].sort((left, right) => left.length - right.length || (left < right ? -1 : left > right ? 1 : 0));
}

export const encode = encodeGeohash;
export const decode = decodeGeohash;
export const bounds = geohashBounds;
export const boundingBoxForGeohash = geohashBounds;
export const geohashBBox = geohashBounds;
export const neighbor = neighborGeohash;
export const neighbors = neighborGeohashes;
export const getNeighbors = neighborGeohashes;
export const coverRadius = geohashesForRadius;
export const radiusPrefixes = geohashesForRadius;
export const prefixesForRadius = geohashesForRadius;
export const haversine = haversineDistance;
export const vincenty = vincentyDistance;
export const distanceToBBox = distanceToBoundingBox;
