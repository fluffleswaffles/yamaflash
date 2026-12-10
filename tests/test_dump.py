import json
from pathlib import Path
import tempfile
import unittest

from yamaflash.dump import (DumpError, Isi, READ_PP, dump_pm, dump_pp, cert_request, parse_cert_reply)


class FakeIsi:
    phone_name = "Fake E6"

    def get_count_ex(self, field):
        return {"count": 2 if field == 120 else 0, "status": 0}

    def get_count(self, field):
        return self.get_count_ex(field)["count"]

    def get_length_ex(self, field, record):
        return {"length": 4, "status": 0}

    def get_length(self, field, record):
        return self.get_length_ex(field, record)["length"]

    def read_record(self, field, record, length, offset=0, long=False):
        return bytes([field & 0xFF, record, offset & 0xFF, length])

    def read_pp(self, item):
        if item == 3:
            return None
        return item * 2

    def recover(self):
        return True


def cert_frame(blocks):
    body = b"".join(bytes([0x2C, len(block)]) + block for block in blocks)
    total = 11 + len(body)
    head = bytearray(total.to_bytes(4, "big") + b"\x01\x0e\x00\x00\xc6" + bytes([len(blocks)]))
    head[7] = (~sum(head[0:7])) & 0xFF
    frame = bytearray(head + body)
    frame.append((~sum(frame[9:])) & 0xFF)
    return bytes(frame)


class DumpTests(unittest.TestCase):
    def test_certificate_request_matches_best(self):
        frame = cert_request("NPC")
        self.assertEqual(len(frame), 26)
        self.assertEqual(frame[:4], bytes.fromhex("0000001A"))
        self.assertEqual(frame[7], 0xD4)
        self.assertEqual(frame[12:15], b"NPC")
        self.assertEqual(frame[-1], 0xE2)

    def test_certificate_reply_blocks(self):
        self.assertEqual(parse_cert_reply(cert_frame([b"abc"])), b"abc")
        self.assertEqual(parse_cert_reply(cert_frame([])), b"")
        with self.assertRaises(DumpError):
            parse_cert_reply(b"\x00" * 12)

    def test_pp_frame_matches_best_array(self):
        self.assertEqual(len(READ_PP), 20)
        self.assertEqual(READ_PP[8:13], bytes.fromhex("0502000147"))

    def test_pm_dump_writes_best_style_file_and_coverage(self):
        with tempfile.TemporaryDirectory() as tmp:
            meta = dump_pm(FakeIsi(), Path(tmp), 120, 120)
            self.assertEqual(meta["kind"], "pm")
            self.assertEqual(meta["fields"], 1)
            self.assertEqual(meta["records"], 2)
            self.assertTrue(meta["complete"])
            text = Path(meta["file"]).read_text(encoding="ascii")
            self.assertIn("[120]", text)
            self.assertIn("0=78000004", text)
            self.assertIn("1=78010004", text)
            coverage = json.loads(Path(meta["coverage"]).read_text())
            self.assertEqual(coverage["fields"][0]["captured"], 2)
            manifest = json.loads((Path(tmp) / "manifest.json").read_text())
            self.assertEqual(manifest["dumps"][0]["sha256"], meta["sha256"])

    def test_pp_dump_reads_item_zero_and_records_absent(self):
        with tempfile.TemporaryDirectory() as tmp:
            meta = dump_pp(FakeIsi(), Path(tmp), 0, 3)
            self.assertEqual(meta["kind"], "pp")
            self.assertEqual(meta["items"], 3)
            self.assertEqual(meta["absent"], 1)
            text = Path(meta["file"]).read_text(encoding="ascii").splitlines()
            self.assertEqual(text[:5], ["[Product Profile Fake E6]", "SETS 1", "ELEMENTS 3", "", "SET 1"])
            self.assertEqual(text[5:], ["0 0", "1 2", "2 4"])
            coverage = json.loads(Path(meta["coverage"]).read_text())
            self.assertEqual(coverage["absent"], [3])

    def test_short_12_byte_absent_replies_are_not_errors(self):
        isi = object.__new__(Isi)
        isi._transaction = 2
        replies = [
            bytes.fromhex("1b10002300060d0000000400"),
            bytes.fromhex("1b10002300060d2a20000400"),
            bytes.fromhex("1b10001b0006120005030200"),
        ]
        isi._send_read = lambda frame, timeout=1500: replies.pop(0)
        self.assertEqual(isi.get_count_ex(99), {"count": 0, "status": 4})
        self.assertEqual(isi.get_length_ex(308, 0), {"length": 0, "status": 4})
        self.assertIsNone(isi.read_pp(5))


if __name__ == "__main__":
    unittest.main()
