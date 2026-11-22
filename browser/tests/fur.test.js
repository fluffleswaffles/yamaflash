import assert from "node:assert/strict";
import test from "node:test";
import {
  inspectFurControl, localFurReplyByte1, furChannelTransition, furExchangeTransition, furSessionControl,
} from "../fur.js";

const control = (status, route = 0x20) => {
  const first = 0x80 | status;
  return Uint8Array.of(first, route, 255 - ((first + route) & 255), 0);
};
function dataFrame(route = 0x21, payload = [0x50, 0, 255]) {
  const bytes = new Uint8Array(8 + payload.length);
  new DataView(bytes.buffer).setUint32(0, bytes.length);
  bytes.set([1, route, 0], 4);
  bytes[7] = 255 - (bytes.slice(0, 7).reduce((s, b) => s + b, 0) & 255);
  bytes.set(payload, 8);
  return bytes;
}

test("all known status/byte1 combinations decode, but never verify flash", () => {
  for (let status = 0; status <= 4; status++) {
    for (let route = 0; route <= 255; route++) {
      const result = inspectFurControl(control(status, route), route);
      assert.equal(result.status, status);
      assert.equal(result.known_status, true);
      assert.equal(result.status_ok, status === 0);
      assert.equal(result.route_matches, true);
      for (const key of ["authenticated", "transaction_verified", "flash_verified", "replay_safe"]) {
        assert.equal(result[key], false);
      }
    }
  }
  assert.equal(inspectFurControl(control(127), 0x21).known_status, false);
  assert.equal(inspectFurControl(control(0)).route_matches, null);
  assert.equal(inspectFurControl(control(0), 0x21).route_matches, false);
  assert.equal(inspectFurControl(Uint8Array.of(0x80, 0x7f, 0, 0), 0x7f).checksum_verified, true);
  assert.equal(inspectFurControl(Uint8Array.of(0x82, 0x21, 0x5c, 0)).status, 2);
});

test("every single-bit corruption, split/concatenated frames, reserved bytes and bad expected routes fail", () => {
  const frame = control(0);
  for (let bit = 0; bit < 32; bit++) {
    const bad = frame.slice(); bad[bit >> 3] ^= 1 << (bit & 7);
    assert.throws(() => inspectFurControl(bad));
  }
  for (const data of [new Uint8Array(), frame.slice(0, 3), Uint8Array.from([...frame, ...frame])]) {
    assert.throws(() => inspectFurControl(data));
  }
  for (const expected of [true, -1, 256, 0.5, "32", NaN]) {
    assert.throws(() => inspectFurControl(frame, expected));
  }
  assert.throws(() => inspectFurControl([]), TypeError);
});

test("local reply nibble validates data framing and cannot correlate different commands", () => {
  for (let route = 0; route < 256; route++) { assert.equal(localFurReplyByte1(dataFrame(route)), route & 0xf0); }
  assert.deepEqual([0x50, 0x52, 0x54].map((op) => localFurReplyByte1(dataFrame(0x21, [op]))), [0x20, 0x20, 0x20]);
  for (const index of [0, 3, 4, 5, 6, 7]) {
    const bad = dataFrame(); bad[index] ^= 1;
    assert.throws(() => localFurReplyByte1(bad));
  }
  for (const data of [dataFrame().slice(0, -1), dataFrame(0x21, []), control(0)]) {
    assert.throws(() => localFurReplyByte1(data));
  }
  for (const [index, value] of [[4, 2], [6, 1]]) {
    const bad = dataFrame(); bad[index] = value;
    bad[7] = 255 - (bad.slice(0, 7).reduce((s, b) => s + b, 0) & 255);
    assert.throws(() => localFurReplyByte1(bad), /protocol\/reserved/);
  }
});

test("channel state cycle, status1 rearm and wrong-state failures", () => {
  let state = furChannelTransition(1, "arm_receive").state;
  assert.equal(state, 2);
  assert.deepEqual(furChannelTransition(state, "receive_callback", 1).state_writes, [1, 2]);
  state = furChannelTransition(state, "receive_callback", 0).state;
  state = furChannelTransition(state, "start_send").state;
  const result = furChannelTransition(state, "send_callback");
  assert.deepEqual(result.state_writes, [1, 2]);
  assert.equal(result.operation_completed, false);
  assert.equal(result.usb_requests_sent, 0);
  for (const [event, valid] of [["arm_receive", 1], ["start_send", 3], ["send_callback", 4], ["receive_callback", 2], ["sync_receive_complete", 2], ["sync_send_complete", 4]]) { for (let channel = 0; channel <= 4; channel++){ if (channel !== valid) { assert.throws(() => furChannelTransition(channel, event)); } } }
  assert.throws(() => furChannelTransition(true, "arm_receive"));
  assert.throws(() => furChannelTransition(2, "receive_callback", 128));
  assert.throws(() => furChannelTransition(1, "arm_receive", 0));
});

test("timeout, wrong-route, late/malformed input and cleanup never allow retry", () => {
  let state = furExchangeTransition("idle", "start").state;
  state = furExchangeTransition(state, "timeout").state;
  assert.equal(state, "desynchronized");
  for (let status = 0; status < 128; status++) {
    const result = furExchangeTransition(state, "control", control(status), 0x20);
    assert.equal(result.state, state);
    assert.equal(result.quarantined, true);
    assert.equal(result.retry_allowed, false);
  }
  for (const event of ["clear_buffer", "cancel_receive", "close", "reopen"]){ assert.equal(furExchangeTransition(state, event).state, "desynchronized"); }
  assert.throws(() => furExchangeTransition(state, "start"));
  assert.equal(furExchangeTransition(state, "control", new Uint8Array()).quarantined, true);
  for (const expected of [null, 0x21]){ assert.equal(furExchangeTransition("waiting", "control", control(0), expected).state, "desynchronized"); }
  assert.equal(furExchangeTransition("waiting", "control", Uint8Array.of(1, 2), 0x20).state, "desynchronized");
});

test("status0 remains unconfirmed, status1/4 wait, status2/3 fail", () => {
  for (const [status, expected] of [[0, "unconfirmed"], [1, "waiting"], [4, "waiting"], [2, "failed"], [3, "failed"]]) {
    const result = furExchangeTransition("waiting", "control", control(status), 0x20);
    assert.equal(result.state, expected);
    assert.equal(result.transaction_verified, false);
    assert.equal(result.flash_verified, false);
    assert.equal(result.retry_allowed, false);
  }
  assert.throws(() => furExchangeTransition("unconfirmed", "control", control(0), 0x20));
});

test("software session tokens reject stale callbacks but do not prove a fresh wire epoch", () => {
  const stale = furSessionControl("waiting", new Uint8Array(), 1, 2, 0x20);
  assert.equal(stale.state, "waiting");
  assert.equal(stale.reason, "old_session_callback");
  assert.equal(stale.quarantined, true);
  const current = furSessionControl("waiting", control(0), 2, 2, 0x20);
  assert.equal(current.state, "unconfirmed");
  assert.equal(current.wire_epoch_verified, false);
  for (const generation of [0, -1, true, 1.5, Number.MAX_SAFE_INTEGER + 1]){ assert.throws(() => furSessionControl("waiting", control(0), generation, 2, 0x20)); }
});

test("nonzero byte offsets and returned arrays never alias input or subsequent transitions", () => {
  const raw = Uint8Array.of(99, ...control(0), 99);
  assert.equal(inspectFurControl(raw.subarray(1, 5)).status, 0);
  const data = dataFrame(), backing = new Uint8Array(data.length + 3);
  backing.set(data, 3);
  assert.equal(localFurReplyByte1(backing.subarray(3)), 0x20);
  const result = furChannelTransition(4, "send_callback");
  result.state_writes.fill(99);
  assert.deepEqual(furChannelTransition(4, "send_callback").state_writes, [1, 2]);
});
