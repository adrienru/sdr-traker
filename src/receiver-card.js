import {
  DEGREES_TO_RADIANS,
  dopplerForReceiver,
  pathForReceiver,
} from "./orbit.js";
import { OpenWebRxClient } from "./openwebrx.js";
import { receiverUrl } from "./sdr.js";

const formatMHz = (frequencyHz, digits = 3) =>
  (frequencyHz / 1e6).toFixed(digits);
const formatSignedKHz = (frequencyHz) =>
  `${frequencyHz < 0 ? "-" : "+"}${Math.abs(frequencyHz / 1000).toFixed(3)}`;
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

export function createReceiverCard(receiver, frequencyHz, mode, distanceKm) {
  const card = document.createElement("article");
  card.className = "card";
  card.receiver = receiver;
  const usesWebSocket = receiver.useWebSocket;
  card.url = usesWebSocket
    ? null
    : receiverUrl(receiver, frequencyHz, mode, receiver.nodeChannel);
  const channelName = receiver.channelName
    ? `<span class="channel-name">${escapeHtml(receiver.channelName)}</span> · `
    : "";
  const receiverContent = usesWebSocket
    ? `<div class="openwebrx-player">
        <span class="openwebrx-status" role="status" aria-live="polite">Iniciando OpenWebRX…</span>
        <button class="audio-start" type="button">▶ Activar audio</button>
      </div>`
    : `<iframe loading="lazy" allow="autoplay; fullscreen" title="Receptor ${escapeHtml(receiver.name)}"></iframe>`;
  card.innerHTML = `
    <h4>
      <span>${escapeHtml(receiver.name)} · ${channelName}<span class="distance">${Math.round(distanceKm)} km</span></span>
      <span class="buttons">
        <button class="mute" title="Silenciar">🔊</button>
        <button class="enlarge" title="Agrandar (Esc para salir)">⛶</button>
      </span>
    </h4>
    <div class="receiver-body">
      ${receiverContent}
      <div class="panel">
        <div class="panel-heading">
          <b class="satellite-label">🛰</b>
          <span class="look-label">Az —° · El —°</span>
          <label class="switch" title="Auto-ajuste de frecuencia (Doppler)">
            <input type="checkbox" class="auto-tune" aria-label="Autoajustar Doppler" />
            <i></i>
          </label>
          <button class="collapse" title="Expandir / achicar">▾</button>
        </div>
        <div class="panel-body">
          <svg class="polar" viewBox="-62 -62 124 124" aria-label="Vista polar del satélite">
            <circle class="grid-circle" r="50"></circle>
            <circle class="grid-circle" r="33.3"></circle>
            <circle class="grid-circle" r="16.7"></circle>
            <path class="grid-circle" d="M-50 0H50M0-50V50"></path>
            <text y="-53">N</text><text x="54" y="3">E</text>
            <text y="60">S</text><text x="-54" y="3">W</text>
            <polyline class="past-path" points=""></polyline>
            <polyline class="future-path" points=""></polyline>
            <line class="direction-line" x1="0" y1="0" x2="0" y2="0"></line>
            <circle class="satellite-dot" r="3" cx="0" cy="0"></circle>
          </svg>
          <div>
            <table>
              <thead><tr><th></th><th>fija</th><th>doppler</th><th>fija+dopp</th></tr></thead>
              <tbody>
                <tr><th>TX</th><td class="tx-fixed">—</td><td class="tx-shift">—</td><td class="tx-corrected">—</td></tr>
                <tr><th>RX</th><td class="rx-fixed">—</td><td class="rx-shift">—</td><td class="rx-corrected">—</td></tr>
              </tbody>
            </table>
            <div class="caption">MHz · kHz · MHz<br />TX = lo que transmites · RX = lo que recibes</div>
          </div>
        </div>
      </div>
    </div>`;

  const frame = card.querySelector("iframe");
  const muteButton = card.querySelector(".mute");
  const enlargeButton = card.querySelector(".enlarge");
  const panel = card.querySelector(".panel");
  const panelHeading = card.querySelector(".panel-heading");
  const autoTune = card.querySelector(".auto-tune");
  const openWebRxStatus = card.querySelector(".openwebrx-status");
  let openWebRxClient = null;
  card.frame = frame;
  card.muted = false;
  if (usesWebSocket) {
    try {
      openWebRxClient = new OpenWebRxClient(receiver, receiver.nodeChannel, {
        onState: (message) => {
          openWebRxStatus.textContent = message;
        },
      });
    } catch (error) {
      openWebRxStatus.textContent = error.message;
    }
    card.querySelector(".audio-start").addEventListener("click", async (event) => {
      const button = event.currentTarget;
      if (!openWebRxClient) return;
      button.disabled = true;
      try {
        await openWebRxClient.startAudio();
        button.textContent = "✓ Audio activo";
      } catch (error) {
        openWebRxStatus.textContent = error.message;
        button.disabled = false;
      }
    });
  } else {
    frame.src = card.url;
  }

  card.setFrequency = (nextFrequencyHz, nextMode) => {
    if (usesWebSocket) {
      return openWebRxClient?.tune(nextFrequencyHz, nextMode) ?? false;
    }
    card.url = receiverUrl(
      receiver,
      nextFrequencyHz,
      nextMode,
      receiver.nodeChannel,
    );
    if (!card.muted) frame.src = card.url;
    return true;
  };
  if (usesWebSocket && openWebRxClient) {
    card.setFrequency(frequencyHz, mode);
  }
  card.destroy = () => {
    if (usesWebSocket) openWebRxClient?.destroy();
    else if (frame) frame.src = "about:blank";
  };

  card.setMuted = (muted) => {
    card.muted = muted;
    if (usesWebSocket) openWebRxClient?.setMuted(muted);
    else frame.src = muted ? "about:blank" : card.url;
    muteButton.textContent = muted ? "🔇" : "🔊";
  };
  muteButton.addEventListener("click", () => card.setMuted(!card.muted));
  enlargeButton.addEventListener("click", () => {
    const enlarged = card.classList.toggle("big");
    enlargeButton.textContent = enlarged ? "⤡" : "⛶";
    panel.style.left = "";
    panel.style.top = "";
    panel.style.bottom = "";
  });
  card.querySelector(".collapse").addEventListener("click", () => {
    panel.classList.toggle("open");
  });

  if (receiver.tipo_sdr !== "OpenWebRX") {
    autoTune.disabled = true;
    autoTune.parentElement.title = `${receiver.tipo_sdr}: no admite re-sintonía en vivo`;
  }
  autoTune.addEventListener("change", () => {
    card.autoTune = autoTune.checked;
    card.lastFrequency = null;
  });

  panelHeading.addEventListener("pointerdown", (event) => {
    if (event.target.closest("button, label")) return;
    const bodyRect = card.querySelector(".receiver-body").getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    const offsetX = event.clientX - panelRect.left;
    const offsetY = event.clientY - panelRect.top;
    panelHeading.setPointerCapture(event.pointerId);
    panelHeading.onpointermove = (moveEvent) => {
      panel.style.left = `${Math.max(
        0,
        Math.min(
          bodyRect.width - panel.offsetWidth,
          moveEvent.clientX - offsetX - bodyRect.left,
        ),
      )}px`;
      panel.style.top = `${Math.max(
        0,
        Math.min(
          bodyRect.height - panel.offsetHeight,
          moveEvent.clientY - offsetY - bodyRect.top,
        ),
      )}px`;
      panel.style.bottom = "auto";
    };
    panelHeading.onpointerup = () => {
      panelHeading.onpointermove = null;
      panelHeading.onpointerup = null;
    };
  });
  return card;
}

export function updateReceiverCard(card, satrec, date, ecef, nextEcef, settings) {
  const receiver = card.receiver;
  const look = settings.lookAngles(satrec, date, receiver);
  if (!look) return;

  card.querySelector(".satellite-label").textContent = `🛰 ${settings.label}`;
  const lookLabel = card.querySelector(".look-label");
  lookLabel.textContent = `Az ${Math.round(look.azimuth / DEGREES_TO_RADIANS)}° · El ${look.elevation.toFixed(0)}°`;
  lookLabel.style.color = look.elevation >= 0 ? "var(--ok)" : "";

  const radius = (50 * (90 - Math.max(look.elevation, 0))) / 90;
  const x = radius * Math.sin(look.azimuth);
  const y = -radius * Math.cos(look.azimuth);
  const dot = card.querySelector(".satellite-dot");
  const line = card.querySelector(".direction-line");
  dot.setAttribute("cx", x);
  dot.setAttribute("cy", y);
  dot.style.fill = look.elevation >= 0 ? "#3fb950" : "none";
  line.setAttribute("x2", x);
  line.setAttribute("y2", y);
  line.style.visibility = look.elevation >= 0 ? "visible" : "hidden";

  if (!card.pathUpdatedAt || date.getTime() - card.pathUpdatedAt > 20_000) {
    card.pathUpdatedAt = date.getTime();
    const paths = pathForReceiver(satrec, receiver, date);
    card.querySelector(".past-path").setAttribute("points", paths[0]);
    card.querySelector(".future-path").setAttribute("points", paths[1]);
  }

  const autoTune = card.querySelector(".auto-tune");
  if (!settings.dopplerEnabled) {
    card.autoTune = false;
    autoTune.checked = false;
  }
  autoTune.disabled =
    !settings.dopplerEnabled || receiver.tipo_sdr !== "OpenWebRX";
  autoTune.parentElement.title = settings.dopplerEnabled
    ? receiver.tipo_sdr === "OpenWebRX"
      ? "Auto-ajuste de frecuencia (Doppler)"
      : `${receiver.tipo_sdr}: no admite re-sintonía en vivo`
    : "Doppler deshabilitado para este satélite";

  const doppler = settings.dopplerEnabled
    ? dopplerForReceiver(ecef, nextEcef, receiver, settings.rxHz, settings.txHz)
    : null;
  card.querySelector(".rx-fixed").textContent = settings.rxHz
    ? formatMHz(settings.rxHz)
    : "—";
  card.querySelector(".rx-shift").textContent = doppler && settings.rxHz
    ? formatSignedKHz(doppler.rxOffsetHz)
    : "—";
  card.querySelector(".rx-corrected").textContent = doppler && settings.rxHz
    ? formatMHz(settings.rxHz + doppler.rxOffsetHz, 4)
    : "—";
  if (settings.txHz) {
    card.querySelector(".tx-fixed").textContent = formatMHz(settings.txHz);
    card.querySelector(".tx-shift").textContent = doppler
      ? formatSignedKHz(doppler.txOffsetHz)
      : "—";
    card.querySelector(".tx-corrected").textContent = doppler
      ? formatMHz(settings.txHz + doppler.txOffsetHz, 4)
      : "—";
  } else {
    for (const selector of [".tx-fixed", ".tx-shift", ".tx-corrected"]) {
      card.querySelector(selector).textContent = "—";
    }
  }

  if (
    card.autoTune &&
    receiver.tipo_sdr === "OpenWebRX" &&
    doppler
  ) {
    const frequency = Math.round(
      receiver.frequencyRole === "TX"
        ? settings.txHz + doppler.txOffsetHz
        : settings.rxHz + doppler.rxOffsetHz,
    );
    if (
      card.lastFrequency === null ||
      card.lastFrequency === undefined ||
      Math.abs(frequency - card.lastFrequency) >= 500
    ) {
      if (card.setFrequency(frequency, settings.mode)) {
        card.lastFrequency = frequency;
      }
    }
  }
}
