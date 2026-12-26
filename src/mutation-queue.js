import { PinError } from "./pins.js";

export function createMutationQueue(maxWaiting = 8) {
  let active = false;
  const waiting = [];

  function release() {
    const next = waiting.shift();
    if (next) next(release);
    else active = false;
  }

  return {
    acquire() {
      if (!active) {
        active = true;
        return Promise.resolve(release);
      }
      if (waiting.length >= maxWaiting) throw new PinError("Too many pending pin operations", 503);
      return new Promise((resolve) => waiting.push(resolve));
    },
  };
}
