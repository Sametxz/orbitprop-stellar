import assert from "node:assert/strict";
import { test } from "node:test";
import { contract } from "@stellar/stellar-sdk";
import { Error as VenueErrors } from "@orbitprop/contracts/venue";
import { OrbitError, unwrap } from "../src/index.js";

test("unwrap returns Ok values", () => {
  assert.equal(unwrap("venue", new contract.Ok(7n)), 7n);
});

test("unwrap turns Err into a named OrbitError", () => {
  const err = new contract.Err(VenueErrors[13]);
  assert.throws(
    () => unwrap("venue", err),
    (e: unknown) => e instanceof OrbitError && e.contract === "venue" && e.code === "NotSettled",
  );
});
