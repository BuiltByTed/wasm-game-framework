'use strict';

const { ChildProcess } = require('node:child_process');
const { once } = require('node:events');

function parseDuration(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  const match = String(value || '').trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i);
  if (!match) return fallback;
  const units = { ms: 1, s: 1000, m: 60000, h: 3600000 };
  const milliseconds = Number(match[1]) * units[(match[2] || 'ms').toLowerCase()];
  return Number.isFinite(milliseconds) ? milliseconds : fallback;
}

function environmentOptions(environment) {
  const env = environment || process.env;
  return Object.freeze({
    keepAlive: /^(1|true|yes|on)$/i.test(String(env.KEEP_ALIVE || 'false')),
    idleMs: parseDuration(env.IDLE_TIMEOUT, 300000)
  });
}

class IdleServiceSupervisor {
  constructor(options) {
    const config = options || {};
    if (typeof config.start !== 'function' || typeof config.stop !== 'function') {
      throw new Error('IdleServiceSupervisor requires start and stop callbacks.');
    }
    this.config = config;
    this.keepAlive = Boolean(config.keepAlive);
    this.idleMs = parseDuration(config.idleMs, 300000);
    this.state = 'sleeping';
    this.handle = null;
    this.humans = 0;
    this.idleSince = null;
    this.startedAt = null;
    this.map = null;
    this.error = null;
    this.pendingWake = null;
    this.pendingStop = null;
    this.transition = null;
    this.startup = null;
    this.unwatch = null;
    this.timer = null;
  }

  chooseMap() {
    const maps = Array.from(this.config.maps || []);
    if (!maps.length) return null;
    const random = typeof this.config.random === 'function' ? this.config.random() : Math.random();
    return maps[Math.min(maps.length - 1, Math.floor(Math.max(0, random) * maps.length))];
  }

  notify() {
    this.config.onStatus?.(this.status());
  }

  status() {
    return Object.freeze({
      state: this.state,
      humans: this.humans,
      keepAlive: this.keepAlive,
      idleTimeoutMs: this.idleMs,
      idleSince: this.idleSince,
      startedAt: this.startedAt,
      map: this.map,
      // Native exceptions can include process arguments, paths and console output.
      error: this.error
    });
  }

  // Coalesce adjacent requests, preserving the order of wake -> sleep -> wake.
  // Publish the promise before calling any hooks, including synchronous onStatus.
  enqueue(key, operation) {
    const previous = this.transition;
    if (previous && previous === this[key]) return previous;
    // A shutdown can supersede a queued wake before it gets a turn to run.
    const startup = key === 'pendingWake' ? new AbortController() : null;
    if (startup) this.startup = startup;
    let begin;
    const work = new Promise(resolve => { begin = () => resolve(operation(startup)); });
    const request = work.finally(() => {
      if (this.transition === request) this.transition = null;
      if (this[key] === request) this[key] = null;
      if (this.startup === startup) this.startup = null;
    });
    this.transition = this[key] = request;
    if (previous) previous.then(begin, begin);
    else begin();
    return request;
  }

  clearMatch(error = null) {
    this.unwatch?.();
    this.unwatch = null;
    clearTimeout(this.timer);
    this.timer = null;
    this.handle = null;
    this.startedAt = this.idleSince = this.map = null;
    this.humans = 0;
    this.error = error;
    this.state = error ? 'failed' : 'sleeping';
    this.notify();
    return this.status();
  }

  watchChild(handle, startup) {
    // Integrations pass either a ChildProcess, a wrapper, or an opaque handle.
    const child = handle.child || handle;
    const exited = () => {
      if (this.handle !== handle || this.state === 'stopping') return;
      if (this.state === 'starting') {
        this.handle = null;
        startup.abort(new Error('Dedicated server exited before readiness.'));
      } else {
        this.clearMatch('Dedicated server exited.');
      }
    };
    if (child.exitCode != null || child.signalCode != null) exited();
    else if (typeof child.once === 'function' && typeof child.removeListener === 'function') {
      child.once('exit', exited);
      this.unwatch = () => child.removeListener('exit', exited);
    }
  }

  wake(context) {
    if (!this.transition && this.state === 'running') return Promise.resolve(this.status());
    return this.enqueue('pendingWake', async startup => {
      const { signal } = startup;
      signal.throwIfAborted();
      // A rejected stop is not proof that the old process released its port.
      if (this.handle != null) await this.stopService('retry');
      signal.throwIfAborted();
      this.state = 'starting';
      this.error = null;
      try {
        this.map = this.chooseMap();
        this.notify();
        // A failed spawn emits 'error' on nextTick. Invoke start inside a
        // microtask so even an async wrapper can return the child in time.
        await Promise.resolve();
        signal.throwIfAborted();
        this.handle = await this.config.start({ ...(context || {}), map: this.map }, signal);
        if (this.handle == null) throw new Error('Dedicated server did not provide a handle.');
        const child = this.handle.child || this.handle;
        if (child instanceof ChildProcess && child.pid == null && child.exitCode == null) {
          await once(child, 'spawn');
        }
        this.watchChild(this.handle, startup);
        signal.throwIfAborted();
        if (typeof this.config.waitUntilReady === 'function') {
          const ready = this.config.waitUntilReady(this.handle, signal);
          const cancelled = new Promise((_, reject) => {
            if (signal.aborted) reject(signal.reason);
            else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
          await Promise.race([ready, cancelled]);
          signal.throwIfAborted();
        }
        this.state = 'running';
        this.startedAt = Date.now();
        // A native client may have already joined and left during readiness.
        // With no such departure, zero timeout still permits the first join.
        if (!this.humans && this.idleSince === null && this.idleMs > 0) this.idleSince = this.startedAt;
        this.armIdleTimer();
        this.notify();
        return this.status();
      } catch (error) {
        // A queued sleep owns cleanup, including a handle returned after abort.
        if (!this.pendingStop) {
          const failure = 'Dedicated server failed to start.';
          if (this.handle != null) await this.stopService('startup failed', failure);
          else this.clearMatch(failure);
        }
        throw error;
      }
    });
  }

  observeHumans(value) {
    if (this.state !== 'running' && this.state !== 'starting') return this.status();
    // Only explicit counts are authoritative. Missing samples (e.g. null
    // after a failed poll) must not become zero through Number coercion.
    const count = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
    if (!Number.isSafeInteger(count) || count < 0) return this.status();
    const previous = this.humans;
    this.humans = count;
    if (this.humans > 0) {
      this.idleSince = null;
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
    } else if (previous > 0) {
      this.idleSince = Date.now();
      this.armIdleTimer();
    }
    this.notify();
    return this.status();
  }

  armIdleTimer() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.keepAlive || this.state !== 'running' || this.humans > 0 || this.idleSince === null) return;
    const deadline = this.idleSince + this.idleMs;
    // Node turns delays over 2^31-1 ms into a one millisecond timeout.
    const remaining = Math.max(0, Math.min(0x7fffffff, deadline - Date.now()));
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.keepAlive || this.humans || this.state !== 'running') return;
      if (Date.now() < deadline) return this.armIdleTimer();
      // stopService already publishes the failed state if shutdown rejects.
      this.sleep('idle').catch(() => {});
    }, remaining);
    this.timer.unref?.();
  }

  sleep(reason) {
    if (!this.transition && this.state === 'sleeping') return Promise.resolve(this.status());
    const startup = this.startup;
    const request = this.enqueue('pendingStop', () => this.stopService(reason || 'requested'));
    startup?.abort(new Error('Dedicated server startup cancelled.'));
    return request;
  }

  async stopService(reason, failure) {
    clearTimeout(this.timer);
    this.timer = null;
    this.state = 'stopping';
    this.notify();
    try {
      if (this.handle != null) await this.config.stop(this.handle, reason);
    } catch (error) {
      this.error = 'Dedicated server failed to stop.';
      this.state = 'failed';
      this.notify();
      throw error;
    }
    return this.clearMatch(failure);
  }
}

module.exports = Object.freeze({ IdleServiceSupervisor, parseDuration, environmentOptions });
