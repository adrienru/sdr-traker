import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { WebSocket, WebSocketServer } from "ws";
import {
  attachOpenWebRxRelay,
  isAllowedOpenWebRxMessage,
  openWebRxUpstreamUrl,
} from "../server/openwebrx-relay.js";

test("the relay maps configured HTTP and HTTPS receivers to their WebSocket endpoints", () => {
  assert.equal(
    openWebRxUpstreamUrl("http://radio.example/openwebrx/?ignored=1"),
    "ws://radio.example/openwebrx/ws/",
  );
  assert.equal(
    openWebRxUpstreamUrl("https://radio.example/"),
    "wss://radio.example/ws/",
  );
  assert.throws(() => openWebRxUpstreamUrl("ftp://radio.example"));
  assert.throws(() =>
    openWebRxUpstreamUrl("http://user:password@radio.example"),
  );
});

test("the WSS relay uses the active saved profile before forwarding tuning", async (context) => {
  const upstreamServer = createServer();
  const upstreamWebSocketServer = new WebSocketServer({
    server: upstreamServer,
  });
  let resolveTuneMessage;
  const receivedTune = new Promise((resolve) => {
    resolveTuneMessage = resolve;
  });
  upstreamWebSocketServer.on("connection", (socket) => {
    socket.on("message", (data, isBinary) => {
      if (isBinary) return;
      const message = data.toString();
      if (message.startsWith("SERVER DE CLIENT")) {
        socket.send(
          JSON.stringify({
            type: "config",
            value: { center_freq: 145000000 },
          }),
        );
        socket.send(
          JSON.stringify({
            type: "config",
            value: { samp_rate: 2000000 },
          }),
        );
        socket.send(
          JSON.stringify({
            type: "config",
            value: { sdr_id: "3", profile_id: "8" },
          }),
        );
        socket.send(
          JSON.stringify({ type: "profiles", value: [{ id: "3|8" }] }),
        );
      } else {
        const parsed = JSON.parse(message);
        if (parsed.type === "dspcontrol") {
          resolveTuneMessage(parsed);
        }
      }
    });
  });
  upstreamServer.listen(0, "127.0.0.1");
  await once(upstreamServer, "listening");
  const upstreamPort = upstreamServer.address().port;

  const appServer = createServer();
  const pool = {
    execute: async (_query, parameters) => {
      assert.deepEqual(parameters, [12, 4]);
      return [
        [
          {
            url_base: `http://127.0.0.1:${upstreamPort}/`,
            sdr: "3",
            profile_id: "8",
            freq_izq_hz: 144000000,
            center_freq_hz: 145000000,
            freq_der_hz: 146000000,
            sample_rate_hz: 2000000,
          },
        ],
      ];
    },
  };
  const closeRelay = attachOpenWebRxRelay(appServer, pool);
  appServer.listen(0, "127.0.0.1");
  await once(appServer, "listening");
  const appPort = appServer.address().port;

  context.after(async () => {
    closeRelay();
    await new Promise((resolve) => appServer.close(resolve));
    upstreamWebSocketServer.close();
    await new Promise((resolve) => upstreamServer.close(resolve));
  });

  const client = new WebSocket(
    `ws://127.0.0.1:${appPort}/api/openwebrx/12/4/ws`,
    { headers: { Origin: `http://127.0.0.1:${appPort}` } },
  );
  const receivedProfiles = new Promise((resolve, reject) => {
    client.on("message", (data) => {
      const message = JSON.parse(data.toString());
      if (message.type === "profiles") resolve(message);
    });
    client.on("error", reject);
  });
  await once(client, "open");
  client.send("SERVER DE CLIENT client=openwebrx.js type=receiver");
  const profileList = await receivedProfiles;
  assert.equal(profileList.value[0].id, "3|8");
  client.send(
    JSON.stringify({
      type: "dspcontrol",
      params: { offset_freq: 1000001, mod: "nfm" },
    }),
  );
  assert.deepEqual(await receivedTune, {
    type: "dspcontrol",
    params: { offset_freq: 1000000, mod: "nfm" },
  });

  const closed = once(client, "close");
  client.send(
    JSON.stringify({
      type: "selectprofile",
      params: { profile: "other|profile" },
    }),
  );
  const [code] = await closed;
  assert.equal(code, 1008);
});

test("the relay permits only the saved profile and tuning inside its band", () => {
  const channel = {
    freq_izq_hz: 144000000,
    center_freq_hz: 145000000,
    freq_der_hz: 146000000,
    sample_rate_hz: 2000000,
  };
  const allowed = (message) =>
    isAllowedOpenWebRxMessage(
      Buffer.from(JSON.stringify(message)),
      false,
      channel,
      "3|8",
    );

  assert.equal(
    isAllowedOpenWebRxMessage(
      Buffer.from("SERVER DE CLIENT client=openwebrx.js type=receiver"),
      false,
      channel,
      "3|8",
    ),
    true,
  );
  assert.equal(
    allowed({ type: "selectprofile", params: { profile: "3|8" } }),
    true,
  );
  assert.equal(
    allowed({ type: "selectprofile", params: { profile: "3|9" } }),
    false,
  );
  assert.equal(
    allowed({
      type: "dspcontrol",
      params: { offset_freq: 500000, mod: "nfm" },
    }),
    true,
  );
  assert.equal(
    allowed({
      type: "dspcontrol",
      params: { offset_freq: 1200000, mod: "nfm" },
    }),
    false,
  );
  assert.equal(
    isAllowedOpenWebRxMessage(
      Buffer.from(
        JSON.stringify({
          type: "dspcontrol",
          params: { offset_freq: 350000, mod: "nfm" },
        }),
      ),
      false,
      {
        freq_izq_hz: 6850000,
        center_freq_hz: 7100000,
        freq_der_hz: 7350000,
        sample_rate_hz: 500000,
      },
      "3|8",
      7000000,
      500000,
    ),
    true,
  );
  assert.equal(
    allowed({ type: "dspcontrol", action: "start" }),
    true,
  );
  assert.equal(allowed({ type: "admin", params: {} }), false);
  assert.equal(
    isAllowedOpenWebRxMessage(
      Buffer.from("binary"),
      true,
      channel,
      "3|8",
    ),
    false,
  );
});
