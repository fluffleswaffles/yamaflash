# HUGE THANKS TO [privettoli](https://github.com/privettoli) FOR MAKING THIS PROJECT POSSIBLE!!!

# Yamaflash

This is a test app for flashing BB5-based phones via a web page. Mostly decompilating BEST and Phoenix. Nothing interesting here yet.

Will be used with rapuyama-linux if works.

## Browser

```sh
npm ci
npm start
```

Open http://127.0.0.1:8080/browser/. Serve the project root, not `browser/`:
the firmware checker imports `@noble/hashes` from `node_modules/`.

On Linux, WebUSB cannot detach kernel drivers. If `claimInterface` fails,
check the selected interface with `lsusb -t` and close other apps using it
(including an MTP mount). Do not unload USB/HID drivers or unbind the USB
controller: this can take the laptop keyboard down too.

Normal E6 USB mode is not ROM mode. The ROM handshake requires `0421:0106`;
choosing an EP0 route does not switch the phone into ROM mode.

In **Firmware package (VPL)**, select a local `.vpl` and its package files.
Yamaflash checks the required images and listed DCP against the VPL CRCs
without using USB. You can enter the expected RM designator to reject a
different model's package. A matching CRC does not verify the firmware
signature, compatibility with a connected phone, or the order of writes.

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
