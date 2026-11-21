# Yamaflash

This is a test app for flashing BB5-based phones via a web page. Mostly decompilating BEST and Phoenix. Nothing interesting here yet.

Will be used with rapuyama-linux if works.

## CLI (Python 3.10+)

```sh
python3 -m yamaflash list
python3 -m yamaflash inspect BUS:ADDRESS --json
python3 -m yamaflash probe BUS:ADDRESS --json
```

Probe works on a real E6:

```text
VID:PID 0421:032f
USB 0200, device class 02, EP0 64 bytes, configurations 1
raw: 120100020200004021042f03000101020001
usb_requests_sent: 1
```
