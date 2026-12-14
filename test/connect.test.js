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
  commandInterval: 20,
  volumeRepeats: [], // only in the tests about it
  muteReport: 10,
  muteInterval: 40,
  hold: { powerOn: HOLD, powerOff: HOLD, volume: HOLD, muted: HOLD, input: HOLD },
};

const RIGHT = [0x52, 0x68];
const single = ({ unit = [0x4c, 0xd7], zone = Zone.RED, power = 1, volume = 8, muted = 0, input = Input.COAX } = {}) =>
  buildFrame([0x31, ...unit, zone, volume, input, power, muted, 0x55, 0xfa]);
// Both speakers report at almost the same time.
const status = (values) => Buffer.concat([single(values), single({ ...values, unit: RIGHT })]);
const event = (code, value = 0, zone = Zone.RED) =>
  buildFrame([0x2e, 0xa0, code, value, 0x30 | zone, 0, 0, 0xe4]);

// Accepts one connection at a time, like the real Connect.
class FakeConnect {
  received = [];
  connections = 0;
  socket = null;
  refuse = false;
  muted = 0;
  ignoreMutes = 0; // how many of the next mute commands have no effect

  // Like the real Connect, reports after every mute command, also if ignored.
  handle(command) {
    this.received.push(command);
    if (!command.startsWith("2fa012")) return;
    if (this.ignoreMutes > 0) this.ignoreMutes--;
    else this.muted = command.startsWith("2fa01201") ? 1 - this.muted : 0;
    setTimeout(() => this.socket?.write(status({ muted: this.muted })), 20);
  }

  async listen(port = 0) {
    this.server = net.createServer((socket) => {
      socket.on("error", () => {});
      this.connections++;
      if (this.socket || this.refuse) return socket.destroy();
      this.socket = socket;
      socket.on("data", (data) => {
        for (const p of new protocol.FrameDecoder().feed(data)) this.handle(p.toString("hex"));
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
let debugs;

async function until(condition) {
  const deadline = performance.now() + 2000;
  while (!condition()) {
    if (performance.now() > deadline) assert.fail(`timed out waiting for ${condition}`);
    await sleep(2);
  }
}

function create(options = {}) {
  logs = [];
  debugs = [];
  connect = new DynaudioConnect({
    host: "127.0.0.1",
    port: fake.port,
    zone: Zone.RED,
    log: (line) => logs.push(line),
    debug: (line) => debugs.push(line),
    timing: TIMING,
    ...options,
  });
  return connect;
}

async function startWithStatus(values, options) {
  create(options).start();
  await until(() => fake.socket && connect.state.connected);
  fake.send(status(values));
  await until(() => connect.state.power !== null);
  debugs = []; // without the wait for the second speaker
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

test("does not believe a single report", async () => {
  await startWithStatus();
  const states = [];
  connect.on("state", (state) => states.push(state));
  // The first one stopped the music in real life.
  for (const damaged of [{ power: 0, input: 2 }, { volume: 4 }, { muted: 1 }, { input: 3 }]) {
    fake.send(single(damaged), single({ unit: RIGHT }), status());
  }
  await until(() => debugs.length === 4);
  await sleep(20);
  assert.deepEqual(states, []);
  assert.equal(
    debugs[0], "Waiting for a second report about power, input: 31 4C D7 01 08 02 00 00 55 FA"
  );
});

test("a speaker with the right volume takes away the doubt", async () => {
  // Muted, so the volume is not sent again.
  await startWithStatus({ volume: 10, muted: 1 });
  connect.setVolume(12);
  await sleep(HOLD + 20);
  const left = { volume: 12, muted: 1 };
  const right = { unit: RIGHT, volume: 10, muted: 1 };
  fake.send(single(right), single(left), single(right), event(0x38), event(0x01));
  await until(() => debugs.includes("Remote: power true"));
  assert.equal(connect.state.volume, 12);
  fake.send(single(right));
  await until(() => connect.state.volume === 10);
  assert.equal(fake.received.length, 1);
});

test("believes the second report, also from the same speaker", async () => {
  await startWithStatus();
  fake.send(single({ power: 0, volume: 12, muted: 1, input: 3 }));
  await sleep(20);
  assert.equal(connect.state.power, true);
  fake.send(single({ power: 0, volume: 12, muted: 1, input: 3 }));
  await until(() => connect.state.power === false);
  assert.deepEqual(connect.state, {
    connected: true, power: false, volume: 12, muted: true, input: Input.OPTICAL,
  });
});

test("a damaged report cannot set the wrong volume after a command", async () => {
  await startWithStatus();
  connect.setVolume(10);
  await sleep(HOLD + 20);
  fake.send(single({ volume: 5 }));
  await until(() => fake.received.length === 2);
  assert.deepEqual(fake.received, ["2fa0130a41", "2fa0130a41"]);
  assert.equal(connect.state.volume, 10);
});

test("ignores impossible reports and logs their bytes as detail", async () => {
  await startWithStatus();
  fake.send(status({ volume: 0x8a }), status({ volume: 0x8a }), event(0x04, 0x89));
  await until(() => debugs.length === 5);
  assert.equal(connect.state.volume, 8);
  assert.equal(debugs[0], "Ignored a damaged report: 31 4C D7 01 8A 04 01 00 55 FA");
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

test("sends the volume again if it had no effect", async () => {
  await startWithStatus();
  connect.setVolume(15);
  await sleep(HOLD + 20);
  fake.send(status({ volume: 8 }));
  await until(() => fake.received.length === 2);
  assert.deepEqual(fake.received, ["2fa0130f41", "2fa0130f41"]);
  assert.equal(connect.state.volume, 15);
  assert.ok(
    logs.includes("Expected volume 15, but the Connect reports 8. Sending it again."),
    logs.join("\n")
  );
});

const REPEAT = { timing: { ...TIMING, volumeRepeats: [50, 50, 100] } };

test("sends the last volume three more times", async () => {
  await startWithStatus({}, REPEAT);
  connect.setVolume(9);
  await sleep(30);
  connect.setVolume(10);
  await sleep(350);
  assert.deepEqual(fake.received, ["2fa0130941", ...Array(4).fill("2fa0130a41")]);
  assert.deepEqual(logs.filter((line) => line.startsWith("Sent")), [
    "Sent volume 9", "Sent volume 10", ...Array(3).fill("Sent volume 10 again"),
  ]);
});

test("a new volume that still waits is not replaced by the previous one", async () => {
  await startWithStatus({}, { timing: { ...TIMING, commandInterval: 80, volumeRepeats: [50] } });
  connect.setVolume(9);
  await sleep(20);
  connect.setVolume(10);
  await until(() => fake.received.length === 2);
  assert.deepEqual(fake.received, ["2fa0130941", "2fa0130a41"]);
});

test("does not send the volume again after a change that makes it wrong", async () => {
  const changes = [
    () => fake.send(event(0x04, 12)), // the remote
    () => fake.send(event(0x03, 1)), // muted with the remote
    () => fake.send(event(0x02)), // standby with the remote
  ];
  for (const change of changes) {
    await startWithStatus({}, REPEAT);
    connect.setVolume(9);
    await until(() => fake.received.length === 1);
    change();
    await sleep(120);
    assert.deepEqual(fake.received, ["2fa0130941"], String(change));
    connect.stop();
    await until(() => fake.socket === null);
    fake.received = [];
  }
});

test("lowers the volume with its own command", async () => {
  await startWithStatus();
  connect.setVolume(7);
  await until(() => fake.received.length === 1);
  // The speakers turn out to be at a lower volume, so now it has to go up.
  await sleep(HOLD + 20);
  fake.send(status({ volume: 5 }));
  await until(() => fake.received.length === 2);
  assert.deepEqual(fake.received, ["2fa0140741", "2fa0130741"]);
});

test("sends the volume again if only one speaker changed", async () => {
  await startWithStatus();
  connect.setVolume(10);
  await sleep(HOLD + 20);
  fake.send(single({ volume: 10 }), single({ unit: RIGHT, volume: 8 }));
  await until(() => fake.received.length === 2);
  assert.equal(connect.state.volume, 10);

  await sleep(HOLD + 20);
  fake.send(status({ volume: 10 }), status({ volume: 10 }));
  await sleep(40);
  // Both confirmed it, so this is a new change and not a lost command.
  fake.send(status({ volume: 6 }));
  await until(() => connect.state.volume === 6);
  assert.equal(fake.received.length, 2);
});

test("does not send the volume again while muted", async () => {
  await startWithStatus();
  connect.setVolume(15);
  fake.send(event(0x03, 1));
  await until(() => connect.state.muted);
  await sleep(HOLD + 20);
  fake.send(status({ volume: 8, muted: 1 }));
  await until(() => connect.state.volume === 8);
  assert.equal(fake.received.length, 1);
});

test("logs the remote only as detail", async () => {
  await startWithStatus();
  const before = logs.length;
  fake.send(event(0x38), event(0x04, 9), event(0x03, 1), event(0x08), event(0x02));
  await until(() => connect.state.power === false);
  assert.deepEqual(debugs, [
    "Remote: volume 9", "Remote: muted true", "Remote: input button", "Remote: power false",
  ]);
  assert.equal(logs.length, before);
});

test("logs an unchanged report after a command", async () => {
  await startWithStatus();
  connect.setVolume(9);
  fake.send(status(), status());
  await until(() => logs.filter((line) => line.startsWith("Speaker")).length === 4);
  await sleep(20);
  assert.equal(logs.filter((line) => line.startsWith("Speaker")).length, 4);
});

test("sends standby again if it was ignored while switching on", async () => {
  await startWithStatus({ power: 0 });
  connect.setPower(true);
  connect.setPower(false);
  await sleep(HOLD + 40);
  fake.send(status({ power: 1 }));
  await until(() => fake.received.length === 3);
  assert.deepEqual(fake.received, ["2fa00100f1", "2fa00200f1", "2fa00200f1"]);
  assert.equal(connect.state.power, false);

  await sleep(HOLD + 40);
  fake.send(status({ power: 0 }), status({ power: 0 }));
  await sleep(40);
  assert.equal(fake.received.length, 3);
});

test("does not undo a change made with the remote", async () => {
  await startWithStatus();
  connect.setPower(false);
  fake.send(event(0x01));
  await until(() => connect.state.power === true);
  await sleep(HOLD + 20);
  fake.send(status({ power: 0 }));
  await until(() => connect.state.power === false);
  await sleep(40);
  assert.equal(fake.received.length, 1);
});

test("does not undo an input chosen with the remote", async () => {
  // The button can be pressed after the command was sent, or while it waits.
  for (const waiting of [false, true]) {
    await startWithStatus({ input: Input.LINE }, { timing: { ...TIMING, commandInterval: 60 } });
    if (waiting) connect.setVolume(9);
    connect.setInput(Input.COAX);
    const sent = waiting ? ["2fa0130921"] : ["2fa0150441"];
    await until(() => fake.received.length === 1);
    fake.send(event(0x08), status({ input: Input.OPTICAL, volume: waiting ? 9 : 8 }));
    await until(() => connect.state.input === Input.OPTICAL);
    await sleep(HOLD + 20);
    fake.send(status({ input: Input.OPTICAL, volume: waiting ? 9 : 8 }));
    await sleep(80);
    assert.equal(connect.state.input, Input.OPTICAL);
    assert.deepEqual(fake.received, sent);
    connect.stop();
    await until(() => fake.socket === null);
    fake.received = [];
  }
});

test("logs what each speaker reports, but only changes", async () => {
  await startWithStatus();
  fake.send(status(), status({ volume: 9 }), status({ volume: 9 }));
  await until(() => connect.state.volume === 9);
  await sleep(20);
  assert.deepEqual(logs.filter((line) => line.startsWith("Speaker L")), [
    "Speaker L reports power true, volume 8, muted false, input 4",
    "Speaker L reports power true, volume 9, muted false, input 4",
  ]);
});

test("goes back to the real volume after three attempts", async () => {
  await startWithStatus();
  connect.setVolume(15);
  for (let i = 0; i < 3; i++) {
    assert.equal(connect.state.volume, 15);
    await sleep(HOLD + 40);
    fake.send(status({ volume: 8 }));
    await sleep(40);
  }
  assert.equal(connect.state.volume, 8);
  assert.equal(fake.received.length, 3);
});

test("a remote change replaces a recent command", async () => {
  await startWithStatus();
  connect.setVolume(15);
  fake.send(event(0x04, 16), status({ volume: 17 }));
  await until(() => connect.state.volume === 17);
});

test("mutes with a toggle and unmutes with its own command", async () => {
  create().start();
  await until(() => fake.socket && connect.state.connected);
  assert.equal(connect.setMuted(true), false); // the real state is still unknown
  fake.send(status());
  await until(() => connect.state.muted === false);

  for (const muted of [false, true, true, false, false]) {
    assert.equal(connect.setMuted(muted), true);
    assert.equal(connect.state.muted, muted);
    await sleep(60);
  }
  assert.deepEqual(fake.received, ["2fa0120141", "2fa0120041"]);
  assert.equal(fake.muted, 0);
});

test("spreads out quick volume commands and sends only the last", async () => {
  await startWithStatus({}, { timing: { ...TIMING, commandInterval: 60 } });
  const start = performance.now();
  for (const volume of [9, 10, 11, 12]) connect.setVolume(volume);
  assert.equal(connect.state.volume, 12);
  await until(() => fake.received.length === 2);
  assert.ok(performance.now() - start >= 55);
  assert.deepEqual(fake.received, ["2fa0130941", "2fa0130c41"]);
});

test("quick mute presses end in the last state, also if commands are ignored", async () => {
  for (const ignored of [0, 1, 2]) {
    for (const presses of [1, 2, 3, 6, 7]) {
      fake.muted = 0;
      fake.ignoreMutes = ignored;
      await startWithStatus();
      for (let i = 1; i <= presses; i++) {
        connect.setMuted(i % 2 === 1);
        await sleep(5);
      }
      await sleep(180);
      const name = `${presses} presses, ${ignored} ignored`;
      assert.equal(fake.muted, presses % 2, name);
      assert.equal(connect.state.muted, presses % 2 === 1, name);
      connect.stop();
      await until(() => fake.socket === null);
    }
  }
});

test("gives up on mute after three attempts", async () => {
  fake.ignoreMutes = Infinity;
  await startWithStatus();
  connect.setMuted(true);
  await until(() => connect.state.muted === false);
  assert.equal(fake.received.length, 3);
  assert.ok(logs.some((line) => line.startsWith("Gave up on muted true")), logs.join("\n"));
});

test("does not toggle mute again without a report", async () => {
  await startWithStatus();
  fake.handle = (command) => fake.received.push(command); // never reports
  connect.setMuted(true);
  await sleep(100);
  assert.equal(fake.received.length, 1);
  fake.send(status({ muted: 0 }));
  await until(() => fake.received.length === 2);
});

test("a status cannot contradict a command that still has to be sent", async () => {
  const hold = { powerOn: 5, powerOff: 5, volume: 5, muted: 5, input: 5 };
  await startWithStatus({}, { timing: { ...TIMING, commandInterval: 100, hold } });
  connect.setInput(Input.LINE);
  connect.setVolume(15);
  await sleep(30);
  fake.send(status({ input: Input.LINE, volume: 8 }), event(0x03, 1));
  await until(() => connect.state.muted);
  assert.equal(connect.state.volume, 15);
  await until(() => fake.received.length === 2);
});

test("the remote replaces commands that still have to be sent", async () => {
  await startWithStatus();
  connect.setVolume(9);
  connect.setVolume(10);
  connect.setMuted(true);
  connect.setMuted(false);
  fake.send(event(0x03, 1), event(0x04, 12));
  await until(() => connect.state.volume === 12);
  await sleep(100);
  assert.deepEqual(fake.received, ["2fa0130941", "2fa0120141"]);
  assert.equal(connect.state.muted, true);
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
  connect.setInput(Input.LINE); // still waiting
  connect.stop();
  assert.equal(connect.state.connected, false);
  await until(() => fake.socket === null);
  assert.deepEqual(fake.received, ["2fa0140641", "2fa0150221"]); // sent before the release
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

test("switches to another zone", async () => {
  await startWithStatus();
  connect.configure({ host: "127.0.0.1", zone: Zone.RED }); // nothing changed
  assert.equal(connect.state.volume, 8);

  const oldSocket = fake.socket;
  connect.configure({ host: "127.0.0.1", zone: Zone.GREEN });
  assert.equal(connect.running, true);
  assert.equal(connect.state.volume, null);
  // The new connection is refused if it arrives before the old one is closed.
  await until(() => fake.socket && fake.socket !== oldSocket && connect.state.connected);
  fake.send(status({ volume: 3 }), status({ zone: Zone.GREEN, volume: 20 }));
  await until(() => connect.state.volume === 20);
});

test("stays released when reconfigured", async () => {
  create();
  connect.configure({ host: "127.0.0.1", zone: Zone.GREEN });
  assert.equal(connect.running, false);
});
