import ctypes as C
from ctypes.util import find_library
from pathlib import Path
import re
import struct


NOKIA_VID = 0x0421
SYSFS_ROOT = Path("/sys/bus/usb/devices")
PID_HINTS = {
    0x0103: "AVALON (driver INF label)",
    0x0104: "ADL (driver INF label)",
    0x0105: "BB5 ADL loader (driver INF label)",
    0x0106: "USB ROM (driver INF label)",
    0x011d: "6720c normal-mode candidate",
    0x01d0: "E52 normal-mode candidate",
    0x0223: "E72 normal-mode candidate",
    0x0302: "N8 normal-mode candidate",
    0x0312: "C6-01 normal-mode candidate",
    0x032f: "E6 normal-mode candidate",
    0x0335: "E7 normal-mode candidate",
    0x0380: "E5 normal-mode candidate",
    0x03a7: "C5-00 normal-mode candidate",
    0x03cd: "C7 normal-mode candidate",
    0x0500: "Symbian service / USB HTI mode",
    0x0531: "701 normal-mode candidate",
    0x0592: "C5-00.2 normal-mode candidate",
    0x05ab: "X7 normal-mode candidate",
    0x05c0: "500 normal-mode candidate",
    0x05d1: "808 normal-mode candidate",
}


class UsbError(Exception):
    """no diagnostics yet"""


def parse_selector(value):
    if not re.fullmatch(r"\d{1,3}:\d{1,3}", value):
        raise ValueError("device must be BUS:ADDRESS")
    bus, address = map(int, value.split(":"))
    if not 1 <= bus <= 255 or not 1 <= address <= 127:
        raise ValueError("USB bus/address out of range")
    return bus, address


def device_descriptor(raw):
    if len(raw) != 18 or raw[:2] != b"\x12\x01":
        raise ValueError("expected one 18-byte USB device descriptor")
    _, _, usb, cls, sub, protocol, packet, vid, pid, revision, _, _, _, configs = (struct.unpack("<BBHBBBBHHHBBBB", raw))
    return dict(vid=f"{vid:04x}", pid=f"{pid:04x}", usb_version_bcd=f"{usb:04x}", device_revision_bcd=f"{revision:04x}", device_class=cls, device_subclass=sub, device_protocol=protocol, ep0_max_packet_size_raw=packet, ep0_max_packet_size=packet if usb < 0x0300 else 1 << packet, configuration_count=configs)

def descriptor_tree(raw):
    if len(raw) < 18:
        raise ValueError("missing USB device descriptor")
    device = device_descriptor(raw[:18])
    configs, config, interface = [], None, None
    offset, config_end = 18, None
    while offset < len(raw):
        if config_end is not None and offset == config_end:
            config, interface, config_end = None, None, None
        if offset + 2 > len(raw):
            raise ValueError("truncated descriptor header")
        length, kind = raw[offset:offset + 2]
        end = offset + length
        if length < 2 or end > len(raw):
            raise ValueError("invalid descriptor length")
        if config_end is not None and end > config_end:
            raise ValueError("descriptor crosses configuration boundary")
        row = raw[offset:end]
        if kind == 2:
            if config is not None or length < 9:
                raise ValueError("invalid configuration descriptor")
            total = int.from_bytes(row[2:4], "little")
            if total < length or offset + total > len(raw):
                raise ValueError("invalid configuration total length")
            config_end = offset + total
            config = dict(value=row[5], declared_interfaces=row[4], attributes=row[7], max_power_raw=row[8], interfaces=[])
            configs.append(config)
            interface = None
        elif kind == 4:
            if config is None or length < 9:
                raise ValueError("interface outside configuration or truncated")
            interface = dict(number=row[2], alternate=row[3], declared_endpoints=row[4], interface_class=row[5], subclass=row[6], protocol=row[7], endpoints=[])
            config["interfaces"].append(interface)
        elif kind == 5:
            if interface is None or length < 7:
                raise ValueError("endpoint outside interface or truncated")
            interface["endpoints"].append(dict(
                address=f"{row[2]:02x}", direction="IN" if row[2] & 128 else "OUT",
                transfer_type=("control", "isochronous", "bulk", "interrupt")[row[3] & 3],
                max_packet_size_raw=int.from_bytes(row[4:6], "little"), interval=row[6]))
        elif config is None:
            raise ValueError("descriptor outside configuration")
        offset = end
    if config_end is not None and offset != config_end:
        raise ValueError("incomplete configuration")
    if len(configs) != device["configuration_count"]:
        raise ValueError("configuration count mismatch")
    for conf in configs:
        keys = [(i["number"], i["alternate"]) for i in conf["interfaces"]]
        if len(keys) != len(set(keys)):
            raise ValueError("duplicate interface alternate setting")
        if len({i["number"] for i in conf["interfaces"]}) != conf["declared_interfaces"]:
            raise ValueError("interface count mismatch")
        for iface in conf["interfaces"]:
            if len(iface["endpoints"]) != iface["declared_endpoints"]:
                raise ValueError("endpoint count mismatch")
    return dict(device=device, configurations=configs)


def _text(path):
    return path.read_text(encoding="utf-8", errors="replace").strip()


def scan_devices(root=SYSFS_ROOT, include_other=False):
    if not root.is_dir():
        raise UsbError("USB sysfs is unavailable")
    rows = []
    for path in sorted(root.iterdir()):
        if not (path / "idVendor").is_file():
            continue
        try:
            vid = int(_text(path / "idVendor"), 16)
            if not include_other and vid != NOKIA_VID:
                continue
            pid = int(_text(path / "idProduct"), 16)
            bus, address = int(_text(path / "busnum")), int(_text(path / "devnum"))
            row = dict(selector=f"{bus:03d}:{address:03d}", sysfs_name=path.name, vid=f"{vid:04x}", pid=f"{pid:04x}", source="linux-sysfs-cache", mode_hint=PID_HINTS.get(pid, "unknown") if vid == NOKIA_VID else "non-Nokia")
            for field in ("manufacturer", "product"):
                if (path / field).is_file():
                    row[field] = _text(path / field)
            rows.append(row)
        except FileNotFoundError:
            continue
        except (OSError, ValueError) as exc:
            raise UsbError(f"cannot inspect {path.name}: {exc}") from exc
    return rows


def inspect_device(selector, root=SYSFS_ROOT):
    bus, address = parse_selector(selector)
    canonical = f"{bus:03d}:{address:03d}"
    rows = [r for r in scan_devices(root) if r["selector"] == canonical]
    if len(rows) != 1:
        raise UsbError("nokia device not found or ambiguous")
    row = rows[0]
    path = root / row["sysfs_name"]
    try:
        tree = descriptor_tree((path / "descriptors").read_bytes())
        if (tree["device"]["vid"], tree["device"]["pid"]) != (row["vid"], row["pid"]):
            raise UsbError("device identity changed during inspection")
        drivers = []
        for iface in sorted(root.glob(path.name + ":*")):
            driver = iface / "driver"
            drivers.append(dict(interface=iface.name, driver=driver.resolve().name if driver.is_symlink() else None))
    except (OSError, ValueError) as exc:
        raise UsbError(f"cached descriptor read failed: {exc}") from exc
    return dict(row, descriptors=tree, bound_interfaces=drivers,
                usb_requests_sent=0, state_changing_operations=False)

def _bind(lib, name, args, result):
    fn = getattr(lib, name)
    fn.argtypes, fn.restype = args, result
    return fn

def _library():
    name = find_library("usb-1.0")
    if not name:
        raise UsbError("libusb-1.0 not found")
    try:
        lib = C.CDLL(name)
        pointer = C.c_void_p
        _bind(lib, "libusb_init", [C.POINTER(pointer)], C.c_int)
        _bind(lib, "libusb_exit", [pointer], None)
        _bind(lib, "libusb_get_device_list", [pointer, C.POINTER(C.POINTER(pointer))], C.c_ssize_t)
        _bind(lib, "libusb_free_device_list", [C.POINTER(pointer), C.c_int], None)
        _bind(lib, "libusb_get_bus_number", [pointer], C.c_uint8)
        _bind(lib, "libusb_get_device_address", [pointer], C.c_uint8)
        _bind(lib, "libusb_open", [pointer, C.POINTER(pointer)], C.c_int)
        _bind(lib, "libusb_close", [pointer], None)
        _bind(lib, "libusb_control_transfer", [pointer, C.c_uint8, C.c_uint8, C.c_uint16, C.c_uint16, C.POINTER(C.c_ubyte), C.c_uint16, C.c_uint], C.c_int)
        return lib
    except (OSError, AttributeError) as exc:
        raise UsbError(f"cannot load libusb: {exc}") from exc

def probe_descriptor(selector, root=SYSFS_ROOT, library=None):
    snapshot = inspect_device(selector, root)
    bus, address = parse_selector(snapshot["selector"])
    lib = library if library is not None else _library()
    ctx, handle = C.c_void_p(), C.c_void_p()
    devices = C.POINTER(C.c_void_p)()
    if lib.libusb_init(C.byref(ctx)) < 0:
        raise UsbError("libusb initialization failed")
    try:
        count = lib.libusb_get_device_list(ctx, C.byref(devices))
        if count < 0:
            raise UsbError(f"libusb enumeration failed ({count})")
        try:
            matches = [devices[i] for i in range(count) if lib.libusb_get_bus_number(devices[i]) == bus and lib.libusb_get_device_address(devices[i]) == address]
            if len(matches) != 1:
                raise UsbError("device disappeared or selector is ambiguous")
            status = lib.libusb_open(matches[0], C.byref(handle))
            if status < 0:
                hint = " (permission denied)" if status == -3 else ""
                raise UsbError(f"libusb open failed ({status}){hint}")
            try:
                buffer = (C.c_ubyte * 18)()
                size = lib.libusb_control_transfer(handle, 0x80, 6, 0x0100, 0, buffer, 18, 1000)
                if size != 18:
                    raise UsbError(f"GET_DESCRIPTOR failed or short response ({size}); no retry")
                raw = bytes(buffer)
                decoded = device_descriptor(raw)
                if (decoded["vid"], decoded["pid"]) != (snapshot["vid"], snapshot["pid"]):
                    raise UsbError("device identity changed")
                return dict(selector=snapshot["selector"], source="live-standard-USB-IN", request=dict(bmRequestType=0x80, bRequest=6, wValue=0x0100, wIndex=0, wLength=18, timeout_ms=1000), device=decoded, raw_hex=raw.hex(), usb_requests_sent=1, state_changing_operations=False, firmware_compatibility_verified=False)
            finally:
                lib.libusb_close(handle)
        finally:
            lib.libusb_free_device_list(devices, 1)
    finally:
        lib.libusb_exit(ctx)
        