export function manualTimer() {
  const pending = new Set();
  const scheduled = [];
  return {
    scheduled,
    setTimeout(callback, delay) {
      const timer = { callback, delay };
      pending.add(timer);
      scheduled.push(delay);
      return timer;
    },
    clearTimeout(timer) {
      pending.delete(timer);
    },
    fire(delay) {
      const timer = [...pending].find((entry) => entry.delay === delay);
      if (!timer) return false;
      pending.delete(timer);
      timer.callback();
      return true;
    }
  };
}
