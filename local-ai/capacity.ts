// How many generations TalkNinja's gateway may run at once on a Mac whose Ollama also serves RacingCoach
// (docs/ai-gateway.md, "Sharing the Mac with RacingCoach"). Pure, so `node --test` covers it.
//
// Ollama runs at most OLLAMA_NUM_PARALLEL generations and queues the rest, so that is the machine's ceiling
// (LOCAL_AI_SHARED_MAX_CONCURRENCY should equal it). RacingCoach's gateway takes up to its own
// LOCAL_AI_MAX_CONCURRENCY. TalkNinja takes what's left:
//   - When it can see RacingCoach's live count (the optional peer probe), the shared ceiling minus what RacingCoach is
//     running now, so idle RacingCoach slots aren't wasted.
//   - Otherwise the shared ceiling minus RacingCoach's whole allowance (LOCAL_AI_PEER_RESERVED), a fixed split that
//     can never oversubscribe Ollama.
// Never more than TalkNinja's own limit (the lower of LOCAL_AI_MAX_CONCURRENCY and the Admin page's setting).

export type CapacityInput = {
  ownMax: number;
  sharedMax: number | null; // null: not sharing (no other app on this Ollama)
  peerActive: number | null; // RacingCoach's running requests, when the probe knows them
  peerReserved: number; // RacingCoach's allowance, used when its live count is unknown
};

export function localCapacity(input: CapacityInput): number {
  const own = Math.max(0, Math.floor(input.ownMax));
  if (input.sharedMax === null) return own;
  const peer = input.peerActive ?? input.peerReserved;
  return Math.max(0, Math.min(own, Math.floor(input.sharedMax) - peer));
}

// A bounded wait line for generation slots: up to maxQueue requests wait (each at most its own deadline) for a slot;
// beyond that the gateway answers local_busy at once and the website uses the cloud.
export class SlotQueue {
  active = 0;
  #waiting: { grant: () => void; cancel: () => void }[] = [];
  // Plain fields (no parameter properties): Node runs this file with type stripping only
  capacity: () => number;
  maxQueue: () => number;

  constructor(capacity: () => number, maxQueue: () => number) {
    this.capacity = capacity;
    this.maxQueue = maxQueue;
  }

  get queued() {
    return this.#waiting.length;
  }

  // Resolves true with a slot taken, or false (queue full, deadline passed, or canceled)
  acquire(waitMs: number, signal?: AbortSignal): Promise<boolean> {
    if (this.active < this.capacity() && this.#waiting.length === 0) {
      this.active += 1;
      return Promise.resolve(true);
    }
    if (this.#waiting.length >= this.maxQueue() || signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const entry = {
        grant: () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', entry.cancel);
          resolve(true);
        },
        cancel: () => {
          clearTimeout(timer);
          const index = this.#waiting.indexOf(entry);
          if (index >= 0) this.#waiting.splice(index, 1);
          resolve(false);
        },
      };
      const timer = setTimeout(entry.cancel, Math.max(0, waitMs));
      signal?.addEventListener('abort', entry.cancel, { once: true });
      this.#waiting.push(entry);
    });
  }

  release() {
    this.active = Math.max(0, this.active - 1);
    this.pump();
  }

  // Hands free slots to waiting requests (also called when the shared capacity grows)
  pump() {
    while (this.#waiting.length > 0 && this.active < this.capacity()) {
      this.active += 1;
      this.#waiting.shift()!.grant();
    }
  }

  // Refuses everyone waiting (shutting down)
  drain() {
    for (const entry of [...this.#waiting]) entry.cancel();
  }
}
