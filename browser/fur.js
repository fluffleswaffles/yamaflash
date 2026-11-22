// FUR model, no USB
export class FurError extends Error {
  constructor(message) {
    super(message);
    this.name = "FurError";
  }
}
const fail = (message) => { throw new FurError(message); };
const uint = (value, max) => Number.isInteger(value) && value >= 0 && value <= max;
const bytes = (value) => {
  if (!(value instanceof Uint8Array)) throw new TypeError("frame must be Uint8Array");
};
const sum = (data) => data.reduce((total, byte) => total + byte, 0);
const states = ["idle", "waiting", "unconfirmed", "failed", "desynchronized"];
const cleanup = ["clear_buffer", "cancel_receive", "close", "reopen"];

export function inspectFurControl(frame, expectedByte1 = null) {
  bytes(frame);
  if (frame.length !== 4 || !(frame[0] & 128)) fail("expected one four-byte FUR control frame");
  if ((sum(frame.subarray(0, 3)) & 255) !== 255) fail("FUR control checksum mismatch");
  if (frame[3] !== 0) fail("unconfirmed FUR reserved byte");
  if (expectedByte1 !== null && !uint(expectedByte1, 255)) fail("expected byte1 must be a byte");
  const status = frame[0] & 127;
  return {
    status, known_status: status <= 4, status_ok: status === 0, byte1: frame[1],
    checksum_verified: true, route_matches: expectedByte1 === null ? null : frame[1] === expectedByte1,
    authenticated: false, transaction_verified: false, flash_verified: false, replay_safe: false,
  };
}

export function localFurReplyByte1(request) {
  bytes(request);
  if (request.length < 9 || (request[0] & 128)) fail("expected a nonempty FUR data frame");
  const length = new DataView(request.buffer, request.byteOffset, request.byteLength).getUint32(0);
  if (length !== request.length) fail("FUR length mismatch");
  if (request[4] !== 1 || request[6] !== 0) fail("unconfirmed FUR protocol/reserved byte");
  if ((sum(request.subarray(0, 8)) & 255) !== 255) fail("FUR header checksum mismatch");
  return request[5] & 0xf0;
}

export function furChannelTransition(state, event, receivedStatus = null) {
  if (!uint(state, 4)) fail("unsupported FUR channel state");
  if (receivedStatus !== null && !uint(receivedStatus, 127)) fail("received status must be seven bits");
  if (event !== "receive_callback" && receivedStatus !== null) fail("received status is only valid for receive_callback");
  const transitions = new Map([
    ["arm_receive", [1, [2]]], ["start_send", [3, [4]]],
    ["send_callback", [4, [1, 2]]], ["sync_receive_complete", [2, [3]]],
    ["sync_send_complete", [4, [1]]],
  ]);
  let writes, action;
  if (event === "receive_callback") {
    if (state !== 2) fail("receive callback requires a receiving channel");
    writes = receivedStatus === 1 ? [1, 2] : [3];
    action = receivedStatus === 1 ? "rearm_receive" : "schedule";
  } else {
    const transition = transitions.get(event);
    if (!transition) fail("unsupported FUR channel event");
    if (state !== transition[0]) fail("event does not match FUR channel state");
    writes = transition[1];
    action = event === "send_callback" ? "rearm_receive_and_schedule" : event;
  }
  return {
    state: writes.at(-1), state_writes: writes, action,
    operation_completed: false, transaction_verified: false, flash_verified: false, usb_requests_sent: 0,
  };
}

export function furExchangeTransition(state, event, frame = null, expectedByte1 = null) {
  if (!states.includes(state)) fail("unsupported FUR exchange state");
  if (!["start", "timeout", "io_error", "control", ...cleanup].includes(event)) fail("unsupported FUR exchange event");
  if (event !== "control" && (frame !== null || expectedByte1 !== null)) fail("control fields require a control event");
  let control = null, quarantined = false;
  if (event === "start") {
    if (state !== "idle") fail("exchange cannot start without a synchronized idle session");
    state = "waiting";
  } else if (cleanup.includes(event)) {
    if (state !== "idle" || ["close", "reopen"].includes(event)) state = "desynchronized";
  } else if (event === "timeout" || event === "io_error") {
    if (!["waiting", "unconfirmed"].includes(state)) fail("no active exchange");
    state = "desynchronized";
  } else if (state === "desynchronized" || state === "failed") {
    quarantined = true;
  } else {
    if (state !== "waiting") fail("unsolicited or duplicate control response");
    try { control = inspectFurControl(frame, expectedByte1); }
    catch (error) {
      if (!(error instanceof FurError || error instanceof TypeError)) throw error;
      state = "desynchronized";
      quarantined = true;
    }
    if (control) {
      if (expectedByte1 === null || !control.route_matches) {
        state = "desynchronized";
        quarantined = true;
      } else if (control.status === 0) state = "unconfirmed";
      else if (![1, 4].includes(control.status)) state = "failed";
    }
  }
  return {
    state, control, quarantined, retry_allowed: false,
    transaction_verified: false, flash_verified: false, usb_requests_sent: 0,
  };
}

export function furSessionControl(state, frame, sourceSession, activeSession, expectedByte1) {
  for (const value of [sourceSession, activeSession]) {
    if (!Number.isSafeInteger(value) || value < 1) fail("session generation must be a positive safe integer");
  }
  if (sourceSession !== activeSession) {
    if (!states.includes(state)) fail("unsupported FUR exchange state");
    return {
      state, quarantined: true, reason: "old_session_callback",
      wire_epoch_verified: false, transaction_verified: false, flash_verified: false,
      retry_allowed: false, usb_requests_sent: 0,
    };
  }
  return { ...furExchangeTransition(state, "control", frame, expectedByte1), wire_epoch_verified: false };
}
