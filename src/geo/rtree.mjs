// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import {
  distanceToBoundingBox,
  haversineDistance,
  normalizeLatitude,
  normalizeLongitude,
  toLonLat,
} from './geohash.mjs';

/** @typedef {import('./geohash.mjs').GeoPoint} GeoPoint */
/** @typedef {import('./geohash.mjs').GeoBBox} GeoBBox */
/** @typedef {{ bbox: GeoBBox, value: any, id: number }} RTreeEntry */
/** @typedef {{ bbox: GeoBBox | null, leaf: boolean, children: Array<RTreeEntry | RTreeNode>, id: number }} RTreeNode */
/** @typedef {{ minEntries?: number, maxEntries?: number }} RTreeOptions */

/** @param {unknown} value @returns {boolean} */
function object(value) {
  return value !== null && typeof value === 'object';
}

/** @param {unknown} value @returns {boolean} */
function bboxLike(value) {
  if (Array.isArray(value)) return value.length === 4 || value.length === 2;
  if (!object(value)) return false;
  const box = /** @type {Record<string, unknown>} */ (value);
  return (box.minLon !== undefined || box.minX !== undefined || box.west !== undefined)
    || ((box.lat !== undefined || box.latitude !== undefined)
      && (box.lon !== undefined || box.lng !== undefined || box.longitude !== undefined));
}

/**
 * Normalizes [minLon, minLat, maxLon, maxLat], [lon, lat], and common bbox
 * object spellings. minLon > maxLon denotes an antimeridian-crossing box.
 * @param {any} value @returns {GeoBBox}
 */
export function normalizeBBox(value) {
  if (Array.isArray(value)) {
    if (value.length === 2) {
      const point = toLonLat(value);
      return { minLat: point.lat, minLon: point.lon, maxLat: point.lat, maxLon: point.lon };
    }
    if (value.length !== 4) throw new TypeError('bbox arrays must contain two or four numbers');
    return normalizeBBox({ minLon: value[0], minLat: value[1], maxLon: value[2], maxLat: value[3] });
  }
  if (!object(value)) throw new TypeError('bbox must be an object or array');
  const candidate = /** @type {Record<string, unknown>} */ (value);
  if (candidate.bbox !== undefined && candidate.minLat === undefined && candidate.minY === undefined
    && candidate.minLon === undefined && candidate.minX === undefined) {
    return normalizeBBox(candidate.bbox);
  }
  if (candidate.minLat === undefined && candidate.minY === undefined && candidate.south === undefined
    && candidate.minLon === undefined && candidate.minX === undefined && candidate.west === undefined) {
    const point = toLonLat(/** @type {GeoPoint} */ (value));
    return { minLat: point.lat, minLon: point.lon, maxLat: point.lat, maxLon: point.lon };
  }
  const minLat = normalizeLatitude(/** @type {number} */ (candidate.minLat ?? candidate.minY ?? candidate.south));
  const maxLat = normalizeLatitude(/** @type {number} */ (candidate.maxLat ?? candidate.maxY ?? candidate.north));
  const minLon = normalizeLongitude(/** @type {number} */ (candidate.minLon ?? candidate.minX ?? candidate.west), 'minLon');
  const maxLon = normalizeLongitude(/** @type {number} */ (candidate.maxLon ?? candidate.maxX ?? candidate.east), 'maxLon');
  if (minLat > maxLat) throw new RangeError('bbox minLat must not exceed maxLat');
  return { minLat, minLon, maxLat, maxLon };
}

/** @param {GeoBBox} box @returns {number} */
export function bboxArea(box) {
  const width = box.minLon <= box.maxLon ? box.maxLon - box.minLon : 360 - box.minLon + box.maxLon;
  return width * (box.maxLat - box.minLat);
}

/** @param {GeoBBox} box @returns {Array<[number, number]>} */
function longitudeIntervals(box) {
  return box.minLon <= box.maxLon
    ? [[box.minLon, box.maxLon]]
    : [[box.minLon, 180], [-180, box.maxLon]];
}

/** @param {GeoBBox} box @returns {boolean} */
function includesDateline(box) {
  return box.minLon === -180 || box.maxLon === 180 || box.minLon > box.maxLon;
}

/** @param {GeoBBox} a @param {GeoBBox} b */
function normalizedBBoxIntersects(a, b) {
  if (a.maxLat < b.minLat || b.maxLat < a.minLat) return false;
  const aCrosses = a.minLon > a.maxLon;
  const bCrosses = b.minLon > b.maxLon;
  if (!aCrosses && !bCrosses) {
    if (a.minLon <= b.maxLon && b.minLon <= a.maxLon) return true;
  } else if (aCrosses && bCrosses) {
    return true;
  } else {
    const crossing = aCrosses ? a : b;
    const regular = aCrosses ? b : a;
    if (regular.maxLon >= crossing.minLon || regular.minLon <= crossing.maxLon) return true;
  }
  return includesDateline(a) && includesDateline(b);
}

/** @param {GeoBBox | number[]} left @param {GeoBBox | number[]} right */
export function bboxIntersects(left, right) {
  return normalizedBBoxIntersects(normalizeBBox(left), normalizeBBox(right));
}

/** @param {GeoBBox | number[]} outer @param {GeoBBox | number[]} inner */
export function bboxContains(outer, inner) {
  const a = normalizeBBox(outer);
  const b = normalizeBBox(inner);
  if (b.minLat < a.minLat || b.maxLat > a.maxLat) return false;
  if (b.minLon === b.maxLon && Math.abs(b.minLon) === 180) return includesDateline(a);
  return longitudeIntervals(b).every((interval) => longitudeIntervals(a)
    .some((container) => container[0] <= interval[0] && container[1] >= interval[1]));
}

/** @param {GeoBBox[]} boxes @returns {GeoBBox | null} */
function unionBoxes(boxes) {
  if (boxes.length === 0) return null;
  const minLat = Math.min(...boxes.map((box) => box.minLat));
  const maxLat = Math.max(...boxes.map((box) => box.maxLat));
  if (boxes.some((box) => box.minLon === -180 && box.maxLon === 180)) {
    return { minLat, minLon: -180, maxLat, maxLon: 180 };
  }
  let bestStart = -180;
  let bestWidth = 360;
  for (const first of boxes) {
    const base = first.minLon;
    let width = 0;
    for (const box of boxes) {
      let start = box.minLon;
      while (start < base) start += 360;
      while (start >= base + 360) start -= 360;
      const span = box.minLon <= box.maxLon ? box.maxLon - box.minLon : 360 - box.minLon + box.maxLon;
      width = Math.max(width, start - base + span);
    }
    if (width < bestWidth) {
      bestWidth = width;
      bestStart = base;
    }
  }
  if (bestWidth >= 360) return { minLat, minLon: -180, maxLat, maxLon: 180 };
  return {
    minLat,
    minLon: normalizeLongitude(bestStart),
    maxLat,
    maxLon: normalizeLongitude(bestStart + bestWidth),
  };
}

/** @param {GeoBBox[]} boxes @returns {GeoBBox | null} */
export function bboxUnion(boxes) {
  if (!Array.isArray(boxes)) throw new TypeError('boxes must be an array');
  return unionBoxes(boxes.map(normalizeBBox));
}

/** @param {GeoBBox} box @param {GeoBBox} other @returns {number} */
function enlargedArea(box, other) {
  return bboxArea(unionBoxes([box, other])) - bboxArea(box);
}

/** @param {GeoPoint} point @param {Array<{ lon: number, lat: number }>} ring */
function pointInRing(point, ring) {
  if (ring.length < 3) return false;
  const unwrapped = [];
  let previous = ring[0].lon;
  unwrapped.push({ lon: previous, lat: ring[0].lat });
  for (let index = 1; index < ring.length; index += 1) {
    let longitude = ring[index].lon;
    while (longitude - previous > 180) longitude -= 360;
    while (longitude - previous < -180) longitude += 360;
    unwrapped.push({ lon: longitude, lat: ring[index].lat });
    previous = longitude;
  }
  const query = toLonLat(point);
  const longitude = query.lon + 360 * Math.round((unwrapped[0].lon - query.lon) / 360);
  const latitude = query.lat;
  let inside = false;
  for (let index = 0, previousIndex = unwrapped.length - 1; index < unwrapped.length; previousIndex = index, index += 1) {
    const a = unwrapped[previousIndex];
    const b = unwrapped[index];
    const dx = b.lon - a.lon;
    const dy = b.lat - a.lat;
    const cross = (longitude - a.lon) * dy - (latitude - a.lat) * dx;
    const scale = Math.max(1, Math.abs(dx), Math.abs(dy));
    if (Math.abs(cross) <= 1e-12 * scale
      && longitude >= Math.min(a.lon, b.lon) - 1e-12 && longitude <= Math.max(a.lon, b.lon) + 1e-12
      && latitude >= Math.min(a.lat, b.lat) - 1e-12 && latitude <= Math.max(a.lat, b.lat) + 1e-12) {
      return true;
    }
    if ((a.lat > latitude) !== (b.lat > latitude)
      && longitude < (b.lon - a.lon) * (latitude - a.lat) / (b.lat - a.lat) + a.lon) {
      inside = !inside;
    }
  }
  return inside;
}

/** @param {any} polygon @returns {Array<Array<{ lon: number, lat: number }>>} */
function polygonRings(polygon) {
  let coordinates = polygon;
  if (object(polygon) && !Array.isArray(polygon)) {
    if (polygon.type !== undefined && polygon.type !== 'Polygon') {
      throw new TypeError('polygon must be a GeoJSON Polygon or a coordinate ring');
    }
    coordinates = polygon.coordinates ?? polygon.rings;
  }
  if (!Array.isArray(coordinates) || coordinates.length === 0) {
    throw new TypeError('polygon must contain an outer ring');
  }
  const first = coordinates[0];
  const firstIsPoint = Array.isArray(first)
    ? typeof first[0] === 'number'
    : object(first) && (first.lat !== undefined || first.latitude !== undefined);
  const rings = firstIsPoint ? [coordinates] : coordinates;
  return rings.map((ring) => {
    if (!Array.isArray(ring) || ring.length < 3) throw new RangeError('polygon rings need at least three points');
    const points = ring.map(toLonLat);
    if (points.length > 3 && points[0].lat === points.at(-1).lat && points[0].lon === points.at(-1).lon) points.pop();
    if (points.length < 3) throw new RangeError('polygon rings need at least three distinct positions');
    return points;
  });
}

/** @param {GeoPoint} point @param {Array<Array<{ lon: number, lat: number }>>} rings */
function pointInNormalizedPolygon(point, rings) {
  if (!pointInRing(point, rings[0])) return false;
  for (let index = 1; index < rings.length; index += 1) {
    if (pointInRing(point, rings[index])) return false;
  }
  return true;
}

/**
 * Ray-casting point containment. Outer-ring boundaries are included; holes and
 * hole boundaries are excluded. GeoJSON polygons and simple rings are accepted.
 * @param {GeoPoint} point @param {any} polygon
 */
export function pointInPolygon(point, polygon) {
  return pointInNormalizedPolygon(point, polygonRings(polygon));
}

/** @param {{ lon: number, lat: number }} a @param {{ lon: number, lat: number }} b
 *  @param {{ lon: number, lat: number }} c */
function orientation(a, b, c) {
  return (b.lon - a.lon) * (c.lat - a.lat) - (b.lat - a.lat) * (c.lon - a.lon);
}

/** @param {{ lon: number, lat: number }} a @param {{ lon: number, lat: number }} b
 *  @param {{ lon: number, lat: number }} c @param {{ lon: number, lat: number }} d */
function segmentsIntersect(a, b, c, d) {
  const epsilon = 1e-12;
  const abC = orientation(a, b, c);
  const abD = orientation(a, b, d);
  const cdA = orientation(c, d, a);
  const cdB = orientation(c, d, b);
  if (((abC > epsilon && abD < -epsilon) || (abC < -epsilon && abD > epsilon))
    && ((cdA > epsilon && cdB < -epsilon) || (cdA < -epsilon && cdB > epsilon))) return true;
  const onSegment = (p, q, r, cross) => Math.abs(cross) <= epsilon
    && q.lon >= Math.min(p.lon, r.lon) - epsilon && q.lon <= Math.max(p.lon, r.lon) + epsilon
    && q.lat >= Math.min(p.lat, r.lat) - epsilon && q.lat <= Math.max(p.lat, r.lat) + epsilon;
  return onSegment(a, c, b, abC) || onSegment(a, d, b, abD)
    || onSegment(c, a, d, cdA) || onSegment(c, b, d, cdB);
}

/** @param {Array<{ lon: number, lat: number }>} ring */
function unwrapRing(ring) {
  const result = [{ ...ring[0] }];
  for (let index = 1; index < ring.length; index += 1) {
    let longitude = ring[index].lon;
    const previous = result[index - 1].lon;
    while (longitude - previous > 180) longitude -= 360;
    while (longitude - previous < -180) longitude += 360;
    result.push({ lon: longitude, lat: ring[index].lat });
  }
  return result;
}

/** @param {GeoBBox} box @param {Array<Array<{ lon: number, lat: number }>>} rings */
function rectanglePolygonIntersects(box, rings) {
  const corners = [
    { lon: box.minLon, lat: box.minLat }, { lon: box.minLon, lat: box.maxLat },
    { lon: box.maxLon, lat: box.minLat }, { lon: box.maxLon, lat: box.maxLat },
  ];
  if (corners.some((point) => pointInNormalizedPolygon(point, rings))) return true;
  const rectangleEdges = [
    [corners[0], corners[1]], [corners[1], corners[3]],
    [corners[3], corners[2]], [corners[2], corners[0]],
  ];
  for (const ring of rings) {
    const unwrapped = unwrapRing(ring);
    for (const shift of [-360, 0, 360]) {
      const shifted = unwrapped.map((point) => ({ lon: point.lon + shift, lat: point.lat }));
      for (let index = 0; index < shifted.length; index += 1) {
        const a = shifted[index];
        const b = shifted[(index + 1) % shifted.length];
        if (a.lon >= box.minLon && a.lon <= box.maxLon && a.lat >= box.minLat && a.lat <= box.maxLat) return true;
        if (rectangleEdges.some(([c, d]) => segmentsIntersect(a, b, c, d))) return true;
      }
    }
  }
  return false;
}

/** @param {GeoBBox} bounds @param {Array<Array<{ lon: number, lat: number }>>} rings */
function normalizedBBoxIntersectsPolygon(bounds, rings) {
  return longitudeIntervals(bounds).some(([minLon, maxLon]) => rectanglePolygonIntersects(
    { minLat: bounds.minLat, minLon, maxLat: bounds.maxLat, maxLon }, rings,
  ));
}

/** @param {GeoBBox | number[]} box @param {any} polygon */
export function bboxIntersectsPolygon(box, polygon) {
  return normalizedBBoxIntersectsPolygon(normalizeBBox(box), polygonRings(polygon));
}

/** @param {Array<Array<{ lon: number, lat: number }>>} rings @returns {GeoBBox} */
function normalizedPolygonBBox(rings) {
  const ring = rings[0];
  const unwrapped = unwrapRing(ring);
  const minLon = Math.min(...unwrapped.map((point) => point.lon));
  const maxLon = Math.max(...unwrapped.map((point) => point.lon));
  return {
    minLat: Math.min(...ring.map((point) => point.lat)),
    minLon: normalizeLongitude(minLon),
    maxLat: Math.max(...ring.map((point) => point.lat)),
    maxLon: maxLon - minLon >= 360 ? 180 : normalizeLongitude(maxLon),
  };
}

/** @template T */
class MinHeap {
  /** @param {(left: T, right: T) => number} compare */
  constructor(compare) {
    this.compare = compare;
    /** @type {T[]} */
    this.values = [];
  }

  get size() { return this.values.length; }

  /** @param {T} value */
  push(value) {
    const values = this.values;
    values.push(value);
    let index = values.length - 1;
    while (index > 0) {
      const parent = (index - 1) >>> 1;
      if (this.compare(values[parent], value) <= 0) break;
      values[index] = values[parent];
      index = parent;
    }
    values[index] = value;
  }

  /** @returns {T | undefined} */
  pop() {
    const values = this.values;
    if (values.length === 0) return undefined;
    const first = values[0];
    const last = values.pop();
    if (values.length > 0) {
      let index = 0;
      while (true) {
        const left = index * 2 + 1;
        if (left >= values.length) break;
        const right = left + 1;
        const child = right < values.length && this.compare(values[right], values[left]) < 0 ? right : left;
        if (this.compare(last, values[child]) <= 0) break;
        values[index] = values[child];
        index = child;
      }
      values[index] = last;
    }
    return first;
  }

  peek() { return this.values[0]; }
}

/** @param {any} record @returns {{ bbox: GeoBBox, value: any }} */
function normalizeRecord(record) {
  if (Array.isArray(record) && record.length === 2 && bboxLike(record[0])) {
    return { bbox: normalizeBBox(record[0]), value: record[1] };
  }
  if (!object(record)) throw new TypeError('bulk-load records must be [bbox, value] pairs or record objects');
  if (record.bbox !== undefined) {
    return {
      bbox: normalizeBBox(record.bbox),
      value: record.value !== undefined ? record.value : record.item !== undefined ? record.item : record.data,
    };
  }
  if (!bboxLike(record)) throw new TypeError('bulk-load record is missing its bbox');
  return {
    bbox: normalizeBBox(record),
    value: record.value !== undefined ? record.value : record.item !== undefined ? record.item : record.data !== undefined ? record.data : record,
  };
}

export class RTree {
  /** @param {RTreeOptions | number} [options] */
  constructor(options = {}) {
    if (typeof options === 'number') options = { maxEntries: options };
    if (!object(options) || Array.isArray(options)) throw new TypeError('RTree options must be an object');
    this.maxEntries = options.maxEntries ?? 9;
    this.minEntries = options.minEntries ?? Math.min(
      Math.floor(this.maxEntries / 2), Math.max(2, Math.ceil(this.maxEntries * 0.4)),
    );
    if (!Number.isSafeInteger(this.maxEntries) || this.maxEntries < 2) {
      throw new RangeError('maxEntries must be an integer of at least 2');
    }
    if (!Number.isSafeInteger(this.minEntries) || this.minEntries < 1
      || this.minEntries > Math.floor(this.maxEntries / 2)) {
      throw new RangeError('minEntries must be between 1 and floor(maxEntries / 2)');
    }
    /** @type {RTreeNode} */
    this.root = this._node(true, []);
    this._size = 0;
    this._nextEntryId = 0;
    this._nextNodeId = 1;
  }

  get size() { return this._size; }
  get count() { return this._size; }
  get bbox() { return this.root.bbox === null ? null : { ...this.root.bbox }; }

  get height() {
    let height = 0;
    let node = this.root;
    while (node !== null) {
      height += 1;
      if (node.leaf) break;
      node = node.children[0];
    }
    return height;
  }

  /** @param {boolean} leaf @param {Array<any>} children @returns {RTreeNode} */
  _node(leaf, children) {
    return {
      bbox: unionBoxes(children.map((child) => child.bbox)),
      leaf,
      children,
      id: this._nextNodeId++,
    };
  }

  /**
   * @param {any} bbox @param {any} [value] @returns {this}
   */
  insert(bbox, value) {
    let bounds;
    let item;
    if (value === undefined && object(bbox) && !Array.isArray(bbox)
      && (bbox.bbox !== undefined || bbox.value !== undefined || bbox.item !== undefined || bbox.data !== undefined)) {
      ({ bbox: bounds, value: item } = normalizeRecord(bbox));
    } else if (value !== undefined && !bboxLike(bbox) && bboxLike(value)) {
      bounds = normalizeBBox(value);
      item = bbox;
    } else {
      bounds = normalizeBBox(bbox);
      item = value !== undefined ? value : bbox;
    }
    const entry = { bbox: bounds, value: item, id: this._nextEntryId++ };
    this._insertEntry(entry);
    this._size += 1;
    return this;
  }

  /** @param {RTreeEntry} entry @returns {void} */
  _insertEntry(entry) {
    const split = this._insert(this.root, entry);
    if (split !== null) {
      this.root = this._node(false, [this.root, split]);
    }
  }

  /** @param {RTreeNode} node @param {RTreeEntry} entry @returns {RTreeNode | null} */
  _insert(node, entry) {
    if (node.leaf) {
      node.children.push(entry);
    } else {
      let selected = node.children[0];
      let bestEnlargement = enlargedArea(selected.bbox, entry.bbox);
      let bestArea = bboxArea(selected.bbox);
      for (let index = 1; index < node.children.length; index += 1) {
        const child = node.children[index];
        const enlargement = enlargedArea(child.bbox, entry.bbox);
        const area = bboxArea(child.bbox);
        if (enlargement < bestEnlargement || enlargement === bestEnlargement && area < bestArea) {
          selected = child;
          bestEnlargement = enlargement;
          bestArea = area;
        }
      }
      const split = this._insert(selected, entry);
      if (split !== null) node.children.push(split);
    }
    node.bbox = unionBoxes(node.children.map((child) => child.bbox));
    return node.children.length > this.maxEntries ? this._splitNode(node) : null;
  }

  /** @param {RTreeNode} node @returns {RTreeNode} */
  _splitNode(node) {
    const remaining = [...node.children];
    let first = 0;
    let second = 1;
    let greatestWaste = Number.NEGATIVE_INFINITY;
    for (let left = 0; left < remaining.length; left += 1) {
      for (let right = left + 1; right < remaining.length; right += 1) {
        const combined = unionBoxes([remaining[left].bbox, remaining[right].bbox]);
        const waste = bboxArea(combined) - bboxArea(remaining[left].bbox) - bboxArea(remaining[right].bbox);
        if (waste > greatestWaste) {
          greatestWaste = waste;
          first = left;
          second = right;
        }
      }
    }
    const leftChildren = [remaining[first]];
    const rightChildren = [remaining[second]];
    remaining.splice(Math.max(first, second), 1);
    remaining.splice(Math.min(first, second), 1);
    let leftBox = leftChildren[0].bbox;
    let rightBox = rightChildren[0].bbox;
    while (remaining.length > 0) {
      if (leftChildren.length + remaining.length === this.minEntries) {
        leftChildren.push(...remaining.splice(0));
        break;
      }
      if (rightChildren.length + remaining.length === this.minEntries) {
        rightChildren.push(...remaining.splice(0));
        break;
      }
      let selected = 0;
      let preference = Number.NEGATIVE_INFINITY;
      let selectedLeftGrowth = 0;
      let selectedRightGrowth = 0;
      for (let index = 0; index < remaining.length; index += 1) {
        const leftGrowth = enlargedArea(leftBox, remaining[index].bbox);
        const rightGrowth = enlargedArea(rightBox, remaining[index].bbox);
        const difference = Math.abs(leftGrowth - rightGrowth);
        if (difference > preference) {
          selected = index;
          preference = difference;
          selectedLeftGrowth = leftGrowth;
          selectedRightGrowth = rightGrowth;
        }
      }
      const child = remaining.splice(selected, 1)[0];
      if (selectedLeftGrowth < selectedRightGrowth
        || selectedLeftGrowth === selectedRightGrowth && leftChildren.length <= rightChildren.length) {
        leftChildren.push(child);
      } else {
        rightChildren.push(child);
      }
      leftBox = unionBoxes(leftChildren.map((item) => item.bbox));
      rightBox = unionBoxes(rightChildren.map((item) => item.bbox));
    }
    node.children = leftChildren;
    node.bbox = unionBoxes(leftChildren.map((child) => child.bbox));
    return this._node(node.leaf, rightChildren);
  }

  /** @param {Array<any>} records @returns {this} */
  load(records) {
    if (!Array.isArray(records)) throw new TypeError('bulk-load records must be an array');
    const loaded = records.map((record) => {
      const normalized = normalizeRecord(record);
      return { ...normalized, id: this._nextEntryId++ };
    });
    const entries = [...this._entries(), ...loaded];
    this.root = this._buildSTR(entries);
    this._size = entries.length;
    return this;
  }

  bulkLoad(records) { return this.load(records); }

  /** @param {Array<any>} records @param {RTreeOptions | number} [options] */
  static bulkLoad(records, options) {
    return new RTree(options).load(records);
  }

  static from(records, options) { return RTree.bulkLoad(records, options); }

  /** @param {RTreeEntry[]} entries @returns {RTreeNode} */
  _buildSTR(entries) {
    if (entries.length <= this.maxEntries) return this._node(true, entries);
    /** @type {RTreeNode[]} */
    let level = this._strLevel(entries, true);
    while (level.length > this.maxEntries) level = this._strLevel(level, false);
    return this._node(false, level);
  }

  /** @param {Array<RTreeEntry | RTreeNode>} items @param {boolean} leaf @returns {RTreeNode[]} */
  _strLevel(items, leaf) {
    const nodeCount = Math.ceil(items.length / this.maxEntries);
    const sliceCount = Math.ceil(Math.sqrt(nodeCount));
    const sliceSize = Math.ceil(nodeCount / sliceCount) * this.maxEntries;
    const sorted = [...items].sort((left, right) => {
      const a = (left.bbox.minLon + left.bbox.maxLon) / 2;
      const b = (right.bbox.minLon + right.bbox.maxLon) / 2;
      return a - b || left.id - right.id;
    });
    const nodes = [];
    for (let slice = 0; slice < sorted.length; slice += sliceSize) {
      const group = sorted.slice(slice, slice + sliceSize).sort((left, right) => {
        const a = (left.bbox.minLat + left.bbox.maxLat) / 2;
        const b = (right.bbox.minLat + right.bbox.maxLat) / 2;
        return a - b || left.id - right.id;
      });
      for (let offset = 0; offset < group.length; offset += this.maxEntries) {
        nodes.push(this._node(leaf, group.slice(offset, offset + this.maxEntries)));
      }
    }
    return nodes;
  }

  /** @param {GeoBBox | number[]} query @param {(entry: RTreeEntry) => boolean} predicate @returns {RTreeEntry[]} */
  _searchEntries(query, predicate) {
    if (this.root.bbox === null || !normalizedBBoxIntersects(this.root.bbox, query)) return [];
    const found = [];
    const stack = [this.root];
    while (stack.length > 0) {
      const node = stack.pop();
      if (node.bbox === null || !normalizedBBoxIntersects(node.bbox, query)) continue;
      for (const child of node.children) {
        if (!normalizedBBoxIntersects(child.bbox, query)) continue;
        if (node.leaf) {
          if (predicate(child)) found.push(child);
        } else {
          stack.push(child);
        }
      }
    }
    return found.sort((left, right) => left.id - right.id);
  }

  /** @param {GeoBBox | number[]} query @returns {any[]} */
  search(query) {
    return this.searchEntries(query).map((entry) => entry.value);
  }

  /** @param {GeoBBox | number[]} query */
  searchEntries(query) {
    const bounds = normalizeBBox(query);
    return this._searchEntries(bounds, () => true).map((entry) => ({
      bbox: { ...entry.bbox }, value: entry.value, item: entry.value, id: entry.id,
    }));
  }

  searchBBox(query) { return this.search(query); }
  queryBBox(query) { return this.search(query); }
  intersects(query) { return this.search(query); }

  /**
   * @param {GeoPoint} center @param {number} radius
   * @param {{ withDistances?: boolean }} [options]
   */
  radiusSearch(center, radius, options = {}) {
    const point = toLonLat(center);
    if (typeof radius !== 'number' || !Number.isFinite(radius) || radius < 0) {
      throw new RangeError('radius must be a non-negative finite number');
    }
    if (!object(options) || typeof options.withDistances !== 'undefined' && typeof options.withDistances !== 'boolean') {
      throw new TypeError('radius options must be an object with a boolean withDistances option');
    }
    if (this.root.bbox === null) return [];
    const query = { minLat: -90, minLon: -180, maxLat: 90, maxLon: 180 };
    const found = [];
    const stack = [this.root];
    while (stack.length > 0) {
      const node = stack.pop();
      if (node.bbox === null || !normalizedBBoxIntersects(node.bbox, query)
        || distanceToBoundingBox(point, node.bbox) > radius) continue;
      for (const child of node.children) {
        const distance = distanceToBoundingBox(point, child.bbox);
        if (distance > radius) continue;
        if (node.leaf) found.push({ entry: child, distance });
        else stack.push(child);
      }
    }
    found.sort((left, right) => left.entry.id - right.entry.id);
    return found.map(({ entry, distance }) => options.withDistances
      ? { value: entry.value, item: entry.value, bbox: { ...entry.bbox }, distance, id: entry.id }
      : entry.value);
  }

  searchRadius(center, radius, options) { return this.radiusSearch(center, radius, options); }
  withinRadius(center, radius, options) { return this.radiusSearch(center, radius, options); }

  /** @param {any} polygon @returns {any[]} */
  polygonSearch(polygon) {
    const rings = polygonRings(polygon);
    const bounds = normalizedPolygonBBox(rings);
    return this._searchEntries(bounds, (entry) => normalizedBBoxIntersectsPolygon(entry.bbox, rings))
      .map((entry) => entry.value);
  }

  searchPolygon(polygon) { return this.polygonSearch(polygon); }
  withinPolygon(polygon) { return this.polygonSearch(polygon); }

  /**
   * Exact best-first nearest-neighbor search. Distances are to the closest
   * point in each entry bbox, in meters. Ties use insertion order.
   * @param {GeoPoint} center @param {number} k
   * @param {{ withDistances?: boolean }} [options]
   */
  knn(center, k, options = {}) {
    const point = toLonLat(center);
    if (!Number.isSafeInteger(k) || k < 0) throw new RangeError('k must be a non-negative safe integer');
    if (!object(options) || typeof options.withDistances !== 'undefined' && typeof options.withDistances !== 'boolean') {
      throw new TypeError('kNN options must be an object with a boolean withDistances option');
    }
    if (k === 0 || this.root.bbox === null) return [];
    const heap = new MinHeap((left, right) => left.distance - right.distance || left.order - right.order);
    heap.push({ distance: distanceToBoundingBox(point, this.root.bbox), order: this.root.id, node: this.root, entry: null });
    const found = [];
    let cutoff = Number.POSITIVE_INFINITY;
    while (heap.size > 0) {
      if (found.length >= k && heap.peek().distance > cutoff) break;
      const current = heap.pop();
      if (current.entry !== null) {
        found.push(current);
        if (found.length === k) cutoff = current.distance;
        else if (found.length > k) cutoff = Math.min(cutoff, current.distance);
        continue;
      }
      const node = current.node;
      for (const child of node.children) {
        const distance = distanceToBoundingBox(point, child.bbox);
        if (distance <= cutoff) {
          heap.push({
            distance,
            order: node.leaf ? child.id : child.id,
            node: node.leaf ? null : child,
            entry: node.leaf ? child : null,
          });
        }
      }
    }
    found.sort((left, right) => left.distance - right.distance || left.entry.id - right.entry.id);
    return found.slice(0, k).map(({ entry, distance }) => options.withDistances
      ? { value: entry.value, item: entry.value, bbox: { ...entry.bbox }, distance, id: entry.id }
      : entry.value);
  }

  nearest(center, options = {}) {
    return this.knn(center, 1, options)[0] ?? null;
  }

  nearestNeighbors(center, k, options) { return this.knn(center, k, options); }
  searchKNN(center, k, options) { return this.knn(center, k, options); }

  /**
   * Removes one matching value, optionally constrained to its original bbox.
   * @param {any} value @param {GeoBBox | number[]} [bbox]
   */
  remove(value, bbox) {
    let item = value;
    let bounds = bbox;
    if (bbox !== undefined && bboxLike(value) && !bboxLike(bbox)) {
      item = bbox;
      bounds = value;
    } else if (bbox === undefined && object(value) && value.bbox !== undefined
      && (value.value !== undefined || value.item !== undefined || value.data !== undefined)) {
      item = value.value !== undefined ? value.value : value.item !== undefined ? value.item : value.data;
      bounds = value.bbox;
    }
    const query = bounds === undefined ? null : normalizeBBox(bounds);
    const removed = this._remove(this.root, item, query);
    if (removed.found) this._size -= 1;
    for (const entry of removed.orphans) this._insertEntry(entry);
    if (!this.root.leaf && this.root.children.length === 1) this.root = this.root.children[0];
    if (this.root.children.length === 0) this.root = this._node(true, []);
    else this.root.bbox = unionBoxes(this.root.children.map((child) => child.bbox));
    return removed.found;
  }

  delete(value, bbox) { return this.remove(value, bbox); }

  /** @param {RTreeNode} node @param {any} value @param {GeoBBox | null} query */
  _remove(node, value, query) {
    if (node.bbox === null || query !== null && !normalizedBBoxIntersects(node.bbox, query)) {
      return { found: false, orphans: [] };
    }
    const orphans = [];
    if (node.leaf) {
      const index = node.children.findIndex((entry) => entry.value === value
        && (query === null || normalizedBBoxIntersects(entry.bbox, query)));
      if (index === -1) return { found: false, orphans };
      node.children.splice(index, 1);
      node.bbox = unionBoxes(node.children.map((child) => child.bbox));
      return { found: true, orphans };
    }
    for (let index = 0; index < node.children.length; index += 1) {
      const child = node.children[index];
      const removed = this._remove(child, value, query);
      if (!removed.found) continue;
      orphans.push(...removed.orphans);
      if (child.children.length === 0) {
        node.children.splice(index, 1);
      } else if (child.children.length < this.minEntries) {
        node.children.splice(index, 1);
        this._collectEntries(child, orphans);
      } else {
        child.bbox = unionBoxes(child.children.map((entry) => entry.bbox));
      }
      node.bbox = unionBoxes(node.children.map((entry) => entry.bbox));
      return { found: true, orphans };
    }
    return { found: false, orphans };
  }

  /** @param {RTreeNode} node @param {RTreeEntry[]} entries */
  _collectEntries(node, entries) {
    if (node.leaf) entries.push(...node.children);
    else for (const child of node.children) this._collectEntries(child, entries);
  }

  clear() {
    this.root = this._node(true, []);
    this._size = 0;
    return this;
  }

  _entries() {
    const entries = [];
    const visit = (node) => {
      if (node.leaf) entries.push(...node.children);
      else for (const child of node.children) visit(child);
    };
    visit(this.root);
    return entries.sort((left, right) => left.id - right.id);
  }

  entries() {
    return this._entries().map((entry) => ({ bbox: { ...entry.bbox }, value: entry.value, item: entry.value, id: entry.id }));
  }

  all() { return this._entries().map((entry) => entry.value); }

  stats() {
    let nodes = 0;
    let leaves = 0;
    let maxDepth = 0;
    const visit = (node, depth) => {
      nodes += 1;
      if (node.leaf) leaves += 1;
      maxDepth = Math.max(maxDepth, depth);
      if (!node.leaf) for (const child of node.children) visit(child, depth + 1);
    };
    visit(this.root, 1);
    return { size: this._size, nodes, leaves, height: maxDepth, maxEntries: this.maxEntries, minEntries: this.minEntries };
  }
}

export { RTree as STRTree, haversineDistance };
export default RTree;
