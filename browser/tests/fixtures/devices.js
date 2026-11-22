export const captures = {
  e6: {
    romHex: "6007011500000000030000022600010007600c192102031104020500000010400205000000103012150026d00017ecd803446cacbe0048f2e564efcd0a1313020000141100916f75217f32081248b15c38dfc8e81b150900e693ef0dac22615b",
    modeQueryHex: "1b00106f0006001701000000",
    modeReplyHex: "1b10006f0006172801200007",
    usbHex: "120100020200004021042f030001010203010902240212010480fa09040000030601010607058102000201070501020002010705820340000109040100010202010705240010010424020f05240601020705830340000809040200020a000008070584020002ff070502020002ff09040300010202ff0905240010010424020f05240603040705850340000809040400020a00000a070586020002ff070503020002ff0904050000020800000524001001052411000110240605060708090a0b0c0d0e0f10110904060000020b000b05240010010524150001052406060709040700000a00000009040701020a000000070587020002ff070504020002ff0904080000020b000c05240010010524150001052406080909040900000a00000009040901020a000000070588020002ff070505020002ff09040a0000020b000d052400100105241500010524060a0b09040b00000a00000009040b01020a000000070589020002ff070506020002ff09040c0000020b000e052400100105241500010524060c0d09040d00000a00000009040d01020a00000007058a020002ff070507020002ff09040e000002fe000f05240001100324ab0524060e0f0424fd0009040f00000a00001009040f01020a00001107058b020002ff070508020002ff090410000002fd001205240010010524fc000105240610110424fd0009041100000a00000009041101020a00000007058c03000206070509020002ff09041102020a00000007058c020002ff070509020002ff030900",
  },
};

const decode = (value) => Uint8Array.from(value.match(/../g), (pair) => parseInt(pair, 16));
export const romIdentity = (model = "e6") => decode(captures[model].romHex);
export const modeReply = (model = "e6") => decode(captures[model].modeReplyHex);

export function symbianUsb(model = "e6") {
  const raw = decode(captures[model].usbHex);
  const configuration = { configurationValue: raw[23], interfaces: [] };
  let current;
  for (let offset = 18; offset < raw.length;) {
    const size = raw[offset], kind = raw[offset + 1], descriptor = raw.subarray(offset, offset + size);
    if (size < 2 || descriptor.length !== size) throw new Error("invalid captured usb descriptor");
    if (kind === 4) {
      let iface = configuration.interfaces.find((entry) => entry.interfaceNumber === descriptor[2]);
      if (!iface) {
        iface = { interfaceNumber: descriptor[2], alternates: [] };
        configuration.interfaces.push(iface);
      }
      current = {
        alternateSetting: descriptor[3], interfaceClass: descriptor[5],
        interfaceSubclass: descriptor[6], interfaceProtocol: descriptor[7],
        interfaceName: null, endpoints: [],
      };
      iface.alternates.push(current);
      iface.alternate ??= current;
    } else if (kind === 5) {
      current.endpoints.push({
        endpointNumber: descriptor[2] & 15, direction: descriptor[2] & 128 ? "in" : "out",
        type: ["control", "isochronous", "bulk", "interrupt"][descriptor[3] & 3],
        packetSize: descriptor[4] | descriptor[5] << 8,
      });
    }
    offset += size;
  }
  return {
    vendorId: raw[8] | raw[9] << 8, productId: raw[10] | raw[11] << 8,
    configurations: [configuration], configuration,
  };
}
