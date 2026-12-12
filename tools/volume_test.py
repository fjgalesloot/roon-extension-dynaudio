#!/usr/bin/env python3
"""Measure how often a Dynaudio Connect ignores the volume commands 13 and 14.

Lowers the volume in a series of quick steps, with one of the two codes, and
raises it again with 13. After each series it waits until both speakers have
reported, and compares that with the last command. The volume stays between --low
and --high, and goes back to where it was at the end. The speakers must be on and
not muted. With the default settings it takes about 8 minutes. Using the remote
stops the test.

Stop the Roon extension and the Dynaudio Control app before running this.

Example:
    python tools/volume_test.py 192.0.2.10 | tee volume_test.txt
"""

import argparse
from collections import defaultdict
import socket
import time

from probe import CONNECT_TIMEOUT, DEFAULT_PORT, ZONES, describe, log, send, take_frames

# A report comes about 4.2 s after the last command. An earlier one can still
# describe the moment before.
SETTLE = 2
# The longest measured gap between two reports is 20 s.
REPORT_TIMEOUT = 25
MAX_TEST_VOLUME = 15


class Stop(Exception):
    """The test cannot go on."""


class TakenOver(Stop):
    """Somebody else controls the speakers now, so leave the volume alone."""


class Tester:
    def __init__(self, sock: socket.socket, zone: int) -> None:
        self.sock = sock
        self.zone = zone
        self.buffer = bytearray()
        self.reports: dict[str, tuple[float, int]] = {}  # channel -> time, volume
        self.source = 4

    def receive(self, deadline: float) -> None:
        """Log one batch of data, and remember the volume per speaker."""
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
            if not valid:
                continue
            if (
                payload.startswith(b"\x2e\xa0")
                and len(payload) >= 5
                and payload[4] & 0x0F == self.zone
            ):
                raise TakenOver("the remote was used")
            if (
                payload[0] == 0x31
                and len(payload) == 10
                and payload[-1] != 0xFF
                and payload[3] == self.zone
            ):
                volume, self.source, power, mute = payload[4:8]
                self.reports[chr(payload[1])] = (time.monotonic(), volume)
                if power != 1 or mute != 0:
                    raise TakenOver("the speakers are off or muted")

    def wait(self, seconds: float) -> None:
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            self.receive(deadline)

    def volumes(self, settle: float = SETTLE) -> set[int]:
        """Return the volumes that both speakers report from now on."""
        since = time.monotonic() + settle
        deadline = since + REPORT_TIMEOUT
        while time.monotonic() < deadline:
            if len(self.reports) == 2 and all(t > since for t, _ in self.reports.values()):
                return {volume for _, volume in self.reports.values()}
            self.receive(deadline)
        raise Stop("no report from both speakers")

    def command(self, code: int, volume: int) -> None:
        payload = bytes([0x2F, 0xA0, code, volume, self.source << 4 | self.zone])
        send(self.sock, payload, f"volume command {code:02X} {volume}")

    def series(self, code: int, volumes: list[int], gap: float) -> str:
        """Send a series and return what the speakers did with the last command."""
        for index, volume in enumerate(volumes):
            if index:
                self.wait(gap)
            self.command(code, volume)
        wanted = {volumes[-1]}
        first = self.volumes()
        if first == wanted:
            return "ok"
        # Does it still arrive, without sending it again?
        second = self.volumes(0)
        return f"reported {sorted(first)}, then {sorted(second)}"

    def restore(self, volume: int) -> None:
        for _ in range(6):
            self.command(0x13, volume)
            if self.volumes() == {volume}:
                log("==", f"volume is back at {volume}")
                return
        log("==", f"COULD NOT RESTORE volume {volume}")


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("host", help="IP address of the Connect")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--zone", choices=ZONES, default="red")
    parser.add_argument("--low", type=int, default=9)
    parser.add_argument("--high", type=int, default=13)
    parser.add_argument("--rounds", type=int, default=8)
    parser.add_argument("--gaps", type=float, nargs="+", default=[0.3, 0.5])
    args = parser.parse_args()
    if not 0 <= args.low < args.high <= MAX_TEST_VOLUME:
        parser.error(f"need 0 <= low < high <= {MAX_TEST_VOLUME}")

    down = list(range(args.high - 1, args.low - 1, -1))
    up = list(range(args.low + 1, args.high + 1))
    results: dict[str, list[str]] = defaultdict(list)

    def measure(name: str, code: int, volumes: list[int], gap: float) -> None:
        result = tester.series(code, volumes, gap)
        results[f"{name} with {code:02X}, {gap} s apart"].append(result)
        log("==", f"{name} with {code:02X}, {gap} s apart: {result}")

    with socket.create_connection((args.host, args.port), CONNECT_TIMEOUT) as sock:
        tester = Tester(sock, ZONES[args.zone])
        try:
            original = min(tester.volumes(0))
            log("==", f"volume at the start: {original}")
            try:
                tester.restore(args.high)
                for number in range(args.rounds):
                    # Alternate the order, so that neither code always comes first.
                    for code in (0x13, 0x14) if number % 2 == 0 else (0x14, 0x13):
                        for gap in args.gaps:
                            measure("down", code, down, gap)
                            measure("up", 0x13, up, gap)
            except TakenOver:
                raise
            except (KeyboardInterrupt, Stop) as err:
                log("--", f"stopped: {err or 'by the user'}")
            tester.restore(original)
        except (KeyboardInterrupt, Stop, OSError) as err:
            log("--", f"stopped: {err or 'by the user'}")
    print("\nSeries in which the last command had no effect at the first report:")
    for name, outcomes in sorted(results.items()):
        failed = [outcome for outcome in outcomes if outcome != "ok"]
        print(f"{name}: {len(failed)} of {len(outcomes)}")
        for outcome in failed:
            print(f"    {outcome}")


if __name__ == "__main__":
    main()
