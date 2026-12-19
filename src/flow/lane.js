'use strict';

const { makeSignal } = require('../util');

/**
 * One thing at a time, with a way to stop it. Search, download and anything a future step needs
 * to serialise are each a Lane, so none of them repeats the running / stop / finished bookkeeping.
 */
class Lane {
  constructor() {
    this.control = null;
  }

  get running() {
    return this.control !== null;
  }

  /**
   * Starts `work(signal)` at once. Returns its promise, or null when the lane is busy. The lane
   * is free again before anything chained onto the promise runs.
   */
  start(work) {
    if (this.control) return null;
    const control = makeSignal();
    this.control = control;
    let run;
    try {
      run = Promise.resolve(work(control.signal)); // starts now, not on the next tick
    } catch (err) {
      run = Promise.reject(err);
    }
    return run.finally(() => {
      if (this.control === control) this.control = null;
    });
  }

  stop() {
    this.control?.abort();
  }
}

module.exports = { Lane };
