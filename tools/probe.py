#!/usr/bin/env python3
"""Connect to a Dynaudio Connect and dump every frame it sends.

Listens first, then sends one command (volume 8, red zone by default) and keeps
listening. Close the Dynaudio Control app before running this: the Connect is
reported to accept only one connection at a time.

Examples:
    python tools/probe.py 192.0.2.10 --listen-only --duration 60
    python tools/probe.py 192.0.2.10 --zone green --volume 5
    python tools/probe.py 192.0.2.10 --raw "2F A0 12 01 41"
    python tools/probe.py 192.0.2.10 --listen-only --duration 900 --hide-heartbeat

Standard library only, so it runs without installing anything.

"""

import argparse
from datetime import datetime
import socket
import sys
import time

DEFAULT_PORT = 1901
CONNECT_TIMEOUT = 3.0
MAX_VOLUME = 34

HEADER = b"\xff\x55"
KEEPALIVE = b"\x80"
HEARTBEAT = b"\x2e\xa0\x38"

ZONES = {"red": 1, "green": 2, "blue": 3}
ZONE_NAMES = {value: name for name, value in ZONES.items()}
INPUT_NAMES = {
    1: "Minijack",
    2: "Line",
    3: "Optical",
    4: "Coax",
    5: "USB",
    6: "Bluetooth",
    7: "Stream",
}
EVENT_NAMES = {
    0x01: "power on",
    0x02: "power off",
    0x03: "mute",
    0x04: "volume up",
    0x05: "volume down",
    0x06: "input button",
    0x07: "input button",
    0x08: "input button",
    0x09: "input button",
    0x38: "heartbeat",
}


def checksum(payload: bytes) -> int:
    """Return the byte that makes length + payload + checksum 0 modulo 256."""
    return -(len(payload) + sum(payload)) & 0xFF


def build_frame(payload: bytes) -> bytes:
    """Wrap a payload in header, length and checksum."""
    return HEADER + bytes([len(payload)]) + payload + bytes([checksum(payload)])


def take_frames(buffer: bytearray) -> list[tuple[bytes, bool]]:
    """Remove complete chunks from the buffer as (data, is_valid_frame).

    Bytes that are not part of a valid frame are returned too, so that nothing
    the device sends goes unnoticed.
    """
    chunks: list[tuple[bytes, bool]] = []
    while buffer:
        start = buffer.find(HEADER)
        if start < 0:
            # Keep a trailing FF: it may be the first half of the next header.
            start = len(buffer) - (buffer[-1] == HEADER[0])
        if start:
            chunks.append((bytes(buffer[:start]), False))
            del buffer[:start]
        if len(buffer) < 3 or len(buffer) < buffer[2] + 4:
            break
        size = buffer[2] + 4
        frame = bytes(buffer[:size])
        if frame[-1] == checksum(frame[3:-1]):
            chunks.append((frame, True))
            del buffer[:size]
        else:
            # Skip only the header, in case a real frame starts further on.
            chunks.append((bytes(buffer[:2]), False))
            del buffer[:2]
    return chunks


def describe(payload: bytes) -> str:
    """Interpret a payload. The meanings are assumptions until measured."""
    if payload == KEEPALIVE:
        return "keepalive"
    if payload[:1] == b"\x81":
        return "keepalive reply"
    if payload[:2] == b"\x2e\xa0" and len(payload) >= 5:
        code, value, status = payload[2:5]
        name = EVENT_NAMES.get(code, f"unknown event {code:02X}")
        return f"event: {name}, value={value}, {describe_zone_input(status)}"
    if payload[:1] == b"\x31" and len(payload) == 10:
        if payload[-1] == 0xFF:
            return f"DAMAGED status of unit {payload[1:3].hex().upper()}"
        zone, volume, source, power, mute = payload[3:8]
        return (
            f"status of unit {payload[1:3].hex().upper()}: "
            f"zone={ZONE_NAMES.get(zone, zone)}, volume={volume}, "
            f"input={INPUT_NAMES.get(source, source)}, power={power}, "
            f"mute={mute}, tail={payload[8:].hex(' ').upper()}"
        )
    return "unknown"


def describe_zone_input(status: int) -> str:
    """Split a status byte into its input (high) and zone (low) nibbles."""
    zone, source = status & 0x0F, status >> 4
    return f"zone={ZONE_NAMES.get(zone, zone)}, input={INPUT_NAMES.get(source, source)}"


def log(direction: str, text: str) -> None:
    """Print one timestamped line."""
    stamp = datetime.now().astimezone().strftime("%H:%M:%S.%f")[:-3]
    print(f"{stamp} {direction:<2} {text}", flush=True)


def send(sock: socket.socket, payload: bytes, note: str) -> None:
    """Send a payload as a frame and log it."""
    frame = build_frame(payload)
    sock.settimeout(CONNECT_TIMEOUT)
    sock.sendall(frame)
    log("TX", f"{frame.hex(' ').upper()}  [{note}]")


def listen(
    sock: socket.socket,
    buffer: bytearray,
    seconds: float,
    keepalive: float,
    hide_heartbeat: bool,
) -> bool:
    """Log incoming data for a while. Return False once the Connect hangs up."""
    now = time.monotonic()
    deadline = now + seconds
    next_keepalive = now + keepalive if keepalive else float("inf")
    while (now := time.monotonic()) < deadline:
        if now >= next_keepalive:
            send(sock, KEEPALIVE, "keepalive")
            next_keepalive = now + keepalive
        sock.settimeout(max(0.01, min(deadline, next_keepalive) - now))
        try:
            data = sock.recv(4096)
        except TimeoutError:
            continue
        if not data:
            return False
        buffer += data
        for chunk, valid in take_frames(buffer):
            if hide_heartbeat and valid and chunk[3:].startswith(HEARTBEAT):
                continue
            note = describe(chunk[3:-1]) if valid else "NOT A VALID FRAME"
            log("RX", f"{chunk.hex(' ').upper()}  [{note}]")
    return True


def parse_payload(text: str) -> bytes:
    """Parse a hex payload given without header, length and checksum."""
    try:
        payload = bytes.fromhex(text)
    except ValueError as err:
        raise argparse.ArgumentTypeError(f"not valid hex: {text!r}") from err
    if not 1 <= len(payload) <= 255:
        raise argparse.ArgumentTypeError("payload must be 1 to 255 bytes")
    if payload.startswith(HEADER):
        raise argparse.ArgumentTypeError(
            "give only the payload; header, length and checksum are added"
        )
    return payload


def parse_seconds(text: str) -> float:
    """Parse a non-negative, finite number of seconds."""
    try:
        seconds = float(text)
    except ValueError as err:
        raise argparse.ArgumentTypeError(f"not a number: {text!r}") from err
    if not 0 <= seconds < float("inf"):
        raise argparse.ArgumentTypeError("must be zero or more seconds")
    return seconds


def parse_args() -> argparse.Namespace:
    """Parse the command line."""
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("host", help="IP address of the Connect")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--zone", choices=ZONES, default="red")
    command = parser.add_mutually_exclusive_group()
    command.add_argument(
        "--volume",
        type=int,
        choices=range(MAX_VOLUME + 1),
        default=8,
        metavar=f"0-{MAX_VOLUME}",
        help="volume to set (default: 8)",
    )
    command.add_argument(
        "--raw",
        type=parse_payload,
        metavar="HEX",
        help="send this payload instead; --zone is then ignored",
    )
    command.add_argument(
        "--listen-only", action="store_true", help="do not send a command"
    )
    parser.add_argument(
        "--before",
        type=parse_seconds,
        default=3,
        metavar="SECONDS",
        help="listen this long before sending the command (default: 3)",
    )
    parser.add_argument(
        "--duration",
        type=parse_seconds,
        default=30,
        metavar="SECONDS",
        help="listen this long after the command (default: 30)",
    )
    parser.add_argument(
        "--keepalive",
        type=parse_seconds,
        default=0,
        metavar="SECONDS",
        help="send the app's keepalive at this interval (default: never)",
    )
    parser.add_argument(
        "--hide-heartbeat",
        action="store_true",
        help="do not print the event the Connect sends every second",
    )
    return parser.parse_args()


def run(args: argparse.Namespace) -> int:
    """Run the measurement and return the exit code."""
    try:
        sock = socket.create_connection((args.host, args.port), CONNECT_TIMEOUT)
    except ConnectionRefusedError:
        print("Connection refused. Is the Dynaudio Control app still connected?")
        return 1
    except OSError as err:
        print(f"Cannot connect to {args.host}:{args.port}: {err}")
        return 1

    started = time.monotonic()
    buffer = bytearray()
    with sock:
        log("--", f"connected to {args.host}:{args.port}")
        try:
            still_open = True
            if not args.listen_only:
                still_open = listen(
                    sock, buffer, args.before, args.keepalive, args.hide_heartbeat
                )
                if still_open:
                    # Coax (4) as input nibble; the Connect reportedly ignores it.
                    payload = args.raw or bytes(
                        [0x2F, 0xA0, 0x13, args.volume, 0x40 | ZONES[args.zone]]
                    )
                    note = "raw" if args.raw else f"volume {args.volume}, {args.zone}"
                    send(sock, payload, note)
            if still_open:
                still_open = listen(
                    sock, buffer, args.duration, args.keepalive, args.hide_heartbeat
                )
            outcome = "done" if still_open else "the Connect closed the connection"
        except OSError as err:
            outcome = f"connection lost: {err}"
            still_open = False
        except KeyboardInterrupt:
            outcome = "stopped"
            still_open = True
    if buffer:
        log("RX", f"{buffer.hex(' ').upper()}  [INCOMPLETE FRAME]")
    log("--", f"{outcome} after {time.monotonic() - started:.1f} s")
    return 0 if still_open else 1


if __name__ == "__main__":
    sys.exit(run(parse_args()))
