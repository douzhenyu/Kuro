import assert from "node:assert/strict";
import test from "node:test";
import { cn } from "../src/lib/cn.ts";

test("cn merges conditional classes and resolves Tailwind conflicts", () => {
  assert.equal(cn("px-2", false, "text-sm", null, undefined), "px-2 text-sm");
  assert.equal(cn("px-2", "px-4"), "px-4");
  assert.equal(cn({ hidden: false, flex: true }), "flex");
});
