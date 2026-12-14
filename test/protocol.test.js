"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const {
  Zone,
  Input,
  FrameDecoder,
  buildFrame,
  encodePower,
  encodeVolume,
  encodeToggleMute,
  encodeUnmute,
  encodeInput,
  encodeKeepalive,
  parseMessage,
} = require("../lib/protocol");

const hex = (text) => Buffer.from(text.replaceAll(" ", ""), "hex");
const parse = (text) => parseMessage(hex(text));
const payloadOf = (frame) => frame.subarray(3, -1);

const STATUS = hex("FF 55 0A 31 4C D7 01 08 04 01 00 55 FA 45");
const MUTE_EVENT = hex("FF 55 08 2E A0 03 01 31 00 00 E4 11");

test("encodes commands exactly as known to work", () => {
  const { RED, GREEN } = Zone;
  const cases = [
    // Sent to a real Connect, which carried them out.
    [encodeVolume(RED, 8), "FF 55 05 2F A0 13 08 41 D0"],
    [encodeVolume(RED, 8, Input.COAX, { lower: true }), "FF 55 05 2F A0 14 08 41 CF"],
    [encodeInput(RED, Input.OPTICAL), "FF 55 05 2F A0 15 03 31 E3"],
    [encodeInput(RED, Input.COAX), "FF 55 05 2F A0 15 04 41 D2"],
    [encodePower(RED, false), "FF 55 05 2F A0 02 00 F1 39"],
    [encodePower(RED, true), "FF 55 05 2F A0 01 00 F1 3A"],
    [encodeToggleMute(RED), "FF 55 05 2F A0 12 01 41 D8"],
    [encodeUnmute(RED), "FF 55 05 2F A0 12 00 41 D9"],
    // Sent by the Dynaudio app or other projects.
    [encodeVolume(RED, 10, Input.USB), "FF 55 05 2F A0 13 0A 51 BE"],
    [encodeUnmute(GREEN, Input.STREAM), "FF 55 05 2F A0 12 00 72 A8"],
    [encodeKeepalive(), "FF 55 01 80 7F"],
  ];
  for (const [frame, expected] of cases) assert.deepEqual(frame, hex(expected));
});

test("refuses values the Connect does not support", () => {
  for (const volume of [-1, 35, 7.5, NaN, "8", undefined]) {
    assert.throws(() => encodeVolume(Zone.RED, volume), RangeError);
  }
  assert.throws(() => encodeVolume(4, 8), RangeError);
  assert.throws(() => encodeInput(Zone.RED, 0), RangeError);
  assert.throws(() => encodeInput(Zone.RED, 8), RangeError);
  assert.throws(() => buildFrame(Buffer.alloc(33)), RangeError);
});

test("parses status frames", () => {
  const base = { type: "status", zone: Zone.RED, power: true, muted: false };
  assert.deepEqual(parse("31 52 68 01 08 03 01 00 54 FA"), {
    ...base, unit: "5268", volume: 8, input: Input.OPTICAL,
  });
  assert.deepEqual(parse("31 4C D7 01 0D 04 01 01 55 FA"), {
    ...base, unit: "4cd7", volume: 13, input: Input.COAX, muted: true,
  });
  assert.deepEqual(parse("31 4C D7 01 08 04 00 00 55 FA"), {
    ...base, unit: "4cd7", volume: 8, input: Input.COAX, power: false,
  });
});

test("keeps the rest of a status with an unknown input", () => {
  const status = parse("31 4C D7 01 08 0A 01 00 55 FA");
  assert.equal(status.input, null);
  assert.equal(status.volume, 8);
});

test("parses events", () => {
  const zone = Zone.RED;
  const cases = [
    ["2E A0 01 00 31 00 00 E4", { type: "power", zone, power: true }],
    ["2E A0 02 00 31 00 00 E4", { type: "power", zone, power: false }],
    ["2E A0 03 01 31 00 00 E4", { type: "mute", zone, muted: true }],
    ["2E A0 03 00 31 00 00 E4", { type: "mute", zone, muted: false }],
    ["2E A0 04 22 31 00 00 E4", { type: "volume", zone, volume: 34 }],
    ["2E A0 05 0E 32 00 00 D9", { type: "volume", zone: Zone.GREEN, volume: 14 }],
    ["2E A0 06 02 31 00 00 E4", { type: "inputButton", zone }],
    ["2E A0 07 00 31 00 00 E4", { type: "inputButton", zone }],
    ["2E A0 08 00 11 00 00 E4", { type: "inputButton", zone }],
    ["2E A0 09 05 31 00 00 E4", { type: "inputButton", zone }],
    ["2E A0 38 00 41 00 00 E4", { type: "heartbeat", zone }],
    ["81 00", { type: "keepalive" }],
  ];
  for (const [payload, expected] of cases) assert.deepEqual(parse(payload), expected, payload);
});

const DAMAGED = { type: "damaged" };

test("recognizes damaged status frames, all received from a real Connect", () => {
  for (const payload of [
    "31 52 68 01 08 04 00 FF FF FF",
    "31 52 68 01 04 02 FF FF FF FF",
    "31 52 68 01 08 03 FF FF FF FF",
    "31 4C D7 01 08 04 01 00 FF FF",
    "31 4C D7 01 08 04 01 00 2A FF",
    "31 4C D7 01 0B 04 01 80 FF FF",
  ]) assert.deepEqual(parse(payload), DAMAGED, payload);
});

test("recognizes impossible values as damage", () => {
  for (const payload of [
    "31 4C D7 01 8A 04 01 00 55 FA", // volume 10 with the highest bit set
    "31 4C D7 01 23 04 01 00 55 FA", // volume 35
    "31 CC D7 01 0A 04 01 00 55 FA", // speaker L with the highest bit set
    "31 52 68 01 08 84 01 00 54 FA", // input
    "31 52 68 00 08 04 01 00 54 FA", // unknown zone
    "31 52 68 01 08 04 02 00 54 FA", // power
    "31 52 68 01 08 04 01 80 54 FA", // mute
    "2E A0 04 8A 31 00 00 E4", // volume event
  ]) assert.deepEqual(parse(payload), DAMAGED, payload);
});

test("ignores unknown payloads", () => {
  for (const payload of [
    "",
    "31",
    "2E A0",
    "2E A0 04 08",
    "2E A0 7F 00 31 00 00 E4", // unknown event
    "2E A0 04 08 34 00 00 E4", // unknown zone
    "2E A0 03 02 31 00 00 E4", // impossible mute value
    "2F A0 13 08 41", // a command, not something the Connect sends
  ]) assert.equal(parse(payload), null, payload);
});

test("decodes a real recording however the bytes are split up", () => {
  const frames = fs
    .readFileSync(path.join(__dirname, "fixtures", "ir_remote.txt"), "utf8")
    .split(/\r?\n/)
    .filter((line) => line && !line.startsWith("#"))
    .map(hex);
  const stream = Buffer.concat(frames);

  for (const size of [1, 5, 14, 4096]) {
    const decoder = new FrameDecoder();
    const payloads = [];
    for (let start = 0; start < stream.length; start += size) {
      payloads.push(...decoder.feed(stream.subarray(start, start + size)));
    }
    assert.deepEqual(payloads, frames.map(payloadOf), `chunks of ${size}`);
  }

  const messages = frames.map((frame) => parseMessage(payloadOf(frame)));
  assert.equal(messages.filter((m) => m?.type === "damaged").length, 1); // one damaged status
  const known = messages.filter((m) => m !== null && m.type !== "damaged");
  const volumes = known.filter((m) => m.type === "volume").map((m) => m.volume);
  assert.equal(Math.max(...volumes), 34);
  const seen = known.filter((m) => m.type === "status").map((m) => m.input);
  assert.deepEqual(new Set(seen), new Set([Input.COAX, Input.LINE]));
});

test("finds the frames after invalid data", () => {
  for (const noise of [
    "00 01 02",
    "FF",
    "FF 55",
    "FF 55 FF", // impossible length
    "FF 55 08 2E A0 04", // frame that was cut off
    "FF 55 08 2E A0 03 01 31 00 00 E4 00", // wrong checksum
  ]) {
    const payloads = new FrameDecoder().feed(Buffer.concat([hex(noise), STATUS, MUTE_EVENT]));
    assert.deepEqual(payloads, [payloadOf(STATUS), payloadOf(MUTE_EVENT)], noise);
  }
});

test("recognizes a header that arrives in two parts", () => {
  const decoder = new FrameDecoder();
  assert.deepEqual(decoder.feed(Buffer.concat([hex("00"), STATUS.subarray(0, 1)])), []);
  assert.deepEqual(decoder.feed(STATUS.subarray(1)), [payloadOf(STATUS)]);
});
