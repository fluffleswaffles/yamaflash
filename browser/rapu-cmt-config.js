export function decodeRapuCmtConfigurationResponse(data) {
  if (!(data instanceof Uint8Array)) throw new TypeError("expected C1 reply bytes");
  if (data.length < 3 || data.length > 4096 || data[0] !== 0xc1) throw new Error("not a bounded C1 configuration reply");
  const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const checksumAt = data.length - 1;
  let offset = 2;
  const flashBlocks = [], requestedAlgorithms = [], otherBlocks = [];
  for (let count = data[1]; count > 0; count--) {
    if (offset + 2 > checksumAt) throw new Error("truncated C1 subblock header");
    const tag = data[offset], length = data[offset + 1];
    offset += 2;
    if (offset + length > checksumAt) throw new Error("truncated C1 subblock value");
    const value = data.subarray(offset, offset + length);
    if (tag === 0x10 && length === 11 && value[1] === 3) {
      const field = value.subarray(3, 8);
      flashBlocks.push({
        valueHex: hex(value), bestFlashIdFieldHex: hex(field),
        bestDisplayedFlicHex: hex(field.subarray(2, 4)) + hex(field.subarray(0, 2)),
      });
    } else if (tag === 0x35) {
      if (!length) throw new Error("algorithm block has no ASIC selector");
      requestedAlgorithms.push({ asic: value[0], labelBytesHex: hex(value.subarray(1)) });
    } else {
      otherBlocks.push({ tag, valueHex: hex(value) });
    }
    offset += length;
  }
  if (offset !== checksumAt) throw new Error("C1 subblock count does not match reply length");
  if ((data.subarray(1).reduce((sum, byte) => sum + byte, 0) & 255) !== 255) throw new Error("C1 checksum mismatch");
  return { flashBlocks, requestedAlgorithms, otherBlocks,
    offlineOnly: true, phoenixDescriptorVerified: false,
    liveFlashIdVerified: false, uploadAuthorized: false };
}
