"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { afterEach, beforeEach, test } = require("node:test");

const RoonApi = require("node-roon-api");
const RoonApiVolumeControl = require("node-roon-api-volume-control");
const { WebSocketServer } = require("ws");

const { guardRoon, MAX_CONNECTIONS, MAX_MESSAGE_SIZE } = require("../lib/roon-guard");

// The service ID of a Roon server in discovery.
const ROON_SERVER = "00720724-5143-4a9b-abac-0e50cba674bb";
const VOLUME = "com.roonlabs.volumecontrol:1";

// Replaces discovery, so that the tests send nothing to the network.
const discovery = Object.assign(new EventEmitter(), { start() {}, stop() {}, query() {} });
const discoveryPath = require.resolve("node-roon-api/sood.js");
require.cache[discoveryPath] = {
  id: discoveryPath, filename: discoveryPath, loaded: true, exports: () => discovery,
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition) {
  for (let i = 0; i < 200; i++) {
    if (condition()) return;
    await sleep(10);
  }
  assert.fail("Timeout");
}

// Acts as a Roon server.
class FakeServer {
  received = [];
  tokens = [];
  connections = 0;
  closed = 0;

  constructor(id) {
    this.id = id;
  }

  async listen() {
    this.server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    this.server.on("connection", (socket) => this.#connected(socket));
    await new Promise((resolve) => this.server.once("listening", resolve));
    this.port = String(this.server.address().port);
    return this;
  }

  #connected(socket) {
    this.socket = socket;
    this.connections++;
    socket.on("close", () => this.closed++);
    socket.on("error", () => {});
    socket.on("message", (data) => {
      const text = data.toString();
      const [first] = text.split("\n");
      const id = /Request-Id: (\d+)/.exec(text)[1];
      this.received.push(first);
      if (first.endsWith("registry:1/info")) {
        this.send("COMPLETE Success", id, { core_id: this.id }, socket);
      } else if (first.endsWith("registry:1/register")) {
        this.tokens.push(JSON.parse(text.slice(text.indexOf("{"))).token);
        this.send("CONTINUE Registered", id, {
          core_id: this.id, display_name: this.id, token: `token of ${this.id}`,
          provided_services: [],
        }, socket);
      }
    });
  }

  // Answers have to go to the connection that asked: the library closes a
  // connection that gets an answer to a question it did not ask.
  send(line, id, body, socket = this.socket) {
    let message = `MOO/1 ${line}\nRequest-Id: ${id}\n`;
    if (body === undefined) return socket.send(Buffer.from(`${message}\n`));
    const json = JSON.stringify(body);
    message += `Content-Length: ${Buffer.byteLength(json)}\nContent-Type: application/json\n\n`;
    socket.send(Buffer.from(message + json));
  }

  stop() {
    for (const client of this.server.clients) client.terminate();
    this.server.close();
  }
}

let roon;
let volume;
let control;
let calls;
let logs;
let servers;
let state;

// Creates the extension side, with one volume control.
function start(options = {}) {
  logs = [];
  calls = [];
  state = {};
  roon = new RoonApi({
    extension_id: "test", display_name: "test", display_version: "1", publisher: "test",
    email: "test", log_level: "none",
    core_paired() {}, core_unpaired() {},
    get_persisted_state: () => state,
    set_persisted_state: (changed) => { state = changed; },
  });
  guardRoon(roon, { log: (message) => logs.push(message), ...options });
  volume = new RoonApiVolumeControl(roon);
  control = volume.new_device({
    state: { volume_value: 0 },
    set_volume(req, mode, value) {
      calls.push(value);
      req.send_complete("Success");
    },
  });
  roon.init_services({ provided_services: [volume] });
  roon.start_discovery();
}

function announce(uniqueId, port, ip = "127.0.0.1") {
  discovery.emit("message", {
    from: { ip },
    props: { service_id: ROON_SERVER, unique_id: uniqueId, http_port: port },
  });
}

async function addServer(id) {
  const server = await new FakeServer(id).listen();
  servers.push(server);
  return server;
}

async function connectServer(id) {
  const server = await addServer(id);
  announce(id, server.port);
  await until(() => state.tokens?.[id]);
  return server;
}

beforeEach(() => {
  servers = [];
  start();
});

afterEach(() => {
  roon.stop_discovery();
  discovery.removeAllListeners();
  servers.forEach((server) => server.stop());
});

test("Roon can still use the controls", async () => {
  const server = await connectServer("real");
  server.send(`REQUEST ${VOLUME}/set_volume`, 1, { control_key: "1", value: 7 });
  await until(() => server.received.includes("MOO/1 COMPLETE Success"));
  assert.deepEqual(calls, [7]);
  assert.deepEqual(logs, []);
});

test("sends a token only to the server that gave it", async () => {
  const real = await connectServer("real");
  real.socket.close();
  await until(() => real.closed === 1);
  await sleep(20);
  announce("real", real.port);
  await until(() => real.tokens.length === 2);
  const other = await connectServer("other");
  assert.deepEqual(real.tokens, [undefined, "token of real"]);
  assert.deepEqual(other.tokens, [undefined]);
});

test("ignores discovery answers with an impossible address", async () => {
  const server = await addServer("real");
  for (const port of ["x", "0", "65536", "-1", "", null, undefined, `${server.port}/path`, "1#"]) {
    announce("real", port);
  }
  for (const ip of ["8.8.8.8", "example.com", "127.0.0.1:80/path?", "2001:db8::1", ""]) {
    announce("real", server.port, ip);
  }
  await sleep(50);
  assert.equal(server.connections, 0);
  announce("real", server.port); // the server itself is not blocked by this
  await until(() => server.connections === 1);
});

for (const [name, line, body] of [
  ["without a body", `REQUEST ${VOLUME}/set_volume`],
  ["for an unknown control", `REQUEST ${VOLUME}/set_volume`, { control_key: "9" }],
  ["for an impossible service", "REQUEST __proto__/x", {}],
  ["with a dangerous subscription", `REQUEST ${VOLUME}/subscribe_controls`,
    { subscription_key: "__proto__" }],
  ["with a hidden dangerous subscription", `REQUEST ${VOLUME}/subscribe_controls`,
    { subscription_key: ["__proto__"] }],
]) {
  test(`closes only the connection that sent a request ${name}`, async () => {
    const good = await connectServer("good");
    const bad = await connectServer("bad");
    bad.send(line, 1, body);
    await until(() => bad.closed === 1);
    control.update_state({ volume_value: 5 });
    await sleep(20);
    assert.equal(good.closed, 0);
    assert.equal(logs.length, 1);
  });
}

test("refuses a message that is too large", async () => {
  const server = await connectServer("real");
  server.socket.send(Buffer.alloc(MAX_MESSAGE_SIZE + 1, "x"));
  await until(() => server.closed === 1);
});

test("tries a server again after a failed connection", async () => {
  const server = await addServer("real");
  const { port } = server;
  server.stop();
  await sleep(20);
  announce("real", port);
  await sleep(100);
  const again = await addServer("real");
  announce("real", again.port);
  await until(() => again.connections === 1);
});

test("limits the number of connections", async () => {
  const server = await addServer("real");
  for (let i = 0; i < MAX_CONNECTIONS + 3; i++) announce(`server ${i}`, server.port);
  await until(() => server.connections === MAX_CONNECTIONS);
  await sleep(50);
  assert.equal(server.connections, MAX_CONNECTIONS);
  assert.equal(server.closed, 0);

  server.socket.close();
  await until(() => server.closed === 1);
  await sleep(20);
  announce("new", server.port);
  await until(() => server.connections === MAX_CONNECTIONS + 1);
});

test("uses only the server from ROON_HOST", async () => {
  discovery.removeAllListeners();
  start({ roonHost: "192.0.2.10" });
  const server = await addServer("other");
  announce("other", server.port);
  await sleep(50);
  assert.equal(server.connections, 0);

  discovery.removeAllListeners();
  start({ roonHost: "127.0.0.1" });
  announce("other", server.port);
  await until(() => server.connections === 1);
});

test("accepts ROON_HOST with an address of this machine", async (t) => {
  t.mock.method(require("node:os"), "networkInterfaces", () => ({
    eth0: [{ address: "192.0.2.10", family: "IPv4" }],
  }));
  discovery.removeAllListeners();
  start({ roonHost: "192.0.2.10" });
  const server = await addServer("real");
  announce("real", server.port, "192.0.2.10"); // becomes 127.0.0.1 in the library
  await until(() => server.connections === 1);
});

test("does not start with an invalid ROON_HOST", () => {
  assert.throws(() => start({ roonHost: "roon.local" }), /ROON_HOST must be an IP address/);
});
