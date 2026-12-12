#!/usr/bin/env python3
"""Find UPnP devices on the local network and print what identifies them.

Used to find the IP address of the Dynaudio Connect and to check whether it
reports a UDN or serial number that can serve as a stable unique ID.

Examples:
    python tools/ssdp.py
    python tools/ssdp.py --host 192.0.2.10

This relies on multicast, so run it on a machine in the same network segment as
the Connect. From WSL2 it may find nothing; --host then has the best chance.

Standard library only, so it runs without installing anything.

"""

import argparse
import http.client
import socket
import sys
import time
import urllib.parse
import urllib.request
from xml.etree import ElementTree as ET

MULTICAST_GROUP = ("239.255.255.250", 1900)
SEARCH_TARGETS = ("ssdp:all", "urn:schemas-upnp-org:device:MediaRenderer:1")
DESCRIPTION_TIMEOUT = 3.0
MAX_DESCRIPTION_SIZE = 1024 * 1024
FIELDS = (
    "friendlyName",
    "deviceType",
    "manufacturer",
    "modelName",
    "modelNumber",
    "serialNumber",
    "UDN",
)


def parse_headers(data: bytes) -> dict[str, str]:
    """Parse the headers of an SSDP response, with lowercase names."""
    headers = {}
    for line in data.decode("utf-8", "replace").splitlines()[1:]:
        name, separator, value = line.partition(":")
        if separator:
            headers[name.strip().lower()] = value.strip()
    return headers


def search(seconds: float, host: str | None) -> dict[tuple[str, str], dict[str, str]]:
    """Send M-SEARCH and collect responses, keyed by address and location.

    With a host, it is also asked directly. That works where multicast does not,
    but devices are not required to answer it.
    """
    destinations = [MULTICAST_GROUP]
    if host:
        destinations.append((host, MULTICAST_GROUP[1]))
    found: dict[tuple[str, str], dict[str, str]] = {}
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 2)
        for _ in range(2):  # UDP may drop packets, so ask twice.
            for target in SEARCH_TARGETS:
                request = (
                    "M-SEARCH * HTTP/1.1\r\n"
                    f"HOST: {MULTICAST_GROUP[0]}:{MULTICAST_GROUP[1]}\r\n"
                    'MAN: "ssdp:discover"\r\n'
                    "MX: 2\r\n"
                    f"ST: {target}\r\n\r\n"
                )
                for destination in destinations:
                    sock.sendto(request.encode(), destination)
        deadline = time.monotonic() + seconds
        while (remaining := deadline - time.monotonic()) > 0:
            sock.settimeout(remaining)
            try:
                data, (address, _) = sock.recvfrom(65507)
            except TimeoutError:
                break
            if host and address != host:
                continue
            headers = parse_headers(data)
            found.setdefault((address, headers.get("location", "")), headers)
    return found


def fetch_devices(address: str, location: str) -> list[dict[str, str]]:
    """Fetch a UPnP description and return the fields of every device in it."""
    url = urllib.parse.urlsplit(location)
    if url.scheme != "http" or url.hostname != address:
        raise ValueError("location does not point to the device itself")
    with urllib.request.urlopen(location, timeout=DESCRIPTION_TIMEOUT) as response:
        root = ET.fromstring(response.read(MAX_DESCRIPTION_SIZE))
    return [
        {
            field: text.strip()
            for field in FIELDS
            if (text := device.findtext(f"{{*}}{field}")) and text.strip()
        }
        for device in root.iterfind(".//{*}device")
    ]


def main() -> int:
    """Search the network and print every device found."""
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument(
        "--host", help="ask this IP address directly and only show its responses"
    )
    parser.add_argument(
        "--duration",
        type=float,
        default=5,
        metavar="SECONDS",
        help="how long to wait for responses (default: 5)",
    )
    args = parser.parse_args()

    try:
        found = search(args.duration, args.host)
    except OSError as err:
        print(f"Search failed: {err}")
        return 1
    if not found:
        print("No UPnP devices responded.")
        return 1

    for (address, location), headers in sorted(found.items()):
        print(f"{address}  {location or '(no description URL)'}")
        for name in ("server", "usn"):
            if name in headers:
                print(f"    {name}: {headers[name]}")
        if not location:
            continue
        try:
            devices = fetch_devices(address, location)
        except (OSError, ValueError, http.client.HTTPException, ET.ParseError) as err:
            print(f"    could not read description: {err}")
            continue
        for device in devices:
            print("    device:")
            for field, text in device.items():
                print(f"        {field}: {text}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
