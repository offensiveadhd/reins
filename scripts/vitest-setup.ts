// Test environment only.
//
// 1. The user's Reins folder is where a running hub announces itself and where the agent SDK
//    then finds its token. No test may read the real one, or leave anything in it.
//    Tests that need the folder pass one of their own; this default is never created.
if (typeof process !== 'undefined' && process.env && !process.env['REINS_HOME']) {
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  process.env['REINS_HOME'] = join(tmpdir(), 'reins-test-home-unused');
}

// 2. Keeps happy-dom's MutationObserver working across garbage collections.
//
// happy-dom (18.0.1) holds the function that feeds records to a MutationObserver behind a
// WeakRef and nowhere else. Once the garbage collector runs, the observer silently stops
// delivering: no error, no records. A browser's observer never stops by itself, and the driver
// relies on it (sticky privacy, deltas), so tests that happened to run after a collection
// failed at random, more often under load and on newer Node versions.
//
// While `observe()` runs, WeakRef is swapped for a holder that keeps its target, so the
// function lives as long as the observer does. Nothing outside the tests is touched.
const MO = (globalThis as { MutationObserver?: { prototype: { observe: (...a: unknown[]) => unknown; __reinsPinned?: boolean } } }).MutationObserver;

if (MO && !MO.prototype.__reinsPinned) {
  const observe = MO.prototype.observe;
  class Pinned<T extends object> {
    #target: T;
    constructor(target: T) {
      this.#target = target;
    }
    deref(): T {
      return this.#target;
    }
  }
  MO.prototype.observe = function (this: unknown, ...args: unknown[]) {
    const g = globalThis as { WeakRef: unknown };
    const real = g.WeakRef;
    g.WeakRef = Pinned;
    try {
      return observe.apply(this, args);
    } finally {
      g.WeakRef = real;
    }
  };
  MO.prototype.__reinsPinned = true;
}
