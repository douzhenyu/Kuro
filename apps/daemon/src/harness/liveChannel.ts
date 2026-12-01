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
  /** Number of consumers currently iterating this channel. */
  private attached = 0;
  /** Resolved when a consumer attaches, or the channel closes. */
  private readonly attachmentWaiters: (() => void)[] = [];

  /** True while an active adapter consumer is reading this channel. */
  get isAttached(): boolean {
    return this.attached > 0 && !this.closed;
  }

  /**
   * Waits briefly for an adapter consumer to attach. Real runs start their
   * iterator moments after dispatch, so this closes the startup race without
   * ever reporting a delivery nobody is reading as live.
   */
  async waitForAttachment(timeoutMs: number): Promise<boolean> {
    if (this.isAttached) return true;
    if (this.closed) return false;
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      this.attachmentWaiters.push(finish);
    });
    return this.isAttached;
  }

  /**
   * Pushes one message. False when the run already finished OR no consumer is
   * attached: claiming a live delivery nobody is reading would be dishonest.
   */
  push(interjection: HarnessInterjection): boolean {
    if (this.closed) return false;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ done: false, value: interjection });
      return true;
    }
    // No consumer is reading right now. The message is still queued for the
    // turn's message loop, but it is NOT reported as a live delivery.
    this.queue.push(interjection);
    return this.attached > 0;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const resolve of this.attachmentWaiters.splice(0)) resolve();
    for (const waiter of this.waiters.splice(0)) {
      waiter({ done: true, value: undefined });
    }
  }

  readonly messages: AsyncIterable<HarnessInterjection> = {
    [Symbol.asyncIterator]: () => {
      this.attached += 1;
      for (const resolve of this.attachmentWaiters.splice(0)) resolve();
      let finished = false;
      const finish = (): void => {
        if (finished) return;
        finished = true;
        this.attached = Math.max(0, this.attached - 1);
      };
      return {
        next: (): Promise<IteratorResult<HarnessInterjection>> => {
          const queued = this.queue.shift();
          if (queued) {
            return Promise.resolve({ done: false, value: queued });
          }
          if (this.closed) {
            finish();
            return Promise.resolve({ done: true, value: undefined });
          }
          return new Promise<IteratorResult<HarnessInterjection>>((resolve) => {
            this.waiters.push((result) => {
              if (result.done) finish();
              resolve(result);
            });
          });
        },
        return: (): Promise<IteratorResult<HarnessInterjection>> => {
          finish();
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
