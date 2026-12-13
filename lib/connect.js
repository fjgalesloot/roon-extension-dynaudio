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
  // Limits a volume drag to 5 commands per second, so that the Connect does not
  // lag behind. Short enough to react immediately when the direction changes.
  commandInterval: 200,
  // Some volume commands have no effect, and the next status that shows it only
  // comes about 4.2 s after the last command. So the last volume is sent again
  // after each of these delays: 1, 2 and 4 s after the first time. Several
  // commands within 1.5 s were measured to get lost together.
  volumeRepeats: Object.freeze([1000, 1000, 2000]),
  // The speakers report the result of a mute command after 0.18 to 0.32 s. An
  // earlier report is still about the moment before. They ignore a second mute
  // command within 0.3 s, but not after 0.6 s.
  muteReport: 150,
  muteInterval: 600,
  // How long a status may contradict a change we just made or heard about. It
  // can still describe the moment before. Power on was measured to take 4.4 s
  // and power off 1.3 s.
  hold: Object.freeze({ powerOn: 6000, powerOff: 3000, volume: 2000, muted: 2000, input: 2000 }),
});

// The Connect ignores some commands, for example power off while the speakers are
// still switching on. They are sent again if the speakers report something else.
const MAX_ATTEMPTS = 3;

const UNKNOWN = Object.freeze({
  connected: false,
  power: null,
  volume: null,
  muted: null,
  input: null,
});

function describe(change) {
  return Object.entries(change).map(([field, value]) => `${field} ${value}`).join(", ");
}

function hex(payload) {
  return payload.toString("hex").toUpperCase().replace(/..(?=.)/g, "$& ");
}

// Keeps the only connection to a Dynaudio Connect open and tracks the state of
// the speakers in one zone.
//
// Emits "state" with the new state whenever it changes. A value is null while it
// is unknown: when not connected, and until the first status arrives, which
// takes up to about 7 seconds.
//
// The set methods return false if the command could not be sent. They update the
// state immediately, and a later status corrects it if the command had no effect.
// A change that was not made here or with the remote needs two reports, because a
// single one can be damaged. Both speakers report at almost the same time.
// Commands that follow each other quickly are spread out, and only the last one
// for each value is sent.
//
// `log` gets the messages that are always useful, `debug` those that are only
// needed to investigate a problem.
class DynaudioConnect extends EventEmitter {
  #host;
  #port;
  #zone;
  #log;
  #debug;
  #timing;

  #state = UNKNOWN;
  #holds = new Map(); // field -> time until which a status may not contradict it
  #waiting = new Map(); // field -> command that still has to be sent
  #sendTimer = null;
  #repeatTimer = null;
  #lastSent = -Infinity;
  #sent = new Map(); // field -> last command, until each speaker confirmed it
  #unconfirmed = new Map(); // field -> value in one report that nothing else explains
  #reports = new Map(); // unit -> last report, for the log
  #mute = { wanted: null, reported: null, attempts: 0, ignoreUntil: 0, timer: null };
  #running = false;
  #socket = null;
  #reconnectTimer = null;
  #reconnectDelay;
  #lastProblem = null;

  constructor({ host, port = DEFAULT_PORT, zone, log = () => {}, debug = () => {}, timing = {} }) {
    super();
    this.#host = host;
    this.#port = port;
    this.#zone = zone;
    this.#log = log;
    this.#debug = debug;
    this.#timing = { ...DEFAULT_TIMING, ...timing };
    this.#reconnectDelay = this.#timing.reconnectMin;
  }

  get state() {
    return this.#state;
  }

  // Whether start() was called, also while the connection is down.
  get running() {
    return this.#running;
  }

  // Changes the address or zone, and reconnects if that is needed.
  configure({ host, zone }) {
    if (host === this.#host && zone === this.#zone) return;
    const running = this.#running;
    this.stop();
    this.#host = host;
    this.#zone = zone;
    if (running) this.start();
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
  // were given before this still go out.
  stop() {
    this.#running = false;
    clearTimeout(this.#reconnectTimer);
    const socket = this.#socket;
    if (this.#state.connected) while (this.#waiting.size > 0) this.#sendNext();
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
    return this.#command(this.#volumeFrame(volume, this.#state.volume), { volume });
  }

  setMuted(muted) {
    if (this.#state.muted === null) {
      this.#log("Cannot change mute yet: waiting for the current state");
      return false;
    }
    if (this.#state.muted === muted) return true;
    this.#mute.wanted = muted;
    this.#mute.attempts = 0;
    this.#syncMute();
    this.#update({ muted });
    return true;
  }

  setInput(input) {
    return this.#command(encodeInput(this.#zone, input), { input });
  }

  get #activeInput() {
    return this.#state.input ?? Input.COAX;
  }

  #volumeFrame(volume, current) {
    const lower = current !== null && volume < current;
    return encodeVolume(this.#zone, volume, this.#activeInput, { lower });
  }

  #command(frame, change, attempt = 1) {
    if (!this.#state.connected) {
      this.#log("Command ignored: not connected");
      return false;
    }
    const [field] = Object.keys(change);
    // Otherwise the previous volume could replace this one while it waits.
    if (field === "volume") clearTimeout(this.#repeatTimer);
    this.#waiting.set(field, { frame, change });
    this.#sent.set(field, { frame, change, attempt, confirmed: new Set() });
    // No status can contradict the change until it has been sent.
    this.#holds.set(field, Infinity);
    this.#schedule();
    this.#update(change);
    return true;
  }

  // Sends the next command now, or as soon as the previous one is long enough ago.
  #schedule() {
    if (this.#sendTimer || this.#waiting.size === 0) return;
    const delay = this.#lastSent + this.#timing.commandInterval - performance.now();
    if (delay <= 0) {
      this.#sendNext();
      this.#schedule();
      return;
    }
    this.#sendTimer = setTimeout(() => {
      this.#sendTimer = null;
      if (this.#waiting.size > 0) this.#sendNext();
      this.#schedule();
    }, delay);
  }

  #sendNext() {
    const [[field, { frame, change, repeats }]] = this.#waiting;
    this.#waiting.delete(field);
    this.#lastSent = performance.now();
    this.#socket.write(frame);
    this.#log(`Sent ${describe(change)}${repeats ? " again" : ""}`);
    this.#hold(change);
    // Log the next report of each speaker, also if the command changed nothing.
    this.#reports.clear();
    if (field === "volume") {
      this.#repeatVolume(frame, change, repeats ?? this.#timing.volumeRepeats);
    }
  }

  // Harmless if the speakers did listen, because it is not a relative change.
  #repeatVolume(frame, change, [delay, ...repeats]) {
    if (delay === undefined) return;
    this.#repeatTimer = setTimeout(() => {
      if (!this.#mayRepeatVolume) return;
      this.#waiting.set("volume", { frame, change, repeats });
      this.#holds.set("volume", Infinity);
      this.#schedule();
    }, delay);
  }

  // A volume command seems to unmute the speakers, so do not send one that nobody
  // asked for while they are muted. In standby it has no use.
  get #mayRepeatVolume() {
    return !this.#state.muted && this.#state.power !== false;
  }

  // Brings the speakers to the wanted mute state. Muting is only possible with a
  // toggle, so each command waits for a report about the previous one.
  #syncMute() {
    const mute = this.#mute;
    if (mute.wanted === null || mute.reported === null || mute.timer) return;
    if (mute.reported === mute.wanted) {
      mute.wanted = null;
      return;
    }
    if (mute.attempts === MAX_ATTEMPTS) {
      this.#log(`Gave up on muted ${mute.wanted}: the Connect keeps reporting ${mute.reported}`);
      mute.wanted = null;
      this.#update({ muted: mute.reported });
      return;
    }
    const encode = mute.wanted ? encodeToggleMute : encodeUnmute;
    const now = performance.now();
    this.#socket.write(encode(this.#zone, this.#activeInput));
    this.#lastSent = now;
    mute.attempts++;
    this.#log(`Sent muted ${mute.wanted}${mute.attempts > 1 ? ` (attempt ${mute.attempts})` : ""}`);
    mute.reported = null;
    mute.ignoreUntil = now + this.#timing.muteReport;
    mute.timer = setTimeout(() => {
      mute.timer = null;
      this.#syncMute();
    }, this.#timing.muteInterval);
  }

  #receiveMute(muted) {
    if (performance.now() < this.#mute.ignoreUntil) {
      this.#unconfirmed.delete("muted");
      return;
    }
    if (this.#mute.wanted === null && !this.#believes("muted", muted)) return;
    this.#mute.reported = muted;
    if (this.#mute.wanted === null) this.#update({ muted });
    else this.#syncMute();
  }

  // Returns whether a reported value is the current one, or was also in the
  // previous report.
  #believes(field, value) {
    if (value === this.#state[field] || value === this.#unconfirmed.get(field)) {
      this.#unconfirmed.delete(field);
      return true;
    }
    this.#unconfirmed.set(field, value);
    return false;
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
      for (const payload of decoder.feed(data)) this.#receive(parseMessage(payload), payload);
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
    clearTimeout(this.#sendTimer);
    this.#sendTimer = null;
    clearTimeout(this.#repeatTimer);
    this.#waiting.clear();
    clearTimeout(this.#mute.timer);
    this.#mute = { wanted: null, reported: null, attempts: 0, ignoreUntil: 0, timer: null };
    this.#holds.clear();
    this.#sent.clear();
    this.#unconfirmed.clear();
    this.#reports.clear();
    this.#update(UNKNOWN);
  }

  #receive(message, payload) {
    if (message?.type === "damaged") this.#debug(`Ignored a damaged report: ${hex(payload)}`);
    if (!message || message.zone !== this.#zone) return;
    // The remote was used after our command, so a waiting one is outdated.
    this.#waiting.delete(message.type);
    this.#sent.delete(message.type);
    this.#unconfirmed.delete(message.type);
    switch (message.type) {
      case "status":
        this.#receiveStatus(message);
        if (this.#unconfirmed.size > 0) {
          const fields = [...this.#unconfirmed.keys()].join(", ");
          this.#debug(`Waiting for a second report about ${fields}: ${hex(payload)}`);
        }
        break;
      case "power":
        this.#debug(`Remote: power ${message.power}`);
        this.#hold({ power: message.power });
        this.#update({ power: message.power });
        break;
      case "mute":
        this.#debug(`Remote: muted ${message.muted}`);
        this.#unconfirmed.delete("muted");
        this.#mute.wanted = null;
        this.#mute.reported = message.muted;
        this.#mute.ignoreUntil = performance.now() + this.#timing.hold.muted;
        this.#update({ muted: message.muted });
        break;
      case "volume":
        this.#debug(`Remote: volume ${message.volume}`);
        clearTimeout(this.#repeatTimer);
        // Approximate, so the next status may correct it right away.
        this.#holds.delete("volume");
        this.#update({ volume: message.volume });
        break;
      case "inputButton":
        this.#debug("Remote: input button");
        // Only the next status tells which input is active now.
        this.#waiting.delete("input");
        this.#sent.delete("input");
        this.#holds.delete("input");
        break;
    }
  }

  #receiveStatus({ unit, power, volume, muted, input }) {
    const report = describe({ power, volume, muted, input });
    if (report !== this.#reports.get(unit)) {
      this.#reports.set(unit, report);
      // The unit starts with the ASCII code of L or R.
      this.#log(`Speaker ${Buffer.from(unit, "hex").toString("latin1", 0, 1)} reports ${report}`);
    }
    this.#receiveMute(muted);
    const change = { power, volume, input };
    const now = performance.now();
    for (const field of Object.keys(change)) {
      const until = this.#holds.get(field);
      // Keep the hold after a status that agrees: each speaker reports
      // separately, and the other one may still be behind.
      if (now < until) {
        this.#unconfirmed.delete(field);
        delete change[field];
        continue;
      }
      const sent = this.#sent.get(field);
      const reported = change[field];
      const agrees = reported === this.#state[field];
      // The other speaker may have missed the command, so go on until this one
      // reports for the second time.
      if (agrees && sent && !sent.confirmed.has(unit)) {
        sent.confirmed.add(unit);
        this.#unconfirmed.delete(field);
        continue;
      }
      const again =
        !agrees &&
        sent !== undefined &&
        sent.attempt < MAX_ATTEMPTS &&
        (field !== "volume" || this.#mayRepeatVolume);
      // Sending a command again does no harm if the report was damaged, so only
      // a change has to wait for a second report.
      if (!again && !this.#believes(field, reported)) {
        delete change[field];
        continue;
      }
      this.#holds.delete(field);
      this.#sent.delete(field);
      if (agrees || until === undefined) continue;

      const expected = describe({ [field]: this.#state[field] });
      this.#log(
        `Expected ${expected}, but the Connect reports ${reported}` +
          (again ? ". Sending it again." : "")
      );
      if (again) {
        const frame =
          field === "volume" ? this.#volumeFrame(sent.change.volume, reported) : sent.frame;
        delete change[field];
        this.#command(frame, sent.change, sent.attempt + 1);
      }
    }
    this.#update(change);
  }

  #hold(change) {
    const now = performance.now();
    for (const [field, value] of Object.entries(change)) {
      const name = field === "power" ? (value ? "powerOn" : "powerOff") : field;
      this.#holds.set(field, now + this.#timing.hold[name]);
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
