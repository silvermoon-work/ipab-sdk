import { setImmediate } from "node:timers/promises";

export function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

// Observe both outcomes immediately, including cancellations while a gate is held.
export function observe<T>(task: Promise<T>) {
  const outcome: {
    status: "pending" | "fulfilled" | "rejected";
    value?: T;
    error?: unknown;
  } = { status: "pending" };
  void task.then(
    (value) => {
      outcome.status = "fulfilled";
      outcome.value = value;
    },
    (error: unknown) => {
      outcome.status = "rejected";
      outcome.error = error;
    },
  );
  return outcome;
}

// All fixture I/O is in memory. Give the entire promise chain a turn without
// awaiting the operation under test or timing out a deliberately blocked query.
export async function nextTurn() {
  await setImmediate();
}
