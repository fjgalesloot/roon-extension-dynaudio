"use strict";

const RoonApi = require("node-roon-api");
const RoonApiVolumeControl = require('node-roon-api-volume-control');
const RoonApiSourceControl = require('node-roon-api-source-control');
const RoonApiSettings = require('node-roon-api-settings');
const RoonApiTransport = require('node-roon-api-transport');
const net = require('net');
const genericPool = require("generic-pool");

const inputType = {
  minijack: 0x01,
  line: 0x02,
  optical: 0x03,
  coax: 0x04,
  usb: 0x05,
  bluetooth: 0x06,
  stream: 0x07
}

const zone = {
  red: 0x01,
  green: 0x02,
  blue: 0x03
}

const roon = new RoonApi({
    extension_id:        'nl.fjgalesloot.dynaudio',
    display_name:        "Dynaudio Volume Control",
    display_version:     "2.0.0",
    publisher:           'Floris Jan Galesloot',
    email:               'fjgalesloot@triplew.nl',
    website:             'https://github.com/fjgalesloot/roon-extension-dynaudio',

    core_paired: function(core) {
      // Watch the configured zone's play state so we can keep the TCP
      // connection warm only while that zone is playing.
      core.services.RoonApiTransport.subscribe_zones(function(cmd, data) {
        if (!data) return;
        if (cmd == "Subscribed") {
          (data.zones || []).forEach(updateZoneState);
        } else if (cmd == "Changed") {
          (data.zones_added   || []).forEach(updateZoneState);
          (data.zones_changed || []).forEach(updateZoneState);
          // zones_removed is a list of zone_ids; if ours vanished, stop warming.
          (data.zones_removed || []).forEach(function(zone_id) {
            if (zone_id == activeZoneId) setKeepAlive(false);
          });
        }
      });
    },
    core_unpaired: function(core) {
      // No core to tell us the play state anymore: release the connection.
      setKeepAlive(false);
    },
});

var mysettings = roon.load_config("settings") || {
    ip: "",
    zone: zone.red,
    source: inputType.usb,
    initialvolume: 1,
    keepalivezone: "", // blank = auto-detect the zone this control is linked to
};

function makelayout(settings) {
  var l = {
    values:    settings,
    layout:    [],
    has_error: false
  };

  l.layout.push({
    type:      "string",
    title:     "IP Address",
    maxlength: 15,
    setting:   "ip",
  });
  l.layout.push({
    type:    "dropdown",
    title:   "Zone",
    values:  [
      { value: zone.red, title: "Red" },
      { value: zone.green, title: "Green" },
      { value: zone.blue, title: "Blue" },
    ],
    setting: "zone",
  });
  l.layout.push({
    type:    "dropdown",
    title:   "Input Source",
    values:  [
      { value: inputType.minijack, title: "Mini Jack" },
      { value: inputType.line, title: "Line" },
      { value: inputType.optical, title: "Optical" },
      { value: inputType.coax, title: "Coax" },
      { value: inputType.usb, title: "USB" },
      { value: inputType.bluetooth, title: "Bluetooth" },
      { value: inputType.stream, title: "Stream" },
    ],
    setting: "source",
  });
  l.layout.push({
    type:    "integer",
    title:   "Initial Volume",
    min:     0,
    max:     31,
    setting: "initialvolume",
  });
  l.layout.push({
    type:      "string",
    title:     "Keep-alive zone override (leave blank to auto-detect linked zone)",
    maxlength: 256,
    setting:   "keepalivezone",
  });

  return l;
}

const svc_settings = new RoonApiSettings(roon, {
  get_settings: function(cb) {
    cb(makelayout(mysettings));
  },
  save_settings: function(req, isdryrun, settings) {
    let l = makelayout(settings.values);
    req.send_complete(l.has_error ? "NotValid" : "Success", { settings: l });

    if (!isdryrun && !l.has_error) {
      mysettings = l.values;
      svc_settings.update_settings(l);
      // destroy the current socket to reload it with the new settings:
      connectionPool.acquire().then(function(socket) {
        connectionPool.destroy(socket);
      });
      roon.save_config("settings", mysettings);
    }
  }
});

const svc_volume_control = new RoonApiVolumeControl(roon);

const svc_source_control = new RoonApiSourceControl(roon);

roon.init_services({
  required_services: [ RoonApiTransport ],
  provided_services: [ svc_volume_control, svc_source_control, svc_settings ],
});

const initialVolume = isNaN(parseInt(mysettings.initialvolume)) ? 1 : parseInt(mysettings.initialvolume);

const device = {
  state: {
    display_name: "Dynaudio Connect",
    volume_type:  "number",
    volume_min:   0,
    volume_max:   31,
    volume_value: initialVolume,
    volume_step:  1,
    is_muted:     false
  },
  set_volume: function (req, mode, value) {
    let newvol = mode == "absolute" ? value : (this.state.volume_value + value);
    if      (newvol < this.state.volume_min) newvol = this.state.volume_min;
    else if (newvol > this.state.volume_max) newvol = this.state.volume_max;

    if (Math.ceil(newvol) != Math.ceil(this.state.volume_value )) {
      this.state.volume_value = newvol;
      sendVolumeUpdate(newvol);
    }
    req.send_complete("Success");
  },
  set_mute: function (req, action) {
    console.log("set mute");
  }
};

const dynaudioVolumeControl = svc_volume_control.new_device(device);

const factory = {
  create: createSocket,
  destroy: function(socket) {
    socket.end();
  },
  // While the connection is kept warm the speaker may still close it (e.g. after
  // its own idle timeout). Validate on borrow so we never hand out a dead socket.
  validate: function(socket) {
    return Promise.resolve(!socket.destroyed && socket.writable);
  }
};
const opts = {
  max: 1, // maximum size of the pool
  min: 0, // minimum size of the pool
  testOnBorrow: true // run factory.validate() before handing out a pooled socket
};
const connectionPool = genericPool.createPool(factory, opts);

// When true we reuse a single warm socket across commands (low latency, but the
// speaker's TCP port stays occupied). When false we close the socket after each
// command so other systems can connect. Driven by our zone's play state.
var keepAlive = false;
var activeZoneId = null;

// Does this Roon output look like the one our volume control is linked to?
// Roon copies our control's advertised profile onto the output's volume object,
// and 0..31 (number, step 1) is distinctive enough to identify our output.
function outputIsOurs(output) {
  var v = output && output.volume;
  return !!v
      && v.type == device.state.volume_type
      && v.min  == device.state.volume_min
      && v.max  == device.state.volume_max
      && v.step == device.state.volume_step;
}

// Is this the zone we should keep the connection warm for? If the user filled in
// the optional override setting we match by name; otherwise we auto-detect the
// zone that our volume control is currently linked to.
function zoneIsOurs(zone) {
  if (!zone) return false;
  if (mysettings.keepalivezone) return zone.display_name == mysettings.keepalivezone;
  return (zone.outputs || []).some(outputIsOurs);
}

function updateZoneState(zone) {
  if (!zoneIsOurs(zone)) {
    // If the zone we were tracking is no longer ours (e.g. our control was
    // unlinked/moved), stop keeping the connection warm.
    if (zone && zone.zone_id == activeZoneId) {
      activeZoneId = null;
      setKeepAlive(false);
    }
    return;
  }
  activeZoneId = zone.zone_id;
  // Treat "loading" as active too, so we're already warm the instant playback starts.
  setKeepAlive(zone.state == "playing" || zone.state == "loading");
}

function setKeepAlive(active) {
  if (active == keepAlive) return;
  keepAlive = active;
  console.log("keep-alive " + (active ? "enabled" : "disabled") + " for zone " + activeZoneId);
  if (active) {
    // Pre-warm the connection so the first volume change after play is instant.
    connectionPool.acquire()
      .then(function(socket) { connectionPool.release(socket); })
      .catch(function(err) { console.log("keep-alive prewarm error: " + err); });
  } else {
    // Drop the idle socket so the speaker's TCP port is freed for other systems.
    connectionPool.clear();
  }
}

function createSocket() {
  // Resolve only once the TCP handshake is complete, so the pool never hands
  // out a socket that isn't connected yet. Otherwise the first write is either
  // buffered until connect (adding latency) or lost, and we miss the response.
  return new Promise((resolve, reject) => {
    let connected = false;
    let connection = net.connect(1901, mysettings.ip);
    connection.on('connect', () => {
      console.log('connected to server');
      connected = true;
      resolve(connection);
    });
    connection.on('data', (data) => {
      console.log(new Date().toISOString() + ': ' + data.toString('hex'));
      processTCPResponse(data);
    });
    connection.on('end', () => {
      console.log('disconnected from server');
    });
    connection.on('error', (e) => {
      console.log('error: ' + e);
      // Before connect: fail the pending create so acquire() rejects.
      // After connect: drop the now-broken socket from the pool.
      if (connected) {
        connectionPool.destroy(connection);
      } else {
        reject(e);
      }
    });
    connection.on('close', (had_error) => {
      console.log('close ' + (had_error ? "with error" : "without error"));
    });
    connection.on('drain', () => {
      console.log('drain');
    });
    connection.on('timeout', () => {
      console.log('timeout');
    });
  });
}

function sendVolumeUpdate(vol) {
  const dynaudioVol = Math.ceil(vol);
  const volumeUp = true; // TODO: Add logic here. Also seems to work without logic
  const commandCode = volumeUp ? 0x13 : 0x14;
  const statusValue = 16 * mysettings.source + mysettings.zone;
  const payload = [0x2F, 0xA0, commandCode, dynaudioVol, statusValue];
  sendPayload(payload);

  dynaudioVolumeControl.update_state({ volume_value: vol }); // TODO: Update only if update is successful
}

function sendInputChange(input) {
  const commandCode = 0x15;
  const statusValue = 16 * mysettings.source + mysettings.zone;
  const payload = [0x2F, 0xA0, commandCode, input, statusValue];
  sendPayload(payload);
}

function sendPayload(payload) {
  const payloadSum = payload.reduce((total, num) => {return total + num;});
  const payloadSize = 0x05;
  const checksum = Math.ceil(payloadSum/255)*255-payloadSum-(payload.length-Math.ceil(payloadSum/255));
  // TODO: If the result is negative add 256

  const message = Buffer.from([0xFF, 0x55, payloadSize].concat(payload, [checksum]));

  const resourcePromise = connectionPool.acquire();
  resourcePromise
    .then(function(socket) {
      socket.write(message);
      // While the zone is playing keep the socket warm for the next command;
      // otherwise close it so we don't hold the speaker's TCP port.
      if (keepAlive) {
        connectionPool.release(socket);
      } else {
        connectionPool.destroy(socket);
      }
    })
    .catch(function(err) {
      console.log("Error: " + err);
    });
}

function processTCPResponse(message) {
  const payloadSize = message[2];
  const checksum = message[message.length-1];
  const payload = message.slice(3, message.length-1);

  // check if the message is a feedback
  if(payload[0] == 0x2e && payload[1] == 0xa0) {
    // check if it's a volume change (0x04 means volume up, 0x05 means volume down):
    if(payload[2] == 0x04 || payload[2] == 0x05) {
      const newvol = payload[3];
      dynaudioVolumeControl.update_state({ volume_value: newvol });
    }
  }
}

const dynaudioSourceControl = svc_source_control.new_device({
  state: {
    display_name: "Dynaudio Connect",
    supports_standby: false,
    status: "selected"
  },
  convenience_switch: function (req, opts) {
    sendInputChange(mysettings.source);
    req.send_complete("Success");
  }
});

roon.start_discovery();

// TODO: launch with correct initial value loaded from Connect (or better from Roon!)
// TODO: establish a TCP connection immediately when extension launches
