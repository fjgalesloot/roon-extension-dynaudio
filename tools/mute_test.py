#!/usr/bin/env python3
"""Measure how a Dynaudio Connect reacts to the mute commands 12 01 and 12 00.

Sends single commands and pairs with different gaps, and after each waits until
both speakers have reported their state. The speakers mute and unmute many times
during the test, which takes about 5 minutes. They must be on.

Stop the Roon extension and the Dynaudio Control app before running this.

Example:
    python tools/mute_test.py 192.0.2.10 | tee mute_test.txt
"""

import argparse
import socket
import time

from probe import CONNECT_TIMEOUT, DEFAULT_PORT, ZONES, describe, log, send, take_frames

# A status shortly after a command can still describe the moment before.
SETTLE = 1.5
# The longest measured gap between two reports is 20 s.
REPORT_TIMEOUT = 25
GAPS = (0.3, 0.6, 1, 1.5, 2, 3, 5)


class Tester:
    def __init__(self, sock: socket.socket, zone: int) -> None:
        self.sock = sock
        self.zone = zone
        self.buffer = bytearray()
        self.reports: dict[str, tuple[float, int]] = {}  # channel -> time, mute
        self.results: list[str] = []

    def receive(self, deadline: float) -> None:
        """Log one batch of data, and remember the mute state per speaker."""
        self.sock.settimeout(max(0.01, deadline - time.monotonic()))
        try:
            data = self.sock.recv(4096)
        except TimeoutError:
            return
        if not data:
            raise ConnectionError("the Connect closed the connection")
        self.buffer += data
        for chunk, valid in take_frames(self.buffer):
            payload = chunk[3:-1]
            if valid and payload.startswith(b"\x2e\xa0\x38"):
                continue
            note = describe(payload) if valid else "NOT A VALID FRAME"
            log("RX", f"{chunk.hex(' ').upper()}  [{note}]")
            if (
                valid
                and payload[0] == 0x31
                and len(payload) == 10
                and payload[-1] != 0xFF
                and payload[3] == self.zone
            ):
                self.reports[chr(payload[1])] = (time.monotonic(), payload[7])

    def wait(self, seconds: float) -> None:
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            self.receive(deadline)

    def state(self) -> str:
        """Return the mute state of each speaker, from reports sent after now."""
        since = time.monotonic() + SETTLE
        deadline = since + REPORT_TIMEOUT
        while time.monotonic() < deadline:
            if len(self.reports) == 2 and all(t > since for t, _ in self.reports.values()):
                break
            self.receive(deadline)
        return " ".join(
            f"{channel}={mute if t > since else '?'}"
            for channel, (t, mute) in sorted(self.reports.items())
        ) or "no reports"

    def command(self, value: int) -> None:
        payload = bytes([0x2F, 0xA0, 0x12, value, 0x40 | self.zone])
        send(self.sock, payload, f"mute command 12 {value:02X}")

    def measure(self, name: str, *steps: float, value: int = 1) -> None:
        """Send a command, plus one more after each gap, and log the effect."""
        before = self.state()
        self.command(value)
        for gap in steps:
            self.wait(gap)
            self.command(value)
        result = f"{name}: {before} -> {self.state()}"
        self.results.append(result)
        log("==", result)


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("host", help="IP address of the Connect")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--zone", choices=ZONES, default="red")
    args = parser.parse_args()

    with socket.create_connection((args.host, args.port), CONNECT_TIMEOUT) as sock:
        tester = Tester(sock, ZONES[args.zone])
        try:
            for number in range(1, 7):
                tester.measure(f"single 12 01, #{number}")
                # Whatever the state is now, see what the other command does.
                if number in (3, 4):
                    tester.measure(f"single 12 00, after #{number}", value=0)
            for gap in GAPS:
                for number in (1, 2):
                    tester.measure(f"two 12 01, {gap} s apart, #{number}", gap)
            if "=1" in tester.state():
                tester.measure("unmute at the end")
        except (KeyboardInterrupt, OSError) as err:
            log("--", f"stopped: {err or 'by the user'}")
    print("\nResults, 1 is muted:")
    print("\n".join(tester.results))


if __name__ == "__main__":
    main()
