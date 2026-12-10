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

On Windows, Chrome WebUSB can only open USB devices bound to Microsoft's
`WinUSB` driver. Even when Nokia PC Suite, Ovi Suite, or Phoenix is closed,
Windows still binds Nokia's Connectivity Cable Driver (`nmwcd`) or `usbccgp`,
and `0421:0106` boot mode only stays connected for about 3 seconds (too short
for manual driver tools). Run `browser/winusb.ps1` in 64-bit Windows PowerShell
as Administrator before connecting or flashing:

```powershell
.\browser\winusb.ps1
```

The script generates a signed local WinUSB INF/CAT package using built-in
Windows APIs, pre-installs WinUSB for both normal mode and `0421:0106` boot
mode, and discards the signing private key immediately. If old Nokia signed
drivers still take priority during the 3-second `0421:0106` window, run
`.\browser\winusb.ps1 -RemoveNokiaDrivers`. To revert everything cleanly, run
`.\browser\winusb.ps1 -Uninstall`.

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
