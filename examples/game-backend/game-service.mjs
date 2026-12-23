import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

import { AegisEngine } from '../../src/engine/aegis-engine.mjs';
import { GraphStore } from '../../src/graph/graph-store.mjs';
import { canonicalJSON } from '../../src/security/rbac.mjs';
import { WriteConflictError } from '../../src/storage/mvcc.mjs';

const PLAYER_PREFIX = 'game:player:';
const IDEMPOTENCY_PREFIX = 'game:idempotency:';
const SOCIAL_KEY = 'game:social:snapshot';
const SOCIAL_VERSION = 1;
const DEFAULT_ONLINE_TTL_MS = 60_000;
const ONLINE_METRIC = 'game_online_players';
const LATENCY_METRIC = 'game_latency_ms';
const CHURN_METRIC = 'game_churn_total';
const DEFAULT_LEADERBOARD_LIMIT = 10;
const MAX_LEADERBOARD_LIMIT = 100;

/** @typedef {{ gold?: number, items?: Record<string, number> | Array<{ itemId: string, quantity: number }>, item?: string, itemId?: string, quantity?: number }} TradeRequest */
/** @typedef {{ id: string, name: string, gold: number, inventory: Record<string, number>, score: number, revision: number, createdAtMs: number, updatedAtMs: number }} Player */

export class GameServiceError extends Error {
  /** @param {string} code @param {string} message @param {number} [status=400] @param {object} [options] */
  constructor(code, message, status = 400, options = {}) {
    super(message, options);
    this.name = 'GameServiceError';
    this.code = code;
    this.status = status;
  }
}

/** @param {unknown} value @param {string} name @returns {asserts value is Record<string, any>} */
function object(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
}

/** @param {unknown} value @param {string} name @returns {string} */
function identifier(value, name) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 256 || value.includes('\0')) {
    throw new GameServiceError('INVALID_ID', `${name} must be a non-empty string of at most 256 characters`);
  }
  return value;
}

/** @param {unknown} value @param {string} name @returns {number} */
function nonNegativeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new GameServiceError('INVALID_AMOUNT', `${name} must be a non-negative safe integer`);
  }
  return value;
}

/** @param {unknown} value @param {string} name @returns {number} */
function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new GameServiceError('INVALID_AMOUNT', `${name} must be a positive safe integer`);
  }
  return value;
}

/** @param {unknown} value @param {string} name @returns {number} */
function score(value, name = 'score') {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new GameServiceError('INVALID_SCORE', `${name} must be a finite number`);
  }
  return value;
}

/** @param {unknown} value @returns {Record<string, number>} */
function inventory(value = {}) {
  object(value, 'inventory');
  const entries = [];
  for (const [itemId, quantity] of Object.entries(value)) {
    identifier(itemId, 'item ID');
    positiveInteger(quantity, `inventory quantity for ${itemId}`);
    entries.push([itemId, quantity]);
  }
  entries.sort(([left], [right]) => left.localeCompare(right));
  return Object.fromEntries(entries);
}

/** @param {unknown} value @returns {Player} */
function copyPlayer(value) {
  return {
    ...value,
    inventory: { ...value.inventory },
  };
}

/** @param {Buffer | null} raw @returns {Player | null} */
function decodePlayer(raw) {
  if (raw === null) return null;
  try {
    const player = JSON.parse(raw.toString('utf8'));
    identifier(player.id, 'player ID');
    identifier(player.name, 'player name');
    nonNegativeInteger(player.gold, 'gold');
    score(player.score);
    inventory(player.inventory);
    positiveInteger(player.revision, 'revision');
    nonNegativeInteger(player.createdAtMs, 'createdAtMs');
    nonNegativeInteger(player.updatedAtMs, 'updatedAtMs');
    return copyPlayer(player);
  } catch (error) {
    throw new GameServiceError('CORRUPT_PLAYER', 'Stored player data is invalid', 500);
  }
}

/** @param {string} playerId @returns {string} */
function playerKey(playerId) {
  return `${PLAYER_PREFIX}${playerId}`;
}

/** @param {unknown} options @returns {string | null} */
function idempotencyKey(options) {
  if (options === undefined || options === null) return null;
  if (typeof options !== 'string') object(options, 'trade options');
  const value = typeof options === 'string' ? options : options.idempotencyKey ?? options.key;
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 512 || value.includes('\0')) {
    throw new GameServiceError('INVALID_IDEMPOTENCY_KEY', 'idempotencyKey must be a non-empty string of at most 512 characters');
  }
  return value;
}

/** @param {string} key @returns {string} */
function idempotencyRecordKey(key) {
  return `${IDEMPOTENCY_PREFIX}${encodeURIComponent(key)}`;
}

/** @param {unknown} payload @returns {string} */
function requestFingerprint(payload) {
  return createHash('sha256').update(canonicalJSON(payload)).digest('hex');
}

/** @param {Buffer} raw @param {string} fingerprint @returns {{ replayed: boolean, result: any } | null} */
function decodeIdempotencyRecord(raw, fingerprint) {
  if (raw === null) return null;
  try {
    const record = JSON.parse(raw.toString('utf8'));
    if (record.version !== 1 || typeof record.fingerprint !== 'string' || record.result === undefined) {
      throw new Error('invalid record');
    }
    if (record.fingerprint !== fingerprint) {
      throw new GameServiceError(
        'IDEMPOTENCY_CONFLICT',
        'The idempotency key was already used with a different request payload',
        409,
      );
    }
    return { replayed: true, result: record.result };
  } catch (error) {
    if (error instanceof GameServiceError) throw error;
    throw new GameServiceError('CORRUPT_IDEMPOTENCY_RECORD', 'Stored idempotency data is invalid', 500);
  }
}

/** @param {string} playerId @returns {string} */
function playerVertex(playerId) {
  return `player:${encodeURIComponent(playerId)}`;
}

/** @param {string} guildId @returns {string} */
function guildVertex(guildId) {
  return `guild:${encodeURIComponent(guildId)}`;
}

/** @param {string} vertexId @returns {string} */
function playerIdFromVertex(vertexId) {
  return decodeURIComponent(vertexId.slice('player:'.length));
}

/** @param {TradeRequest} transfer @returns {{ gold: number, items: Record<string, number> }} */
function normalizeTransfer(transfer) {
  object(transfer, 'trade');
  const gold = nonNegativeInteger(transfer.gold ?? 0, 'gold');
  const entries = [];
  if (transfer.items !== undefined) {
    if (Array.isArray(transfer.items)) {
      for (const entry of transfer.items) {
        object(entry, 'trade item');
        entries.push([identifier(entry.itemId ?? entry.item, 'item ID'), positiveInteger(entry.quantity, 'item quantity')]);
      }
    } else {
      object(transfer.items, 'items');
      for (const [itemId, quantity] of Object.entries(transfer.items)) {
        entries.push([identifier(itemId, 'item ID'), positiveInteger(quantity, `quantity for ${itemId}`)]);
      }
    }
  } else if (transfer.item !== undefined || transfer.itemId !== undefined) {
    entries.push([
      identifier(transfer.item ?? transfer.itemId, 'item ID'),
      positiveInteger(transfer.quantity ?? 1, 'item quantity'),
    ]);
  }
  const totals = new Map();
  for (const [itemId, quantity] of entries) {
    const total = (totals.get(itemId) ?? 0) + quantity;
    positiveInteger(total, `total quantity for ${itemId}`);
    totals.set(itemId, total);
  }
  if (gold === 0 && totals.size === 0) {
    throw new GameServiceError('EMPTY_TRADE', 'A trade must transfer gold or at least one item');
  }
  return { gold, items: Object.fromEntries([...totals].sort(([left], [right]) => left.localeCompare(right))) };
}

/** @param {string} name @returns {{ label: string, operator: string, value: string }} */
function metricMatcher(name) {
  return { label: '__name__', operator: '=', value: name };
}

/** @template T @param {Promise<T>} tail @returns {Promise<void>} */
function settled(tail) {
  return tail.then(() => undefined, () => undefined);
}

export class GameService {
  /** @param {string | object} directory @param {object} [options] */
  constructor(directory, options = {}) {
    if (directory !== null && typeof directory === 'object') {
      options = directory;
      directory = options.directory ?? options.dataDir ?? options.path;
    }
    if (typeof directory !== 'string' || directory.length === 0) {
      throw new TypeError('GameService directory must be a non-empty string');
    }
    object(options, 'GameService options');
    this.directory = resolve(directory);
    this.options = options;
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.maxTransactionAttempts = options.maxTransactionAttempts ?? 100;
    positiveInteger(this.maxTransactionAttempts, 'maxTransactionAttempts');
    this.onlineTtlMs = options.onlineTtlMs ?? DEFAULT_ONLINE_TTL_MS;
    positiveInteger(this.onlineTtlMs, 'onlineTtlMs');
    this.engine = null;
    this._closed = true;
    this._closePromise = null;
    /** @type {Map<string, number>} */
    this._online = new Map();
    this._churnTotal = 0;
    this._socialTail = Promise.resolve();
    this._telemetryTail = Promise.resolve();
  }

  /** @param {string | object} directory @param {object} [options] @returns {Promise<GameService>} */
  static async open(directory, options = {}) {
    return new GameService(directory, options).open();
  }

  async open() {
    if (!this._closed || this.engine !== null) throw new Error('GameService is already open');
    const syncOnWrite = this.options.syncOnWrite ?? true;
    this.engine = await AegisEngine.open(this.directory, {
      search: false,
      vectors: false,
      rtree: false,
      syncOnWrite,
      lsm: {
        backgroundFlush: false,
        backgroundCompaction: false,
        ...this.options.lsm,
      },
      tsdb: { ...this.options.tsdb },
      rbac: this.options.rbac ?? false,
    });
    this._closed = false;
    this._online.clear();
    try {
      await this._recoverSocial();
      const churn = this.engine.tsdb.query(
        [metricMatcher(CHURN_METRIC)],
        Number.MIN_SAFE_INTEGER,
        Number.MAX_SAFE_INTEGER,
      );
      this._churnTotal = churn[0]?.samples.at(-1)?.value ?? 0;
      return this;
    } catch (error) {
      await this.engine.close().catch(() => undefined);
      this._closed = true;
      this.engine = null;
      throw error;
    }
  }

  get closed() { return this._closed; }
  get onlinePlayers() {
    if (!this._closed) void this.sweepExpiredOnline();
    return this._online.size;
  }
  get churnTotal() {
    if (!this._closed) void this.sweepExpiredOnline();
    return this._churnTotal;
  }

  _requireOpen() {
    if (this._closed || this.engine === null) {
      throw new GameServiceError('SERVICE_CLOSED', 'GameService is closed', 503);
    }
  }

  /** @template T @param {(transaction: import('../../src/storage/mvcc.mjs').Transaction) => Promise<T>} operation @param {boolean} [duringClose=false] @returns {Promise<{ value: T, sequence: number }>} */
  async _transaction(operation, duringClose = false) {
    if (!duringClose || this.engine === null) this._requireOpen();
    for (let attempt = 1; attempt <= this.maxTransactionAttempts; attempt += 1) {
      const transaction = this.engine.store.beginTransaction();
      try {
        const value = await operation(transaction);
        const sequence = await transaction.commit();
        return { value, sequence };
      } catch (error) {
        if (transaction.active) await transaction.rollback();
        if (!(error instanceof WriteConflictError) || attempt === this.maxTransactionAttempts) throw error;
      }
    }
    throw new GameServiceError('TRANSACTION_CONFLICT', 'Transaction retry limit reached', 409);
  }

  /** @param {string} playerId @returns {Promise<Player | null>} */
  async getPlayer(playerId) {
    this._requireOpen();
    identifier(playerId, 'player ID');
    return decodePlayer(await this.engine.store.get(playerKey(playerId)));
  }

  /** @param {string} playerId @returns {Promise<Player>} */
  async requirePlayer(playerId) {
    const player = await this.getPlayer(playerId);
    if (player === null) throw new GameServiceError('PLAYER_NOT_FOUND', `Player not found: ${playerId}`, 404);
    return player;
  }

  /** @param {string | { id: string, name?: string, gold?: number, score?: number, inventory?: Record<string, number> }} playerId @param {object} [options] @returns {Promise<Player>} */
  async createPlayer(playerId, options = {}) {
    if (playerId !== null && typeof playerId === 'object') {
      options = playerId;
      playerId = options.id;
    }
    identifier(playerId, 'player ID');
    object(options, 'player options');
    const timestamp = nonNegativeInteger(this.now(), 'timestamp');
    const player = {
      id: playerId,
      name: identifier(options.name ?? playerId, 'player name'),
      gold: nonNegativeInteger(options.gold ?? 0, 'gold'),
      inventory: inventory(options.inventory),
      score: score(options.score ?? 0),
      revision: 1,
      createdAtMs: timestamp,
      updatedAtMs: timestamp,
    };
    const { value } = await this._transaction(async (transaction) => {
      if (await transaction.get(playerKey(playerId)) !== null) {
        throw new GameServiceError('PLAYER_EXISTS', `Player already exists: ${playerId}`, 409);
      }
      await transaction.put(playerKey(playerId), JSON.stringify(player));
      return player;
    });
    return copyPlayer(value);
  }

  /** @returns {Promise<Player[]>} */
  async listPlayers() {
    this._requireOpen();
    const players = [];
    for await (const [, raw] of this.engine.store.scan(undefined, undefined, { prefix: PLAYER_PREFIX })) {
      players.push(decodePlayer(raw));
    }
    return players;
  }

  /** @param {string} playerId @param {number} nextScore @returns {Promise<Player>} */
  async setScore(playerId, nextScore) {
    identifier(playerId, 'player ID');
    score(nextScore);
    const { value } = await this._transaction(async (transaction) => {
      const player = decodePlayer(await transaction.get(playerKey(playerId)));
      if (player === null) throw new GameServiceError('PLAYER_NOT_FOUND', `Player not found: ${playerId}`, 404);
      player.score = nextScore;
      player.revision += 1;
      player.updatedAtMs = nonNegativeInteger(this.now(), 'timestamp');
      await transaction.put(playerKey(playerId), JSON.stringify(player));
      return player;
    });
    return copyPlayer(value);
  }

  /** @param {string} playerId @param {number} delta @returns {Promise<Player>} */
  async addScore(playerId, delta) {
    identifier(playerId, 'player ID');
    score(delta, 'score delta');
    const { value } = await this._transaction(async (transaction) => {
      const player = decodePlayer(await transaction.get(playerKey(playerId)));
      if (player === null) throw new GameServiceError('PLAYER_NOT_FOUND', `Player not found: ${playerId}`, 404);
      player.score = score(player.score + delta);
      player.revision += 1;
      player.updatedAtMs = nonNegativeInteger(this.now(), 'timestamp');
      await transaction.put(playerKey(playerId), JSON.stringify(player));
      return player;
    });
    return copyPlayer(value);
  }

  /**
   * @param {string} fromId @param {string} toId @param {TradeRequest} transfer
   * @param {string | { idempotencyKey?: string, key?: string }} [options]
   */
  trade(fromId, toId, transfer = {}, options = {}) {
    return this._exchange('trade', fromId, toId, transfer, { gold: 0, items: {} }, options);
  }

  /**
   * @param {string} fromId @param {string} toId @param {TradeRequest} fromOffer
   * @param {TradeRequest} toOffer @param {string | { idempotencyKey?: string, key?: string }} [options]
   */
  swap(fromId, toId, fromOffer = {}, toOffer = {}, options = {}) {
    return this._exchange('swap', fromId, toId, fromOffer, toOffer, options);
  }

  /** @param {string} playerId @param {{ gold: number, items: Record<string, number> }} offer @param {Player} player */
  _validateOffer(playerId, offer, player) {
    if (player.gold < offer.gold) {
      throw new GameServiceError('INSUFFICIENT_GOLD', `${playerId} does not have enough gold`, 409);
    }
    for (const [itemId, quantity] of Object.entries(offer.items)) {
      if ((player.inventory[itemId] ?? 0) < quantity) {
        throw new GameServiceError('INSUFFICIENT_ITEMS', `${playerId} does not have enough ${itemId}`, 409);
      }
    }
  }

  /** @param {Player} player @param {{ gold: number, items: Record<string, number> }} outgoing @param {{ gold: number, items: Record<string, number> }} incoming */
  _applyOffer(player, outgoing, incoming) {
    player.gold = nonNegativeInteger(player.gold - outgoing.gold + incoming.gold, 'resulting gold');
    const itemIds = new Set([
      ...Object.keys(outgoing.items),
      ...Object.keys(incoming.items),
    ]);
    for (const itemId of itemIds) {
      const quantity = nonNegativeInteger(
        (player.inventory[itemId] ?? 0) - (outgoing.items[itemId] ?? 0) + (incoming.items[itemId] ?? 0),
        `resulting quantity for ${itemId}`,
      );
      if (quantity === 0) delete player.inventory[itemId];
      else player.inventory[itemId] = quantity;
    }
  }

  /**
   * @param {'trade' | 'swap'} kind @param {string} fromId @param {string} toId
   * @param {TradeRequest} fromOffer @param {TradeRequest} toOffer
   * @param {string | { idempotencyKey?: string, key?: string }} options
   */
  async _exchange(kind, fromId, toId, fromOffer, toOffer, options) {
    identifier(fromId, 'sender player ID');
    identifier(toId, 'recipient player ID');
    if (fromId === toId) throw new GameServiceError('SELF_TRADE', 'A player cannot trade with themselves');
    const fromNormalized = normalizeTransfer(fromOffer);
    const toNormalized = kind === 'swap' ? normalizeTransfer(toOffer) : { gold: 0, items: {} };
    const key = idempotencyKey(options);
    const fingerprint = requestFingerprint({
      kind,
      fromId,
      toId,
      fromOffer: fromNormalized,
      toOffer: toNormalized,
    });
    const recordKey = key === null ? null : idempotencyRecordKey(key);
    const { value, sequence } = await this._transaction(async (transaction) => {
      if (recordKey !== null) {
        const replay = decodeIdempotencyRecord(await transaction.get(recordKey), fingerprint);
        if (replay !== null) return replay;
      }
      const [from, to] = await Promise.all([
        transaction.get(playerKey(fromId)),
        transaction.get(playerKey(toId)),
      ]).then(([fromRaw, toRaw]) => [decodePlayer(fromRaw), decodePlayer(toRaw)]);
      if (from === null) throw new GameServiceError('PLAYER_NOT_FOUND', `Player not found: ${fromId}`, 404);
      if (to === null) throw new GameServiceError('PLAYER_NOT_FOUND', `Player not found: ${toId}`, 404);
      this._validateOffer(fromId, fromNormalized, from);
      if (kind === 'swap') this._validateOffer(toId, toNormalized, to);
      this._applyOffer(from, fromNormalized, toNormalized);
      this._applyOffer(to, toNormalized, fromNormalized);
      const timestamp = nonNegativeInteger(this.now(), 'timestamp');
      for (const player of [from, to]) {
        player.inventory = inventory(player.inventory);
        player.revision += 1;
        player.updatedAtMs = timestamp;
        await transaction.put(playerKey(player.id), JSON.stringify(player));
      }
      const result = kind === 'trade'
        ? {
          from: copyPlayer(from),
          to: copyPlayer(to),
          gold: fromNormalized.gold,
          items: { ...fromNormalized.items },
        }
        : {
          from: copyPlayer(from),
          to: copyPlayer(to),
          fromOffer: { gold: fromNormalized.gold, items: { ...fromNormalized.items } },
          toOffer: { gold: toNormalized.gold, items: { ...toNormalized.items } },
        };
      if (recordKey !== null) {
        await transaction.put(recordKey, JSON.stringify({ version: 1, fingerprint, result }));
      }
      return { replayed: false, result };
    });
    let committedSequence = sequence;
    if (value.replayed) {
      committedSequence = (await this.engine.store.getEntry(recordKey)).seq;
    }
    return {
      ...value.result,
      from: copyPlayer(value.result.from),
      to: copyPlayer(value.result.to),
      sequence: committedSequence,
      replayed: value.replayed,
    };
  }

  transfer(...args) { return this.trade(...args); }
  tradeItems(...args) { return this.trade(...args); }

  /** @param {number | { limit?: number, offset?: number }} [options] @returns {Promise<Array<{ rank: number, playerId: string, id: string, name: string, score: number }>>} */
  async leaderboard(options = {}) {
    this._requireOpen();
    if (typeof options === 'number') options = { limit: options };
    object(options, 'leaderboard options');
    const limit = nonNegativeInteger(options.limit ?? DEFAULT_LEADERBOARD_LIMIT, 'leaderboard limit');
    if (limit > MAX_LEADERBOARD_LIMIT) {
      throw new GameServiceError('INVALID_LIMIT', `leaderboard limit cannot exceed ${MAX_LEADERBOARD_LIMIT}`);
    }
    const offset = nonNegativeInteger(options.offset ?? 0, 'leaderboard offset');
    const players = await this.listPlayers();
    players.sort((left, right) => right.score - left.score || left.id.localeCompare(right.id));
    return players.slice(offset, offset + limit).map((player, index) => ({
      rank: offset + index + 1,
      playerId: player.id,
      id: player.id,
      name: player.name,
      score: player.score,
    }));
  }

  getLeaderboard(...args) { return this.leaderboard(...args); }

  async _recoverSocial() {
    const raw = await this.engine.store.get(SOCIAL_KEY);
    if (raw === null) {
      const graph = this.engine.graph.toJSON();
      await this._transaction((transaction) => transaction.put(
        SOCIAL_KEY,
        JSON.stringify({ version: SOCIAL_VERSION, graph }),
      ));
      return;
    }
    try {
      const record = JSON.parse(raw.toString('utf8'));
      if (record.version !== SOCIAL_VERSION) throw new Error('unsupported social snapshot');
      const recovered = GraphStore.fromJSON(record.graph);
      this.engine.graph._restore(recovered.toJSON());
      await this.engine.graph.save(this.engine.paths.graph);
    } catch (error) {
      throw new GameServiceError('CORRUPT_SOCIAL_STATE', 'Stored social graph data is invalid', 500, { cause: error });
    }
  }

  /** @template T @param {(graph: import('../../src/graph/graph-store.mjs').GraphStore) => T} operation @returns {Promise<T>} */
  _social(operation) {
    this._requireOpen();
    const result = this._socialTail.then(async () => {
      const graph = this.engine.graph;
      const original = graph.toJSON();
      const candidate = graph.clone();
      const value = operation(candidate);
      const snapshot = candidate.toJSON();
      await this._transaction((transaction) => transaction.put(
        SOCIAL_KEY,
        JSON.stringify({ version: SOCIAL_VERSION, graph: snapshot }),
      ), true);
      graph._restore(snapshot);
      try {
        await graph.save(this.engine.paths.graph);
      } catch (error) {
        graph._restore(original);
        try {
          await this._transaction((transaction) => transaction.put(
            SOCIAL_KEY,
            JSON.stringify({ version: SOCIAL_VERSION, graph: original }),
          ), true);
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], 'Social save and LSM rollback both failed');
        }
        throw error;
      }
      return value;
    });
    this._socialTail = settled(result);
    return result;
  }

  /** @param {import('../../src/graph/graph-store.mjs').GraphStore} graph @param {string} playerId */
  _ensurePlayerVertex(graph, playerId) {
    const id = playerVertex(playerId);
    if (!graph.hasVertex(id)) graph.addVertex(id, 'Player', { playerId });
  }

  /** @param {string} firstId @param {string} secondId @returns {Promise<{ friends: boolean, created: boolean }>} */
  async addFriend(firstId, secondId) {
    identifier(firstId, 'player ID');
    identifier(secondId, 'friend player ID');
    if (firstId === secondId) throw new GameServiceError('SELF_FRIEND', 'A player cannot friend themselves');
    await Promise.all([this.requirePlayer(firstId), this.requirePlayer(secondId)]);
    const ordered = [firstId, secondId].sort();
    const edgeId = `friend:${ordered.map(encodeURIComponent).join(':')}`;
    return this._social((graph) => {
      this._ensurePlayerVertex(graph, firstId);
      this._ensurePlayerVertex(graph, secondId);
      if (graph.hasEdge(edgeId)) return { friends: true, created: false };
      graph.addEdge(edgeId, playerVertex(firstId), playerVertex(secondId), 'FRIEND', {}, { directed: false });
      return { friends: true, created: true };
    });
  }

  /** @param {string} playerId @returns {Promise<string[]>} */
  async getFriends(playerId) {
    this._requireOpen();
    await this.requirePlayer(playerId);
    const graph = this.engine.graph;
    const vertex = playerVertex(playerId);
    if (!graph.hasVertex(vertex)) return [];
    return graph.incidentEdges(vertex)
      .filter((edge) => edge.label === 'FRIEND')
      .map((edge) => playerIdFromVertex(edge.source === vertex ? edge.target : edge.source))
      .sort();
  }

  /** @param {string | { id: string, name?: string }} guildId @param {object} [options] @returns {Promise<{ id: string, name: string, members: string[], memberIds: string[], memberCount: number }>} */
  async createGuild(guildId, options = {}) {
    if (guildId !== null && typeof guildId === 'object') {
      options = guildId;
      guildId = options.id;
    }
    identifier(guildId, 'guild ID');
    object(options, 'guild options');
    const name = identifier(options.name ?? guildId, 'guild name');
    return this._social((graph) => {
      const vertex = guildVertex(guildId);
      if (graph.hasVertex(vertex)) throw new GameServiceError('GUILD_EXISTS', `Guild already exists: ${guildId}`, 409);
      graph.addVertex(vertex, 'Guild', { guildId, name });
      return { id: guildId, name, members: [], memberIds: [], memberCount: 0 };
    });
  }

  /** @param {string} guildId @param {string} playerId @returns {Promise<{ id: string, name: string, members: string[], memberIds: string[], memberCount: number }>} */
  async joinGuild(guildId, playerId) {
    identifier(guildId, 'guild ID');
    identifier(playerId, 'player ID');
    await this.requirePlayer(playerId);
    return this._social((graph) => {
      const guild = graph.getVertex(guildVertex(guildId));
      if (guild === null) throw new GameServiceError('GUILD_NOT_FOUND', `Guild not found: ${guildId}`, 404);
      this._ensurePlayerVertex(graph, playerId);
      const edgeId = `member:${encodeURIComponent(guildId)}:${encodeURIComponent(playerId)}`;
      if (!graph.hasEdge(edgeId)) {
        graph.addEdge(edgeId, playerVertex(playerId), guildVertex(guildId), 'MEMBER_OF');
      }
      const members = graph.inEdges(guildVertex(guildId))
        .filter((edge) => edge.label === 'MEMBER_OF')
        .map((edge) => playerIdFromVertex(edge.source))
        .sort();
      return {
        id: guildId,
        name: guild.properties.name,
        members,
        memberIds: [...members],
        memberCount: members.length,
      };
    });
  }

  addGuildMember(...args) { return this.joinGuild(...args); }

  /** @param {string} guildId @returns {Promise<{ id: string, name: string, members: string[], memberIds: string[], memberCount: number } | null>} */
  async getGuild(guildId) {
    this._requireOpen();
    identifier(guildId, 'guild ID');
    const graph = this.engine.graph;
    const guild = graph.getVertex(guildVertex(guildId));
    if (guild === null) return null;
    const members = graph.inEdges(guildVertex(guildId))
      .filter((edge) => edge.label === 'MEMBER_OF')
      .map((edge) => playerIdFromVertex(edge.source))
      .sort();
    return {
      id: guildId,
      name: guild.properties.name,
      members,
      memberIds: [...members],
      memberCount: members.length,
    };
  }

  /** @param {string} guildId @returns {Promise<{ id: string, name: string, members: string[], memberIds: string[], memberCount: number }>} */
  async requireGuild(guildId) {
    const guild = await this.getGuild(guildId);
    if (guild === null) throw new GameServiceError('GUILD_NOT_FOUND', `Guild not found: ${guildId}`, 404);
    return guild;
  }

  guildLookup(...args) { return this.getGuild(...args); }

  /** @template T @param {() => Promise<T>} operation @returns {Promise<T>} */
  _telemetry(operation) {
    this._requireOpen();
    const result = this._telemetryTail.then(operation);
    this._telemetryTail = settled(result);
    return result;
  }

  /** @param {string} playerId @param {{ latencyMs?: number, online?: boolean, timestamp?: number }} [sample] */
  async recordTelemetry(playerId, sample = {}) {
    identifier(playerId, 'player ID');
    object(sample, 'telemetry sample');
    const latencyMs = sample.latencyMs ?? 0;
    if (typeof latencyMs !== 'number' || !Number.isFinite(latencyMs) || latencyMs < 0) {
      throw new GameServiceError('INVALID_LATENCY', 'latencyMs must be a non-negative finite number');
    }
    if (sample.online !== undefined && typeof sample.online !== 'boolean') {
      throw new GameServiceError('INVALID_ONLINE', 'online must be a boolean');
    }
    const timestamp = nonNegativeInteger(sample.timestamp ?? this.now(), 'timestamp');
    await this.requirePlayer(playerId);
    return this._telemetry(async () => {
      const wasOnline = this._online.has(playerId);
      const online = sample.online ?? wasOnline;
      const churnTotal = this._churnTotal + (wasOnline && !online ? 1 : 0);
      const onlinePlayers = this._online.size + (online === wasOnline ? 0 : online ? 1 : -1);
      await this.engine.tsdb.ingestBatch([
        { metric: ONLINE_METRIC, labels: {}, timestamp, value: onlinePlayers },
        { metric: LATENCY_METRIC, labels: { playerId }, timestamp, value: latencyMs },
        { metric: CHURN_METRIC, labels: {}, timestamp, value: churnTotal },
      ]);
      const seenAt = nonNegativeInteger(this.now(), 'timestamp');
      const lastSeenMs = online ? Math.max(this._online.get(playerId) ?? seenAt, seenAt) : null;
      if (online) this._online.set(playerId, lastSeenMs);
      else this._online.delete(playerId);
      this._churnTotal = churnTotal;
      return { playerId, online, onlinePlayers, latencyMs, churnTotal, timestamp, lastSeenMs };
    });
  }

  /** @param {string} playerId @param {{ latencyMs?: number, timestamp?: number }} [options] */
  connect(playerId, options = {}) {
    return this.recordTelemetry(playerId, { ...options, online: true });
  }

  /** @param {string} playerId @param {{ latencyMs?: number, timestamp?: number }} [options] */
  heartbeat(playerId, options = {}) {
    return this.recordTelemetry(playerId, { ...options, online: true });
  }

  /** @param {string} playerId @param {{ latencyMs?: number, timestamp?: number }} [options] */
  disconnect(playerId, options = {}) {
    return this.recordTelemetry(playerId, { ...options, online: false });
  }

  sweepExpiredOnline() {
    this._requireOpen();
    const timestamp = nonNegativeInteger(this.now(), 'timestamp');
    const expired = [...this._online.entries()]
      .filter(([, lastSeenMs]) => timestamp - lastSeenMs >= this.onlineTtlMs)
      .map(([playerId]) => playerId)
      .sort();
    if (expired.length === 0) {
      return Promise.resolve({
        expired,
        expiredCount: 0,
        onlinePlayers: this._online.size,
        churnTotal: this._churnTotal,
        timestamp,
      });
    }
    for (const playerId of expired) this._online.delete(playerId);
    this._churnTotal += expired.length;
    const onlinePlayers = this._online.size;
    const churnTotal = this._churnTotal;
    return this._telemetry(async () => {
      await this.engine.tsdb.ingestBatch([
        { metric: ONLINE_METRIC, labels: {}, timestamp, value: onlinePlayers },
        { metric: CHURN_METRIC, labels: {}, timestamp, value: churnTotal },
      ]);
      return { expired, expiredCount: expired.length, onlinePlayers, churnTotal, timestamp };
    });
  }

  /** @param {number | { windowMs?: number, end?: number }} [options] */
  async getTelemetry(options = {}) {
    this._requireOpen();
    await this.sweepExpiredOnline();
    if (typeof options === 'number') options = { windowMs: options };
    object(options, 'telemetry options');
    const windowMs = nonNegativeInteger(options.windowMs ?? 60_000, 'windowMs');
    const end = nonNegativeInteger(options.end ?? this.now(), 'end');
    if (end - windowMs < Number.MIN_SAFE_INTEGER) {
      throw new GameServiceError('INVALID_WINDOW', 'telemetry window starts below the supported timestamp range');
    }
    const start = end - windowMs;
    await this._telemetryTail;
    const series = this.engine.tsdb.query([metricMatcher(LATENCY_METRIC)], start, end);
    const samples = series.flatMap((entry) => entry.samples.map((sample) => ({
      playerId: entry.labels.playerId,
      ...sample,
    })));
    const averageLatencyMs = samples.length === 0 ? 0
      : samples.reduce((total, sample) => total + sample.value, 0) / samples.length;
    return {
      onlinePlayers: this._online.size,
      churnTotal: this._churnTotal,
      averageLatencyMs,
      latencySamples: samples.length,
      window: { start, end },
      series,
    };
  }

  telemetry(...args) { return this.getTelemetry(...args); }

  async flush() {
    this._requireOpen();
    await Promise.all([this._socialTail, this._telemetryTail]);
    await this.engine.graph.save(this.engine.paths.graph);
    return this.engine.flush();
  }

  async close() {
    if (this._closePromise !== null) return this._closePromise;
    if (this._closed || this.engine === null) return;
    this._closed = true;
    this._closePromise = (async () => {
      await Promise.all([this._socialTail, this._telemetryTail]);
      await this.engine.close();
      this._online.clear();
    })();
    return this._closePromise;
  }
}

export default GameService;
