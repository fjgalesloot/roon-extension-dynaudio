"use strict";

// Protects the extension against other devices on the network.
//
// The Roon library connects to everything that answers its discovery, and lets
// the other side call all our functions. Roon has no way to check that a server
// is real, so without ROON_HOST any device on the network can act as one. The
// rest of this module limits the damage: no crashes, and no leaked Roon token.

const net = require("node:net");
const os = require("node:os");

const WebSocket = require("ws");
require("node-roon-api"); // first, because it sets global.WebSocket itself

const MAX_CONNECTIONS = 4;
// The library needs quadratic time for some malformed messages: 0.4 s for this
// size, but minutes for 1 MB.
const MAX_MESSAGE_SIZE = 32 * 1024;
const HANDSHAKE_TIMEOUT = 10000;

const LOOPBACK = "127.0.0.1";

const localNetworks = new net.BlockList();
localNetworks.addSubnet("10.0.0.0", 8);
localNetworks.addSubnet("172.16.0.0", 12);
localNetworks.addSubnet("192.168.0.0", 16);
localNetworks.addSubnet("169.254.0.0", 16);
localNetworks.addSubnet("100.64.0.0", 10);
localNetworks.addSubnet("127.0.0.0", 8);

// The library creates its connections with this class.
global.WebSocket = class extends WebSocket {
  constructor(url) {
    super(url, {
      maxPayload: MAX_MESSAGE_SIZE,
      handshakeTimeout: HANDSHAKE_TIMEOUT,
      perMessageDeflate: false,
    });
  }
};

function isOwnAddress(host) {
  return Object.values(os.networkInterfaces()).flat().some(({ address }) => address === host);
}

function isAllowedHost(host, roonHost) {
  if (!net.isIPv4(host)) return false;
  if (!roonHost) return localNetworks.check(host);
  // The library replaces an address of this machine by the loopback address.
  return host === roonHost || (host === LOOPBACK && isOwnAddress(roonHost));
}

// Discovery gives the port as text.
function isPort(port) {
  return /^[0-9]{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535;
}

// The library uses this key as a property name. "__proto__" would make it crash
// later, when it sends an update to the subscribers.
function hasValidSubscription(body) {
  const key = body?.subscription_key;
  return key === undefined || typeof key === "number" ||
    (typeof key === "string" && key !== "__proto__");
}

// Makes the connections of a RoonApi safer. Call this before start_discovery().
// With `roonHost`, only the Roon server at that IP address is used.
function guardRoon(roon, { roonHost = "", log = () => {} } = {}) {
  if (roonHost && !net.isIPv4(roonHost)) {
    throw new Error(`ROON_HOST must be an IP address such as 192.168.1.10, not "${roonHost}"`);
  }
  const connectToServer = roon.ws_connect;
  let connections = 0;

  // Returns undefined if the connection is refused. Discovery then tries again
  // at the next answer.
  roon.ws_connect = function ({ host, port, onclose, onerror }) {
    if (!isAllowedHost(host, roonHost) || !isPort(port)) return undefined;
    if (connections >= MAX_CONNECTIONS) return undefined;

    // The library does not call onclose for a connection that never opened. It
    // would then ignore that server until a restart.
    let open = true;
    const closed = () => {
      if (!open) return;
      open = false;
      connections--;
      onclose?.();
    };

    let moo;
    try {
      moo = connectToServer.call(roon, {
        host,
        port,
        onclose: closed,
        onerror: (failed) => {
          onerror?.(failed);
          closed();
        },
      });
    } catch (error) {
      log(`Cannot connect to Roon server ${host}: ${error.message}`);
      return undefined;
    }
    connections++;

    // The library keeps the token of the last known server, and would also send
    // it to the next unknown one. It sets the token again for servers it knows.
    const sendRequest = moo.send_request;
    moo.send_request = function (name, ...args) {
      sendRequest.call(moo, name, ...args);
      if (name === "com.roonlabs.registry:1/register") delete roon.extension_reginfo.token;
    };

    const { transport } = moo;
    const receive = transport.onmessage;
    transport.onmessage = (message) => {
      try {
        if (!hasValidSubscription(message.body)) throw new Error("invalid subscription key");
        receive(message);
      } catch (error) {
        log(`Closed the connection to Roon server ${host} after an invalid message: ${error.message}`);
        transport.close();
      }
    };
    return moo;
  };
}

module.exports = { guardRoon, MAX_CONNECTIONS, MAX_MESSAGE_SIZE };
