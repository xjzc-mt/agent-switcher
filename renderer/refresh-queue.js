/* Bounded parallel queries; foreground requests can overtake pending background work. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AccountRefreshQueue = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  return class AccountRefreshQueue {
    constructor({ run, onChange = () => {}, canAutoRefresh = () => true, serialGroup = () => undefined, staggerMs = () => 0, concurrency = 3 }) {
      if (!Number.isInteger(concurrency) || concurrency < 1) throw new RangeError('concurrency must be a positive integer');
      this.run = run;
      this.onChange = onChange;
      this.canAutoRefresh = canAutoRefresh;
      this.concurrency = concurrency;
      this.serialGroup = serialGroup;
      this.staggerMs = staggerMs;
      this.jobs = new Map();
      this.running = 0;
      this.groupPace = new Map();
      this.staggerTimer = null;
    }
    get(key) { return this.jobs.get(key); }
    request(key, payload, { force = false, priority = 0, automatic = !force } = {}) {
      let job = this.jobs.get(key);
      if (job) {
        if (job.automatic && (!automatic || (force && !job.force))) {
          job.automatic = automatic;
          job.payload = payload;
        }
        job.force ||= force;
        if (job.state === 'queued' && job.priority < priority) {
          job.priority = priority;
          job.payload = payload;
          // Preserve the foreground list order for promoted and newly enqueued rows alike.
          this.jobs.delete(key);
          this.jobs.set(key, job);
        }
        this.onChange();
        queueMicrotask(() => this.drain());
        return job.promise;
      }
      job = { key, payload, force, priority, automatic, state: 'queued' };
      job.promise = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
      this.jobs.set(key, job);
      this.onChange();
      queueMicrotask(() => this.drain());
      return job.promise;
    }
    drain() {
      if (this.staggerTimer) { clearTimeout(this.staggerTimer); this.staggerTimer = null; }
      let earliestWait = Infinity;
      while (this.running < this.concurrency) {
        const now = Date.now();
        const jobs = [...this.jobs.values()];
        const busy = new Set(jobs.filter(job => job.state === 'running').map(job => this.serialGroup(job.payload)).filter(Boolean));
        const candidates = jobs.filter(job => job.state === 'queued' && !busy.has(this.serialGroup(job.payload)))
          .sort((a, b) => b.priority - a.priority);
        let selected;
        for (const candidate of candidates) {
          if (candidate.automatic && !this.canAutoRefresh(candidate.payload)) { selected = candidate; break; }
          const immediate = candidate.payload?.source === 'detail' || candidate.payload?.localScan;
          const group = candidate.payload?.id || 'default';
          const pace = this.groupPace.get(group);
          const readyAt = immediate ? 0 : (candidate.automatic ? pace?.autoUntil : pace?.manualUntil) || 0;
          if (readyAt <= now) { selected = candidate; break; }
          earliestWait = Math.min(earliestWait, readyAt - now);
        }
        if (!selected) break;
        selected.state = 'running';
        this.running++;
        if (!(selected.automatic && !this.canAutoRefresh(selected.payload)) && !selected.payload?.localScan && selected.payload?.source !== 'detail') {
          const gap = Math.max(0, Number(this.staggerMs(selected)) || 0);
          if (gap > 0) {
            const group = selected.payload?.id || 'default';
            const prev = this.groupPace.get(group) || { autoUntil: 0, manualUntil: 0 };
            const until = now + gap;
            const next = selected.automatic
              ? { autoUntil: Math.max(prev.autoUntil, until), manualUntil: prev.manualUntil }
              : { autoUntil: Math.max(prev.autoUntil, until), manualUntil: Math.max(prev.manualUntil, until) };
            this.groupPace.set(group, next);
            selected.paceRollback = { group, prev, next };
          }
        }
        this.execute(selected);
      }
      if (Number.isFinite(earliestWait) && this.running < this.concurrency) {
        this.staggerTimer = setTimeout(() => { this.staggerTimer = null; this.drain(); }, Math.max(1, earliestWait));
      }
    }
    async execute(job) {
      let result, error;
      try {
        if (job.automatic && !this.canAutoRefresh(job.payload)) result = { skipped: true };
        else {
          this.onChange();
          result = await this.run(job.payload, job.force);
        }
      } catch (caught) { error = caught; }
      if (job.paceRollback && (result?.skipped || result?.reusedCache)) {
        const cur = this.groupPace.get(job.paceRollback.group);
        if (cur === job.paceRollback.next) this.groupPace.set(job.paceRollback.group, job.paceRollback.prev);
      }
      this.jobs.delete(job.key);
      this.running--;
      this.onChange();
      if (error) job.reject(error); else job.resolve(result);
      queueMicrotask(() => this.drain());
    }
  };
});
