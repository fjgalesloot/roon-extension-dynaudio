"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const net = require("node:net");
const { afterEach, beforeEach, test } = require("node:test");
const { setTimeout: sleep } = require("node:timers/promises");

const { DynaudioConnect } = require("../lib/connect");
const protocol = require("../lib/protocol");

const { Zone, Input, buildFrame } = protocol;

const HOLD = 150;
const TIMING = {
  connectTimeout: 500,
  silenceTimeout: 1000,
  reconnectMin: 20,
  reconnectMax: 80,
  hold: { power: HOLD, volume: HOLD, muted: HOLD, input: HOLD },
};

const status = ({ zone = Zone.RED, power = 1, volume = 8, muted = 0, input = Input.COAX } = {}) =>
  buildFrame([0x31, 0x4c, 0xd7, zone, volume, input, power, muted, 0x55, 0xfa]);
const event = (code, value = 0, zone = Zone.RED) =>
  buildFrame([0x2e, 0xa0, code, value, 0x30 | zone, 0, 0, 0xe4]);

// Accepts one connection at a time, like the real Connect.
class FakeConnect {
  received = [];
  connections = 0;
  socket = null;
  refuse = false;

  async listen(port = 0) {
    this.server = net.createServer((socket) => {
      socket.on("error", () => {});
      this.connections++;
      if (this.socket || this.refuse) return socket.destroy();
      this.socket = socket;
      socket.on("data", (data) => {
        this.received.push(...new protocol.FrameDecoder().feed(data).map((p) => p.toString("hex")));
      });
      socket.on("close", () => (this.socket = null));
    });
    this.server.listen(port, "127.0.0.1");
    await once(this.server, "listening");
    this.port = this.server.address().port;
  }

  send(...frames) {
    this.socket.write(Buffer.concat(frames));
  }

  async close() {
    this.socket?.destroy();
    if (!this.server.listening) return;
    this.server.close();
    await once(this.server, "close");
  }
}

let fake;
let connect;
let logs;

async function until(condition) {
  const deadline = performance.now() + 2000;
  while (!condition()) {
    if (performance.now() > deadline) assert.fail(`timed out waiting for ${condition}`);
    await sleep(2);
  }
}

function create(options = {}) {
  logs = [];
  connect = new DynaudioConnect({
    host: "127.0.0.1",
    port: fake.port,
    zone: Zone.RED,
    log: (line) => logs.push(line),
    timing: TIMING,
    ...options,
  });
  return connect;
}

async function startWithStatus(values) {
  create().start();
  await until(() => fake.socket && connect.state.connected);
  fake.send(status(values));
  await until(() => connect.state.power !== null);
}

beforeEach(async () => {
  fake = new FakeConnect();
  await fake.listen();
});

afterEach(async () => {
  connect?.stop();
  connect = null;
  await fake.close();
});

test("knows nothing until the first status", async () => {
  create().start();
  await until(() => connect.state.connected);
  assert.deepEqual(connect.state, {
    connected: true, power: null, volume: null, muted: null, input: null,
  });
  await until(() => fake.socket);
  fake.send(status({ volume: 12 }));
  await until(() => connect.state.volume === 12);
  assert.deepEqual(connect.state, {
    connected: true, power: true, volume: 12, muted: false, input: Input.COAX,
  });
});

test("follows the remote", async () => {
  await startWithStatus();
  fake.send(event(0x04, 9), event(0x03, 1));
  await until(() => connect.state.volume === 9 && connect.state.muted);
  fake.send(event(0x02));
  await until(() => connect.state.power === false);
});

test("lets a status correct a volume event right away", async () => {
  await startWithStatus();
  fake.send(event(0x05, 8), status({ volume: 10 }));
  await until(() => connect.state.volume === 10);
});

test("ignores other zones and damaged messages", async () => {
  await startWithStatus();
  const damaged = buildFrame([0x31, 0x52, 0x68, 1, 4, 2, 0xff, 0xff, 0xff, 0xff]);
  fake.send(status({ zone: Zone.GREEN, volume: 20 }), event(0x04, 21, Zone.BLUE), damaged);
  fake.send(event(0x04, 9)); // proves that the messages above were handled
  await until(() => connect.state.volume === 9);
  assert.equal(connect.state.input, Input.COAX);
});

test("only reports real changes", async () => {
  await startWithStatus();
  const states = [];
  connect.on("state", (state) => states.push(state.volume));
  fake.send(status(), status(), event(0x38), status({ volume: 9 }), status({ volume: 9 }));
  await until(() => connect.state.volume === 9);
  await sleep(20);
  assert.deepEqual(states, [9]);
});

test("sends commands and shows the result immediately", async () => {
  await startWithStatus({ input: Input.OPTICAL });
  assert.equal(connect.setVolume(15), true);
  assert.equal(connect.state.volume, 15);
  connect.setInput(Input.LINE);
  connect.setPower(false);
  assert.deepEqual(connect.state, {
    connected: true, power: false, volume: 15, muted: false, input: Input.LINE,
  });
  await until(() => fake.received.length === 3);
  assert.deepEqual(fake.received, ["2fa0130f31", "2fa0150221", "2fa00200f1"]);
});

test("ignores an outdated status after a command", async () => {
  await startWithStatus();
  connect.setVolume(15);
  // One speaker is up to date, the other is behind.
  fake.send(status({ volume: 15 }), status({ volume: 8 }), event(0x03, 1));
  await until(() => connect.state.muted);
  assert.equal(connect.state.volume, 15);
});

test("goes back to the real state if a command had no effect", async () => {
  await startWithStatus();
  connect.setVolume(15);
  await sleep(HOLD + 20);
  fake.send(status({ volume: 8 }));
  await until(() => connect.state.volume === 8);
});

test("a remote change replaces a recent command", async () => {
  await startWithStatus();
  connect.setVolume(15);
  fake.send(event(0x04, 16), status({ volume: 17 }));
  await until(() => connect.state.volume === 17);
});

test("never sends the mute toggle when already muted or unsure", async () => {
  create().start();
  await until(() => fake.socket && connect.state.connected);
  assert.equal(connect.setMuted(true), false);
  fake.send(status());
  await until(() => connect.state.muted === false);

  assert.equal(connect.setMuted(true), true);
  assert.equal(connect.setMuted(true), true);
  connect.setMuted(false);
  connect.setMuted(false);
  await until(() => fake.received.length === 3);
  assert.deepEqual(fake.received, ["2fa0120141", "2fa0120041", "2fa0120041"]);
});

test("refuses commands while not connected", () => {
  create();
  assert.equal(connect.setVolume(5), false);
  assert.equal(connect.state.volume, null);
});

test("reconnects and forgets the old state", async () => {
  await startWithStatus();
  fake.socket.destroy();
  await until(() => !connect.state.connected);
  assert.equal(connect.state.volume, null);
  await until(() => connect.state.connected && fake.socket);
  fake.send(status({ volume: 11 }));
  await until(() => connect.state.volume === 11);
});

test("reconnects when the Connect goes silent", async () => {
  create({ timing: { ...TIMING, silenceTimeout: 40 } }).start();
  await until(() => fake.connections >= 2);
  assert.ok(logs.some((line) => line.includes("nothing received")), logs.join("\n"));
});

test("waits longer after each failure and logs the problem once", async () => {
  fake.refuse = true;
  create().start();
  await sleep(400);
  // At 0, 20, 60, 140, 220, 300 and 380 ms, plus connection time.
  assert.ok(fake.connections >= 4 && fake.connections <= 7, `${fake.connections} attempts`);
  assert.equal(logs.filter((line) => line.includes("closed by the Connect")).length, 1);
  fake.refuse = false;
  await until(() => fake.socket && connect.state.connected);
});

test("explains a refused connection", async () => {
  await fake.close();
  create().start();
  await until(() => logs.length > 0);
  assert.match(logs[0], /Dynaudio app may be connected/);
});

test("releases the connection and takes it back", async () => {
  await startWithStatus();
  connect.setVolume(6);
  connect.stop();
  assert.equal(connect.state.connected, false);
  await until(() => fake.socket === null);
  assert.deepEqual(fake.received, ["2fa0130641"]); // sent before the release
  await sleep(100);
  assert.equal(fake.connections, 1);

  connect.start();
  connect.start();
  await until(() => fake.socket && connect.state.connected);
  assert.equal(fake.connections, 2);
});

test("stops while waiting to reconnect", async () => {
  fake.refuse = true;
  create().start();
  await until(() => logs.some((line) => line.includes("Retrying")));
  connect.stop();
  const { connections } = fake;
  await sleep(150);
  assert.equal(fake.connections, connections);
});
