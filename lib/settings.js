"use strict";

const net = require("node:net");

const { Zone, Input } = require("./protocol");

const DEFAULTS = Object.freeze({
  ip: "",
  zone: Zone.RED,
  source: Input.USB,
  startTime: 10,
  logging: "normal",
});

const ZONES = [
  { value: Zone.RED, title: "Red" },
  { value: Zone.GREEN, title: "Green" },
  { value: Zone.BLUE, title: "Blue" },
];

const INPUTS = [
  { value: Input.MINIJACK, title: "Mini Jack" },
  { value: Input.LINE, title: "Line" },
  { value: Input.OPTICAL, title: "Optical" },
  { value: Input.COAX, title: "Coax" },
  { value: Input.USB, title: "USB" },
  { value: Input.BLUETOOTH, title: "Bluetooth" },
  { value: Input.STREAM, title: "Stream" },
];

const START_TIMES = [
  { value: 0, title: "Do not wait" },
  ...[4, 6, 8, 10, 12, 15, 20].map((value) => ({ value, title: `${value} seconds` })),
];

const LOGGING = [
  { value: "normal", title: "Normal" },
  { value: "detailed", title: "Detailed, to investigate a problem" },
];

const CONNECTION = [
  { value: true, title: "Connected" },
  { value: false, title: "Released for the Dynaudio app" },
];

function choice(options, value, fallback) {
  return options.some((option) => option.value === value) ? value : fallback;
}

// Returns usable settings from what was saved or entered, without the settings
// that older versions had.
function normalize(values) {
  return {
    ip: String(values?.ip ?? DEFAULTS.ip).trim(),
    zone: choice(ZONES, values?.zone, DEFAULTS.zone),
    source: choice(INPUTS, values?.source, DEFAULTS.source),
    startTime: choice(START_TIMES, values?.startTime, DEFAULTS.startTime),
    logging: choice(LOGGING, values?.logging, DEFAULTS.logging),
  };
}

// Returns the settings screen that Roon shows. `connected` is not saved, so a
// restart always takes the connection back.
function makeLayout(settings, connected) {
  const ip = { type: "string", title: "IP Address", maxlength: 15, setting: "ip" };
  const valid = net.isIPv4(settings.ip);
  if (!valid) ip.error = "Enter the IP address of the Dynaudio Connect, such as 192.168.1.20";
  return {
    values: { ...settings, connected },
    layout: [
      ip,
      { type: "dropdown", title: "Zone", values: ZONES, setting: "zone" },
      { type: "dropdown", title: "Input Source", values: INPUTS, setting: "source" },
      {
        type: "dropdown",
        title: "Wait for speakers to switch on",
        values: START_TIMES,
        setting: "startTime",
      },
      { type: "dropdown", title: "Logging", values: LOGGING, setting: "logging" },
      { type: "dropdown", title: "Connection", values: CONNECTION, setting: "connected" },
    ],
    has_error: !valid,
  };
}

module.exports = { makeLayout, normalize };
