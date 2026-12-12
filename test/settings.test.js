"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const { Zone, Input } = require("../lib/protocol");
const { makeLayout, normalize } = require("../lib/settings");

test("uses defaults when nothing was saved", () => {
  assert.deepEqual(normalize(undefined), {
    ip: "", zone: Zone.RED, source: Input.USB, startTime: 10, logging: "normal",
  });
});

test("keeps the settings of older versions that still exist", () => {
  const old = { ip: " 192.0.2.10 ", zone: 2, source: 4, initialvolume: 5, keepalivezone: "" };
  assert.deepEqual(normalize(old), {
    ip: "192.0.2.10", zone: Zone.GREEN, source: Input.COAX, startTime: 10, logging: "normal",
  });
});

test("replaces impossible values", () => {
  assert.deepEqual(normalize({ ip: null, zone: 9, source: "x", startTime: -1, logging: true }), {
    ip: "", zone: Zone.RED, source: Input.USB, startTime: 10, logging: "normal",
  });
});

test("keeps detailed logging on", () => {
  assert.equal(normalize({ logging: "detailed" }).logging, "detailed");
});

test("requires an IP address", () => {
  for (const ip of ["", "192.0.2", "connect.local"]) {
    const layout = makeLayout(normalize({ ip }), true);
    assert.equal(layout.has_error, true, ip);
    assert.ok(layout.layout[0].error);
  }
  const layout = makeLayout(normalize({ ip: "192.0.2.10" }), false);
  assert.equal(layout.has_error, false);
  assert.equal(layout.layout[0].error, undefined);
  assert.equal(layout.values.connected, false);
});
