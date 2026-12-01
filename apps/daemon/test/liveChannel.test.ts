import assert from "node:assert/strict";
import test from "node:test";
import type { HarnessInterjection } from "@kuro/core";
import {
  LeaderInterjectionChannels,
  LiveInterjectionChannel,
} from "../src/harness/liveChannel.ts";

function interjection(message: string): HarnessInterjection {
  return {
    id: `interjection-${message}`,
    missionId: "mission-1",
    workerRunId: null,
    message,
    createdAt: new Date(0).toISOString(),
  };
}

test("an attached consumer that is not awaiting .next() never reports a live delivery", async () => {
  const channel = new LiveInterjectionChannel();
  const iterator = channel.messages[Symbol.asyncIterator]();
  assert.equal(channel.isAttached, true, "the iterator is attached");

  // The iterator exists but is not awaiting `.next()` right now.
  assert.equal(channel.push(interjection("nobody is reading")), false);
  assert.equal(channel.hasWaiter, false);

  // A rejected push must not leave a buffered message behind for a later read.
  const read = iterator.next();
  const outcome = await Promise.race([
    read,
    new Promise<"timeout">((resolve) =>
      setTimeout(() => resolve("timeout"), 20).unref?.(),
    ),
  ]);
  assert.equal(
    outcome === "timeout",
    true,
    "a rejected push must not buffer the message for a later .next()",
  );
  await iterator.return?.(undefined);
});

test("an actively awaiting consumer receives the message and the push reports it", async () => {
  const channel = new LiveInterjectionChannel();
  const iterator = channel.messages[Symbol.asyncIterator]();
  const pending = iterator.next();
  assert.equal(await channel.waitForAttachment(100), true);
  assert.equal(channel.push(interjection("read me")), true);
  const next = await pending;
  assert.equal(next.done, false);
  assert.equal(next.value?.message, "read me");
  await iterator.return?.(undefined);
});

test("a message is never delivered twice and a closed channel refuses new ones", async () => {
  const channel = new LiveInterjectionChannel();
  const iterator = channel.messages[Symbol.asyncIterator]();
  const pending = iterator.next();
  assert.equal(await channel.waitForAttachment(100), true);
  assert.equal(channel.push(interjection("once")), true);
  // The single awaiting consumer took it, so nothing is buffered for a second read.
  assert.equal(channel.push(interjection("twice")), false);
  const next = await pending;
  assert.equal(next.value?.message, "once");

  channel.close();
  assert.equal(channel.push(interjection("closed")), false);
  const afterClose = await iterator.next();
  assert.equal(afterClose.done, true);
  await iterator.return?.(undefined);
});

test("the Leader channel delivers only to a turn that is awaiting a notice", async () => {
  const channels = new LeaderInterjectionChannels();
  const channel = channels.open("mission-1");
  assert.equal(channels.deliver("mission-1", interjection("too early")), false);

  const iterator = channel.messages[Symbol.asyncIterator]();
  const pending = iterator.next();
  assert.equal(await channel.waitForAttachment(100), true);
  assert.equal(channels.deliver("mission-1", interjection("now")), true);
  assert.equal((await pending).value?.message, "now");

  // Opening a new turn supersedes the previous pipe instead of replaying to it.
  const next = channels.open("mission-1");
  assert.equal(next.hasWaiter, false);
  assert.equal(channels.deliver("mission-1", interjection("new turn")), false);
  channels.closeAll();
});
