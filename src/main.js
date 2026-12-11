import L from "leaflet";
import "leaflet/dist/leaflet.css";
import "./styles.css";
import {
  coverageRadius,
  groundTrackSegments,
  haversineDistance,
  loadFallbackSatellite,
  loadSatellite,
  lookAnglesAt,
  positionAt,
} from "./orbit.js";
import {
  compatibleSdrChannels,
  preferredSdrChannels,
} from "./sdr.js";
import { createReceiverCard, updateReceiverCard } from "./receiver-card.js";

const OBSERVER = { lat: -5.09, lon: -81.11 };
const byId = (id) => document.getElementById(id);
const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (character) => {
    const entities = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return entities[character];
  });
const map = L.map("map", { worldCopyJump: true }).setView(
  [OBSERVER.lat, OBSERVER.lon],
  2,
);
const cartoApiKey = import.meta.env.VITE_CARTO_API_KEY?.trim();
if (cartoApiKey) {
  L.tileLayer(
    `https://basemaps.cartocdn.com/rastertiles/dark_all/{z}/{x}/{y}{r}.png?key=${encodeURIComponent(cartoApiKey)}`,
    {
      maxZoom: 8,
      attribution:
        '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, © <a href="https://carto.com/attribution/">CARTO</a>',
    },
  ).addTo(map);
} else {
  const mapStatus = byId("map-status");
  mapStatus.textContent =
    "Configura VITE_CARTO_API_KEY en .env para cargar el mapa.";
  mapStatus.hidden = false;
}
L.circleMarker([OBSERVER.lat, OBSERVER.lon], { radius: 5, color: "#f85149" })
  .addTo(map)
  .bindTooltip("OA1ENL");
const satelliteMarker = L.circleMarker([0, 0], {
  radius: 7,
  color: "#58a6ff",
  fillOpacity: 1,
}).addTo(map);
const coverageCircle = L.circle([0, 0], {
  radius: 1,
  color: "#58a6ff",
  weight: 1,
  fillOpacity: 0.08,
}).addTo(map);
const trackLayer = L.layerGroup().addTo(map);

let satrec = null;
let currentCatalogNumber = null;
let selectedSatellite = null;
let selectedChannel = null;
let selectedReceiverTypes = new Set();
let tleRequestNumber = 0;
let receivers = [];
const satelliteChoices = new Map();
let lastTrackUpdate = 0;
let satelliteCoordinates = null;
let forced = false;
let allMuted = false;
const distances = new Map();
const openReceivers = new Map();

async function checkDatabase() {
  const status = byId("db-status");
  try {
    const response = await fetch("/api/health");
    const result = await response.json();
    if (!response.ok || result.status !== "ok") {
      throw new Error(result.message ?? "No se pudo conectar");
    }
    status.textContent = `BD: conectada (${result.database})`;
    status.className = "connected";
  } catch (error) {
    status.textContent = "BD: sin conexión";
    status.className = "disconnected";
    status.title = `${error.message}. Revisa las variables MYSQL_* del archivo .env y el acceso al servidor.`;
  }
}

function openReceiver(receiver, frequencyHz, mode, distanceKm, manual = false) {
  if (openReceivers.has(receiver.key)) return;
  byId("empty")?.remove();
  const card = createReceiverCard(receiver, frequencyHz, mode, distanceKm);
  if (allMuted) card.setMuted(true);
  byId("grid").appendChild(card);
  openReceivers.set(receiver.key, card);
  if (manual) pinReceiver(card);
}

function pinReceiver(card) {
  if (card.manual) return;
  card.manual = true;
  card.classList.add("pin");
  const closeButton = document.createElement("button");
  closeButton.textContent = "✕";
  closeButton.title = "Cerrar este SDR";
  closeButton.addEventListener("click", () => removeReceiver(card.receiver.key));
  card.querySelector(".buttons").appendChild(closeButton);
}

function removeReceiver(key) {
  const card = openReceivers.get(key);
  card?.destroy();
  card?.remove();
  openReceivers.delete(key);
  if (openReceivers.size === 0 && !byId("empty")) {
    const empty = document.createElement("div");
    empty.id = "empty";
    empty.textContent = "Esperando pase…";
    byId("grid").appendChild(empty);
  }
}

function closeAutomaticReceiver(key) {
  const card = openReceivers.get(key);
  if (card && (card.manual || card.classList.contains("big"))) return;
  removeReceiver(key);
}

function clearReceiverCards() {
  for (const key of [...openReceivers.keys()]) {
    const card = openReceivers.get(key);
    card?.destroy();
    card?.remove();
    openReceivers.delete(key);
  }
  if (!byId("empty")) {
    const empty = document.createElement("div");
    empty.id = "empty";
    empty.textContent = "Esperando pase…";
    byId("grid").appendChild(empty);
  }
}

function receiverViewsFor(receiver) {
  if (
    !selectedChannel ||
    !selectedReceiverTypes.has(receiver.tipo_sdr)
  ) {
    return [];
  }
  return preferredSdrChannels(receiver, selectedChannel).map((match) => ({
    ...receiver,
    key: `${receiver.id}:${match.nodeChannel.id}`,
    name: receiver.nombre,
    channelName: match.nodeChannel.nombre ?? match.nodeChannel.etiqueta,
    nodeChannel: match.nodeChannel,
    useWebSocket: Number(receiver.tipo_sdr_id) === 1,
    frequencyHz: match.frequencyHz,
    frequencyRole: match.frequencyRole,
  }));
}

function openManually(receiver) {
  const views = receiverViewsFor(receiver);
  if (views.length === 0) return;
  if (byId("mapbox").classList.contains("big")) byId("mapbig").click();
  for (const view of views) {
    const card = openReceivers.get(view.key);
    if (card) pinReceiver(card);
    else {
      openReceiver(
        view,
        view.frequencyHz,
        selectedChannel.modo,
        distances.get(view.key) ?? 0,
        true,
      );
    }
  }
  openReceivers
    .get(views.at(-1).key)
    ?.scrollIntoView({ block: "nearest" });
}

async function loadReceivers() {
  const response = await fetch("/api/receivers");
  const rows = await response.json();
  if (!response.ok) {
    throw new Error(rows.message ?? "No se pudo cargar la lista de SDR");
  }

  receivers = rows.map((receiver) => ({
    ...receiver,
    lat: Number(receiver.lat),
    lon: Number(receiver.lon),
    marker: null,
  }));
  selectedReceiverTypes = new Set(
    receivers.map((receiver) => receiver.tipo_sdr).filter(Boolean),
  );
  const typeOptions = byId("type-options");
  typeOptions.replaceChildren();
  for (const type of [...selectedReceiverTypes].sort((a, b) =>
    a.localeCompare(b),
  )) {
    const label = document.createElement("label");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.value = type;
    checkbox.checked = true;
    label.append(checkbox, document.createTextNode(type));
    typeOptions.appendChild(label);
  }
  for (const receiver of receivers) {
    receiver.marker = L.circleMarker([receiver.lat, receiver.lon], {
      radius: 6,
      color: receiver.color_hex || "#8b98a5",
      fillOpacity: 0.9,
    })
      .bindTooltip(`${escapeHtml(receiver.nombre)} (clic = abrir)`)
      .on("click", () => openManually(receiver));
  }
}

function populateChannelSelect(satellite, preferredChannelId) {
  const select = byId("sat-channel");
  select.replaceChildren();
  const channels = satellite?.canales ?? [];
  for (const channel of channels) {
    const option = document.createElement("option");
    option.value = String(channel.id);
    const frequencies = [
      channel.rx_hz && `RX ${Number(channel.rx_hz) / 1e6} MHz`,
      channel.tx_hz && `TX ${Number(channel.tx_hz) / 1e6} MHz`,
    ].filter(Boolean);
    option.textContent = `${channel.servicio} · ${frequencies.join(" / ") || "sin frecuencia"}`;
    select.appendChild(option);
  }

  selectedChannel =
    channels.find((channel) => String(channel.id) === preferredChannelId) ??
    channels[0] ??
    null;
  select.disabled = !selectedChannel;
  if (selectedChannel) {
    select.value = String(selectedChannel.id);
    byId("filter-status").textContent =
      "Filtra mapa y SDR por RX compatible y tipo";
  } else {
    const option = document.createElement("option");
    option.textContent = "No hay canales activos";
    select.appendChild(option);
    byId("filter-status").textContent =
      "Este satélite no tiene canales activos";
  }
}

async function selectSatellite() {
  const satellite = selectedSatellite;
  if (!satellite) return;
  const requestNumber = ++tleRequestNumber;
  currentCatalogNumber = String(satellite.norad_id);
  satrec = null;
  byId("st").textContent = "Cargando TLE…";
  try {
    const loaded = await loadSatellite(satellite.norad_id, satellite);
    if (requestNumber !== tleRequestNumber || satellite !== selectedSatellite) {
      return;
    }
    satrec = loaded.satrec;
    byId("st").dataset.source = satellite.tle_actualizado_en
      ? `${loaded.source} · ${new Date(satellite.tle_actualizado_en).toLocaleString()}`
      : loaded.source;
  } catch (error) {
    if (requestNumber !== tleRequestNumber || satellite !== selectedSatellite) {
      return;
    }
    const hasStoredTle = satellite.tle_line1 || satellite.tle_line2;
    const fallback = hasStoredTle
      ? null
      : loadFallbackSatellite(String(satellite.norad_id));
    if (!fallback) {
      byId("st").textContent = `Sin TLE: ${error.message}`;
      byId("st").className = "";
      return;
    }
    satrec = fallback.satrec;
    byId("st").dataset.source = fallback.source;
  }
  tick();
}

async function loadSatellites(refreshTle = false) {
  const response = await fetch("/api/satellites");
  const satellites = await response.json();
  if (!response.ok) {
    throw new Error(satellites.message ?? "No se pudo cargar la lista");
  }

  const select = byId("sat");
  const previousSatelliteId = select.value;
  const previousChannelId = byId("sat-channel").value;
  select.replaceChildren();
  satelliteChoices.clear();

  for (const satellite of satellites) {
    const key = String(satellite.norad_id);
    satelliteChoices.set(key, satellite);
    const option = document.createElement("option");
    option.value = key;
    option.textContent = satellite.nombre;
    select.appendChild(option);
  }

  selectedSatellite =
    satelliteChoices.get(previousSatelliteId) ?? satellites[0] ?? null;
  if (!selectedSatellite) {
    select.disabled = true;
    byId("sat-channel").disabled = true;
    byId("st").textContent = "No hay canales de satélite activos en la BD";
    populateChannelSelect(null);
    clearReceiverCards();
    return;
  }

  select.disabled = false;
  select.value = String(selectedSatellite.norad_id);
  populateChannelSelect(selectedSatellite, previousChannelId);
  if (
    previousSatelliteId !== select.value ||
    previousChannelId !== String(selectedChannel?.id ?? "")
  ) {
    clearReceiverCards();
  }
  if (
    refreshTle ||
    String(selectedSatellite.norad_id) !== currentCatalogNumber
  ) {
    await selectSatellite();
  } else {
    tick();
  }
}

function drawTrack() {
  trackLayer.clearLayers();
  if (!byId("trk").checked || !satrec) return;
  const now = Date.now();
  const paths = [
    {
      start: now - 45 * 60_000,
      end: now,
      style: { color: "#8b98a5", weight: 2, dashArray: "4 6" },
    },
    {
      start: now,
      end: now + 90 * 60_000,
      style: { color: "#58a6ff", weight: 2 },
    },
  ];
  for (const path of paths) {
    for (const segment of groundTrackSegments(satrec, path.start, path.end)) {
      L.polyline(segment, path.style).addTo(trackLayer);
    }
  }
}

function tick() {
  if (!satrec || !selectedSatellite || !selectedChannel) {
    for (const receiver of receivers) {
      if (map.hasLayer(receiver.marker)) map.removeLayer(receiver.marker);
    }
    return;
  }
  const now = new Date();
  const position = positionAt(satrec, now);
  if (!position) return;

  const rxHz = Number(selectedChannel.rx_hz) || 0;
  const txHz = Number(selectedChannel.tx_hz) || 0;
  if (!rxHz) {
    for (const receiver of receivers) {
      if (map.hasLayer(receiver.marker)) map.removeLayer(receiver.marker);
    }
    byId("filter-status").textContent =
      "Este canal no tiene una frecuencia RX para filtrar";
    return;
  }
  const mode = selectedChannel.modo;
  const minimumElevation = Number(byId("minEl").value);
  const maxWindows = Number(byId("maxWin").value);
  const radiusKm = coverageRadius(position.altitudeKm, minimumElevation);
  satelliteCoordinates = [position.latitude, position.longitude];
  satelliteMarker.setLatLng(satelliteCoordinates);
  coverageCircle.setLatLng(satelliteCoordinates).setRadius(radiusKm * 1000);

  const compatibleViews = receivers.flatMap(receiverViewsFor);
  const hasIncompleteOpenWebRxChannel = receivers.some(
    (receiver) =>
      Number(receiver.tipo_sdr_id) === 1 &&
      selectedReceiverTypes.has(receiver.tipo_sdr) &&
      compatibleSdrChannels(receiver, selectedChannel).some(
        ({ nodeChannel }) => !nodeChannel.sdr || !nodeChannel.profile_id,
      ),
  );
  const sortedReceivers = compatibleViews
    .map((receiver) => ({
      receiver,
      distanceKm: haversineDistance(
        position.latitude,
        position.longitude,
        receiver.lat,
        receiver.lon,
      ),
    }))
    .sort((a, b) => a.distanceKm - b.distanceKm);
  const inRange = sortedReceivers.filter(
    ({ distanceKm }) => forced || distanceKm <= radiusKm,
  );
  const nodeDistances = new Map();
  for (const { receiver, distanceKm } of sortedReceivers) {
    distances.set(receiver.key, distanceKm);
    if (!nodeDistances.has(receiver.id)) {
      nodeDistances.set(receiver.id, distanceKm);
    }
  }
  for (const receiver of receivers) {
    const distanceKm = nodeDistances.get(receiver.id);
    const isCompatible = distanceKm !== undefined;
    if (isCompatible && !map.hasLayer(receiver.marker)) {
      receiver.marker.addTo(map);
    } else if (!isCompatible && map.hasLayer(receiver.marker)) {
      map.removeLayer(receiver.marker);
    }
    if (isCompatible) {
      receiver.marker.setStyle({
        color: distanceKm <= radiusKm ? "#3fb950" : "#8b98a5",
      });
    }
  }

  if (Date.now() - lastTrackUpdate > 10_000) {
    lastTrackUpdate = Date.now();
    drawTrack();
  }
  if (byId("auto").checked) {
    const nearest = inRange.slice(0, maxWindows);
    const desired = new Set(nearest.map(({ receiver }) => receiver.key));
    for (const { receiver, distanceKm } of nearest) {
      openReceiver(receiver, receiver.frequencyHz, mode, distanceKm);
    }
    for (const key of openReceivers.keys()) {
      if (!desired.has(key)) closeAutomaticReceiver(key);
    }
  }

  for (const { receiver, distanceKm } of sortedReceivers) {
    const distance = openReceivers.get(receiver.key)?.querySelector(".distance");
    if (distance) distance.textContent = `${Math.round(distanceKm)} km`;
  }

  const nextDate = new Date(now.getTime() + 1000);
  const nextPosition = positionAt(satrec, nextDate);
  const settings = {
    label: `${selectedSatellite.nombre} · ${selectedChannel.servicio}`,
    mode,
    rxHz,
    txHz,
    dopplerEnabled: Boolean(selectedSatellite.doppler_habilitado),
    lookAngles: lookAnglesAt,
  };
  for (const card of openReceivers.values()) {
    updateReceiverCard(
      card,
      satrec,
      now,
      position.ecef,
      nextPosition?.ecef ?? null,
      settings,
    );
  }

  const observerDistance = haversineDistance(
    position.latitude,
    position.longitude,
    OBSERVER.lat,
    OBSERVER.lon,
  );
  byId("st").textContent = forced
    ? "MODO TEST"
    : inRange.length
      ? `¡EN RANGO! ${inRange.length} SDR`
      : "Sin SDR en rango";
  byId("st").className = forced || inRange.length ? "in" : "";
  const nearest = sortedReceivers[0];
  const compatibleNodes = new Set(
    compatibleViews.map((receiver) => receiver.id),
  ).size;
  byId("filter-status").textContent = compatibleViews.length
    ? `${compatibleNodes} SDR compatibles (${selectedChannel.servicio})${
        hasIncompleteOpenWebRxChannel ? " · canales sin perfil omitidos" : ""
      }`
    : hasIncompleteOpenWebRxChannel
      ? "Canales OpenWebRX compatibles sin SDR/perfil configurados"
      : "Ningún SDR recibe la frecuencia RX de este canal";
  byId("info").innerHTML =
    `<b>${escapeHtml(settings.label)}</b> · TLE: ${escapeHtml(byId("st").dataset.source ?? "—")}<br>` +
    `Lat/Lon: ${position.latitude.toFixed(2)}, ${position.longitude.toFixed(2)} · Alt ${position.altitudeKm.toFixed(0)} km<br>` +
    `Cobertura (≥${minimumElevation}°): <b>${Math.round(radiusKm)} km</b> · SDR compatibles en rango: <b>${inRange.length}</b> de ${compatibleViews.length}<br>` +
    `Distancia a ti: <b>${Math.round(observerDistance)} km</b> ${observerDistance <= radiusKm ? "✅ visible desde Paita" : ""}<br>` +
    `Más cercano: ${nearest ? `${escapeHtml(nearest.receiver.name)} (${Math.round(nearest.distanceKm)} km)` : "sin SDR compatible"}<br>` +
    `UTC ${now.toISOString().slice(11, 19)}`;
}

byId("trk").addEventListener("change", drawTrack);
byId("mapbig").addEventListener("click", () => {
  const enlarged = byId("mapbox").classList.toggle("big");
  byId("mapbig").textContent = enlarged ? "⤡" : "⛶";
  setTimeout(() => map.invalidateSize(), 50);
});
byId("mapctr").addEventListener("click", () => {
  if (satelliteCoordinates) map.setView(satelliteCoordinates, Math.max(map.getZoom(), 3));
});
byId("muteAll").addEventListener("click", () => {
  allMuted = !allMuted;
  for (const card of openReceivers.values()) card.setMuted(allMuted);
  byId("muteAll").textContent = allMuted ? "🔇 Activar sonido" : "🔊 Silenciar todo";
});
byId("force").addEventListener("click", () => {
  forced = !forced;
  byId("force").textContent = forced ? "Quitar forzado" : "Forzar abrir (test)";
  tick();
});
byId("sat").addEventListener("change", async () => {
  lastTrackUpdate = 0;
  const satellite = satelliteChoices.get(byId("sat").value);
  if (!satellite) return;
  selectedSatellite = satellite;
  populateChannelSelect(satellite);
  clearReceiverCards();
  if (String(satellite.norad_id) !== currentCatalogNumber) {
    await selectSatellite();
  } else {
    tick();
  }
});
byId("sat-channel").addEventListener("change", () => {
  selectedChannel =
    selectedSatellite?.canales.find(
      (channel) => String(channel.id) === byId("sat-channel").value,
    ) ?? null;
  clearReceiverCards();
  tick();
});
byId("type-options").addEventListener("change", (event) => {
  const checkbox = event.target;
  if (!(checkbox instanceof HTMLInputElement)) return;
  if (checkbox.checked) selectedReceiverTypes.add(checkbox.value);
  else selectedReceiverTypes.delete(checkbox.value);
  clearReceiverCards();
  tick();
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  document.querySelectorAll(".card.big .enlarge").forEach((button) => button.click());
  if (byId("mapbox").classList.contains("big")) byId("mapbig").click();
});

void Promise.all([loadReceivers(), loadSatellites()])
  .then(() => tick())
  .catch((error) => {
    byId("sat").disabled = true;
    byId("sat-channel").disabled = true;
    byId("st").textContent = `No se pudieron cargar los datos: ${error.message}`;
    byId("st").className = "";
  });
void checkDatabase();
setInterval(tick, 1000);
setInterval(() => void checkDatabase(), 60_000);
setInterval(() => {
  void loadSatellites(true).catch((error) => {
    console.error("No se pudo actualizar la lista de satélites:", error);
  });
}, 6 * 60 * 60 * 1000);
