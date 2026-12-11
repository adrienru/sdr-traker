import * as satellite from "satellite.js";

export const EARTH_RADIUS_KM = 6371;
export const SPEED_OF_LIGHT_KM_S = 299792.458;
export const DEGREES_TO_RADIANS = Math.PI / 180;

const ISS_TLE = [
  "1 25544U 98067A   26343.90563013  .00007536  00000-0  14076-3 0  9997",
  "2 25544  51.6298 150.4438 0007257 113.1141 247.0613 15.49811391598996",
];

export function haversineDistance(lat1, lon1, lat2, lon2) {
  const radians = DEGREES_TO_RADIANS;
  const deltaLat = Math.sin(((lat2 - lat1) * radians) / 2) ** 2;
  const deltaLon = Math.sin(((lon2 - lon1) * radians) / 2) ** 2;
  const arc =
    deltaLat +
    Math.cos(lat1 * radians) * Math.cos(lat2 * radians) * deltaLon;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(arc));
}

export function coverageRadius(altitudeKm, minimumElevationDegrees) {
  const elevation = minimumElevationDegrees * DEGREES_TO_RADIANS;
  return (
    EARTH_RADIUS_KM *
    (Math.acos(
      (EARTH_RADIUS_KM * Math.cos(elevation)) /
        (EARTH_RADIUS_KM + altitudeKm),
    ) -
      elevation)
  );
}

export async function loadSatellite(catalogNumber, tle = {}) {
  const line1 = tle.tle_line1?.trim();
  const line2 = tle.tle_line2?.trim();
  if (Boolean(line1) !== Boolean(line2)) {
    throw new Error("El TLE guardado está incompleto");
  }
  if (line1 && line2) {
    if (
      !line1.startsWith(`1 ${catalogNumber}`) ||
      !line2.startsWith(`2 ${catalogNumber}`)
    ) {
      throw new Error("El TLE guardado no coincide con el NORAD ID");
    }
    return {
      satrec: satellite.twoline2satrec(line1, line2),
      source: "Base de datos",
    };
  }

  const response = await fetch(
    `https://celestrak.org/NORAD/elements/gp.php?CATNR=${encodeURIComponent(catalogNumber)}&FORMAT=tle`,
  );
  if (!response.ok) {
    throw new Error(`CelesTrak respondió HTTP ${response.status}`);
  }

  const lines = (await response.text()).trim().split(/\r?\n/);
  if (lines.length < 3) {
    throw new Error("CelesTrak no devolvió un TLE completo");
  }
  return {
    satrec: satellite.twoline2satrec(lines[1].trim(), lines[2].trim()),
    source: "CelesTrak",
  };
}

export function loadFallbackSatellite(catalogNumber) {
  if (catalogNumber !== "25544") return null;
  return {
    satrec: satellite.twoline2satrec(ISS_TLE[0], ISS_TLE[1]),
    source: "TLE de respaldo",
  };
}

export function positionAt(satrec, date) {
  const propagated = satellite.propagate(satrec, date);
  if (!propagated.position) return null;

  const gmst = satellite.gstime(date);
  const geodetic = satellite.eciToGeodetic(propagated.position, gmst);
  return {
    latitude: satellite.degreesLat(geodetic.latitude),
    longitude: satellite.degreesLong(geodetic.longitude),
    altitudeKm: geodetic.height,
    eci: propagated.position,
    ecef: satellite.eciToEcf(propagated.position, gmst),
  };
}

export function lookAnglesAt(satrec, date, receiver) {
  const position = positionAt(satrec, date);
  if (!position) return null;

  const geodetic = {
    latitude: receiver.lat * DEGREES_TO_RADIANS,
    longitude: receiver.lon * DEGREES_TO_RADIANS,
    height: 0.01,
  };
  const look = satellite.ecfToLookAngles(geodetic, position.ecef);
  return {
    azimuth: look.azimuth,
    elevation: look.elevation / DEGREES_TO_RADIANS,
  };
}

export function pathForReceiver(satrec, receiver, now) {
  const past = [];
  const future = [];
  for (let seconds = -600; seconds <= 1800; seconds += 20) {
    const date = new Date(now.getTime() + seconds * 1000);
    const look = lookAnglesAt(satrec, date, receiver);
    if (!look || look.elevation < 0) continue;

    const radius = (50 * (90 - look.elevation)) / 90;
    const point = [
      (radius * Math.sin(look.azimuth)).toFixed(1),
      (-radius * Math.cos(look.azimuth)).toFixed(1),
    ].join(",");
    (seconds <= 0 ? past : future).push(point);
  }
  return [past.join(" "), future.join(" ")];
}

export function dopplerForReceiver(satelliteEcf, nextSatelliteEcf, receiver, rxHz, txHz) {
  const geodetic = {
    latitude: receiver.lat * DEGREES_TO_RADIANS,
    longitude: receiver.lon * DEGREES_TO_RADIANS,
    height: 0.01,
  };
  const observer = satellite.geodeticToEcf(geodetic);
  const range = (point) =>
    Math.hypot(
      point.x - observer.x,
      point.y - observer.y,
      point.z - observer.z,
    );
  const radialRatio = nextSatelliteEcf
    ? (range(nextSatelliteEcf) - range(satelliteEcf)) /
      SPEED_OF_LIGHT_KM_S
    : 0;
  return {
    rxOffsetHz: -rxHz * radialRatio,
    txOffsetHz: txHz * radialRatio,
  };
}

export function groundTrackSegments(satrec, start, end, stepMs = 30_000) {
  const segments = [];
  let segment = [];
  let previousLongitude = null;

  for (let timestamp = start; timestamp <= end; timestamp += stepMs) {
    const position = positionAt(satrec, new Date(timestamp));
    if (!position) continue;

    if (
      previousLongitude !== null &&
      Math.abs(position.longitude - previousLongitude) > 180
    ) {
      if (segment.length) segments.push(segment);
      segment = [];
    }
    segment.push([position.latitude, position.longitude]);
    previousLongitude = position.longitude;
  }
  if (segment.length) segments.push(segment);
  return segments;
}
