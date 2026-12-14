"use strict";

// Encodes and decodes the Dynaudio Connect TCP protocol. Does no I/O.
// See docs/PROTOCOL.md for how each detail is known.

const DEFAULT_PORT = 1901;
const MAX_VOLUME = 34;

const Zone = Object.freeze({ RED: 1, GREEN: 2, BLUE: 3 });

const Input = Object.freeze({
  MINIJACK: 1,
  LINE: 2,
  OPTICAL: 3,
  COAX: 4,
  USB: 5,
  BLUETOOTH: 6,
  STREAM: 7,
});

const HEADER = Buffer.from([0xff, 0x55]);
// The longest payload seen is 10 bytes. The limit keeps a false header with a
// large length from holding up the frames that follow it.
const MAX_PAYLOAD_LENGTH = 32;

const EVENT_LENGTH = 8;
const STATUS_LENGTH = 10;

// Measured to work in power commands, where there may be no active input.
const NO_INPUT = 0xf;

const Command = Object.freeze({
  POWER_ON: 0x01,
  POWER_OFF: 0x02,
  MUTE: 0x12,
  VOLUME: 0x13,
  LOWER_VOLUME: 0x14,
  INPUT: 0x15,
});

const zones = new Set(Object.values(Zone));
const inputs = new Set(Object.values(Input));

// Returns the byte that makes length + payload + checksum 0 modulo 256.
function checksum(payload) {
  const sum = payload.reduce((total, byte) => total + byte, payload.length);
  return -sum & 0xff;
}

function buildFrame(payload) {
  if (payload.length > MAX_PAYLOAD_LENGTH) {
    throw new RangeError(`Payload of ${payload.length} bytes is too long`);
  }
  return Buffer.from([...HEADER, payload.length, ...payload, checksum(payload)]);
}

function requireOneOf(allowed, value, name) {
  if (!allowed.has(value)) throw new RangeError(`Unknown ${name}: ${value}`);
}

function buildCommand(code, value, zone, input) {
  requireOneOf(zones, zone, "zone");
  if (input !== NO_INPUT) requireOneOf(inputs, input, "input");
  return buildFrame([0x2f, 0xa0, code, value, (input << 4) | zone]);
}

function encodePower(zone, on) {
  return buildCommand(on ? Command.POWER_ON : Command.POWER_OFF, 0, zone, NO_INPUT);
}

// The Connect reportedly ignores the input in volume and mute commands. Pass
// the active one if known, as the Dynaudio app does.
//
// Like the app, use `lower` if the new volume is lower. It is not known whether
// that command can also raise the volume.
function encodeVolume(zone, volume, input = Input.COAX, { lower = false } = {}) {
  if (!Number.isInteger(volume) || volume < 0 || volume > MAX_VOLUME) {
    throw new RangeError(`Volume ${volume} is not a whole number from 0 to ${MAX_VOLUME}`);
  }
  return buildCommand(lower ? Command.LOWER_VOLUME : Command.VOLUME, volume, zone, input);
}

// Mutes, or unmutes if the speakers are muted. The protocol has no command that
// always mutes, so only send this when the current state is known.
function encodeToggleMute(zone, input = Input.COAX) {
  return buildCommand(Command.MUTE, 1, zone, input);
}

// Does nothing if the speakers are not muted.
function encodeUnmute(zone, input = Input.COAX) {
  return buildCommand(Command.MUTE, 0, zone, input);
}

function encodeInput(zone, input) {
  return buildCommand(Command.INPUT, input, zone, input);
}

// The keepalive that the Dynaudio app sends.
function encodeKeepalive() {
  return buildFrame([0x80]);
}

// Extracts payloads from a stream of bytes. Skips anything that is not a valid
// frame and continues at the next one.
class FrameDecoder {
  #buffer = Buffer.alloc(0);

  // Adds received bytes and returns the payloads that are now complete.
  feed(data) {
    let buffer = Buffer.concat([this.#buffer, data]);
    const payloads = [];
    for (;;) {
      const start = buffer.indexOf(HEADER);
      if (start < 0) {
        // Keep a final FF: it may be the first half of a header.
        buffer = buffer.at(-1) === HEADER[0] ? buffer.subarray(-1) : Buffer.alloc(0);
        break;
      }
      buffer = buffer.subarray(start);
      if (buffer.length < 3) break;
      const length = buffer[2];
      const end = 3 + length;
      if (length <= MAX_PAYLOAD_LENGTH && buffer.length <= end) break;
      const payload = buffer.subarray(3, end);
      if (length > MAX_PAYLOAD_LENGTH || buffer[end] !== checksum(payload)) {
        // Skip only the header: a valid frame may start inside this one.
        buffer = buffer.subarray(HEADER.length);
        continue;
      }
      payloads.push(Buffer.from(payload));
      buffer = buffer.subarray(end + 1);
    }
    this.#buffer = Buffer.from(buffer);
    return payloads;
  }
}

const DAMAGED = Object.freeze({ type: "damaged" });

// Interprets a payload. Returns an object with a `type`, or null if the payload
// is unknown or damaged:
//
//   status       zone, unit, power, volume, muted, input (null if unknown)
//                Full state of one speaker. This is the authoritative source.
//                `unit` changes with the speaker's left/right switch.
//   power        zone, power: changed with the remote
//   mute         zone, muted: changed with the remote
//   volume       zone, volume: changed with the remote. Approximate, the next
//                status may correct it.
//   inputButton  zone: pressed on the remote. Only a status tells which input
//                is active.
//   heartbeat    zone: sent about every second while the speakers are on
//   keepalive    reply to a keepalive
//   damaged      impossible contents, despite a correct checksum
function parseMessage(payload) {
  if (payload[0] === 0x2e && payload[1] === 0xa0 && payload.length === EVENT_LENGTH) {
    return parseEvent(payload);
  }
  if (payload[0] === 0x31 && payload.length === STATUS_LENGTH) {
    return parseStatus(payload);
  }
  if (payload[0] === 0x81) return { type: "keepalive" };
  return null;
}

function parseEvent(payload) {
  const code = payload[2];
  const value = payload[3];
  // The other half of this byte is not a reliable input number.
  const zone = payload[4] & 0x0f;
  if (!zones.has(zone)) return null;
  switch (code) {
    case 0x01:
    case 0x02:
      return { type: "power", zone, power: code === 0x01 };
    case 0x03:
      return value <= 1 ? { type: "mute", zone, muted: value === 1 } : null;
    case 0x04:
    case 0x05:
      return value <= MAX_VOLUME ? { type: "volume", zone, volume: value } : DAMAGED;
    case 0x06:
    case 0x07:
    case 0x08:
    case 0x09:
      return { type: "inputButton", zone };
    case 0x38:
      return { type: "heartbeat", zone };
    default:
      return null;
  }
}

function parseStatus(payload) {
  const [speaker, , zone, volume, input, power, muted] = payload.subarray(1, 8);
  // Damaged status frames have a correct checksum but wrong contents. Many end
  // in FF, which correct ones never do. In others the highest bit of a byte is
  // set. The rest of such a frame cannot be trusted either. A damaged frame can
  // also look normal, so a single one is not enough to believe a change.
  if (
    payload.at(-1) === 0xff ||
    speaker > 0x7f ||
    input > 0x7f ||
    volume > MAX_VOLUME ||
    power > 1 ||
    muted > 1 ||
    !zones.has(zone)
  ) {
    return DAMAGED;
  }
  return {
    type: "status",
    zone,
    unit: payload.toString("hex", 1, 3),
    power: power === 1,
    volume,
    muted: muted === 1,
    input: inputs.has(input) ? input : null,
  };
}

module.exports = {
  DEFAULT_PORT,
  MAX_VOLUME,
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
};
