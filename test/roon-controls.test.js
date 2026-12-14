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
let startTime;
let debugs;

beforeEach(() => {
  connect = new FakeConnect();
  volume = new FakeService();
  source = new FakeService();
  wanted = Input.COAX;
  startTime = 10000;
  debugs = [];
  controls = provideControls({
    connect,
    volumeService: volume,
    sourceService: source,
    getInput: () => wanted,
    getStartTime: () => startTime,
    debug: (line) => debugs.push(line),
  });
});

function call(service, method, ...args) {
  const replies = [];
  service.device[method]({ send_complete: (name) => replies.push(name) }, ...args);
  assert.equal(replies.length, 1, "Roon needs exactly one reply");
  return replies[0];
}

// Returns the list that the reply will be added to.
function request(method) {
  const replies = [];
  source.device[method]({ send_complete: (name) => replies.push(name) });
  return replies;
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
  assert.equal(call(volume, "set_volume", "absolute", 34), "Success");
  assert.equal(call(volume, "set_volume", "relative", 1), "Success"); // already at the maximum
  assert.equal(call(volume, "set_volume", "absolute", -3), "Success");
  assert.deepEqual(connect.commands.map(([, value]) => value), [15, 13, 14, 20, 34, 0]);
});

test("refuses a volume above the maximum", () => {
  connect.set(ON);
  for (const value of [35, 99, 137]) {
    assert.equal(call(volume, "set_volume", "absolute", value), "Failed");
  }
  assert.deepEqual(connect.commands, []);
});

test("fails instead of guessing while the volume is unknown", () => {
  assert.equal(call(volume, "set_volume", "absolute", 5), "Failed"); // not connected
  connect.set({ connected: true });
  assert.equal(call(volume, "set_volume", "relative", 1), "Failed");
  assert.deepEqual(connect.commands, []);
  assert.equal(call(volume, "set_volume", "absolute", 5), "Success");
});

test("logs requests from Roon, and answers that failed", () => {
  call(volume, "set_volume", "relative", -1); // not connected
  connect.set(ON);
  call(volume, "set_volume", "absolute", 8); // already at this volume
  call(volume, "set_mute", "on");
  call(source, "convenience_switch");
  assert.deepEqual(debugs, [
    'Roon: set_volume "relative" -1',
    "Roon: set_volume answered with Failed",
    'Roon: set_volume "absolute" 8',
    'Roon: set_mute "on"',
    "Roon: convenience_switch",
  ]);
});

test("logs strange requests without failing", () => {
  connect.set(ON);
  assert.equal(call(volume, "set_volume", "x".repeat(1000), { toString: 1 }), "Failed");
  assert.equal(call(volume, "set_volume", "absolute", undefined), "Failed");
  assert.ok(debugs.every((line) => line.length < 150), debugs.join("\n"));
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

test("lets Roon wait until the speakers can play", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  connect.set({ ...ON, power: false, input: Input.LINE });
  source.updates = [];
  const first = request("convenience_switch");
  const second = request("convenience_switch");
  assert.deepEqual(connect.commands, [["power", true]]);
  t.mock.timers.tick(5000);
  assert.deepEqual(connect.commands, [["power", true], ["input", Input.COAX]]);
  t.mock.timers.tick(4999);
  assert.deepEqual([first, second], [[], []]);
  assert.deepEqual(source.updates, []);
  t.mock.timers.tick(1);
  assert.deepEqual(source.updates, [{ status: "selected" }]);
  assert.deepEqual([first, second], [["Success"], ["Success"]]);
  assert.equal(call(source, "convenience_switch"), "Success"); // awake, so no wait
});

test("limits the number of requests that wait", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  connect.set({ ...ON, power: false });
  const waiting = Array.from({ length: 10 }, () => request("convenience_switch"));
  assert.equal(call(source, "convenience_switch"), "Failed");
  t.mock.timers.tick(10000);
  assert.deepEqual(waiting, Array(10).fill(["Success"]));
});

test("refuses a volume that is not a number", () => {
  connect.set(ON);
  for (const mode of ["absolute", "relative"]) {
    for (const value of ["5", "abc", NaN, null, undefined]) {
      assert.equal(call(volume, "set_volume", mode, value), "Failed");
    }
  }
  assert.deepEqual(connect.commands, []);
});

test("can start the music without waiting", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  startTime = 0;
  connect.set({ ...ON, power: false, input: Input.LINE });
  const replies = request("convenience_switch");
  t.mock.timers.tick(0);
  assert.deepEqual(replies, ["Success"]);
  assert.equal(call(source, "convenience_switch"), "Success");
  t.mock.timers.tick(5000);
  assert.deepEqual(connect.commands, [["power", true], ["input", Input.COAX]]);
});

test("tells Roon when the speakers did not switch on", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  assert.equal(call(source, "convenience_switch"), "Failed"); // not connected
  connect.set({ ...ON, power: false });
  const replies = request("convenience_switch");
  connect.set({ power: false });
  t.mock.timers.tick(10000);
  assert.deepEqual(replies, ["Failed"]);
});

test("standby stops switching on", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  connect.set({ ...ON, power: false, input: Input.LINE });
  const replies = request("convenience_switch");
  assert.equal(call(source, "standby"), "Success");
  assert.deepEqual(replies, ["Failed"]);
  t.mock.timers.tick(20000);
  assert.deepEqual(replies, ["Failed"]);
  assert.deepEqual(connect.commands, [["power", true], ["power", false]]);
});

test("also waits after leaving standby with the standby button", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  connect.set({ ...ON, power: false });
  assert.equal(call(source, "standby"), "Success");
  const replies = request("convenience_switch");
  t.mock.timers.tick(9999);
  assert.deepEqual(replies, []);
  t.mock.timers.tick(1);
  assert.deepEqual(replies, ["Success"]);
  assert.deepEqual(connect.commands, [["power", true]]);
});

test("the standby button switches off and on", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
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
