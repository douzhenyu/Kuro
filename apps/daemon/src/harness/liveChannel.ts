import type { HarnessInterjection } from "@kuro/core";

/**
 * One live message pipe between the Daemon and a single running Harness turn.
 * Messages are delivered in order and a consumer may await the next one without
 * polling; closing the channel ends the iteration cleanly.
 */
export class LiveInterjectionChannel {
  private readonly queue: HarnessInterjection[] = [];
  private readonly waiters: ((
    result: IteratorResult<HarnessInterjection>,
  ) => void)[] = [];
  private closed = false;

  /** Pushes one message; false when the run already finished. */
  push(interjection: HarnessInterjection): boolean {
    if (this.closed) return false;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ done: false, value: interjection });
      return true;
    }
    this.queue.push(interjection);
    return true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter({ done: true, value: undefined });
    }
  }

  readonly messages: AsyncIterable<HarnessInterjection> = {
    [Symbol.asyncIterator]: () => {
      return {
        next: (): Promise<IteratorResult<HarnessInterjection>> => {
          const queued = this.queue.shift();
          if (queued) {
            return Promise.resolve({ done: false, value: queued });
          }
          if (this.closed) {
            return Promise.resolve({ done: true, value: undefined });
          }
          return new Promise<IteratorResult<HarnessInterjection>>((resolve) => {
            this.waiters.push(resolve);
          });
        },
        return: (): Promise<IteratorResult<HarnessInterjection>> => {
          this.close();
          return Promise.resolve({ done: true, value: undefined });
        },
      };
    },
  };
}

/**
 * The Mission's live Leader Session pipe. A Squad Mission has at most one active
 * Leader turn; a notice reaches it only while it is running and its Harness
 * declared `liveInterjection`. Otherwise the notice stays durable in the Mission
 * Brief and transcript for the next turn's compiled context.
 */
export class LeaderInterjectionChannels {
  private readonly channels = new Map<string, LiveInterjectionChannel>();

  /**
   * Opens the pipe for one Leader turn. A previous turn of the same Mission that
   * somehow never closed is superseded so a stale consumer cannot receive the
   * next turn's notice.
   */
  open(missionId: string): LiveInterjectionChannel {
    this.channels.get(missionId)?.close();
    const channel = new LiveInterjectionChannel();
    this.channels.set(missionId, channel);
    return channel;
  }

  /** True when the notice reached an active Leader Session live. */
  deliver(missionId: string, interjection: HarnessInterjection): boolean {
    return this.channels.get(missionId)?.push(interjection) ?? false;
  }

  close(missionId: string): void {
    const channel = this.channels.get(missionId);
    if (!channel) return;
    channel.close();
    this.channels.delete(missionId);
  }

  closeAll(): void {
    for (const channel of this.channels.values()) channel.close();
    this.channels.clear();
  }
}
