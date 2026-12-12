// All triggers share one queue. Edits restart the idle timer, focus events
// never shorten it, and missed interval ticks do not accumulate during a run.
export class SyncScheduler {
  constructor(run, timers = window) {
    this.run = run;
    this.timers = timers;
    this.paused = false;
  }
  configure(settings = {}) {
    this.clear();
    this.settings = settings;
    if (this.stopped || this.paused) return;
    if ([5, 15, 30, 60].includes(settings.minutes)) {
      this.interval = this.timers.setInterval(() => {
        if (!this.busy && !this.running && this.trigger == null) this.dispatch();
      }, settings.minutes * 60000);
    }
  }
  opened() {
    if (this.settings?.autoOpen && this.trigger == null) this.queue(1000);
  }
  foreground() {
    if (this.settings?.autoFocus && this.trigger == null && this.cooldown == null) this.queue(1000);
  }
  changed() {
    const seconds = this.settings?.idleSeconds;
    if ([10, 30, 60, 120].includes(seconds)) this.queue(seconds * 1000);
  }
  queue(delay) {
    if (this.paused || this.stopped) return;
    if (this.trigger != null) this.timers.clearTimeout(this.trigger);
    this.pending = false;
    this.trigger = this.timers.setTimeout(() => {
      this.trigger = null;
      this.dispatch();
    }, delay);
  }
  async dispatch() {
    if (this.paused || this.stopped) return;
    if (this.running || this.busy) { this.pending = true; return; }
    this.pending = false;
    this.running = true;
    if (this.settings.autoFocus) {
      if (this.cooldown != null) this.timers.clearTimeout(this.cooldown);
      this.cooldown = this.timers.setTimeout(() => { this.cooldown = null; }, 30000);
    }
    try {
      const work = this.run();
      if (work?.then) await work;
    } finally {
      this.running = false;
      if (this.pending && !this.busy) this.dispatch();
    }
  }
  setBusy(busy) {
    this.busy = busy;
    if (!busy && this.pending && !this.running) this.dispatch();
  }
  setPaused(paused) {
    if (this.paused === paused) return;
    this.paused = paused;
    this.configure(this.settings);
  }
  clear() {
    if (this.interval != null) this.timers.clearInterval(this.interval);
    if (this.trigger != null) this.timers.clearTimeout(this.trigger);
    if (this.cooldown != null) this.timers.clearTimeout(this.cooldown);
    this.interval = this.trigger = this.cooldown = null;
    this.pending = false;
  }
  stop() {
    this.stopped = true;
    this.clear();
  }
}
