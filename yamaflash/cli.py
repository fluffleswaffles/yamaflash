import argparse
import json
import sys

from . import __version__
from .usb import UsbError, inspect_device, probe_descriptor, scan_devices


def main(argv=None):
    parser = argparse.ArgumentParser(description="USB read-only diagnostics")
    parser.add_argument("--version", action="version", version=__version__)
    commands = parser.add_subparsers(dest="command", required=True)
    listing = commands.add_parser("list", help="list devices from cache")
    listing.add_argument("--all", action="store_true", help="also list non-nokia devices")
    listing.add_argument("--json", action="store_true")
    dump = commands.add_parser("dump", help="read-only PM/PP dump over the ISI bulk pipe")
    dump.add_argument("rest", nargs=argparse.REMAINDER)

    for name, help_text in (("inspect", "read cached device/interface/endpoint descriptors"), ("probe", "standard IN GET_DESCRIPTOR(Device)")):
        command = commands.add_parser(name, help=help_text)
        command.add_argument("device", help="BUS:ADDRESS from list")
        command.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)
    try:
        if args.command == "dump":
            from .dump import main as dump_main
            return dump_main(args.rest)
        if args.command == "list":
            result = dict(devices=scan_devices(include_other=args.all), usb_requests_sent=0)
        elif args.command == "inspect":
            result = inspect_device(args.device)
        else:
            result = probe_descriptor(args.device)
    except (UsbError, ValueError, OSError) as exc:
        print(f"yamaflash: {exc}", file=sys.stderr)
        return 1
    if args.json or args.command != "list":
        print(json.dumps(result, indent=2, ensure_ascii=True))
    else:
        for row in result["devices"]:
            print(f'{row["selector"]} {row["vid"]}:{row["pid"]} 'f'{json.dumps(row.get("product", ""), ensure_ascii=True)} [{row["mode_hint"]}]')
        if not result["devices"]:
            print("no USB devices found")
    return 0
