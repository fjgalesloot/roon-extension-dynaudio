"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { beforeEach, test } = require("node:test");

const { Input } = require("../lib/protocol");
const { provideControls } = require("../lib/roon-controls");

const ON = { connected: true, power: true, volume: 8, muted: false, input: Input.COAX };
const UNKNOWN = { connected: false, power: null, volume: null, muted: null, input: null };

// Records commands and changes state like the real class.
class FakeConnect extends EventEmitter {
  state = UNKNOWN;
  commands = [];

  set(change) {
    this.state = { ...this.state, ...change };
    this.emit("state", this.state);
  }

  #command(name, change) {
    if (!this.state.connected) return false;
    this.commands.push([name, Object.values(change)[0]]);
    this.set(change);
    return true;
  }

  setPower = (power) => this.#command("power", { power });
  setVolume = (volume) => this.#command("volume", { volume });
  setMuted = (muted) => this.#command("muted", { muted });
  setInput = (input) => this.#command("input", { input });
}

class FakeService {
  updates = [];

  new_device(device) {
    this.device = device;
    return {
      update_state: (change) => {
        Object.assign(device.state, change);
        this.updates.push(change);
      },
    };
  }
}

let connect;
let volume;
let source;
let controls;
let wanted;

beforeEach(() => {
  connect = new FakeConnect();
  volume = new FakeService();
  source = new FakeService();
  wanted = Input.COAX;
  controls = provideControls({
    connect,
    volumeService: volume,
    sourceService: source,
    getInput: () => wanted,
  });
});

function call(service, method, ...args) {
  const replies = [];
  service.device[method]({ send_complete: (name) => replies.push(name) }, ...args);
  assert.equal(replies.length, 1, "Roon needs exactly one reply");
  return replies[0];
}

test("shows the real state in Roon", () => {
  assert.equal(volume.device.state.volume_max, 34);
  assert.equal(source.device.state.status, "indeterminate");
  connect.set({ ...ON, volume: 12, muted: true });
  assert.equal(volume.device.state.volume_value, 12);
  assert.equal(volume.device.state.is_muted, true);
  assert.equal(source.device.state.status, "selected");
  connect.set({ input: Input.LINE });
  assert.equal(source.device.state.status, "deselected");
  connect.set({ power: false });
  assert.equal(source.device.state.status, "standby");
});

test("only tells Roon about changes", () => {
  connect.set(ON);
  volume.updates = [];
  source.updates = [];
  connect.set({ volume: 9 });
  assert.equal(volume.updates.length, 1);
  assert.equal(source.updates.length, 0);
});

test("keeps the last volume when the connection is lost", () => {
  connect.set(ON);
  connect.set(UNKNOWN);
  assert.equal(volume.device.state.volume_value, 8);
  assert.equal(source.device.state.status, "indeterminate");
});

test("sets the volume from Roon", () => {
  connect.set(ON);
  assert.equal(call(volume, "set_volume", "absolute", 15), "Success");
  assert.equal(call(volume, "set_volume", "relative", -2), "Success");
  assert.equal(call(volume, "set_volume", "relative_step", 1), "Success");
  assert.equal(call(volume, "set_volume", "absolute", 20.4), "Success");
  assert.equal(call(volume, "set_volume", "absolute", 99), "Success");
  assert.equal(call(volume, "set_volume", "relative", 1), "Success"); // already at the maximum
  assert.equal(call(volume, "set_volume", "absolute", -3), "Success");
  assert.deepEqual(connect.commands.map(([, value]) => value), [15, 13, 14, 20, 34, 0]);
});

test("fails instead of guessing while the volume is unknown", () => {
  assert.equal(call(volume, "set_volume", "absolute", 5), "Failed"); // not connected
  connect.set({ connected: true });
  assert.equal(call(volume, "set_volume", "relative", 1), "Failed");
  assert.deepEqual(connect.commands, []);
  assert.equal(call(volume, "set_volume", "absolute", 5), "Success");
});

test("mutes from Roon", () => {
  connect.set(ON);
  for (const mode of ["on", "off", "toggle", "toggle"]) {
    assert.equal(call(volume, "set_mute", mode), "Success");
  }
  assert.deepEqual(connect.commands.map(([, value]) => value), [true, false, true, false]);
});

test("selects the input when playback starts", () => {
  connect.set(ON);
  assert.equal(call(source, "convenience_switch"), "Success");
  assert.deepEqual(connect.commands, []); // already selected
  connect.set({ input: Input.LINE });
  assert.equal(call(source, "convenience_switch"), "Success");
  assert.deepEqual(connect.commands, [["input", Input.COAX]]);
});

test("switches the speakers on first, then selects the input", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  connect.set({ ...ON, power: false, input: Input.LINE });
  assert.equal(call(source, "convenience_switch"), "Success");
  assert.equal(call(source, "convenience_switch"), "Success"); // still waking up
  assert.deepEqual(connect.commands, [["power", true]]);
  t.mock.timers.tick(5000);
  assert.deepEqual(connect.commands, [["power", true], ["input", Input.COAX]]);
});

test("does not select the input if the speakers were switched off again", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  connect.set({ ...ON, power: false, input: Input.LINE });
  call(source, "convenience_switch");
  assert.equal(call(source, "standby"), "Success");
  t.mock.timers.tick(10000);
  assert.deepEqual(connect.commands, [["power", true], ["power", false]]);
});

test("the standby button switches off and on", () => {
  connect.set(ON);
  assert.equal(call(source, "standby"), "Success");
  assert.equal(call(source, "standby"), "Success");
  assert.deepEqual(connect.commands, [["power", false], ["power", true]]);
});

test("applies a changed input setting", () => {
  connect.set(ON);
  wanted = Input.OPTICAL;
  controls.refresh();
  assert.equal(source.device.state.status, "deselected");
});
