# Dynaudio Connect protocol

What is known about the TCP protocol of the Dynaudio Connect, and how it is known. Each finding is marked with its source:

- **Measured**: seen on a Connect with a pair of Xeo 30 speakers in the red zone, using `tools/probe.py` (2026-12-12). About 20 minutes in total, including one connection of 15 minutes.
- **Captures**: decoded from the recordings in [therealmuffin/Dynaudio-connect-api](https://github.com/therealmuffin/Dynaudio-connect-api), made on a different setup.

## Frames

TCP port 1901, with the same frame format in both directions:

```
FF 55 <length> <payload> <checksum>
```

The checksum makes length, payload and checksum add up to 0 modulo 256: `checksum = -(length + sum(payload)) & 0xFF`. All frames in the captures and in the measurement match this.

## Events: `2E A0 <code> <value> <SV> 00 00 <XX>`

| Code | Meaning | Value | Source |
|---|---|---|---|
| `01` | power on | `00` | Measured |
| `02` | power off | `00` | Measured |
| `03` | mute | `01` muted, `00` unmuted | Measured |
| `04` | volume up | requested volume | Measured |
| `05` | volume down | requested volume | Measured |
| `06` to `09` | an input button on the remote | `02` for `06`, `05` for `09`, otherwise `00` | Measured |
| `38` | heartbeat, about once per second | `00` | Measured |

- The Connect sends these without being asked when the IR remote is used (measured).
- **Commands sent over TCP do not cause an event.** Their result only shows up in a status frame (measured for volume, input, power and mute).
- The low nibble of `SV` is the zone: 1 red, 2 green, 3 blue.
- **Do not read the input from the high nibble of `SV`.** It was usually one lower than the input in the status frames (Coax 4 gave 3, Optical 3 gave 2, Line 2 gave 1), but after a power on over TCP it was 4 for Coax. In an input button event it still shows the old input (measured).
- **Input button events do not say which input is active.** Of six presses, two changed the input, and a status frame showed that within about 0.2 s: `06` with value `02` selected Line and `08` selected Coax. `07` and `09` with value `05` (the number for USB) did not visibly change it (measured).
- **Volume events are approximate.** After a series of quick presses the last event said 8 and the next status 10, and later 12 and 11. The status is correct (measured).
- The last byte is constant per setup: `E4` measured, `D9` in the captures. Its meaning is unknown.
- The heartbeat is not sent in standby (measured). Some of the captures contain no heartbeat at all, so do not rely on it.

## Status: `31 <id> <id> <zone> <volume> <input> <P> <mute> <T> <T>`

| Field | Meaning |
|---|---|
| `id` | channel (`4C` left, `52` right, ASCII for `L` and `R`), then a byte that identifies the speaker; `4C D7` and `52 68` measured |
| `zone` | 1 red, 2 green, 3 blue |
| `volume` | current volume, 0 to 34; see [Maximum volume](#maximum-volume) |
| `input` | 1 Minijack, 2 Line, 3 Optical, 4 Coax, 5 USB, 6 Bluetooth, 7 Stream |
| `P` | power: `01` on, `00` standby |
| `mute` | `01` muted, `00` unmuted |
| `T` | unknown, constant per speaker; `55 FA` and `54 FA` measured |

- Each speaker sends its own status, also in standby (measured).
- The normal interval is 4 s, but reports are sometimes skipped. In 15 minutes the longest gap was 20 s. There was also a gap of 16 s while the volume was changed quickly with the remote (measured).
- Status is not sent immediately on connecting. The first one arrived after 0.8 to 6.6 s (measured).
- The channel follows the left/right switch on the speaker. Setting the left speaker to right changed `4C D7` to `52 D7`, and back again afterwards. `T` did not change (measured). **Do not use the full `id` as a stable identifier.**

### Damaged status frames

Some status frames have wrong contents but a **correct checksum**, so the checksum does not catch them. From some point on, the fields are filled with `FF`, and the fields before that can be wrong too. In 8 of 554 status frames (measured):

| Payload | Actual state |
|---|---|
| `31 52 68 01 08 04 00 FF FF FF` (twice) | on, so `P` is wrong |
| `31 52 68 01 04 02 FF FF FF FF` | volume 8, Coax, so volume and input are wrong |
| `31 52 68 01 08 03 FF FF FF FF` | Coax, so the input is wrong |
| `31 52 68 01 08 04 00 FF FF FF` | standby |
| `31 4C D7 01 08 04 01 00 FF FF` | on |
| `31 4C D7 01 08 04 01 00 2A FF` | on |
| `31 4C D7 01 0B 04 01 80 FF FF` | not muted, so `mute` is wrong |

All eight ended in `FF`, and no correct frame did. **Ignore a status frame whose last payload byte is `FF`.** Otherwise the speakers briefly appear to be off, or on another input.

That is not enough. These reports did not end in `FF` (seen in the log during 16 hours of normal use, which did not record all bytes):

| Report | Actual state |
|---|---|
| volume 138 | volume 10 |
| volume 141 | volume 13 |
| speaker `CC`, seen twice | speaker `4C` (L) |
| speaker `D2` | speaker `52` (R) |
| off, input Line | on, input Coax |

- In the first four, only the highest bit is wrong. Such a frame can be recognized, because no field uses that bit, but the rest of it cannot be trusted either.
- **The last one looks like a normal report.** Roon stopped the music because of it. Accept a change that has no other explanation only after a second report with the same value. Both speakers report within about 0.1 s of each other.
- The checksum is correct, so the damage happens before the Connect calculates it, probably on the wireless link from the speakers.
- In some frames all bits seem to have moved one place to the right: volume 8 became 4, input 4 became 2, power 1 became 0 and `55` became `2A`. This is not proven. With the setting "Logging" on "Detailed", the extension logs the bytes of damaged frames.

## Commands: `2F A0 <code> <value> <SV>`

| Code | Meaning | Value | Source |
|---|---|---|---|
| `01` | power on | `00` | Measured |
| `02` | power off | `00` | Measured |
| `12` | mute | `01` **toggles** mute; `00` unmutes | Measured |
| `13` | set volume | new volume | Measured |
| `14` | set volume; the app uses this when lowering it | new volume | Measured for lowering |
| `15` | select input | input number | Measured |

**Mute is a toggle, so only send `12 01` when the speakers are known to be unmuted.** `12 00` unmutes, and has no effect on speakers that are not muted (measured).

**The Connect ignores some commands, so check the result** (measured):

- A second mute command 0.3 s after the first had no effect, twice out of two. With 0.6 to 5 s in between, all 12 pairs worked (`tools/mute_test.py`).
- During use from Roon, series of 9 and 10 toggles at least 1 s apart still ended in the wrong state. The cause is unknown.
- After a fast volume drag with 5 commands per second, the last commands were 2, 13 (0.2 s later) and 14 (1.3 s later), but the speakers still reported 2.
- After four volume steps about 0.3 s apart, from 17 to 14, the speakers reported 15. The same command was ignored again 8 s later, and worked 8 s after that.
- A power off command 1.6 s after power on had no effect: the speakers still reported that they were on 12 s later. They were probably still switching on, which takes about 4.4 s.

#### Lost volume commands

`tools/volume_test.py` sent 64 series of four volume steps, 0.3 or 0.5 s apart, between 9 and 13. In 11 of them the last command had no effect:

| Series | No effect |
|---|---|
| lower with `13` | 5 of 16 |
| lower with `14` | 1 of 16 |
| raise with `13` | 5 of 32 |

**The commands probably get lost on the wireless link between the Connect and the speakers**, instead of being ignored:

- Once, one speaker reported 9 and the other still 10 after the same command.
- The failures came in bursts, and up to three commands within 1.5 s were lost together. The last 19 series had none.
- Some reports were missing too: 9 series got the first one after about 8, 20 or 24 s instead of 4.2 s.
- A lost command did not arrive later: the next report showed the same volume in all 11 cases.

Because of the bursts, this does not prove that `14` works better than `13`.

After a mute command both speakers report within 0.18 to 0.32 s, also if it was ignored. After a volume command the next report takes about 4.2 s, counted from the last command: while commands keep coming, there seem to be no reports.

**A volume command probably unmutes the speakers.** Both reported that they were muted, a volume command followed 0.2 s after the mute command, and the next report said unmuted (seen once, during normal use). The extension therefore does not repeat a volume command while the speakers are muted.

There is no direct reply to a command. Time until a status frame showed the result (one measurement each, two for input):

| Command | Time |
|---|---|
| input | 0.2 to 0.4 s |
| mute and unmute | 0.2 to 0.3 s |
| power off | 1.3 s |
| power on | 4.4 s |
| volume | 4.2 s, with the next regular status |

`SV` is `input * 16 + zone`. For power commands the app uses `F` as the input nibble, or sometimes the active input for power off. `F` works for both (measured).

## Connection

- The Connect accepts connections in standby (measured).
- An idle connection stayed open for 15 minutes without sending anything (measured).
- In the captures, the app sends `FF 55 01 80 7F` as a keepalive and the Connect replies `FF 55 02 81 00 7D`.
- The documentation says only one connection is allowed at a time. This has not been measured.

## Maximum volume

With the IR remote, the volume events go up to 34 (`22`) and stay there (measured with Xeo 30). Other projects use 31, and other speakers may differ. Not yet seen: a status frame above 23, and a TCP command above 8.

## Volume after power on

The volume went from 13 to 10 after switching off and on with the IR remote, and from 12 to 10 over TCP. At 8 and at 10 it did not change (one measurement each). It is probably limited to 10 at power on. Always use the volume from the next status.

## UPnP

The Connect also answers UPnP discovery, as a `MediaRenderer` with its description at `http://<address>:8080/description.xml` (measured with `tools/ssdp.py`, from a machine in the same network; from WSL2 nothing was found).

- It reports the model name `Dynaudio Connect`, and a serial number that is the MAC address. The `UDN` ends in the same address. **These can serve as a stable identifier**, and discovery can find the IP address.
- It does not report the maximum volume of the speakers. The UPnP volume goes from 0 to 100 and is separate: it was 0 while the speakers reported 17.

## Open questions

- Do mute commands get lost on the wireless link too, like volume commands?
- Is code `14` really more reliable than `13` for lowering the volume, and can it also raise it?
- Does the volume command accept values up to 34?
- Which buttons send `07` and `09`, and when do they change the input?
