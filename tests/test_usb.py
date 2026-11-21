import contextlib
import ctypes as C
import io
import json
from pathlib import Path
import struct
import tempfile
import unittest
from unittest.mock import patch

from yamaflash import cli
from yamaflash.usb import (UsbError, descriptor_tree, device_descriptor, inspect_device, parse_selector, probe_descriptor, scan_devices)


DEVICE = struct.pack("<BBHBBBBHHHBBBB", 18, 1, 0x0200, 0, 0, 0, 64, 0x0421, 0x032f, 0x0100, 1, 2, 3, 1)
CONFIG = bytes.fromhex("09021900010100803209040000010806000007058102400000")


class FakeLib:
    def __init__(self, raw=DEVICE, status=18, open_status=0, enumeration_status=1):
        self.raw, self.status, self.open_status = raw, status, open_status
        self.enumeration_status = enumeration_status
        self.devices = (C.c_void_p * 1)(123)
        self.calls = []

    def libusb_init(self, out):
        out._obj.value = 1
        self.calls.append("init")
        return 0

    def libusb_exit(self, ctx):
        self.calls.append("exit")

    def libusb_get_device_list(self, ctx, out):
        C.cast(out, C.POINTER(C.POINTER(C.c_void_p)))[0] = self.devices
        return self.enumeration_status

    def libusb_free_device_list(self, devices, unref):
        self.calls.append("free")

    def libusb_get_bus_number(self, device):
        return 3

    def libusb_get_device_address(self, device):
        return 7

    def libusb_open(self, device, out):
        out._obj.value = 2
        self.calls.append("open")
        return self.open_status

    def libusb_close(self, handle):
        self.calls.append("close")

    def libusb_control_transfer(self, handle, request_type, request, value, index, buffer, length, timeout):
        self.calls.append((request_type, request, value, index, length, timeout))
        C.memmove(buffer, self.raw, min(len(self.raw), length))
        return self.status


class UsbTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.device = self.root / "3-2"
        self.device.mkdir()
        for field, value in dict(idVendor="0421", idProduct="032f", busnum="3", devnum="7", manufacturer="Nokia", product="E6-00").items():
            (self.device / field).write_text(value)
        (self.device / "descriptors").write_bytes(DEVICE + CONFIG)
        (self.device / "serial").write_text("DO NOT DISCLOSE")

    def test_cached_inspect_never_loads_libusb_or_exposes_serial(self):
        with patch("yamaflash.usb._library") as library:
            result = inspect_device("3:7", self.root)
            library.assert_not_called()
        self.assertEqual(result["usb_requests_sent"], 0)
        self.assertNotIn("DO NOT DISCLOSE", json.dumps(result))
        self.assertEqual(result["descriptors"]["device"]["pid"], "032f")
        endpoint = result["descriptors"]["configurations"][0]["interfaces"][0]["endpoints"][0]
        self.assertEqual((endpoint["address"], endpoint["direction"], endpoint["transfer_type"]), ("81", "IN", "bulk"))
        self.assertFalse(result["state_changing_operations"])

    def test_selectors_and_non_nokia_guard(self):
        self.assertEqual(parse_selector("003:007"), (3, 7))
        for value in ("", "3", "../3:7", "000:007", "003:128", "999:1", "1:1:1", "-1:1"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                parse_selector(value)
        (self.device / "idVendor").write_text("1234")
        self.assertEqual(scan_devices(self.root), [])
        self.assertEqual(len(scan_devices(self.root, include_other=True)), 1)
        with self.assertRaises(UsbError):
            probe_descriptor("3:7", self.root, FakeLib())

    def test_live_probe_is_exactly_one_fixed_standard_in_request(self):
        library = FakeLib()
        result = probe_descriptor("3:7", self.root, library)
        self.assertEqual(result["raw_hex"], DEVICE.hex())
        self.assertEqual(result["usb_requests_sent"], 1)
        self.assertEqual(library.calls, ["init", "open", (0x80, 6, 0x100, 0, 18, 1000),
                                        "close", "free", "exit"])
        self.assertFalse(result["firmware_compatibility_verified"])

    def test_probe_failures_release_resources_and_do_not_retry(self):
        for status in (0, 17, -3, -7, -9):
            library = FakeLib(status=status)
            with self.subTest(status=status), self.assertRaises(UsbError):
                probe_descriptor("3:7", self.root, library)
            self.assertEqual(library.calls[-3:], ["close", "free", "exit"])
            self.assertEqual(sum(isinstance(call, tuple) for call in library.calls), 1)
        library = FakeLib(open_status=-3)
        with self.assertRaisesRegex(UsbError, "permission"):
            probe_descriptor("3:7", self.root, library)
        self.assertEqual(library.calls, ["init", "open", "free", "exit"])
        library = FakeLib(enumeration_status=-1)
        with self.assertRaisesRegex(UsbError, "enumeration"):
            probe_descriptor("3:7", self.root, library)
        self.assertEqual(library.calls, ["init", "exit"])

    def test_changed_device_identity_rejected(self):
        raw = bytearray(DEVICE)
        raw[8] ^= 1
        library = FakeLib(raw=bytes(raw))
        with self.assertRaisesRegex(UsbError, "identity changed"):
            probe_descriptor("3:7", self.root, library)
        self.assertEqual(library.calls[-3:], ["close", "free", "exit"])

    def test_cached_descriptor_boundaries(self):
        for raw in (b"", DEVICE[:-1], DEVICE + CONFIG[:-1], DEVICE + CONFIG + b"\0", DEVICE + b"\0\x02", DEVICE + CONFIG[:9] + b"\x00\x04"):
            with self.subTest(raw=raw.hex()), self.assertRaises(ValueError):
                descriptor_tree(raw)
        for at, replacement in ((2, 8), (2, 255), (4, 2), (13, 2), (9, 1)):
            config = bytearray(CONFIG)
            config[at] = replacement
            with self.subTest(at=at), self.assertRaises(ValueError):
                descriptor_tree(DEVICE + config)
        with self.assertRaises(ValueError):
            device_descriptor(DEVICE + b"\0")

    def test_cli_has_no_state_changing_commands(self):
        for command in ("flash", "erase", "boot", "reset", "control", "reboot"):
            with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as error:
                cli.main([command])
            self.assertEqual(error.exception.code, 2)
        with (patch("yamaflash.cli.scan_devices", return_value=[]),
              contextlib.redirect_stdout(io.StringIO()) as output):
            self.assertEqual(cli.main(["list", "--json"]), 0)
        self.assertEqual(json.loads(output.getvalue())["usb_requests_sent"], 0)


if __name__ == "__main__":
    unittest.main()
