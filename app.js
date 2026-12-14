"use strict";

const RoonApi = require("node-roon-api");
const RoonApiSettings = require("node-roon-api-settings");
const RoonApiSourceControl = require("node-roon-api-source-control");
const RoonApiVolumeControl = require("node-roon-api-volume-control");

const { DynaudioConnect } = require("./lib/connect");
const { provideControls } = require("./lib/roon-controls");
const { guardRoon } = require("./lib/roon-guard");
const { makeLayout, normalize } = require("./lib/settings");
const { version } = require("./package.json");

// Only set in test images (local and branch builds), to see which build is running.
const commit = process.env.COMMIT;
const displayVersion = commit ? `${version} (${commit})` : version;

// Messages can contain text from other devices, so control characters are removed.
function log(message) {
  console.log(`${new Date().toISOString()} ${message.replace(/\p{Cc}/gu, "?")}`);
}

function nameOf(core) {
  return typeof core.display_name === "string" ? core.display_name : "without a name";
}

const roon = new RoonApi({
  // Roon recognizes the extension by this ID. After a change, users have to
  // enable it again and choose the volume and source control of their zone again.
  extension_id: "nl.fjgalesloot.dynaudio",
  display_name: "Dynaudio Volume Control",
  display_version: displayVersion,
  publisher: "Floris Jan Galesloot",
  email: "fjgalesloot@users.noreply.github.com",
  website: "https://github.com/fjgalesloot/roon-extension-dynaudio",
  // The library would log every message, including the token that gives access to
  // the Roon server.
  log_level: "none",
  core_paired: (core) => log(`Paired with Roon server ${nameOf(core)}`),
  core_unpaired: (core) => log(`Lost Roon server ${nameOf(core)}`),
});
guardRoon(roon, { roonHost: process.env.ROON_HOST?.trim(), log });

log(`Starting version ${displayVersion}`);

let settings = normalize(roon.load_config("settings"));

// For messages that are only logged with the setting "Logging" on "Detailed".
function debug(message) {
  if (settings.logging === "detailed") log(message);
}

const connect = new DynaudioConnect({ host: settings.ip, zone: settings.zone, log, debug });

const settingsService = new RoonApiSettings(roon, {
  get_settings(callback) {
    callback(makeLayout(settings, connect.running));
  },
  save_settings(req, isDryRun, entry) {
    const values = entry?.values;
    if (typeof values !== "object" || values === null) return req.send_complete("NotValid");
    const entered = normalize(values);
    const layout = makeLayout(entered, values.connected !== false);
    req.send_complete(layout.has_error ? "NotValid" : "Success", { settings: layout });
    if (isDryRun || layout.has_error) return;

    settings = entered;
    roon.save_config("settings", settings);
    connect.configure({ host: settings.ip, zone: settings.zone });
    if (layout.values.connected) connect.start();
    else connect.stop();
    controls.refresh();
    settingsService.update_settings(layout);
  },
});

const volumeService = new RoonApiVolumeControl(roon);
const sourceService = new RoonApiSourceControl(roon);

roon.init_services({
  provided_services: [volumeService, sourceService, settingsService],
});

const controls = provideControls({
  connect,
  volumeService,
  sourceService,
  getInput: () => settings.source,
  getStartTime: () => settings.startTime * 1000,
  debug,
});

if (makeLayout(settings, true).has_error) {
  log("Enter the IP address of the Connect in Roon: Settings > Extensions");
} else {
  connect.start();
}
roon.start_discovery();
