import test from "node:test";
import assert from "node:assert/strict";
import { OpenWebRxClient, openWebRxSocketUrl } from "../src/openwebrx.js";
import {
  configMatchesOpenWebRxProfile,
  mergeOpenWebRxConfig,
  matchOpenWebRxProfile,
} from "../src/openwebrx-profile.js";

test("OpenWebRX WebSocket URL uses the secure same-origin relay", () => {
  assert.equal(
    openWebRxSocketUrl(42, 8, "https://app.example/tracker/"),
    "wss://app.example/api/openwebrx/42/8/ws",
  );
  assert.equal(
    openWebRxSocketUrl(42, 8, "http://localhost:3000/"),
    "ws://localhost:3000/api/openwebrx/42/8/ws",
  );
});

test("OpenWebRX refuses channels without a saved SDR profile", () => {
  assert.throws(
    () =>
      new OpenWebRxClient(
        { id: 1, url_base: "http://radio.example" },
        { id: 9, sdr: null, profile_id: null },
      ),
    /no tiene SDR y perfil configurados/,
  );
});

test("profile matching falls back to one unique saved profile ID", () => {
  assert.deepEqual(
    matchOpenWebRxProfile(
      [{ id: "1|735bac72|19bd123b", name: "2m" }],
      { sdr: "SDR-2|another-value", profile_id: "19bd123b" },
    ),
    {
      profileId: "1|735bac72|19bd123b",
      profile: { id: "1|735bac72|19bd123b", name: "2m" },
      ambiguous: false,
    },
  );
  assert.equal(
    matchOpenWebRxProfile(
      [{ id: "1|19bd123b" }, { id: "2|19bd123b" }],
      { sdr: "SDR-2", profile_id: "19bd123b" },
    ).ambiguous,
    true,
  );
});

test("the client waits for the selected profile config, not an earlier profile", () => {
  const channel = { center_freq_hz: 7100000 };
  assert.equal(
    configMatchesOpenWebRxProfile(
      { sdr_id: "sdrplay", profile_id: "40m", center_freq: 7100000, samp_rate: 500000 },
      "sdrplay|40m",
      channel,
    ),
    true,
  );
  assert.equal(
    configMatchesOpenWebRxProfile(
      { center_freq: 3675000, samp_rate: 500000 },
      "sdrplay|40m",
      channel,
    ),
    false,
  );
  assert.equal(
    configMatchesOpenWebRxProfile(
      {
        sdr_id: "sdrplay",
        profile_id: "40m",
        center_freq: 3675000,
        samp_rate: 500000,
      },
      "sdrplay|40m",
      channel,
    ),
    false,
  );
  const firstProfile = {
    sdr_id: "sdrplay",
    profile_id: "60m",
    center_freq: 5350000,
    samp_rate: 500000,
  };
  assert.deepEqual(
    mergeOpenWebRxConfig(firstProfile, { profile_id: "40m" }),
    { profile_id: "40m" },
  );
  assert.deepEqual(
    mergeOpenWebRxConfig(
      mergeOpenWebRxConfig(firstProfile, { profile_id: "40m" }),
      { center_freq: 7100000, samp_rate: 500000 },
    ),
    {
      profile_id: "40m",
      center_freq: 7100000,
      samp_rate: 500000,
    },
  );
});

test("OpenWebRX reuses an already active profile and tunes only within its channel", () => {
  const originalWebSocket = globalThis.WebSocket;
  const originalLocation = Object.getOwnPropertyDescriptor(
    globalThis,
    "location",
  );
  class FakeWebSocket {
    static OPEN = 1;
    static CLOSING = 2;
    static instances = [];

    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.listeners = new Map();
      this.sent = [];
      FakeWebSocket.instances.push(this);
    }

    addEventListener(type, listener) {
      this.listeners.set(type, listener);
    }

    send(message) {
      this.sent.push(message);
    }

    close() {
      this.readyState = 3;
    }

    dispatch(type, data) {
      this.listeners.get(type)?.({ data });
    }
  }

  globalThis.WebSocket = FakeWebSocket;
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { href: "https://app.example/" },
  });
  try {
    const states = [];
    const client = new OpenWebRxClient(
      {
        id: 11,
        url_base: "https://radio.example",
        mapa_modos: { NFM: "nfm" },
      },
      {
        id: 8,
        freq_izq_hz: 144000000,
        center_freq_hz: 145000000,
        freq_der_hz: 146000000,
        sample_rate_hz: 2000000,
        sdr: "3",
        profile_id: "8",
      },
      { onState: (message) => states.push(message) },
    );
    const socket = FakeWebSocket.instances.at(-1);
    socket.readyState = FakeWebSocket.OPEN;
    socket.dispatch("open");
    client.tune(145500000, "NFM");
    socket.dispatch(
      "message",
      JSON.stringify({
        type: "config",
        value: { center_freq: 145000000 },
      }),
    );
    socket.dispatch(
      "message",
      JSON.stringify({
        type: "config",
        value: { samp_rate: 2000000, audio_compression: "none" },
      }),
    );
    socket.dispatch(
      "message",
      JSON.stringify({
        type: "config",
        value: { sdr_id: "3", profile_id: "8" },
      }),
    );
    socket.dispatch(
      "message",
      JSON.stringify({
        type: "profiles",
        value: [{ id: "3|8", name: "2m" }],
      }),
    );
    assert.equal(
      socket.sent
        .filter((message) => message.startsWith("{"))
        .some((message) => JSON.parse(message).type === "selectprofile"),
      false,
    );
    const controls = socket.sent
      .filter((message) => message.startsWith("{"))
      .map((message) => JSON.parse(message))
      .filter((message) => message.type === "dspcontrol");
    assert.deepEqual(controls[0].params, {
      low_cut: -6000,
      high_cut: 6000,
      offset_freq: 500000,
      mod: "nfm",
      squelch_level: -150,
    });
    assert.deepEqual(controls[1], {
      type: "dspcontrol",
      action: "start",
    });

    const beforeClampedTune = socket.sent.length;
    assert.equal(client.tune(146000001, "NFM"), true);
    assert.ok(socket.sent.length > beforeClampedTune);
    assert.ok(states.some((message) => message.includes("Doppler limitado")));
    const beforeInvalidTune = socket.sent.length;
    assert.equal(client.tune(146200000, "NFM"), false);
    assert.equal(socket.sent.length, beforeInvalidTune);
    assert.ok(states.some((message) => message.includes("fuera del rango")));
    assert.deepEqual(
      [...client.decodePcm(new Uint8Array([0, 128, 255, 127]))],
      [-1, 32767 / 32768],
    );
    assert.equal(
      client.decodeAdpcm(
        new Uint8Array([83, 89, 78, 67, 0, 0, 0, 0, 17]),
      ).length,
      2,
    );
    client.destroy();
  } finally {
    globalThis.WebSocket = originalWebSocket;
    if (originalLocation) {
      Object.defineProperty(globalThis, "location", originalLocation);
    } else {
      delete globalThis.location;
    }
  }
});
