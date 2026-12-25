// Order physical reads, not replies (a mounted bar can join an older prefetch).
let lastTurnRequest = 0;

export function nextLastTurnRequest(): number {
  return ++lastTurnRequest;
}
