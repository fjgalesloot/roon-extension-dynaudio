"use strict";

const { MAX_VOLUME } = require("./protocol");

// Speakers that were in standby need this long before they accept an input.
// Power on was measured to take 4.4 s.
const POWER_ON_TIME = 5000;

// Roon sends one or two requests while the speakers are switching on.
const MAX_WAITING = 10;

function reply(req, success) {
  req.send_complete(success ? "Success" : "Failed");
}

// Text from Roon for the log. It can be anything, so it is limited in length.
function show(values) {
  return values.map((value) => ` ${JSON.stringify(value)}`.slice(0, 50)).join("");
}

// Wraps the functions that Roon calls, so that each request is logged, and the
// answer too if it failed.
function trace(handlers, debug) {
  const wrap = ([name, handler]) => [
    name,
    (req, ...values) => {
      debug(`Roon: ${name}${show(values)}`);
      const send_complete = (result) => {
        if (result !== "Success") debug(`Roon: ${name} answered with ${result}`);
        req.send_complete(result);
      };
      handler({ send_complete }, ...values);
    },
  ];
  return Object.fromEntries(Object.entries(handlers).map(wrap));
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
  getStartTime,
  debug = () => {},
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
    ...trace(
      {
        set_volume(req, mode, value) {
          if (!Number.isFinite(value)) return reply(req, false);
          // Never turn a mistake into the maximum volume.
          if (mode === "absolute" && value > MAX_VOLUME) return reply(req, false);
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
      },
      debug
    ),
  });

  // Set while the speakers are switching on: the timers, and the requests from
  // Roon that get an answer when the speakers can play.
  let waking = null;

  function selectInput() {
    const input = getInput();
    return connect.state.input === input || connect.setInput(input);
  }

  function wake() {
    waking = { requests: [], timers: [] }; // first, because setPower updates the status
    if (!connect.setPower(true)) {
      waking = null;
      return false;
    }
    const startTime = getStartTime();
    const after = (delay, action) => waking.timers.push(setTimeout(action, delay));
    after(powerOnTime, () => {
      if (connect.state.power) selectInput();
    });
    after(startTime, () => answer(connect.state.power === true));
    after(Math.max(powerOnTime, startTime), () => {
      waking = null;
    });
    return true;
  }

  function answer(success) {
    const { requests } = waking;
    waking.requests = null; // from now on, requests get an answer right away
    refresh();
    for (const req of requests) reply(req, success);
  }

  function stopWaking() {
    if (!waking) return;
    waking.timers.forEach(clearTimeout);
    if (waking.requests) answer(false);
    waking = null;
  }

  const updateSource = register(sourceService, {
    state: {
      display_name: "Dynaudio Connect",
      supports_standby: true,
      status: "indeterminate",
    },
    ...trace(
      {
        // Roon calls this when playback starts, and for its standby button while the
        // speakers are in standby. While the speakers are switching on,
        // the answer waits until they can play, so that Roon can wait with the music.
        convenience_switch(req) {
          if (!waking && connect.state.power) return reply(req, selectInput());
          if (!waking && !wake()) return reply(req, false);
          if (!waking.requests) return reply(req, true);
          if (waking.requests.length >= MAX_WAITING) return reply(req, false);
          waking.requests.push(req);
        },
        // Roon calls this for its standby button while the speakers are on.
        standby(req) {
          stopWaking();
          reply(req, connect.state.power === false ? wake() : connect.setPower(false));
          refresh();
        },
      },
      debug
    ),
  });

  function sourceStatus({ power, input }) {
    if (power === null) return "indeterminate";
    // Speakers that cannot play yet are still in standby as far as Roon knows.
    if (!power || waking?.requests) return "standby";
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
