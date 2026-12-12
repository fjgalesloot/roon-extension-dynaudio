"use strict";

const { EventEmitter } = require("node:events");
const net = require("node:net");

const {
  DEFAULT_PORT,
  Input,
  FrameDecoder,
  encodePower,
  encodeVolume,
  encodeToggleMute,
  encodeUnmute,
  encodeInput,
  parseMessage,
} = require("./protocol");

const DEFAULT_TIMING = Object.freeze({
  connectTimeout: 3000,
  // The longest measured silence is 20 s, so after this the connection is dead.
  silenceTimeout: 60000,
  reconnectMin: 1000,
  reconnectMax: 60000,
  // How long a status may contradict a change we just made or heard about. It
  // can still describe the moment before. Power on was measured to take 4.4 s.
  hold: Object.freeze({ power: 10000, volume: 2000, muted: 2000, input: 2000 }),
});

const UNKNOWN = Object.freeze({
  connected: false,
  power: null,
  volume: null,
  muted: null,
  input: null,
});

// Keeps the only connection to a Dynaudio Connect open and tracks the state of
// the speakers in one zone.
//
// Emits "state" with the new state whenever it changes. A value is null while it
// is unknown: when not connected, and until the first status arrives, which
// takes up to about 7 seconds.
//
// The set methods return false if the command could not be sent. They update the
// state immediately, and a later status corrects it if the command had no effect.
class DynaudioConnect extends EventEmitter {
  #host;
  #port;
  #zone;
  #log;
  #timing;

  #state = UNKNOWN;
  #holds = new Map(); // field -> time until which a status may not contradict it
  #running = false;
  #socket = null;
  #reconnectTimer = null;
  #reconnectDelay;
  #lastProblem = null;

  constructor({ host, port = DEFAULT_PORT, zone, log = () => {}, timing = {} }) {
    super();
    this.#host = host;
    this.#port = port;
    this.#zone = zone;
    this.#log = log;
    this.#timing = { ...DEFAULT_TIMING, ...timing };
    this.#reconnectDelay = this.#timing.reconnectMin;
  }

  get state() {
    return this.#state;
  }

  // Connects, and keeps reconnecting until stop() is called.
  start() {
    if (this.#running) return;
    this.#running = true;
    this.#reconnectDelay = this.#timing.reconnectMin;
    this.#lastProblem = null;
    this.#open();
  }

  // Releases the connection, for example for the Dynaudio app. Commands that
  // were already sent still go out.
  stop() {
    this.#running = false;
    clearTimeout(this.#reconnectTimer);
    const socket = this.#socket;
    this.#socket = null;
    if (socket) {
      if (socket.connecting) socket.destroy();
      else socket.destroySoon();
      this.#log("Connection released");
    }
    this.#reset();
  }

  setPower(power) {
    return this.#command(encodePower(this.#zone, power), { power });
  }

  // Volume is a whole number from 0 to MAX_VOLUME.
  setVolume(volume) {
    return this.#command(encodeVolume(this.#zone, volume, this.#activeInput), { volume });
  }

  setMuted(muted) {
    if (!muted) {
      return this.#command(encodeUnmute(this.#zone, this.#activeInput), { muted });
    }
    // The only command that mutes is a toggle, so it would unmute muted speakers.
    if (this.#state.muted === null) {
      this.#log("Cannot mute yet: waiting for the current state");
      return false;
    }
    if (this.#state.muted) return true;
    return this.#command(encodeToggleMute(this.#zone, this.#activeInput), { muted });
  }

  setInput(input) {
    return this.#command(encodeInput(this.#zone, input), { input });
  }

  get #activeInput() {
    return this.#state.input ?? Input.COAX;
  }

  #command(frame, change) {
    if (!this.#state.connected) {
      this.#log("Command ignored: not connected");
      return false;
    }
    this.#socket.write(frame);
    this.#hold(change);
    this.#update(change);
    return true;
  }

  #open() {
    const { connectTimeout, silenceTimeout } = this.#timing;
    const socket = net.connect({ host: this.#host, port: this.#port, noDelay: true });
    const decoder = new FrameDecoder();
    const fail = (message) => socket.destroy(new Error(message));
    let timer = setTimeout(() => fail("no answer"), connectTimeout);
    let problem = "closed by the Connect";
    this.#socket = socket;

    socket.on("connect", () => {
      if (socket !== this.#socket) return;
      clearTimeout(timer);
      timer = setTimeout(() => fail("nothing received"), silenceTimeout);
      this.#log(`Connected to ${this.#host}`);
      this.#update({ connected: true });
    });
    socket.on("data", (data) => {
      if (socket !== this.#socket) return;
      timer.refresh();
      // Only now is the connection known to work: while another program is
      // connected, the Connect might accept ours and close it right away.
      this.#reconnectDelay = this.#timing.reconnectMin;
      this.#lastProblem = null;
      for (const payload of decoder.feed(data)) this.#receive(parseMessage(payload));
    });
    socket.on("error", (error) => {
      problem =
        error.code === "ECONNREFUSED"
          ? "refused, the Dynaudio app may be connected"
          : error.message;
    });
    socket.on("close", () => {
      clearTimeout(timer);
      if (socket === this.#socket) this.#lost(problem);
    });
  }

  #lost(problem) {
    this.#socket = null;
    // Log a lasting problem once instead of at every attempt.
    if (problem !== this.#lastProblem) {
      this.#log(`No connection to ${this.#host}: ${problem}. Retrying.`);
      this.#lastProblem = problem;
    }
    const delay = this.#reconnectDelay;
    this.#reconnectDelay = Math.min(delay * 2, this.#timing.reconnectMax);
    this.#reconnectTimer = setTimeout(() => this.#open(), delay);
    this.#reset();
  }

  #reset() {
    this.#holds.clear();
    this.#update(UNKNOWN);
  }

  #receive(message) {
    if (!message || message.zone !== this.#zone) return;
    switch (message.type) {
      case "status":
        this.#receiveStatus(message);
        break;
      case "power":
        this.#hold({ power: message.power });
        this.#update({ power: message.power });
        break;
      case "mute":
        this.#hold({ muted: message.muted });
        this.#update({ muted: message.muted });
        break;
      case "volume":
        // Approximate, so the next status may correct it right away.
        this.#holds.delete("volume");
        this.#update({ volume: message.volume });
        break;
    }
  }

  #receiveStatus({ power, volume, muted, input }) {
    const change = { power, volume, muted, input };
    const now = performance.now();
    for (const [field, until] of this.#holds) {
      // Keep the hold after a status that agrees: each speaker reports
      // separately, and the other one may still be behind.
      if (now < until) delete change[field];
      else this.#holds.delete(field);
    }
    this.#update(change);
  }

  #hold(change) {
    const now = performance.now();
    for (const field of Object.keys(change)) {
      this.#holds.set(field, now + this.#timing.hold[field]);
    }
  }

  #update(change) {
    const state = Object.freeze({ ...this.#state, ...change });
    const changed = Object.keys(state).some((key) => state[key] !== this.#state[key]);
    if (!changed) return;
    this.#state = state;
    this.emit("state", state);
  }
}

module.exports = { DynaudioConnect };
