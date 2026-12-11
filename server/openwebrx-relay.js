import { WebSocket, WebSocketServer } from "ws";
import {
  clampOpenWebRxFrequency,
  configMatchesOpenWebRxProfile,
  mergeOpenWebRxConfig,
  matchOpenWebRxProfile,
} from "../src/openwebrx-profile.js";

const MAX_CONNECTIONS_PER_CHANNEL = 8;
const MAX_TOTAL_CONNECTIONS = 64;
const MAX_MESSAGE_BYTES = 2 * 1024 * 1024;
const CONNECTION_TIMEOUT_MS = 10000;
const ALLOWED_DSP_PARAMS = new Set([
  "low_cut",
  "high_cut",
  "offset_freq",
  "mod",
  "squelch_level",
  "secondary_mod",
  "secondary_offset_freq",
]);

export function openWebRxUpstreamUrl(urlBase) {
  const url = new URL(urlBase);
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password
  ) {
    throw new Error("URL de OpenWebRX no permitida");
  }
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/ws/`;
  url.search = "";
  url.hash = "";
  return url.href;
}

export function isAllowedOpenWebRxMessage(
  data,
  isBinary,
  channel,
  profile,
  serverCenterFreqHz,
  serverSampleRateHz,
) {
  if (isBinary) return false;
  const text = data.toString();
  if (text === "SERVER DE CLIENT client=openwebrx.js type=receiver") {
    return true;
  }

  let message;
  try {
    message = JSON.parse(text);
  } catch {
    return false;
  }

  if (message.type === "connectionproperties") {
    return (
      Object.keys(message).every((key) => key === "type" || key === "params") &&
      Object.keys(message.params ?? {}).every(
        (key) => key === "output_rate" || key === "hd_output_rate",
      ) &&
      Number.isFinite(message.params?.output_rate) &&
      Number.isFinite(message.params?.hd_output_rate) &&
      message.params.output_rate >= 8000 &&
      message.params.output_rate <= 48000 &&
      message.params.hd_output_rate >= 8000 &&
      message.params.hd_output_rate <= 48000
    );
  }

  if (message.type === "selectprofile") {
    return (
      Object.keys(message).every((key) => key === "type" || key === "params") &&
      Object.keys(message.params ?? {}).every((key) => key === "profile") &&
      message.params?.profile === profile
    );
  }

  if (message.type !== "dspcontrol") return false;
  if (message.action !== undefined) {
    return (
      Object.keys(message).every((key) => key === "type" || key === "action") &&
      message.action === "start"
    );
  }
  const params = message.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return false;
  }
  if (Object.keys(message).some((key) => key !== "type" && key !== "params")) {
    return false;
  }
  if (Object.keys(params).some((key) => !ALLOWED_DSP_PARAMS.has(key))) {
    return false;
  }
  for (const key of [
    "low_cut",
    "high_cut",
    "offset_freq",
    "squelch_level",
    "secondary_offset_freq",
  ]) {
    if (key in params && !Number.isFinite(params[key])) return false;
  }
  for (const key of ["low_cut", "high_cut", "secondary_offset_freq"]) {
    if (key in params && Math.abs(params[key]) > 1000000) return false;
  }
  for (const key of ["mod", "secondary_mod"]) {
    if (
      key in params &&
      (typeof params[key] !== "string" ||
        !/^[a-z0-9_-]{1,32}$/i.test(params[key]))
    ) {
      return false;
    }
  }
  if (
    "low_cut" in params &&
    "high_cut" in params &&
    params.low_cut >= params.high_cut
  ) {
    return false;
  }
  if (
    "squelch_level" in params &&
    (params.squelch_level < -200 || params.squelch_level > 0)
  ) {
    return false;
  }
  if ("offset_freq" in params) {
    const tuning = clampOpenWebRxFrequency(
      Number(serverCenterFreqHz ?? channel.center_freq_hz) +
        params.offset_freq,
      channel,
      serverCenterFreqHz ?? channel.center_freq_hz,
      serverSampleRateHz ?? channel.sample_rate_hz,
    );
    if (!tuning.allowed) return false;
  }
  return true;
}

function rejectUpgrade(socket, status, message) {
  if (socket.destroyed) return;
  const body = `${message}\n`;
  socket.end(
    `HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}

function sameOrigin(request) {
  if (!request.headers.origin || !request.headers.host) return false;
  try {
    return new URL(request.headers.origin).host === request.headers.host;
  } catch {
    return false;
  }
}

function waitForOpen(socket) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error("Tiempo de conexión agotado")), CONNECTION_TIMEOUT_MS);
    const onOpen = () => finish();
    const onError = () => finish(new Error("No se pudo conectar con OpenWebRX"));
    const finish = (error) => {
      clearTimeout(timer);
      socket.removeListener("open", onOpen);
      socket.removeListener("error", onError);
      if (error) reject(error);
      else resolve();
    };
    socket.once("open", onOpen);
    socket.once("error", onError);
  });
}

export function attachOpenWebRxRelay(server, pool) {
  const webSocketServer = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_MESSAGE_BYTES,
    perMessageDeflate: false,
  });
  const activeByChannel = new Map();
  let activeTotal = 0;

  server.on("upgrade", (request, socket, head) => {
    let requestUrl;
    try {
      requestUrl = new URL(request.url, "http://localhost");
    } catch {
      return;
    }
    if (!requestUrl.pathname.startsWith("/api/openwebrx/")) return;

    void (async () => {
      if (!sameOrigin(request)) {
        rejectUpgrade(socket, 403, "Origen no permitido");
        return;
      }
      const match = requestUrl.pathname.match(
        /^\/api\/openwebrx\/([1-9]\d*)\/([1-9]\d*)\/ws\/?$/,
      );
      if (!match) {
        rejectUpgrade(socket, 404, "Canal OpenWebRX no encontrado");
        return;
      }
      const receiverId = Number(match[1]);
      const channelId = Number(match[2]);
      const connectionKey = `${receiverId}:${channelId}`;
      const channelCount = activeByChannel.get(connectionKey) ?? 0;
      if (
        channelCount >= MAX_CONNECTIONS_PER_CHANNEL ||
        activeTotal >= MAX_TOTAL_CONNECTIONS
      ) {
        rejectUpgrade(socket, 503, "Límite de conexiones OpenWebRX alcanzado");
        return;
      }
      activeByChannel.set(connectionKey, channelCount + 1);
      activeTotal += 1;
      let released = false;
      const releaseSlot = () => {
        if (released) return;
        released = true;
        const remaining = (activeByChannel.get(connectionKey) ?? 1) - 1;
        if (remaining === 0) activeByChannel.delete(connectionKey);
        else activeByChannel.set(connectionKey, remaining);
        activeTotal -= 1;
      };

      let upstream;
      let upgraded = false;
      socket.once("close", () => {
        if (upgraded) return;
        upstream?.terminate();
        releaseSlot();
      });

      try {
        const [rows] = await pool.execute(
          `SELECT n.url_base, b.sdr, b.profile_id, b.freq_izq_hz,
                  b.center_freq_hz, b.freq_der_hz, b.sample_rate_hz
           FROM nodos_mapa AS n
           INNER JOIN chanel_bar_satelite AS b ON b.nodo_id = n.id
           WHERE n.id = ? AND b.id = ?
             AND n.tipo_sdr_id = 1 AND n.activo = 1`,
          [receiverId, channelId],
        );
        const row = rows[0];
        if (!row || !row.sdr || !row.profile_id) {
          releaseSlot();
          rejectUpgrade(socket, 404, "Perfil OpenWebRX no disponible");
          return;
        }

        upstream = new WebSocket(openWebRxUpstreamUrl(row.url_base), {
          maxPayload: MAX_MESSAGE_BYTES,
          perMessageDeflate: false,
        });
        await waitForOpen(upstream);
        if (socket.destroyed) {
          upstream.close();
          releaseSlot();
          return;
        }

        webSocketServer.handleUpgrade(request, socket, head, (client) => {
          upgraded = true;
          let closing = false;
          let authorizedProfileId = null;
          let serverCenterFreqHz = null;
          let serverSampleRateHz = null;
          let lastServerCenterFreqHz = null;
          let latestServerConfig = null;
          const updateActiveProfileConfig = (config) => {
            if (
              !authorizedProfileId ||
              !configMatchesOpenWebRxProfile(
                config ?? {},
                authorizedProfileId,
                row,
              )
            ) {
              return;
            }
            const centerHz = Number(config.center_freq);
            const sampleRateHz = Number(config.samp_rate);
            if (Number.isFinite(centerHz)) serverCenterFreqHz = centerHz;
            if (Number.isFinite(sampleRateHz)) {
              serverSampleRateHz = sampleRateHz;
            }
          };
          const closeBoth = (code = 1000, reason = "Conexión cerrada") => {
            if (closing) return;
            closing = true;
            if (client.readyState === WebSocket.OPEN) client.close(code, reason);
            if (upstream.readyState === WebSocket.OPEN) upstream.close();
            releaseSlot();
          };

          client.on("message", (data, isBinary) => {
            let message = null;
            let parseError = null;
            if (!isBinary) {
              try {
                message = JSON.parse(data.toString());
              } catch (error) {
                parseError = error;
              }
            }
            if (
              !isAllowedOpenWebRxMessage(
                data,
                isBinary,
                row,
                authorizedProfileId,
                serverCenterFreqHz,
                serverSampleRateHz,
              )
            ) {
              const params = message?.params;
              const offsetFrequency = Number(params?.offset_freq);
              const centerFrequency = Number(
                serverCenterFreqHz ?? row.center_freq_hz,
              );
              const frequencyHz =
                Number.isFinite(offsetFrequency) &&
                Number.isFinite(centerFrequency)
                  ? centerFrequency + offsetFrequency
                  : null;
              const frequencyCheck =
                message?.type === "dspcontrol" &&
                Number.isFinite(offsetFrequency)
                  ? clampOpenWebRxFrequency(
                      frequencyHz,
                      row,
                      serverCenterFreqHz ?? row.center_freq_hz,
                      serverSampleRateHz ?? row.sample_rate_hz,
                    )
                  : null;
              const reason =
                message?.type === "selectprofile"
                  ? "profile_id no coincide con el perfil autorizado"
                  : frequencyCheck && !frequencyCheck.allowed
                    ? "frecuencia fuera del canal o del margen Doppler permitido"
                    : "tipo de mensaje o parámetros no permitidos";
              console.warn("OpenWebRX relay cerrará la conexión con 1008", {
                nodo_id: receiverId,
                profile_id_autorizado: authorizedProfileId,
                motivo: reason,
                mensaje: isBinary
                  ? { type: "binary" }
                  : message
                    ? {
                        type: message.type,
                        params: message.params,
                        action: message.action,
                      }
                  : {
                      texto: data.toString().slice(0, 2048),
                      error: parseError?.message,
                    },
                frecuencia_absoluta_hz: frequencyHz,
                center_freq_config_hz: serverCenterFreqHz,
                center_freq_ultimo_anunciado_hz: lastServerCenterFreqHz,
                center_freq_usado_hz: centerFrequency,
                limites_hz: {
                  freq_izq_hz: row.freq_izq_hz,
                  freq_der_hz: row.freq_der_hz,
                },
              });
              closeBoth(1008, "Control fuera del perfil autorizado");
              return;
            }
            let forwardedData = data;
            if (message?.type === "dspcontrol" && "offset_freq" in (message.params ?? {})) {
              const tuning = clampOpenWebRxFrequency(
                Number(serverCenterFreqHz ?? row.center_freq_hz) +
                  message.params.offset_freq,
                row,
                serverCenterFreqHz ?? row.center_freq_hz,
                serverSampleRateHz ?? row.sample_rate_hz,
              );
              if (tuning.clamped) {
                message.params.offset_freq = Math.round(
                  tuning.clampedFrequencyHz - tuning.centerHz,
                );
                forwardedData = JSON.stringify(message);
              }
            }
            if (upstream.readyState === WebSocket.OPEN) {
              upstream.send(forwardedData, { binary: isBinary });
            }
          });
          upstream.on("message", (data, isBinary) => {
            if (!isBinary) {
              const text = data.toString();
              if (text.startsWith("{")) {
                try {
                  const message = JSON.parse(text);
                  if (message.type === "profiles") {
                    authorizedProfileId = matchOpenWebRxProfile(
                      message.value,
                      row,
                    ).profileId;
                    updateActiveProfileConfig(latestServerConfig);
                  } else if (message.type === "config") {
                    latestServerConfig = mergeOpenWebRxConfig(
                      latestServerConfig,
                      message.value,
                    );
                    const reportedCenterHz = Number(
                      message.value?.center_freq,
                    );
                    if (Number.isFinite(reportedCenterHz)) {
                      lastServerCenterFreqHz = reportedCenterHz;
                    }
                    updateActiveProfileConfig(latestServerConfig);
                  }
                } catch (error) {
                  console.error(
                    "Mensaje de perfiles OpenWebRX no válido:",
                    error.message,
                  );
                }
              }
            }
            if (client.readyState === WebSocket.OPEN) {
              client.send(data, { binary: isBinary });
            }
          });
          client.on("close", () => closeBoth());
          client.on("error", () => closeBoth(1011));
          upstream.on("close", (code) => {
            const validCloseCode =
              (code >= 1000 &&
                code <= 1014 &&
                ![1004, 1005, 1006].includes(code)) ||
              (code >= 3000 && code <= 4999);
            const closeCode = validCloseCode ? code : 1011;
            if (client.readyState === WebSocket.OPEN) {
              client.close(closeCode, "OpenWebRX cerró la conexión");
            }
            releaseSlot();
          });
          upstream.on("error", () => closeBoth(1011));
        });
      } catch (error) {
        upstream?.terminate();
        releaseSlot();
        if (!socket.destroyed) {
          console.error("Error en relay OpenWebRX:", error.message);
          rejectUpgrade(socket, 502, "No se pudo conectar con OpenWebRX");
        }
      }
    })();
  });

  return () => {
    for (const client of webSocketServer.clients) {
      client.close(1001, "Aplicación apagándose");
    }
    webSocketServer.close();
  };
}
