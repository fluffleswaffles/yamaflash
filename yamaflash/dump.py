import argparse
import hashlib
import json
import os
import signal
import subprocess
import time
from pathlib import Path

VID = 0x0421

PHONE_NAME = bytes.fromhex("1B00101B0006000100150100")
GET_BLOCK = bytearray.fromhex("1B0010230006000D000E0000")
GET_LEN = bytearray.fromhex("1B001023000A000D000C000000050000")
GET_REC = bytearray.fromhex(
    "1B0010230012000D01040000000000000000000000")
GET_REC_LONG = bytearray.fromhex(
    "1B0010230012000D010400000000000000000000000400")
READ_PP = bytearray.fromhex("1B00101B000E0012050200014708010100000000")

KNOWN_PIPES = ((0x0F, 0x08, 0x8B), (0x11, 0x09, 0x8D), (0x11, 0x09, 0x8C))


class DumpError(RuntimeError):
    pass

ADL_CHK = bytes.fromhex("00000012001000DD00000001010000000001")
ADL_SEL = bytes.fromhex("0000000B011000E36700FF")
ADL_ROOT = bytes.fromhex("0000000E011000E06001290100D4")
CERT_BASE = bytes.fromhex("0000001A0110000262042B0D" + "00" * 14)
CERT_KEYS = ("NPC", "CCC", "HWC", "R&D", "VARIANT", "PARTNERC", "MDM_KEYS")
CERT_ROWS = tuple(list(CERT_KEYS) + [key + "_2nd" for key in CERT_KEYS])


def _frame_crc(data) -> int:
    return (~sum(data)) & 0xFF


def cert_request(name: str) -> bytes:
    frame = bytearray(CERT_BASE)
    frame[0:4] = len(frame).to_bytes(4, "big")
    frame[7] = _frame_crc(frame[0:7])
    raw = name.encode("ascii")
    if len(raw) > 13:
        raise DumpError("certificate name is longer than 13 bytes")
    frame[12:12 + len(raw)] = raw
    frame[-1] = _frame_crc(frame[9:-1])
    return bytes(frame)


def parse_simbaflash_log(path: Path) -> dict:
    """Extract certificate replies from a simbaflash phase-machine log."""
    import re
    key = None
    certs = {}
    for line in Path(path).read_text(encoding="utf-8", errors="replace").splitlines():
        if line.startswith("OUT") and "0000001a" in line and "bytes=" in line:
            try:
                frame = bytes.fromhex(line.split("bytes=", 1)[1].strip())
            except ValueError:
                continue
            if len(frame) >= 15:
                name = frame[12:].split(b"\x00", 1)[0].decode("latin1")
                if name in CERT_ROWS:
                    key = name
        elif "IN ans ch='m' len=4141" in line and "bytes=" in line:
            try:
                reply = bytes.fromhex(line.split("bytes=", 1)[1].strip())
            except ValueError:
                continue
            if key is None:
                continue
            try:
                certs[key] = parse_cert_reply(reply)
            except DumpError:
                continue
    return certs


def cert_stem(name: str) -> str:
    base = name[:-4] if name.endswith("_2nd") else name
    suffix = "_2nd" if name.endswith("_2nd") else ""
    return base.replace("R&D", "R_AND_D") + suffix


def parse_cert_reply(reply: bytes) -> bytes:
    if len(reply) < 11:
        raise DumpError("short certificate reply")
    total = int.from_bytes(reply[0:4], "big")
    if total != len(reply):
        raise DumpError("certificate reply length mismatch")
    if reply[4:7] != b"\x01\x0e\x00":
        raise DumpError("unexpected certificate reply envelope")
    if reply[7] != _frame_crc(reply[0:7]):
        raise DumpError("certificate header CRC mismatch")
    if reply[8] != 0xC6:
        raise DumpError("unexpected certificate response code")
    if reply[-1] != _frame_crc(reply[9:-1]):
        raise DumpError("certificate trailer CRC mismatch")
    if reply[9] == 0:
        return b""
    out = bytearray()
    start = 10
    for _ in range(reply[9]):
        if start + 2 > len(reply) - 1 or reply[start] != 0x2C:
            raise DumpError("certificate block marker mismatch")
        size = reply[start + 1]
        if start + 2 + size > len(reply) - 1:
            raise DumpError("truncated certificate block")
        out += reply[start + 2:start + 2 + size]
        start += size + 2
    if start != len(reply) - 1:
        raise DumpError("certificate blocks do not reach the trailer")
    return bytes(out)


class Adl:
    def __init__(self, interface=None, out_ep=None, in_ep=None):
        self._core, self._util = _usb()
        self.dev = self._core.find(idVendor=VID)
        if self.dev is None:
            raise DumpError("no Nokia 0421 USB device found")
        self.interface = interface if interface is not None else 0x11
        self.out_ep = out_ep if out_ep is not None else 0x09
        self.in_ep = in_ep if in_ep is not None else 0x8C
        self.claimed = False
        self._open()

    def _open(self):
        try:
            try:
                self.dev.set_interface_altsetting(self.interface, 2)
            except Exception:
                try:
                    self.dev.set_interface_altsetting(self.interface, 1)
                except Exception:
                    pass
            self._util.claim_interface(self.dev, self.interface)
        except Exception as exc:
            raise DumpError("cannot claim ADL interface: %s" % exc) from exc
        self.claimed = True
        reply = self._xfer(ADL_CHK)
        if reply[:4] not in (bytes.fromhex("80017E00"),
                             bytes.fromhex("80106F00")):
            self.close()
            raise DumpError("phone is not in ADL flash mode")

    def _xfer(self, frame: bytes, timeout=2500):
        if not self.claimed:
            raise DumpError("ADL pipe is not open")
        try:
            self.dev.write(self.out_ep, frame, timeout=timeout)
            time.sleep(0.05)
            return bytes(self.dev.read(self.in_ep, 16384, timeout=timeout))
        except self._core.USBTimeoutError as exc:
            raise DumpError("ADL timeout") from exc
        except self._core.USBError as exc:
            raise DumpError("ADL error: %s" % exc) from exc

    def close(self):
        if self.claimed:
            try:
                self._util.release_interface(self.dev, self.interface)
            except Exception:
                pass
            try:
                self.dev.set_interface_altsetting(self.interface, 0)
            except Exception:
                pass
            self.claimed = False

    def select_asic(self):
        self._xfer(ADL_SEL)
        self._xfer(ADL_ROOT)

    def read_cert(self, name: str) -> bytes:
        return parse_cert_reply(self._xfer(cert_request(name), timeout=3000))


def capture_rpl(simbaflash: Path, kit: Path, out_dir: Path) -> dict:
    out_dir.mkdir(parents=True, exist_ok=True)
    log_path = out_dir / ("phase-%s.log" % time.strftime("%Y%m%d-%H%M%S"))
    cmd = ["stdbuf", "-oL", str(simbaflash), "flash", "--skip-uda", str(kit)]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, text=True, bufsize=1,
                            start_new_session=True)
    stopped = False
    with log_path.open("w", encoding="utf-8") as log:
        for line in proc.stdout:
            log.write(line)
            log.flush()
            if "[08] MEDIA_READOUT ADVANCED" in line:
                os.killpg(proc.pid, signal.SIGKILL)
                stopped = True
                break
            if ("[09] BACKUP_OF_RECORD ADVANCED" in line or
                    "[10] MEDIA_PROGRAM ADVANCED" in line):
                os.killpg(proc.pid, signal.SIGKILL)
                stopped = True
                break
    try:
        proc.wait(timeout=10)
    except Exception:
        pass
    if not stopped:
        raise DumpError("phase machine ended before MEDIA_READOUT")
    certs = parse_simbaflash_log(log_path)
    if not certs:
        raise DumpError("no certificates found in the phase log")
    stamp = time.strftime("%Y%m%d-%H%M%S")
    meta = dict(kind="rpl", certs={}, log=str(log_path),
                created=time.strftime("%Y-%m-%dT%H:%M:%S"))
    for name, data in certs.items():
        path = out_dir / ("%s.bin" % cert_stem(name))
        path.write_bytes(data)
        meta["certs"][name] = dict(size=len(data),
                                   sha256=hashlib.sha256(data).hexdigest())
    (out_dir / ("rpl-%s.json" % stamp)).write_text(
        json.dumps(meta, indent=2) + "\n", encoding="utf-8")
    return meta


def dump_rpl(adl: Adl, out_dir: Path) -> dict:
    out_dir.mkdir(parents=True, exist_ok=True)
    adl.select_asic()
    certs = {}
    empty = []
    for name in CERT_ROWS:
        data = adl.read_cert(name)
        if data:
            certs[name] = data
        else:
            empty.append(name)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    path = out_dir / ("%s_rpl.json" % stamp)
    meta = dict(kind="rpl", certs={}, empty=empty, rows=len(CERT_ROWS),
                created=time.strftime("%Y-%m-%dT%H:%M:%S"))
    for name, data in certs.items():
        meta["certs"][name] = dict(size=len(data),
                                   sha256=hashlib.sha256(data).hexdigest(),
                                   hex=data.hex())
    path.write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")
    return _finish(path, out_dir, dict(kind="rpl", certs=len(certs),
                                       empty=empty, rows=len(CERT_ROWS),
                                       phone="ADL flash mode"))


def _usb():
    try:
        import usb.core
        import usb.util
    except ImportError as exc:
        raise DumpError("pyusb is required: pip install pyusb") from exc
    return usb.core, usb.util


def _crc(frame: bytearray) -> None:
    """Apply the BEST frame CRC to one frame in place."""
    frame[7] = (~sum(frame[0:7])) & 0xFF
    frame[-1] = (~sum(frame[9:-1])) & 0xFF


class Isi:
    def __init__(self, interface=None, out_ep=None, in_ep=None):
        self._core, self._util = _usb()
        self.dev = self._core.find(idVendor=VID)
        if self.dev is None:
            raise DumpError("no Nokia 0421 USB device found")
        self.interface = interface
        self.out_ep = out_ep
        self.in_ep = in_ep
        self.claimed = False
        self._open()

    def _candidates(self):
        if self.interface is not None:
            yield self.interface, self.out_ep, self.in_ep
            return
        for item in KNOWN_PIPES:
            yield item
        try:
            cfg = self.dev.get_active_configuration()
        except Exception:
            return
        seen = {item for item in KNOWN_PIPES}
        for intf in cfg:
            eps = {ep.bEndpointAddress for ep in intf}
            for out_ep, in_ep in ((0x08, 0x8B), (0x09, 0x8D),
                                  (0x09, 0x8C), (0x02, 0x84),
                                  (0x03, 0x86), (0x04, 0x87),
                                  (0x05, 0x88), (0x06, 0x89),
                                  (0x07, 0x8A)):
                item = (intf.bInterfaceNumber, out_ep, in_ep)
                if item in seen:
                    continue
                if out_ep in eps and in_ep in eps:
                    seen.add(item)
                    yield item

    def _open(self):
        for interface, out_ep, in_ep in self._candidates():
            if out_ep is None or in_ep is None:
                continue
            try:
                try:
                    self.dev.set_interface_altsetting(interface, 1)
                except Exception:
                    pass
                self._util.claim_interface(self.dev, interface)
            except Exception:
                try:
                    self._util.release_interface(self.dev, interface)
                except Exception:
                    pass
                continue
            self.interface, self.out_ep, self.in_ep = interface, out_ep, in_ep
            self.claimed = True
            try:
                reply = self._xfer(PHONE_NAME)
            except DumpError:
                self.close()
                continue
            if reply[:3] == b"\x1b\x10\x00":
                self.phone_name = self._ascii(reply[16:])
                return
            self.close()
        raise DumpError("no ISI pipe answered PhoneName; re-plug the phone")

    def _xfer(self, frame: bytes, timeout=1500):
        if not self.claimed:
            raise DumpError("ISI pipe is not open")
        try:
            self.dev.write(self.out_ep, frame, timeout=timeout)
            time.sleep(0.05)
            return bytes(self.dev.read(self.in_ep, 16384, timeout=timeout))
        except self._core.USBTimeoutError as exc:
            self._clear_halt()
            raise DumpError("ISI timeout") from exc
        except self._core.USBError as exc:
            self._clear_halt()
            raise DumpError("ISI error: %s" % exc) from exc

    def _clear_halt(self):
        for endpoint in (self.out_ep, self.in_ep):
            try:
                self._util.clear_halt(self.dev, endpoint)
            except Exception:
                pass

    def recover(self) -> bool:
        try:
            reply = self._xfer(PHONE_NAME)
        except DumpError:
            return False
        return reply[:3] == b"\x1b\x10\x00"

    @staticmethod
    def _ascii(raw: bytes) -> str:
        return raw.split(b"\x00", 1)[0].decode("latin1", "replace")

    def _send_read(self, frame: bytearray, timeout=1500):
        return self._xfer(bytes(frame), timeout=timeout)

    def close(self):
        if self.claimed:
            try:
                self._util.release_interface(self.dev, self.interface)
            except Exception:
                pass
            try:
                self.dev.set_interface_altsetting(self.interface, 0)
            except Exception:
                pass
            self.claimed = False

    def get_count_ex(self, field: int) -> dict:
        frame = bytearray(GET_BLOCK)
        frame[10:12] = field.to_bytes(2, "big")
        reply = self._send_read(frame)
        if len(reply) < 11:
            return {"count": 0, "status": None}
        status = reply[10]
        if status == 0x04:
            return {"count": 0, "status": status}
        if status != 0:
            return {"count": 0, "status": status}
        if len(reply) < 16:
            return {"count": 0, "status": None}
        return {"count": int.from_bytes(reply[14:16], "big"), "status": 0}

    def get_count(self, field: int) -> int:
        return self.get_count_ex(field)["count"]

    def get_length_ex(self, field: int, record: int) -> dict:
        frame = bytearray(GET_LEN)
        frame[10:12] = field.to_bytes(2, "big")
        frame[12:14] = record.to_bytes(2, "big")
        reply = self._send_read(frame)
        if len(reply) < 11:
            return {"length": 0, "status": None}
        if reply[10] != 0:
            return {"length": 0, "status": reply[10]}
        if len(reply) < 20:
            return {"length": 0, "status": None}
        return {"length": int.from_bytes(reply[16:20], "big"), "status": 0}

    def get_length(self, field: int, record: int) -> int:
        return self.get_length_ex(field, record)["length"]

    def read_record(self, field: int, record: int, length: int,
                    offset: int = 0, long: bool = False) -> bytes:
        chunk = min(0x400, length)
        frame = bytearray(GET_REC_LONG if long else GET_REC)
        frame[10:12] = field.to_bytes(2, "big")
        frame[12:14] = record.to_bytes(2, "big")
        frame[16:20] = offset.to_bytes(4, "big")
        frame[20:24] = chunk.to_bytes(4, "big")
        reply = self._send_read(frame, timeout=3000)
        if len(reply) < 24 + chunk:
            raise DumpError("short PM record reply (%d < %d)" %
                            (len(reply), 24 + chunk))
        return reply[24:24 + chunk]

    def read_pp(self, item: int) -> int:
        frame = bytearray(READ_PP)
        frame[8] = self._next_transaction()
        frame[16] = item & 0xFF
        reply = self._send_read(frame, timeout=1500)
        if len(reply) < 11:
            raise DumpError("short PP reply")
        if reply[10] == 0x02:
            return None
        if reply[10] != 0:
            raise DumpError("PP status %d" % reply[10])
        if len(reply) < 18:
            raise DumpError("short PP reply")
        return reply[17]

    def _next_transaction(self) -> int:
        value = getattr(self, "_transaction", 2)
        self._transaction = (value + 1) & 0xFF
        return value


PM_SCAN_SLACK = 1024


def dump_pm(isi: Isi, out_dir: Path, start: int, stop: int,
            progress=None) -> dict:
    out_dir.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    path = out_dir / ("%s_pm.pm" % stamp)
    coverage_path = out_dir / ("%s_pm-coverage.json" % stamp)
    lines = []
    coverage = []
    fields = records = 0
    for field in range(start, stop + 1):
        try:
            info = isi.get_count_ex(field)
        except DumpError:
            if not isi.recover():
                break
            continue
        count = info["count"]
        if info["status"] != 0 or count == 0 or count > 2000:
            continue
        rows = {}
        holes = []
        errors = []
        index = 0
        limit = min(0xFFFF, count + PM_SCAN_SLACK)
        while len(rows) < count and index <= limit:
            try:
                measured = isi.get_length_ex(field, index)
            except DumpError as exc:
                errors.append({"record": index, "error": str(exc)})
                if not isi.recover():
                    break
                index += 1
                continue
            if measured["status"] != 0 or measured["length"] >= 0xF0000000:
                holes.append({"record": index, "status": measured["status"],
                              "length": measured["length"]})
                index += 1
                continue
            length = measured["length"]
            if length == 0:
                rows[index] = b""
                index += 1
                continue
            try:
                chunks = []
                offset = 0
                while offset < length:
                    left = length - offset
                    size = min(0x400, left)
                    chunks.append(isi.read_record(field, index, size, offset,
                                                  long=length > 0x400 and size == 0x400))
                    offset += size
                rows[index] = b"".join(chunks)
            except DumpError as exc:
                errors.append({"record": index, "error": str(exc)})
                if not isi.recover():
                    break
            index += 1
        if not rows:
            continue
        lines.append("[%d]" % field)
        for record in sorted(rows):
            lines.append("%d=%s" % (record, rows[record].hex()))
        fields += 1
        records += len(rows)
        coverage.append({
            "field": field, "advertised": count, "captured": len(rows),
            "complete": len(rows) == count, "holes": holes, "errors": errors,
        })
        if progress:
            progress(field, count)
    text = "\n".join(lines)
    path.write_text(text + ("\n" if text else ""), encoding="ascii")
    coverage_path.write_text(json.dumps({"kind": "pm-coverage",
                                         "fields": coverage}, indent=2) + "\n",
                             encoding="utf-8")
    missing = [row["field"] for row in coverage if not row["complete"]]
    return _finish(path, out_dir, dict(kind="pm", fields=fields,
                                       records=records,
                                       range=[start, stop],
                                       complete=not missing,
                                       missing=missing,
                                       coverage=str(coverage_path),
                                       phone=isi.phone_name))


def dump_pp(isi: Isi, out_dir: Path, first: int, last: int,
            progress=None) -> dict:
    out_dir.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    path = out_dir / ("%s_pp.pp" % stamp)
    coverage_path = out_dir / ("%s_pp-coverage.json" % stamp)
    items = {}
    absent = []
    errors = []
    for item in range(max(0, first), min(254, last) + 1):
        value = None
        for attempt in range(2):
            try:
                value = isi.read_pp(item)
                break
            except DumpError as exc:
                if attempt == 0 and isi.recover():
                    continue
                errors.append({"item": item, "error": str(exc)})
                value = False
                break
        if value is False:
            continue
        if value is None:
            absent.append(item)
            continue
        items[item] = value
        if progress:
            progress(item)
    lines = [
        "[Product Profile %s]" % isi.phone_name,
        "SETS 1",
        "ELEMENTS %d" % len(items),
        "",
        "SET 1",
    ]
    for item in sorted(items):
        lines.append("%d %d" % (item, items[item]))
    path.write_text("\n".join(lines) + "\n", encoding="ascii")
    coverage_path.write_text(json.dumps({
        "kind": "pp-coverage", "range": [max(0, first), min(254, last)],
        "present": sorted(items), "absent": absent, "errors": errors,
    }, indent=2) + "\n", encoding="utf-8")
    return _finish(path, out_dir, dict(kind="pp", items=len(items),
                                       absent=len(absent),
                                       errors=len(errors),
                                       complete=not errors,
                                       range=[max(0, first), min(254, last)],
                                       coverage=str(coverage_path),
                                       phone=isi.phone_name))


def _finish(path: Path, out_dir: Path, meta: dict) -> dict:
    raw = path.read_bytes()
    meta.update(file=str(path), size=len(raw),
                sha256=hashlib.sha256(raw).hexdigest(),
                created=time.strftime("%Y-%m-%dT%H:%M:%S"))
    manifest = out_dir / "manifest.json"
    data = []
    if manifest.is_file():
        try:
            data = json.loads(manifest.read_text(encoding="utf-8")).get("dumps", [])
        except Exception:
            data = []
    data.append(meta)
    manifest.write_text(json.dumps(dict(dumps=data), indent=2) + "\n",
                        encoding="utf-8")
    return meta


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Read-only PM/PP dump")
    sub = parser.add_subparsers(dest="kind", required=True)
    pm = sub.add_parser("pm", help="read PM fields")
    pm.add_argument("--output", type=Path, default=Path("dump"))
    pm.add_argument("--from", dest="start", type=lambda x: int(x, 0), default=0)
    pm.add_argument("--to", dest="stop", type=lambda x: int(x, 0), default=999)
    rpl = sub.add_parser("rpl", help="read RPL certificates (ADL flash mode)")
    rpl.add_argument("--output", type=Path, default=Path("dump"))
    rpl.add_argument("--interface", type=lambda x: int(x, 0))
    rpl.add_argument("--out-ep", type=lambda x: int(x, 0))
    rpl.add_argument("--in-ep", type=lambda x: int(x, 0))
    cap = sub.add_parser("rpl-capture", help="run simbaflash to ADL and save certificates")
    cap.add_argument("--output", type=Path, default=Path("dump"))
    cap.add_argument("--simbaflash", type=Path, default=Path("simbaflash"))
    cap.add_argument("--kit", type=Path, required=True)
    rplog = sub.add_parser("rpl-log", help="parse certificates from a simbaflash log")
    rplog.add_argument("log", type=Path)
    rplog.add_argument("--output", type=Path, default=Path("dump"))
    pp = sub.add_parser("pp", help="read PP items")
    pp.add_argument("--output", type=Path, default=Path("dump"))
    pp.add_argument("--from", dest="first", type=lambda x: int(x, 0), default=0)
    pp.add_argument("--to", dest="last", type=lambda x: int(x, 0), default=254)
    args = parser.parse_args(argv)
    if args.kind == "rpl-capture":
        meta = capture_rpl(args.simbaflash, args.kit, args.output)
        print(json.dumps(meta, indent=2))
        return 0
    if args.kind == "rpl-log":
        certs = parse_simbaflash_log(args.log)
        if not certs:
            raise DumpError("no certificate replies found in log")
        args.output.mkdir(parents=True, exist_ok=True)
        stamp = time.strftime("%Y%m%d-%H%M%S")
        meta = dict(kind="rpl", certs={}, created=time.strftime("%Y-%m-%dT%H:%M:%S"))
        for name, data in certs.items():
            (args.output / ("%s.bin" % cert_stem(name))).write_bytes(data)
            meta["certs"][name] = dict(size=len(data),
                                       sha256=hashlib.sha256(data).hexdigest())
        (args.output / ("%s_rpl.json" % stamp)).write_text(
            json.dumps(meta, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(meta, indent=2))
        return 0
    if args.kind == "rpl":
        adl = Adl(args.interface, args.out_ep, args.in_ep)
        try:
            meta = dump_rpl(adl, args.output)
        finally:
            adl.close()
        print(json.dumps(meta, indent=2))
        return 0
    isi = Isi()
    try:
        print("phone:", isi.phone_name)
        if args.kind == "pm":
            meta = dump_pm(isi, args.output, args.start, args.stop,
                           progress=lambda f, c: print("field %d: %d record(s)" % (f, c)))
        else:
            meta = dump_pp(isi, args.output, args.first, args.last,
                           progress=lambda i: print("item %d" % i))
    finally:
        isi.close()
    print(json.dumps(meta, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
