import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isHardBlock,
  isRateLimit,
  markRpcBlocked,
  resetRpcState,
  rpcMultipleBlocked,
  rpcRecentlyLimited,
} from "../rpc.js";

test("429 is a rate limit, never a hard block", () => {
  resetRpcState();
  const e = new Error("429 : Too Many Requests");
  assert.equal(isRateLimit(e), true);
  assert.equal(isHardBlock(e), false);
  assert.equal(rpcMultipleBlocked(), false);
});

test("403 / Request blocked / -32602 are hard blocks", () => {
  assert.equal(isHardBlock(new Error("403 Request blocked")), true);
  assert.equal(isHardBlock("Request blocked by server"), true);
  assert.equal(isHardBlock(new Error("error code -32602")), true);
  assert.equal(isRateLimit(new Error("403 Request blocked")), false);
});

test("markRpcBlocked is the only switch that disables getMultiple", () => {
  resetRpcState();
  assert.equal(rpcMultipleBlocked(), false);
  markRpcBlocked("test 403");
  assert.equal(rpcMultipleBlocked(), true);
  resetRpcState();
  assert.equal(rpcMultipleBlocked(), false);
});

test("rpcRecentlyLimited is time-boxed, not lifetime hits429", () => {
  resetRpcState();
  assert.equal(rpcRecentlyLimited(8_000), false);
});
