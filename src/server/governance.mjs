// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
const DEFAULT_SLOW_QUERY_CAPACITY = 1000;
const DEFAULT_SLOW_QUERY_THRESHOLD_MS = 1000;
const DEFAULT_MAX_QUERY_LENGTH = 4096;
const DEFAULT_MAX_TRACKED_KEYS = 10_000;
const SENSITIVE_NAME = String.raw`(?:pass(?:word|wd)?|pwd|secret|token|api[_-]?key|access[_-]?key|auth(?:orization)?|credential|session(?:[_-]?id)?|private[_-]?key)`;
const SENSITIVE_ASSIGNMENT = new RegExp(
  String.raw`(\b${SENSITIVE_NAME}\b\s*(?:=|:)\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&]+)`,
  'gi',
);
const BEARER_TOKEN = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi;
const AUTHORIZATION_BEARER = /\b(Authorization\s*:\s*)Bearer\s+[A-Za-z0-9._~+/=-]+/gi;
const COMPACT_TOKEN = /\b[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const URL_CREDENTIALS = /(\b[a-z][a-z\d+.-]*:\/\/[^\s/:@]+:)[^\s/@]+@/gi;
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const SENSITIVE_TAG_NAME = new RegExp(`^${SENSITIVE_NAME}$`, 'i');

/** @param {unknown} value @param {string} name */
function objectOption(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
  return value;
}

/** @param {unknown} value @param {string} name @param {number} [minimum] */
function integerOption(value, name, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new RangeError(`${name} must be a safe integer of at least ${minimum}`);
  }
  return value;
}

/** @param {unknown} value @param {string} name @param {number} [minimum] */
function numberOption(value, name, minimum = 0) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum) {
    throw new RangeError(`${name} must be a finite number of at least ${minimum}`);
  }
  return value;
}

/** @param {unknown} value @param {string} name */
function optionalLimit(value, name) {
  if (value === undefined || value === null || value === Number.POSITIVE_INFINITY) {
    return Number.POSITIVE_INFINITY;
  }
  return integerOption(value, name, 0);
}

/** @param {unknown} value @param {string} name @param {() => number} fallback */
function clockOption(value, name, fallback = Date.now) {
  const clock = value ?? fallback;
  if (typeof clock !== 'function') throw new TypeError(`${name} must be a function`);
  return clock;
}

/** @param {() => number} clock @param {string} [name] */
function readClock(clock, name = 'clock') {
  const now = clock();
  if (typeof now !== 'number' || !Number.isFinite(now) || now < 0) {
    throw new RangeError(`${name} must return a non-negative finite millisecond timestamp`);
  }
  return now;
}

/** @param {unknown} value @param {string} fallback */
function identity(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new TypeError('tenant and client identities must be strings or numbers');
  }
  const result = String(value);
  if (result.length > 256 || /[\u0000-\u001f\u007f]/.test(result)) {
    throw new RangeError('tenant and client identities must be at most 256 characters without controls');
  }
  return result;
}

/** @param {number | null} retryAfterMs */
function retrySeconds(retryAfterMs) {
  return retryAfterMs === null ? null : Math.max(1, Math.ceil(retryAfterMs / 1000));
}

/**
 * @param {boolean} allowed
 * @param {object} [details]
 */
function governanceDecision(allowed, details = {}) {
  const retryAfterMs = allowed ? 0 : details.retryAfterMs ?? null;
  if (retryAfterMs !== null) numberOption(retryAfterMs, 'retryAfterMs', 0);
  return Object.freeze({
    allowed,
    code: allowed ? null : details.code ?? 'GOVERNANCE_REJECTED',
    reason: allowed ? null : details.reason ?? details.code ?? 'GOVERNANCE_REJECTED',
    retryAfterMs,
    retryAfterSeconds: allowed ? 0 : retrySeconds(retryAfterMs),
    limit: details.limit ?? null,
    remaining: details.remaining ?? null,
    usage: details.usage ?? null,
    resource: details.resource ?? null,
    scope: details.scope ?? null,
    resetAt: details.resetAt ?? null,
  });
}

export class GovernanceError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, status?: number, retryAfterMs?: number | null,
   *   details?: object, cause?: unknown }} [options]
   */
  constructor(message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'GovernanceError';
    this.code = options.code ?? 'GOVERNANCE_REJECTED';
    this.status = options.status ?? 429;
    this.retryAfterMs = options.retryAfterMs ?? null;
    this.retryAfterSeconds = retrySeconds(this.retryAfterMs);
    this.retryAfter = this.retryAfterSeconds;
    this.details = Object.freeze({ ...(options.details ?? {}) });
  }

  toJSON() {
    return {
      error: this.message,
      code: this.code,
      retryAfterMs: this.retryAfterMs,
      retryAfterSeconds: this.retryAfterSeconds,
      ...this.details,
    };
  }
}

export class RateLimitError extends GovernanceError {
  /** @param {string} [message] @param {object} [options] */
  constructor(message = 'Request rate limit exceeded', options = {}) {
    super(message, { ...options, code: options.code ?? 'RATE_LIMITED', status: 429 });
    this.name = 'RateLimitError';
  }
}

export class QuotaExceededError extends GovernanceError {
  /** @param {string} [message] @param {object} [options] */
  constructor(message = 'Tenant quota exceeded', options = {}) {
    super(message, { ...options, code: options.code ?? 'QUOTA_EXCEEDED', status: 429 });
    this.name = 'QuotaExceededError';
  }
}

export class CircuitOpenError extends GovernanceError {
  /** @param {string} [message] @param {object} [options] */
  constructor(message = 'Service circuit breaker is open', options = {}) {
    super(message, { ...options, code: options.code ?? 'CIRCUIT_OPEN', status: 503 });
    this.name = 'CircuitOpenError';
  }
}

export class LoadShedError extends GovernanceError {
  /** @param {string} [message] @param {object} [options] */
  constructor(message = 'Server is shedding load; retry later', options = {}) {
    super(message, { ...options, code: options.code ?? 'LOAD_SHED', status: 503 });
    this.name = 'LoadShedError';
  }
}

/** @param {ReturnType<typeof governanceDecision>} decision */
function errorForDecision(decision) {
  const options = {
    code: decision.code,
    retryAfterMs: decision.retryAfterMs,
    details: {
      reason: decision.reason,
      resource: decision.resource,
      scope: decision.scope,
      limit: decision.limit,
      remaining: decision.remaining,
      usage: decision.usage,
      resetAt: decision.resetAt,
    },
  };
  if (decision.code === 'CIRCUIT_OPEN') return new CircuitOpenError(undefined, options);
  if (decision.code === 'LOAD_SHED' || decision.code === 'IN_FLIGHT_LIMIT') {
    return new LoadShedError(undefined, options);
  }
  if (decision.code?.includes('QUOTA')) return new QuotaExceededError(undefined, options);
  return new RateLimitError(undefined, options);
}

/** A monotonic, lazily refilled token bucket. Rates are tokens per second. */
export class TokenBucket {
  /**
   * @param {{ capacity?: number, refillRatePerSecond?: number, refillRate?: number,
   *   tokensPerSecond?: number, initialTokens?: number, clock?: () => number,
   *   now?: () => number } | number} [options]
   * @param {number} [refillRatePerSecond]
   * @param {() => number} [clock]
   */
  constructor(options = {}, refillRatePerSecond, clock) {
    if (typeof options === 'number') {
      options = { capacity: options, refillRatePerSecond, clock };
    }
    objectOption(options, 'token bucket options');
    this.capacity = numberOption(options.capacity ?? 100, 'token bucket capacity', Number.EPSILON);
    this.refillRatePerSecond = numberOption(
      options.refillRatePerSecond ?? options.refillRate ?? options.tokensPerSecond ?? this.capacity,
      'refillRatePerSecond',
      0,
    );
    this.clock = clockOption(options.clock ?? options.now, 'token bucket clock');
    const initialTokens = options.initialTokens ?? this.capacity;
    numberOption(initialTokens, 'initialTokens', 0);
    if (initialTokens > this.capacity) throw new RangeError('initialTokens cannot exceed capacity');
    this._tokens = initialTokens;
    this._lastRefill = readClock(this.clock, 'token bucket clock');
    this._consumed = 0;
    this._rejected = 0;
  }

  get tokens() {
    this._refill(readClock(this.clock, 'token bucket clock'));
    return this._tokens;
  }

  get lastRefill() { return this._lastRefill; }

  /** @param {number} now */
  _refill(now) {
    if (now <= this._lastRefill) return;
    const elapsedMs = now - this._lastRefill;
    this._tokens = Math.min(
      this.capacity,
      this._tokens + elapsedMs * this.refillRatePerSecond / 1000,
    );
    this._lastRefill = now;
  }

  /** @param {number} [cost] */
  consumeWithDetails(cost = 1) {
    numberOption(cost, 'token cost', Number.EPSILON);
    const now = readClock(this.clock, 'token bucket clock');
    this._refill(now);
    if (cost > this.capacity) {
      this._rejected += 1;
      return governanceDecision(false, {
        code: 'RATE_LIMITED', reason: 'token_cost_exceeds_capacity', limit: this.capacity,
        remaining: this._tokens, scope: 'token', retryAfterMs: null,
      });
    }
    if (this._tokens + Number.EPSILON >= cost) {
      this._tokens = Math.max(0, this._tokens - cost);
      this._consumed += cost;
      return governanceDecision(true, {
        limit: this.capacity, remaining: this._tokens, scope: 'token',
        resetAt: this.refillRatePerSecond === 0 ? null
          : now + Math.ceil((this.capacity - this._tokens) * 1000 / this.refillRatePerSecond),
      });
    }
    this._rejected += 1;
    const deficit = cost - this._tokens;
    const retryAfterMs = this.refillRatePerSecond === 0
      ? null : Math.max(1, Math.ceil(deficit * 1000 / this.refillRatePerSecond));
    return governanceDecision(false, {
      code: 'RATE_LIMITED', reason: 'token_bucket_empty', limit: this.capacity,
      remaining: this._tokens, scope: 'token', retryAfterMs,
      resetAt: retryAfterMs === null ? null : now + retryAfterMs,
    });
  }

  /** @param {number} cost */
  _rollback(cost) {
    this._tokens = Math.min(this.capacity, this._tokens + cost);
    this._consumed = Math.max(0, this._consumed - cost);
  }

  /** @param {number} [cost] */
  tryConsume(cost = 1) { return this.consumeWithDetails(cost).allowed; }
  consume(cost = 1) { return this.tryConsume(cost); }
  allow(cost = 1) { return this.tryConsume(cost); }

  /** @param {number} [cost] */
  retryAfterMs(cost = 1) {
    numberOption(cost, 'token cost', Number.EPSILON);
    this._refill(readClock(this.clock, 'token bucket clock'));
    if (this._tokens >= cost) return 0;
    if (cost > this.capacity || this.refillRatePerSecond === 0) return null;
    return Math.max(1, Math.ceil((cost - this._tokens) * 1000 / this.refillRatePerSecond));
  }

  refill() {
    this._refill(readClock(this.clock, 'token bucket clock'));
    return this._tokens;
  }

  reset() {
    this._tokens = this.capacity;
    this._lastRefill = readClock(this.clock, 'token bucket clock');
  }

  stats() {
    return {
      capacity: this.capacity,
      refillRatePerSecond: this.refillRatePerSecond,
      tokens: this.tokens,
      consumed: this._consumed,
      rejected: this._rejected,
    };
  }
}

/** An exact sliding-window event log with independent windows per key. */
export class SlidingWindowRateLimiter {
  /**
   * @param {{ limit?: number, maxRequests?: number, windowMs?: number,
   *   clock?: () => number, now?: () => number, maxKeys?: number } | number} [options]
   * @param {number} [windowMs]
   * @param {() => number} [clock]
   */
  constructor(options = {}, windowMs, clock) {
    if (typeof options === 'number') options = { limit: options, windowMs, clock };
    objectOption(options, 'sliding-window options');
    this.limit = integerOption(options.limit ?? options.maxRequests ?? 100, 'sliding-window limit', 1);
    this.windowMs = integerOption(options.windowMs ?? 1000, 'sliding-window windowMs', 1);
    this.clock = clockOption(options.clock ?? options.now, 'sliding-window clock');
    this.maxKeys = integerOption(options.maxKeys ?? DEFAULT_MAX_TRACKED_KEYS, 'sliding-window maxKeys', 1);
    this._windows = new Map();
    this._consumed = 0;
    this._rejected = 0;
  }

  get size() { return this._windows.size; }

  /** @param {number} now */
  _prune(now) {
    for (const [key, state] of this._windows) {
      let start = state.start;
      while (start < state.events.length && state.events[start].time <= now - this.windowMs) {
        state.current -= state.events[start].cost;
        start += 1;
      }
      state.start = start;
      if (start > 0 && (start === state.events.length || start > 64)) {
        state.events = state.events.slice(start);
        state.start = 0;
      }
      if (state.events.length === 0) {
        state.current = 0;
        this._windows.delete(key);
      } else if (state.start > 0) {
        state.events = state.events.slice(state.start);
        state.start = 0;
      }
    }
  }

  /** @param {any} state @param {number} now @returns {number} */
  _current(state, now) {
    const cutoff = now - this.windowMs;
    while (state.start < state.events.length && state.events[state.start].time <= cutoff) {
      state.current -= state.events[state.start].cost;
      state.start += 1;
    }
    if (state.start === state.events.length) {
      state.events = [];
      state.start = 0;
      state.current = 0;
      return 0;
    }
    if (state.start > 64) {
      state.events = state.events.slice(state.start);
      state.start = 0;
    }
    return state.current;
  }

  /**
   * @param {string | number} [key]
   * @param {number} [cost]
   */
  consumeWithDetails(key = 'default', cost = 1) {
    const normalizedKey = identity(key, 'default');
    integerOption(cost, 'sliding-window cost', 1);
    const now = readClock(this.clock, 'sliding-window clock');
    if (cost > this.limit) {
      this._rejected += 1;
      return governanceDecision(false, {
        code: 'RATE_LIMITED', reason: 'window_cost_exceeds_limit', limit: this.limit,
        remaining: this.limit, usage: 0, scope: 'sliding-window', retryAfterMs: null,
      });
    }
    let state = this._windows.get(normalizedKey);
    if (state === undefined && this._windows.size >= this.maxKeys) {
      this._prune(now);
      state = this._windows.get(normalizedKey);
    }
    if (state === undefined && this._windows.size >= this.maxKeys) {
      this._rejected += 1;
      return governanceDecision(false, {
        code: 'RATE_LIMITED', reason: 'rate_limit_tracking_capacity', limit: this.limit,
        remaining: 0, scope: 'sliding-window', retryAfterMs: this.windowMs,
        resetAt: now + this.windowMs,
      });
    }
    state ??= { events: [], start: 0, current: 0 };
    const current = this._current(state, now);
    if (current + cost <= this.limit) {
      state.events.push({ time: now, cost });
      state.current = current + cost;
      this._windows.set(normalizedKey, state);
      this._consumed += cost;
      const remaining = this.limit - current - cost;
      return governanceDecision(true, {
        limit: this.limit, remaining, usage: current + cost, scope: 'sliding-window',
        resetAt: remaining === 0 && state.events.length > 0
          ? state.events[state.start].time + this.windowMs : now + this.windowMs,
      });
    }
    if (state.events.length > 0) this._windows.set(normalizedKey, state);
    this._rejected += 1;
    let freed = 0;
    const needed = current + cost - this.limit;
    let availableAt = now + this.windowMs;
    for (let index = state.start; index < state.events.length; index += 1) {
      freed += state.events[index].cost;
      if (freed >= needed) {
        availableAt = state.events[index].time + this.windowMs;
        break;
      }
    }
    const retryAfterMs = Math.max(1, Math.ceil(availableAt - now));
    return governanceDecision(false, {
      code: 'RATE_LIMITED', reason: 'sliding_window_full', limit: this.limit,
      remaining: Math.max(0, this.limit - current), usage: current, scope: 'sliding-window',
      retryAfterMs, resetAt: now + retryAfterMs,
    });
  }

  /** @param {string} key @param {number} cost */
  _rollback(key, cost) {
    const state = this._windows.get(key);
    if (state === undefined) return;
    let remaining = cost;
    for (let index = state.events.length - 1; index >= state.start && remaining > 0; index -= 1) {
      const event = state.events[index];
      if (event.cost > remaining) break;
      remaining -= event.cost;
      state.current -= event.cost;
      state.events.splice(index, 1);
    }
    this._consumed = Math.max(0, this._consumed - (cost - remaining));
    if (state.start === state.events.length) this._windows.delete(key);
  }

  tryConsume(key = 'default', cost = 1) { return this.consumeWithDetails(key, cost).allowed; }
  consume(key = 'default', cost = 1) { return this.tryConsume(key, cost); }
  allow(key = 'default', cost = 1) { return this.tryConsume(key, cost); }

  reset(key) {
    if (key === undefined) this._windows.clear();
    else this._windows.delete(String(key));
  }

  stats() {
    const now = readClock(this.clock, 'sliding-window clock');
    this._prune(now);
    return {
      limit: this.limit,
      windowMs: this.windowMs,
      trackedKeys: this._windows.size,
      consumed: this._consumed,
      rejected: this._rejected,
    };
  }
}

/** Combines independent tenant and client token buckets and sliding windows. */
export class RateLimiter {
  /** @param {object} [options] */
  constructor(options = {}) {
    objectOption(options, 'rate limiter options');
    this.clock = clockOption(options.clock ?? options.now, 'rate limiter clock');
    this.maxBuckets = integerOption(options.maxBuckets ?? options.maxKeys ?? DEFAULT_MAX_TRACKED_KEYS,
      'rate limiter maxBuckets', 1);
    const hasTopLevelToken = options.capacity !== undefined || options.refillRatePerSecond !== undefined
      || options.refillRate !== undefined || options.tokensPerSecond !== undefined;
    const hasTopLevelWindow = options.limit !== undefined || options.maxRequests !== undefined
      || options.windowMs !== undefined;
    let token = options.tokenBucket ?? (hasTopLevelToken ? {} : null);
    let window = options.slidingWindow ?? (hasTopLevelWindow ? {} : null);
    if (token === false) token = null;
    if (window === false) window = null;
    if (token === true) token = {};
    if (window === true) window = {};
    this.tokenOptions = token === null ? null : Object.freeze({
      capacity: options.capacity,
      refillRatePerSecond: options.refillRatePerSecond ?? options.refillRate ?? options.tokensPerSecond,
      initialTokens: options.initialTokens,
      ...objectOption(token, 'tokenBucket options'),
      clock: this.clock,
    });
    this.windowOptions = window === null ? null : Object.freeze({
      limit: options.limit ?? options.maxRequests,
      windowMs: options.windowMs,
      maxKeys: this.maxBuckets,
      ...objectOption(window, 'slidingWindow options'),
      clock: this.clock,
    });
    this._tenantBuckets = new Map();
    this._clientBuckets = new Map();
    this._tenantWindows = this.windowOptions === null ? null : new SlidingWindowRateLimiter(this.windowOptions);
    this._clientWindows = this.windowOptions === null ? null : new SlidingWindowRateLimiter(this.windowOptions);
    this._checks = [];
    if (this.tokenOptions !== null) {
      this._checks.push(
        Object.freeze({ scope: 'tenant:token', limiter: this._tenantBuckets, client: false }),
        Object.freeze({ scope: 'client:token', limiter: this._clientBuckets, client: true }),
      );
    }
    if (this.windowOptions !== null) {
      this._checks.push(
        Object.freeze({ scope: 'tenant:window', limiter: this._tenantWindows, client: false }),
        Object.freeze({ scope: 'client:window', limiter: this._clientWindows, client: true }),
      );
    }
    this._clientKeyRequired = this._checks.some((check) => check.client);
    this._admitted = 0;
    this._rejected = 0;
  }

  /** @param {Map<string, TokenBucket>} buckets @param {string} key */
  _bucket(buckets, key) {
    let bucket = buckets.get(key);
    if (bucket === undefined) {
      if (buckets.size >= this.maxBuckets) return null;
      bucket = new TokenBucket(this.tokenOptions);
      buckets.set(key, bucket);
    }
    return bucket;
  }

  /**
   * @param {{ tenant?: string | number, tenantId?: string | number,
   *   client?: string | number, clientId?: string | number, cost?: number } | string} [context]
   * @param {number} [cost]
   */
  consumeWithDetails(context = {}, cost) {
    if (typeof context === 'string' || typeof context === 'number') context = { tenant: context, cost };
    objectOption(context, 'rate limit context');
    const tenant = identity(context.tenantId ?? context.tenant, 'default');
    const client = identity(context.clientId ?? context.client, 'default');
    const amount = cost ?? context.cost ?? 1;
    const clientKey = this._clientKeyRequired ? JSON.stringify([tenant, client]) : '';
    const admitted = [];
    for (const { scope, limiter, client: clientScoped } of this._checks) {
      const key = clientScoped ? clientKey : tenant;
      let result;
      let admittedLimiter = null;
      if (limiter instanceof SlidingWindowRateLimiter) {
        const scoped = limiter.consumeWithDetails(key, amount);
        result = scoped.allowed ? scoped : governanceDecision(false, { ...scoped, scope });
        admittedLimiter = limiter;
      } else {
        const bucket = this._bucket(limiter, key);
        if (bucket === null) {
          result = governanceDecision(false, {
            code: 'RATE_LIMITED', reason: 'rate_limit_tracking_capacity', scope,
            retryAfterMs: 1000,
          });
        } else {
          const scoped = bucket.consumeWithDetails(amount);
          result = scoped.allowed ? scoped : governanceDecision(false, { ...scoped, scope });
          admittedLimiter = bucket;
        }
      }
      if (!result.allowed) {
        for (let index = admitted.length - 1; index >= 0; index -= 1) {
          const [previousLimiter, previousKey] = admitted[index];
          if (previousLimiter instanceof SlidingWindowRateLimiter) {
            previousLimiter._rollback(previousKey, amount);
          } else {
            previousLimiter._rollback(amount);
          }
        }
        this._rejected += 1;
        return result;
      }
      admitted.push([admittedLimiter, key]);
    }
    this._admitted += 1;
    return governanceDecision(true, { scope: 'tenant+client' });
  }

  check(context = {}, cost) { return this.consumeWithDetails(context, cost); }
  checkRequest(context = {}, cost) { return this.consumeWithDetails(context, cost); }
  allow(context = {}, cost) { return this.consumeWithDetails(context, cost).allowed; }
  tryConsume(context = {}, cost) { return this.allow(context, cost); }
  consume(context = {}, cost) { return this.allow(context, cost); }

  reset() {
    this._tenantBuckets.clear();
    this._clientBuckets.clear();
    this._tenantWindows?.reset();
    this._clientWindows?.reset();
  }

  stats() {
    return {
      admitted: this._admitted,
      rejected: this._rejected,
      tenantBuckets: this._tenantBuckets.size,
      clientBuckets: this._clientBuckets.size,
      tenantWindows: this._tenantWindows?.stats() ?? null,
      clientWindows: this._clientWindows?.stats() ?? null,
    };
  }
}

export const TenantRateLimiter = RateLimiter;

/** Enforces key count, memory, and QPS limits with per-tenant overrides. */
export class QuotaManager {
  /** @param {object} [options] */
  constructor(options = {}) {
    objectOption(options, 'quota options');
    this.clock = clockOption(options.clock ?? options.now, 'quota clock');
    this.qpsWindowMs = integerOption(options.qpsWindowMs ?? 1000, 'qpsWindowMs', 1);
    this.maxTenants = integerOption(options.maxTenants ?? DEFAULT_MAX_TRACKED_KEYS, 'quota maxTenants', 1);
    this._defaultLimits = this._limits(options.defaultQuota ?? options.defaults ?? options);
    this._tenantLimits = new Map();
    const tenants = options.tenants ?? options.tenantQuotas ?? {};
    objectOption(tenants, 'tenant quotas');
    for (const [tenant, limits] of Object.entries(tenants)) this.setQuota(tenant, limits);
    this._qpsLimiters = new Map();
    this._admitted = 0;
    this._rejected = 0;
    this._byResource = new Map();
  }

  /** @param {object} options */
  _limits(options) {
    objectOption(options, 'quota limits');
    const nested = options.limits ?? options;
    return Object.freeze({
      maxKeys: optionalLimit(nested.maxKeys ?? nested.keys ?? nested.keyLimit, 'maxKeys'),
      maxMemoryBytes: optionalLimit(
        nested.maxMemoryBytes ?? nested.memoryBytes ?? nested.memory ?? nested.memoryLimit,
        'maxMemoryBytes',
      ),
      maxQps: optionalLimit(nested.maxQps ?? nested.qps ?? nested.qpsLimit, 'maxQps'),
    });
  }

  /** @param {string} tenant @param {object} limits */
  setQuota(tenant, limits) {
    const normalized = identity(tenant, 'default');
    if (!this._tenantLimits.has(normalized) && this._tenantLimits.size >= this.maxTenants) {
      throw new RangeError('tenant quota capacity reached');
    }
    const overrides = limits.limits ?? limits;
    objectOption(overrides, 'quota limits');
    this._tenantLimits.set(normalized, this._limits({ ...this._defaultLimits, ...overrides }));
    this._qpsLimiters?.delete(normalized);
    return this.getQuota(normalized);
  }

  setTenantQuota(tenant, limits) { return this.setQuota(tenant, limits); }

  getQuota(tenant = 'default') {
    const overrides = this._tenantLimits.get(identity(tenant, 'default'));
    const limits = { ...this._defaultLimits, ...overrides };
    return Object.freeze({
      maxKeys: limits.maxKeys,
      maxMemoryBytes: limits.maxMemoryBytes,
      maxQps: limits.maxQps,
    });
  }

  /** @param {string} tenant @param {ReturnType<QuotaManager['getQuota']>} limits */
  _qps(tenant, limits) {
    if (limits.maxQps === Number.POSITIVE_INFINITY) return null;
    let limiter = this._qpsLimiters.get(tenant);
    if (limiter === undefined) {
      if (this._qpsLimiters.size >= this.maxTenants) return false;
      limiter = new SlidingWindowRateLimiter({
        limit: Math.max(1, limits.maxQps), windowMs: this.qpsWindowMs, clock: this.clock,
        maxKeys: 1,
      });
      this._qpsLimiters.set(tenant, limiter);
    }
    return limiter;
  }

  /** @param {string} resource */
  _reject(resource) {
    this._rejected += 1;
    this._byResource.set(resource, (this._byResource.get(resource) ?? 0) + 1);
  }

  /**
   * @param {{ tenant?: string | number, tenantId?: string | number,
   *   keys?: number, keyCount?: number, keysDelta?: number, keyDelta?: number,
   *   memoryBytes?: number, memoryDelta?: number, cost?: number } | string} [context]
   * @param {object} [usage]
   */
  check(context = {}, usage) {
    if (typeof context === 'string' || typeof context === 'number') context = { ...usage, tenant: context };
    objectOption(context, 'quota context');
    const tenant = identity(context.tenantId ?? context.tenant, 'default');
    const limits = this.getQuota(tenant);
    const keys = numberOption(context.keys ?? context.keyCount ?? 0, 'key usage', 0);
    const keysDelta = numberOption(context.keysDelta ?? context.keyDelta ?? 0, 'keysDelta', 0);
    const memoryBytes = numberOption(context.memoryBytes ?? context.memory ?? 0, 'memory usage', 0);
    const memoryDelta = numberOption(context.memoryDelta ?? 0, 'memoryDelta', 0);
    if (keys + keysDelta > limits.maxKeys) {
      this._reject('keys');
      return governanceDecision(false, {
        code: 'KEY_QUOTA_EXCEEDED', reason: 'key_quota_exceeded', resource: 'keys',
        limit: limits.maxKeys, usage: keys, remaining: Math.max(0, limits.maxKeys - keys),
        retryAfterMs: null, scope: `tenant:${tenant}`,
      });
    }
    if (memoryBytes + memoryDelta > limits.maxMemoryBytes) {
      this._reject('memory');
      return governanceDecision(false, {
        code: 'MEMORY_QUOTA_EXCEEDED', reason: 'memory_quota_exceeded', resource: 'memory',
        limit: limits.maxMemoryBytes, usage: memoryBytes,
        remaining: Math.max(0, limits.maxMemoryBytes - memoryBytes), retryAfterMs: null,
        scope: `tenant:${tenant}`,
      });
    }
    const qps = this._qps(tenant, limits);
    if (qps === false) {
      this._reject('qps');
      return governanceDecision(false, {
        code: 'QPS_QUOTA_EXCEEDED', reason: 'quota_tracking_capacity', resource: 'qps',
        limit: limits.maxQps, retryAfterMs: this.qpsWindowMs, scope: `tenant:${tenant}`,
      });
    }
    if (qps !== null) {
      if (limits.maxQps === 0) {
        this._reject('qps');
        return governanceDecision(false, {
          code: 'QPS_QUOTA_EXCEEDED', reason: 'qps_quota_exceeded', resource: 'qps',
          limit: 0, remaining: 0, retryAfterMs: null, scope: `tenant:${tenant}`,
        });
      }
      const result = qps.consumeWithDetails(tenant, context.cost ?? 1);
      if (!result.allowed) {
        this._reject('qps');
        return governanceDecision(false, {
          ...result, code: 'QPS_QUOTA_EXCEEDED', reason: 'qps_quota_exceeded', resource: 'qps',
          scope: `tenant:${tenant}`,
        });
      }
    }
    this._admitted += 1;
    return governanceDecision(true, { scope: `tenant:${tenant}` });
  }

  /** @param {object} context */
  _rollback(context) {
    const tenant = identity(context.tenantId ?? context.tenant, 'default');
    const limiter = this._qpsLimiters.get(tenant);
    limiter?._rollback(tenant, context.cost ?? 1);
    this._admitted = Math.max(0, this._admitted - 1);
  }

  consume(context = {}, usage) { return this.check(context, usage); }
  allow(context = {}, usage) { return this.check(context, usage).allowed; }

  enforce(context = {}, usage) {
    const result = this.check(context, usage);
    if (!result.allowed) throw errorForDecision(result);
    return true;
  }

  stats() {
    const limits = this._defaultLimits;
    return {
      admitted: this._admitted,
      rejected: this._rejected,
      rejectedByResource: Object.fromEntries(this._byResource),
      trackedTenants: this._qpsLimiters.size,
      defaults: {
        maxKeys: Number.isFinite(limits.maxKeys) ? limits.maxKeys : null,
        maxMemoryBytes: Number.isFinite(limits.maxMemoryBytes) ? limits.maxMemoryBytes : null,
        maxQps: Number.isFinite(limits.maxQps) ? limits.maxQps : null,
      },
    };
  }

  get needsUsage() {
    if (this._defaultLimits.maxKeys !== Number.POSITIVE_INFINITY
      || this._defaultLimits.maxMemoryBytes !== Number.POSITIVE_INFINITY) return true;
    for (const limits of this._tenantLimits.values()) {
      if (limits.maxKeys !== Number.POSITIVE_INFINITY
        || limits.maxMemoryBytes !== Number.POSITIVE_INFINITY) return true;
    }
    return false;
  }
}

export const QuotaEnforcer = QuotaManager;

/**
 * Removes quoted literals, credentials, bearer/compact tokens, control bytes,
 * and sensitive assignments before any query text is retained.
 *
 * @param {string} query
 * @param {{ maxLength?: number }} [options]
 */
export function sanitizeQuery(query, options = {}) {
  if (typeof query !== 'string') throw new TypeError('query must be a string');
  objectOption(options, 'sanitization options');
  const maxLength = integerOption(options.maxLength ?? DEFAULT_MAX_QUERY_LENGTH,
    'sanitization maxLength', 1);
  let text = query.replace(CONTROL_CHARACTERS, ' ');
  text = text.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/gs, '?');
  text = text.replace(AUTHORIZATION_BEARER, '$1[REDACTED]');
  text = text.replace(BEARER_TOKEN, '$1[REDACTED]');
  text = text.replace(URL_CREDENTIALS, '$1[REDACTED]@');
  text = text.replace(SENSITIVE_ASSIGNMENT, '$1[REDACTED]');
  text = text.replace(COMPACT_TOKEN, '[REDACTED]');
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length > maxLength) text = `${text.slice(0, Math.max(0, maxLength - 1))}…`;
  return text;
}

/** @param {unknown} principal */
function sanitizePrincipal(principal) {
  if (principal !== null && typeof principal === 'object') {
    principal = principal.sub ?? principal.username ?? principal.user?.username ?? principal.id ?? 'anonymous';
  }
  const text = sanitizeQuery(String(principal ?? 'anonymous'), { maxLength: 128 });
  return text.length === 0 ? 'anonymous' : text;
}

/** @param {unknown} value */
function sanitizeTagValue(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  return sanitizeQuery(String(value), { maxLength: 256 });
}

/** A bounded, immutable, oldest-to-newest slow-query ring. */
export class SlowQueryLog {
  /** @param {{ capacity?: number, thresholdMs?: number, maxQueryLength?: number,
   *   clock?: () => number, now?: () => number } | number} [options] */
  constructor(options = {}) {
    if (typeof options === 'number') options = { capacity: options };
    objectOption(options, 'slow-query options');
    this.capacity = integerOption(options.capacity ?? DEFAULT_SLOW_QUERY_CAPACITY,
      'slow-query capacity', 1);
    this.thresholdMs = numberOption(options.thresholdMs ?? options.slowQueryThresholdMs
      ?? DEFAULT_SLOW_QUERY_THRESHOLD_MS, 'slow-query thresholdMs', 0);
    this.maxQueryLength = integerOption(options.maxQueryLength ?? DEFAULT_MAX_QUERY_LENGTH,
      'slow-query maxQueryLength', 1);
    this.clock = clockOption(options.clock ?? options.now, 'slow-query clock');
    this._ring = new Array(this.capacity);
    this._start = 0;
    this._size = 0;
    this._sequence = 0;
    this._recorded = 0;
    this._evicted = 0;
    this._ignored = 0;
  }

  get size() { return this._size; }
  get length() { return this._size; }
  get sequence() { return this._sequence; }
  get evicted() { return this._evicted; }
  get lastEntry() { return this._size === 0 ? undefined : this._ring[(this._start + this._size - 1) % this.capacity]; }

  get entries() {
    const entries = [];
    for (let index = 0; index < this._size; index += 1) {
      entries.push(this._ring[(this._start + index) % this.capacity]);
    }
    return Object.freeze(entries);
  }

  /**
   * @param {object | string} entry
   * @param {number} [durationMs]
   * @param {unknown} [principal]
   * @param {string} [engine]
   * @param {object} [tags]
   */
  record(entry, durationMs, principal, engine, tags) {
    if (typeof entry === 'string') entry = { query: entry, durationMs, principal, engine, tags };
    objectOption(entry, 'slow-query entry');
    const duration = numberOption(entry.durationMs ?? entry.duration, 'slow-query durationMs', 0);
    if (duration < this.thresholdMs) {
      this._ignored += 1;
      return null;
    }
    const query = entry.query ?? entry.queryText;
    if (typeof query !== 'string') throw new TypeError('slow-query query must be a string');
    const now = entry.timestamp === undefined ? readClock(this.clock, 'slow-query clock') : entry.timestamp;
    const date = now instanceof Date ? now : new Date(now);
    if (!Number.isFinite(date.getTime())) throw new RangeError('slow-query timestamp is invalid');
    const engineName = sanitizeQuery(String(entry.engine ?? 'unknown'), { maxLength: 64 }) || 'unknown';
    const rawTags = entry.tags ?? {};
    objectOption(rawTags, 'slow-query tags');
    const cleanTags = {};
    for (const [key, value] of Object.entries(rawTags)) {
      if (value === undefined || typeof value === 'function' || typeof value === 'symbol') continue;
      const cleanKey = sanitizeQuery(key, { maxLength: 64 });
      const cleanValue = SENSITIVE_TAG_NAME.test(cleanKey) ? '[REDACTED]' : sanitizeTagValue(value);
      Object.defineProperty(cleanTags, cleanKey, {
        value: cleanValue, enumerable: true, configurable: true, writable: true,
      });
    }
    const cleanQuery = sanitizeQuery(query, { maxLength: this.maxQueryLength });
    const result = Object.freeze({
      sequence: this._sequence + 1,
      timestamp: date.toISOString(),
      durationMs: duration,
      query: cleanQuery,
      queryText: cleanQuery,
      principal: sanitizePrincipal(entry.principal),
      engine: engineName,
      tags: Object.freeze(cleanTags),
    });
    this._sequence = result.sequence;
    this._recorded += 1;
    if (this._size === this.capacity) {
      this._ring[this._start] = result;
      this._start = (this._start + 1) % this.capacity;
      this._evicted += 1;
    } else {
      this._ring[(this._start + this._size) % this.capacity] = result;
      this._size += 1;
    }
    return result;
  }

  append(...args) { return this.record(...args); }
  log(...args) { return this.record(...args); }
  add(...args) { return this.record(...args); }
  toArray() { return this.entries; }
  [Symbol.iterator]() { return this.entries[Symbol.iterator](); }

  clear() {
    this._ring = new Array(this.capacity);
    this._start = 0;
    this._size = 0;
  }

  stats() {
    return {
      capacity: this.capacity,
      size: this._size,
      sequence: this._sequence,
      recorded: this._recorded,
      ignored: this._ignored,
      evicted: this._evicted,
      thresholdMs: this.thresholdMs,
    };
  }
}

/** Closed/open/half-open circuit breaker with bounded half-open probes. */
export class CircuitBreaker {
  /** @param {{ failureThreshold?: number, resetTimeoutMs?: number, resetTimeout?: number,
   *   halfOpenMaxAttempts?: number, successThreshold?: number, clock?: () => number,
   *   now?: () => number }} [options] */
  constructor(options = {}) {
    objectOption(options, 'circuit breaker options');
    this.failureThreshold = integerOption(options.failureThreshold ?? 5, 'circuit failureThreshold', 1);
    this.resetTimeoutMs = integerOption(options.resetTimeoutMs ?? options.resetTimeout ?? 1000,
      'circuit resetTimeoutMs', 1);
    this.halfOpenMaxAttempts = integerOption(options.halfOpenMaxAttempts ?? 1,
      'circuit halfOpenMaxAttempts', 1);
    this.successThreshold = integerOption(options.successThreshold ?? 1, 'circuit successThreshold', 1);
    this.clock = clockOption(options.clock ?? options.now, 'circuit clock');
    this._state = 'closed';
    this._failures = 0;
    this._successes = 0;
    this._openedAt = Number.NEGATIVE_INFINITY;
    this._halfOpenAttempts = 0;
    this._successTotal = 0;
    this._failureTotal = 0;
    this._rejectedTotal = 0;
    this._tripTotal = 0;
  }

  get state() {
    this._refresh(readClock(this.clock, 'circuit clock'));
    return this._state;
  }

  get openedAt() { return this._openedAt; }

  /** @param {number} now */
  _refresh(now) {
    if (this._state === 'open' && now - this._openedAt >= this.resetTimeoutMs) {
      this._state = 'half-open';
      this._halfOpenAttempts = 0;
      this._successes = 0;
    }
  }

  beforeRequest() {
    const now = readClock(this.clock, 'circuit clock');
    this._refresh(now);
    if (this._state === 'closed') return governanceDecision(true, { scope: 'circuit' });
    if (this._state === 'half-open' && this._halfOpenAttempts < this.halfOpenMaxAttempts) {
      this._halfOpenAttempts += 1;
      return governanceDecision(true, { scope: 'circuit' });
    }
    this._rejectedTotal += 1;
    const retryAfterMs = this._state === 'open'
      ? Math.max(1, Math.ceil(this.resetTimeoutMs - (now - this._openedAt))) : 50;
    return governanceDecision(false, {
      code: 'CIRCUIT_OPEN', reason: this._state, scope: 'circuit', retryAfterMs,
      resetAt: this._state === 'open' ? this._openedAt + this.resetTimeoutMs : null,
    });
  }

  check() { return this.beforeRequest(); }
  allow() { return this.beforeRequest().allowed; }

  recordSuccess() {
    this._successTotal += 1;
    if (this._state === 'half-open') {
      this._halfOpenAttempts = Math.max(0, this._halfOpenAttempts - 1);
      this._successes += 1;
      if (this._successes >= this.successThreshold) this.close();
      return;
    }
    if (this._state === 'closed') this._failures = 0;
  }

  recordFailure() {
    this._failureTotal += 1;
    if (this._state === 'half-open') {
      this._open();
      return;
    }
    if (this._state !== 'closed') return;
    this._failures += 1;
    if (this._failures >= this.failureThreshold) this._open();
  }

  recordNeutral() {
    if (this._state === 'half-open') this._halfOpenAttempts = Math.max(0, this._halfOpenAttempts - 1);
  }

  _open() {
    this._state = 'open';
    this._openedAt = readClock(this.clock, 'circuit clock');
    this._halfOpenAttempts = 0;
    this._successes = 0;
    this._tripTotal += 1;
  }

  open() { this._open(); }

  close() {
    this._state = 'closed';
    this._failures = 0;
    this._successes = 0;
    this._halfOpenAttempts = 0;
    this._openedAt = Number.NEGATIVE_INFINITY;
  }

  reset() { this.close(); }

  async execute(operation) {
    if (typeof operation !== 'function') throw new TypeError('circuit operation must be a function');
    const decision = this.beforeRequest();
    if (!decision.allowed) throw errorForDecision(decision);
    try {
      const result = await operation();
      this.recordSuccess();
      return result;
    } catch (error) {
      this.recordFailure();
      throw error;
    }
  }

  stats() {
    return {
      state: this.state,
      failures: this._failures,
      halfOpenAttempts: this._halfOpenAttempts,
      successesTotal: this._successTotal,
      failuresTotal: this._failureTotal,
      rejectedTotal: this._rejectedTotal,
      tripsTotal: this._tripTotal,
    };
  }
}

/** Concurrency and process-memory guard with high/low watermark recovery. */
export class LoadShedder {
  /** @param {{ maxInFlight?: number, maxMemoryBytes?: number, maxHeapUsedBytes?: number,
   *   highWaterMark?: number, lowWaterMark?: number, retryAfterMs?: number,
   *   memoryUsage?: () => object, memoryMetric?: string, clock?: () => number }} [options] */
  constructor(options = {}) {
    objectOption(options, 'load-shedding options');
    this.maxInFlight = optionalLimit(options.maxInFlight, 'maxInFlight');
    this.maxMemoryBytes = optionalLimit(options.maxMemoryBytes ?? options.maxHeapUsedBytes,
      'maxMemoryBytes');
    this.highWaterMark = numberOption(options.highWaterMark ?? 1, 'load-shedding highWaterMark', 0);
    this.lowWaterMark = numberOption(options.lowWaterMark ?? 0.8, 'load-shedding lowWaterMark', 0);
    if (this.highWaterMark > 1 || this.lowWaterMark > this.highWaterMark) {
      throw new RangeError('load-shedding watermarks must satisfy 0 <= low <= high <= 1');
    }
    this.retryAfterMs = integerOption(options.retryAfterMs ?? 100, 'load-shedding retryAfterMs', 0);
    this.memoryUsage = options.memoryUsage ?? process.memoryUsage;
    if (typeof this.memoryUsage !== 'function') throw new TypeError('memoryUsage must be a function');
    this.memoryMetric = options.memoryMetric ?? 'heapUsed';
    if (typeof this.memoryMetric !== 'string') throw new TypeError('memoryMetric must be a string');
    this.clock = clockOption(options.clock, 'load-shedding clock');
    this._inFlight = 0;
    this._shedding = false;
    this._admitted = 0;
    this._rejected = 0;
    this._lastMemoryBytes = 0;
  }

  get inFlight() { return this._inFlight; }
  get shedding() { return this._shedding; }

  _memory() {
    const usage = this.memoryUsage();
    const value = typeof usage === 'number' ? usage : usage?.[this.memoryMetric];
    this._lastMemoryBytes = numberOption(value, `memoryUsage.${this.memoryMetric}`, 0);
    return this._lastMemoryBytes;
  }

  check() {
    const now = readClock(this.clock, 'load-shedding clock');
    const memoryBytes = this._memory();
    const highConcurrency = this.maxInFlight !== Number.POSITIVE_INFINITY
      && this._inFlight >= this.maxInFlight * this.highWaterMark;
    const highMemory = this.maxMemoryBytes !== Number.POSITIVE_INFINITY
      && memoryBytes >= this.maxMemoryBytes * this.highWaterMark;
    if (this._shedding) {
      const lowConcurrency = this.maxInFlight === Number.POSITIVE_INFINITY
        || this._inFlight <= this.maxInFlight * this.lowWaterMark;
      const lowMemory = this.maxMemoryBytes === Number.POSITIVE_INFINITY
        || memoryBytes <= this.maxMemoryBytes * this.lowWaterMark;
      if (lowConcurrency && lowMemory) this._shedding = false;
    } else if (highConcurrency || highMemory) {
      this._shedding = true;
    }
    if (!this._shedding) return governanceDecision(true, { scope: 'load' });
    this._rejected += 1;
    const reason = highMemory || (this.maxMemoryBytes !== Number.POSITIVE_INFINITY
      && memoryBytes > this.maxMemoryBytes * this.lowWaterMark) ? 'memory_pressure' : 'in_flight_limit';
    return governanceDecision(false, {
      code: reason === 'in_flight_limit' ? 'IN_FLIGHT_LIMIT' : 'LOAD_SHED',
      reason, scope: 'load', retryAfterMs: Math.max(1, this.retryAfterMs),
      limit: reason === 'in_flight_limit' ? this.maxInFlight : this.maxMemoryBytes,
      usage: reason === 'in_flight_limit' ? this._inFlight : memoryBytes,
      resetAt: now + Math.max(1, this.retryAfterMs),
    });
  }

  tryAcquire() {
    const decision = this.check();
    if (!decision.allowed) return decision;
    this._inFlight += 1;
    this._admitted += 1;
    let released = false;
    const release = () => {
      if (released) return false;
      released = true;
      this._inFlight = Math.max(0, this._inFlight - 1);
      return true;
    };
    return Object.freeze({ ...decision, release });
  }

  acquire() {
    const decision = this.tryAcquire();
    if (!decision.allowed) throw errorForDecision(decision);
    return decision.release;
  }

  stats() {
    this._lastMemoryBytes = this._memory();
    return {
      inFlight: this._inFlight,
      shedding: this._shedding,
      admittedTotal: this._admitted,
      rejectedTotal: this._rejected,
      memoryBytes: this._lastMemoryBytes,
      maxInFlight: Number.isFinite(this.maxInFlight) ? this.maxInFlight : null,
      maxMemoryBytes: Number.isFinite(this.maxMemoryBytes) ? this.maxMemoryBytes : null,
    };
  }
}

export const LoadSheddingGuard = LoadShedder;

/** @param {unknown} value */
function prometheusLabel(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

/** Cohesive admission, quota, slow-query, circuit, and load governance facade. */
export class Governance {
  /** @param {object} [options] */
  constructor(options = {}) {
    objectOption(options, 'governance options');
    this.clock = clockOption(options.clock ?? options.now, 'governance clock');
    this.rateLimiter = options.rateLimiter instanceof RateLimiter ? options.rateLimiter
      : new RateLimiter({ clock: this.clock, ...(options.rateLimit ?? options.rateLimiter ?? {}) });
    this.quotas = options.quotas instanceof QuotaManager ? options.quotas
      : new QuotaManager({ clock: this.clock, ...(options.quota ?? options.quotas ?? {}) });
    this.slowQueries = options.slowQueryLog instanceof SlowQueryLog ? options.slowQueryLog
      : new SlowQueryLog({ clock: this.clock, ...(options.slowQueries ?? options.slowQuery ?? {}) });
    this.circuitBreaker = options.circuitBreaker instanceof CircuitBreaker ? options.circuitBreaker
      : new CircuitBreaker({ clock: this.clock, ...(options.circuit ?? options.circuitBreaker ?? {}) });
    this.loadShedder = options.loadShedder instanceof LoadShedder ? options.loadShedder
      : new LoadShedder({ clock: this.clock, ...(options.loadShedding ?? options.loadShedder ?? {}) });
    this.usageProvider = options.usageProvider ?? options.usage ?? null;
    if (this.usageProvider !== null && typeof this.usageProvider !== 'function') {
      throw new TypeError('governance usageProvider must be a function');
    }
    this.excludePaths = new Set(options.excludePaths ?? []);
    this._admitted = 0;
    this._rejected = 0;
    this._completed = 0;
    this._failed = 0;
    this._byReason = new Map();
  }

  /** @param {object} context */
  _identities(context) {
    const session = context.session ?? {};
    return {
      tenant: context.tenantId ?? context.tenant ?? session.tenantId ?? session.tenant ?? 'default',
      client: context.clientId ?? context.client ?? session.clientId ?? session.client_id ?? 'default',
      principal: context.principal ?? session.sub ?? session.username ?? 'anonymous',
    };
  }

  /** @param {object} context */
  checkRequest(context = {}) {
    objectOption(context, 'governance context');
    const identities = this._identities(context);
    const request = { ...context, ...identities };
    const quota = this.quotas.check(request);
    if (!quota.allowed) return quota;
    try {
      const rate = this.rateLimiter.consumeWithDetails(request);
      if (!rate.allowed) this.quotas._rollback(request);
      return rate;
    } catch (error) {
      this.quotas._rollback(request);
      throw error;
    }
  }

  /**
   * Admits one operation. The returned finish() callback must be called exactly
   * once; it is idempotent and releases concurrency and half-open reservations.
   *
   * @param {object} [context]
   */
  async admit(context = {}) {
    objectOption(context, 'governance context');
    const identities = this._identities(context);
    const load = this.loadShedder.tryAcquire();
    if (!load.allowed) return this._denied(load);
    let circuit = null;
    let request = null;
    let quotaAdmitted = false;
    try {
      circuit = this.circuitBreaker.beforeRequest();
      if (!circuit.allowed) {
        load.release();
        return this._denied(circuit);
      }
      let usage = context.usage;
      if (usage === undefined && this.usageProvider !== null) {
        usage = await this.usageProvider({ ...context, ...identities });
      }
      request = { ...context, ...identities, ...(usage ?? {}) };
      const quota = this.quotas.check(request);
      if (!quota.allowed) {
        this.circuitBreaker.recordNeutral();
        load.release();
        return this._denied(quota);
      }
      quotaAdmitted = true;
      const rate = this.rateLimiter.consumeWithDetails(request);
      if (!rate.allowed) {
        this.quotas._rollback(request);
        quotaAdmitted = false;
        this.circuitBreaker.recordNeutral();
        load.release();
        return this._denied(rate);
      }
    } catch (error) {
      if (quotaAdmitted) this.quotas._rollback(request);
      if (circuit?.allowed) this.circuitBreaker.recordNeutral();
      load.release();
      throw error;
    }
    this._admitted += 1;
    let finished = false;
    const finish = (outcome = {}) => {
      if (finished) return false;
      finished = true;
      if (typeof outcome === 'boolean') outcome = { failed: outcome };
      load.release();
      const failed = outcome.failed ?? (outcome.statusCode !== undefined && outcome.statusCode >= 500);
      if (failed) {
        this._failed += 1;
        this.circuitBreaker.recordFailure();
      } else if (outcome.neutral === true) {
        this.circuitBreaker.recordNeutral();
      } else {
        this.circuitBreaker.recordSuccess();
      }
      this._completed += 1;
      return true;
    };
    return Object.freeze({ ...governanceDecision(true, { scope: 'governance' }), finish });
  }

  _denied(decision) {
    this._rejected += 1;
    this._byReason.set(decision.code, (this._byReason.get(decision.code) ?? 0) + 1);
    return Object.freeze({ ...decision, error: errorForDecision(decision) });
  }

  async check(context = {}) {
    const admission = await this.admit(context);
    if (admission.allowed) admission.finish({ neutral: true });
    return admission;
  }

  async allow(context = {}) { return (await this.check(context)).allowed; }

  async enforce(context = {}) {
    const admission = await this.admit(context);
    if (!admission.allowed) throw admission.error;
    admission.finish({ neutral: true });
    return true;
  }

  async execute(context, operation) {
    if (typeof context === 'function') {
      operation = context;
      context = {};
    }
    if (typeof operation !== 'function') throw new TypeError('governed operation must be a function');
    const admission = await this.admit(context);
    if (!admission.allowed) throw admission.error;
    try {
      const result = await operation();
      admission.finish({ failed: false });
      return result;
    } catch (error) {
      admission.finish({ failed: true });
      throw error;
    }
  }

  recordQuery(...args) { return this.slowQueries.record(...args); }

  shouldGovern(path) { return !this.excludePaths.has(path); }

  stats() {
    return {
      admittedTotal: this._admitted,
      rejectedTotal: this._rejected,
      completedTotal: this._completed,
      failedTotal: this._failed,
      rejectedByReason: Object.fromEntries(this._byReason),
      rateLimit: this.rateLimiter.stats(),
      quotas: this.quotas.stats(),
      slowQueries: this.slowQueries.stats(),
      circuitBreaker: this.circuitBreaker.stats(),
      loadShedding: this.loadShedder.stats(),
    };
  }

  prometheus() {
    const stats = this.stats();
    const lines = [];
    const declare = (name, type, help) => {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    };
    const sample = (name, value, labels = {}) => {
      const suffix = Object.keys(labels).length === 0 ? '' : `{${Object.entries(labels)
        .map(([key, label]) => `${key}="${prometheusLabel(label)}"`).join(',')}}`;
      lines.push(`${name}${suffix} ${value}`);
    };
    declare('aegis_governance_admitted_total', 'counter', 'Operations admitted by governance.');
    sample('aegis_governance_admitted_total', stats.admittedTotal);
    declare('aegis_governance_rejected_total', 'counter', 'Operations rejected by governance.');
    sample('aegis_governance_rejected_total', stats.rejectedTotal);
    for (const [reason, count] of Object.entries(stats.rejectedByReason)) {
      sample('aegis_governance_rejected_total', count, { reason });
    }
    declare('aegis_governance_completed_total', 'counter', 'Admitted operations that completed.');
    sample('aegis_governance_completed_total', stats.completedTotal);
    declare('aegis_governance_failed_total', 'counter', 'Admitted operations that failed.');
    sample('aegis_governance_failed_total', stats.failedTotal);
    declare('aegis_governance_rate_limited_total', 'counter', 'Requests rejected by tenant/client rate limits.');
    sample('aegis_governance_rate_limited_total', stats.rateLimit.rejected);
    declare('aegis_governance_quota_exceeded_total', 'counter', 'Requests rejected by resource quotas.');
    sample('aegis_governance_quota_exceeded_total', stats.quotas.rejected);
    for (const [resource, count] of Object.entries(stats.quotas.rejectedByResource)) {
      sample('aegis_governance_quota_exceeded_total', count, { resource });
    }
    declare('aegis_governance_slow_queries_total', 'counter', 'Slow queries retained over the process lifetime.');
    sample('aegis_governance_slow_queries_total', stats.slowQueries.recorded);
    declare('aegis_governance_slow_query_evictions_total', 'counter', 'Slow-query entries evicted from the bounded ring.');
    sample('aegis_governance_slow_query_evictions_total', stats.slowQueries.evicted);
    declare('aegis_governance_slow_query_entries', 'gauge', 'Slow-query entries currently retained.');
    sample('aegis_governance_slow_query_entries', stats.slowQueries.size);
    declare('aegis_governance_circuit_state', 'gauge', 'Circuit state: 0 closed, 1 half-open, 2 open.');
    sample('aegis_governance_circuit_state', { closed: 0, 'half-open': 1, open: 2 }[stats.circuitBreaker.state]);
    declare('aegis_governance_circuit_failures_total', 'counter', 'Failures observed by the circuit breaker.');
    sample('aegis_governance_circuit_failures_total', stats.circuitBreaker.failuresTotal);
    declare('aegis_governance_circuit_trips_total', 'counter', 'Circuit breaker transitions to open.');
    sample('aegis_governance_circuit_trips_total', stats.circuitBreaker.tripsTotal);
    declare('aegis_governance_load_shed_total', 'counter', 'Requests rejected by the load-shedding guard.');
    sample('aegis_governance_load_shed_total', stats.loadShedding.rejectedTotal);
    declare('aegis_governance_in_flight', 'gauge', 'Operations currently admitted and in flight.');
    sample('aegis_governance_in_flight', stats.loadShedding.inFlight);
    declare('aegis_governance_memory_bytes', 'gauge', 'Current memory value used by load shedding.');
    sample('aegis_governance_memory_bytes', stats.loadShedding.memoryBytes);
    return `${lines.join('\n')}\n`;
  }
}

export const GovernanceMiddleware = Governance;

/** @param {object} [options] */
export function createGovernance(options = {}) { return new Governance(options); }

export default Governance;
