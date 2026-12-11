import test from "node:test";
import assert from "node:assert/strict";
import {
  coverageRadius,
  haversineDistance,
  loadSatellite,
} from "../src/orbit.js";
import {
  compatibleSdrChannels,
  preferredSdrChannels,
  receiverUrl,
} from "../src/sdr.js";

test("haversine distance is zero at the same coordinates", () => {
  assert.equal(haversineDistance(-5.09, -81.11, -5.09, -81.11), 0);
});

test("haversine distance handles longitudes across the date line", () => {
  const distance = haversineDistance(0, 179.5, 0, -179.5);
  assert.ok(distance > 100 && distance < 120);
});

test("coverage shrinks as the minimum elevation increases", () => {
  assert.ok(coverageRadius(400, 5) > coverageRadius(400, 30));
  assert.ok(coverageRadius(400, 0) > 0);
});

test("receiver URLs expand the SDR template and channel parameters", () => {
  assert.equal(
    receiverUrl(
      {
        url_base: "https://radio.example/",
        plantilla_url: "{base}/#freq={freq_hz},mod={modo}",
        mapa_modos: { NFM: "nfm" },
      },
      145800000,
      "NFM",
      { modo_defecto: null, param_url: "profile=2m" },
    ),
    "https://radio.example/?profile=2m#freq=145800000,mod=nfm",
  );
});

test("receiver URL expands node-specific frequency and mode parameters", () => {
  assert.equal(
    receiverUrl(
      {
        url_base: "https://radio.example",
        plantilla_url: "{base}{param}",
        mapa_modos: '{"NFM":"nbfm"}',
      },
      435880000,
      "NFM",
      {
        modo_defecto: "fm",
        param_url: "/?f={freq_khz}{modo}",
      },
    ),
    "https://radio.example/?f=435880nbfm",
  );
});

test("SDR compatibility depends on RX coverage, regardless of TX coverage", () => {
  const channels = [
    { id: 1, freq_min_hz: 300000000, freq_max_hz: 400000000 },
    { id: 2, freq_min_hz: 420000000, freq_max_hz: 440000000 },
  ];
  const satelliteChannel = {
    rx_hz: 350000000,
    tx_hz: 430000000,
  };

  assert.deepEqual(
    compatibleSdrChannels(
      { canales: channels },
      satelliteChannel,
    ).map(({ nodeChannel, frequencyRole }) => [nodeChannel.id, frequencyRole]),
    [[1, "RX"]],
  );
  assert.deepEqual(
    compatibleSdrChannels(
      { canales: channels.slice(1) },
      satelliteChannel,
    ).map(({ nodeChannel, frequencyRole }) => [nodeChannel.id, frequencyRole]),
    [],
  );
  assert.deepEqual(
    compatibleSdrChannels(
      { canales: [{ id: 3, freq_min_hz: 340000000, freq_max_hz: 360000000 }] },
      satelliteChannel,
    ),
    [
      {
        nodeChannel: {
          id: 3,
          freq_min_hz: 340000000,
          freq_max_hz: 360000000,
        },
        frequencyHz: 350000000,
        frequencyRole: "RX",
      },
    ],
  );
});

test("profile channels use their selected left and right frequency limits", () => {
  const channel = {
    id: 8,
    freq_izq_hz: 144000000,
    center_freq_hz: 145000000,
    freq_der_hz: 146000000,
    profile_id: "8",
    sdr: "3",
  };
  assert.equal(
    compatibleSdrChannels(
      { canales: [channel] },
      { rx_hz: 144000000 },
    ).length,
    1,
  );
  assert.equal(
    compatibleSdrChannels(
      { canales: [channel] },
      { rx_hz: 146000001 },
    ).length,
    0,
  );
});

test("OpenWebRX picks one compatible default profile, then the nearest center", () => {
  const channels = [
    {
      id: 1,
      freq_izq_hz: 144000000,
      center_freq_hz: 145010000,
      freq_der_hz: 146000000,
      sample_rate_hz: 2000000,
      sdr: "1",
      profile_id: "near",
      es_defecto: 0,
    },
    {
      id: 2,
      freq_izq_hz: 144000000,
      center_freq_hz: 145500000,
      freq_der_hz: 146000000,
      sample_rate_hz: 2000000,
      sdr: "1",
      profile_id: "default-far",
      es_defecto: 1,
    },
    {
      id: 3,
      freq_izq_hz: 144000000,
      center_freq_hz: 145200000,
      freq_der_hz: 146000000,
      sample_rate_hz: 2000000,
      sdr: "1",
      profile_id: "default-near",
      es_defecto: 1,
    },
    {
      id: 4,
      freq_izq_hz: 144000000,
      center_freq_hz: 145000001,
      freq_der_hz: 146000000,
      sample_rate_hz: 2000000,
      sdr: "",
      profile_id: null,
      es_defecto: 1,
    },
  ];
  assert.deepEqual(
    preferredSdrChannels(
      { tipo_sdr_id: 1, canales: channels },
      { rx_hz: 145000000 },
    ).map(({ nodeChannel }) => nodeChannel.id),
    [3],
  );
});

test("satellite loading prefers a complete matching TLE from the database", async () => {
  const loaded = await loadSatellite("25544", {
    tle_line1:
      "1 25544U 98067A   26343.90563013  .00007536  00000-0  14076-3 0  9997",
    tle_line2:
      "2 25544  51.6298 150.4438 0007257 113.1141 247.0613 15.49811391598996",
  });

  assert.equal(loaded.source, "Base de datos");
  assert.ok(loaded.satrec);
});

test("satellite loading rejects incomplete or mismatched database TLEs", async () => {
  await assert.rejects(
    loadSatellite("25544", { tle_line1: "1 25544..." }),
    /incompleto/,
  );
  await assert.rejects(
    loadSatellite("25544", {
      tle_line1: "1 40931U ...",
      tle_line2: "2 40931 ...",
    }),
    /no coincide/,
  );
});
