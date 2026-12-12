"use strict";

const { MAX_VOLUME } = require("./protocol");

// Speakers that were in standby need this long before they accept an input.
// Power on was measured to take 4.4 s.
const POWER_ON_TIME = 5000;

function reply(req, success) {
  req.send_complete(success ? "Success" : "Failed");
}

// Registers a control with Roon and returns a function that updates it. Roon is
// only told about real changes.
function register(service, device) {
  const control = service.new_device(device);
  return (change) => {
    if (Object.keys(change).some((key) => change[key] !== device.state[key])) {
      control.update_state(change);
    }
  };
}

// Offers the speakers to Roon as a volume control and a source control.
//
// Both are registered right away and stay registered, so that Roon does not lose
// them while the Connect is unreachable. Meanwhile they show the last known state.
function provideControls({
  connect,
  volumeService,
  sourceService,
  getInput,
  powerOnTime = POWER_ON_TIME,
}) {
  const updateVolume = register(volumeService, {
    state: {
      display_name: "Dynaudio Connect",
      volume_type: "number",
      volume_min: 0,
      volume_max: MAX_VOLUME,
      volume_value: 0,
      volume_step: 1,
      is_muted: false,
    },
    set_volume(req, mode, value) {
      const { volume } = connect.state;
      // Without the real volume, a relative change could end up anywhere.
      if (mode !== "absolute" && volume === null) return reply(req, false);
      const wanted = Math.round(mode === "absolute" ? value : volume + value);
      const limited = Math.min(Math.max(wanted, 0), MAX_VOLUME);
      reply(req, limited === volume || connect.setVolume(limited));
    },
    set_mute(req, mode) {
      const muted = mode === "on" || (mode !== "off" && !connect.state.muted);
      reply(req, connect.setMuted(muted));
    },
  });

  // Set while the speakers are waking up and still have to get their input.
  let inputTimer = null;

  function cancelInput() {
    clearTimeout(inputTimer);
    inputTimer = null;
  }

  function selectInput() {
    const input = getInput();
    return connect.state.input === input || connect.setInput(input);
  }

  const updateSource = register(sourceService, {
    state: {
      display_name: "Dynaudio Connect",
      supports_standby: true,
      status: "indeterminate",
    },
    // Roon calls this when playback starts.
    convenience_switch(req) {
      if (connect.state.power) return reply(req, inputTimer !== null || selectInput());
      cancelInput();
      const sent = connect.setPower(true);
      if (sent) {
        inputTimer = setTimeout(() => {
          inputTimer = null;
          if (connect.state.power) selectInput();
        }, powerOnTime);
      }
      reply(req, sent);
    },
    // Roon calls this for its standby button, also to leave standby.
    standby(req) {
      cancelInput();
      reply(req, connect.setPower(connect.state.power === false));
    },
  });

  function sourceStatus({ power, input }) {
    if (power === null) return "indeterminate";
    if (!power) return "standby";
    return input === getInput() ? "selected" : "deselected";
  }

  function refresh() {
    const { state } = connect;
    if (state.volume !== null) {
      updateVolume({ volume_value: state.volume, is_muted: state.muted ?? false });
    }
    updateSource({ status: sourceStatus(state) });
  }

  connect.on("state", refresh);
  refresh();
  return { refresh };
}

module.exports = { provideControls };
