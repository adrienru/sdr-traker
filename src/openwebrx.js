import { modeMapFor } from "./sdr.js";
import {
  clampOpenWebRxFrequency,
  configMatchesOpenWebRxProfile,
  mergeOpenWebRxConfig,
  matchOpenWebRxProfile,
} from "./openwebrx-profile.js";

const IMA_INDEX_TABLE = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8];
const IMA_STEP_TABLE = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41,
  45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209,
  230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876,
  963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024,
  3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493,
  10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086,
  29794, 32767,
];

export function openWebRxSocketUrl(
  receiverId,
  channelId,
  pageUrl = globalThis.location?.href,
) {
  const id = Number(receiverId);
  const savedChannelId = Number(channelId);
  if (
    !Number.isSafeInteger(id) ||
    id < 1 ||
    !Number.isSafeInteger(savedChannelId) ||
    savedChannelId < 1
  ) {
    throw new Error("El ID del receptor o canal OpenWebRX no es válido");
  }
  if (!pageUrl) {
    throw new Error("No se pudo determinar el origen seguro de la aplicación");
  }
  const url = new URL(pageUrl);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("La aplicación debe usar HTTP o HTTPS");
  }
  const protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${url.host}/api/openwebrx/${id}/${savedChannelId}/ws`;
}

function profileValue(channel) {
  if (!channel.sdr || !channel.profile_id) {
    throw new Error("El canal OpenWebRX no tiene SDR y perfil configurados");
  }
  return `${channel.sdr}|${channel.profile_id}`;
}

function mappedMode(receiver, channel, requestedMode) {
  const modes = modeMapFor(receiver);
  return String(
    modes[String(requestedMode).toUpperCase()] ??
      channel.modo_defecto ??
      requestedMode,
  ).toLowerCase();
}

function modePassband(mode) {
  if (mode === "wfm") return [-75000, 75000];
  if (mode === "am" || mode === "sam") return [-5000, 5000];
  if (mode === "usb") return [300, 3000];
  if (mode === "lsb") return [-3000, -300];
  return [-6000, 6000];
}

export class OpenWebRxClient {
  constructor(receiver, channel, { onState = () => {} } = {}) {
    this.receiver = receiver;
    this.channel = channel;
    this.onState = onState;
    this.targetProfile = profileValue(channel);
    this.profileRequested = false;
    this.profileReady = false;
    this.dspStarted = false;
    this.currentFrequency = null;
    this.currentMode = null;
    this.audioContext = null;
    this.gain = null;
    this.muted = false;
    this.nextAudioTime = 0;
    this.audioRate = 12000;
    this.audioCompression = "none";
    this.codec = {
      phase: 0,
      syncIndex: 0,
      syncBytes: [],
      stepIndex: 0,
      predictor: 0,
      step: 0,
      syncCounter: 0,
    };
    this.syncWord = [83, 89, 78, 67];

    const url = openWebRxSocketUrl(receiver.id, channel.id);
    if (typeof WebSocket !== "function") {
      throw new Error("Este navegador no soporta WebSocket");
    }

    this.socket = new WebSocket(url);
    this.socket.binaryType = "arraybuffer";
    this.socket.addEventListener("open", () => this.handleOpen());
    this.socket.addEventListener("message", (event) => this.handleMessage(event));
    this.socket.addEventListener("error", () => {
      this.setState("Error de conexión WebSocket");
    });
    this.socket.addEventListener("close", (event) => {
      if (this.destroyed) return;
      this.setState(
        event.code === 1000
          ? "Conexión OpenWebRX cerrada normalmente"
          : `OpenWebRX cerró la conexión (${event.code})${
              event.reason ? `: ${event.reason}` : ""
            }`,
      );
    });
    this.setState("Conectando con OpenWebRX…");
  }

  setState(message) {
    this.onState(message);
  }

  send(message) {
    if (this.socket.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  handleOpen() {
    this.socket.send("SERVER DE CLIENT client=openwebrx.js type=receiver");
    this.send({
      type: "connectionproperties",
      params: { output_rate: this.audioRate, hd_output_rate: 48000 },
    });
    this.setState("Esperando perfiles OpenWebRX…");
  }

  handleMessage(event) {
    if (typeof event.data !== "string") {
      this.handleBinary(event.data);
      return;
    }
    if (event.data.startsWith("CLIENT DE SERVER")) return;

    let message;
    try {
      message = JSON.parse(event.data);
    } catch (error) {
      this.setState(`Mensaje OpenWebRX no válido: ${error.message}`);
      return;
    }

    if (message.type === "profiles") {
      this.selectProfile(message.value);
    } else if (message.type === "config") {
      this.handleConfig(message.value);
    }
  }

  selectProfile(profiles) {
    if (!Array.isArray(profiles)) {
      this.setState("OpenWebRX devolvió una lista de perfiles no válida");
      return;
    }
    const match = matchOpenWebRxProfile(profiles, this.channel);
    if (!match.profile) {
      this.setState(
        match.ambiguous
          ? `El profile_id ${this.channel.profile_id} coincide con varios perfiles`
          : `No se encontró el perfil ${this.targetProfile}`,
      );
      return;
    }
    this.requestedProfileId = match.profileId;
    if (
      configMatchesOpenWebRxProfile(
        this.config ?? {},
        this.requestedProfileId,
        this.channel,
      )
    ) {
      this.profileRequested = true;
      this.profileReady = true;
      this.audioCompression = this.config.audio_compression ?? "none";
      this.setState(`Perfil activo: ${match.profile.name}; sintonizando canal…`);
      this.applyTune(true);
      return;
    }
    this.profileRequested = this.send({
      type: "selectprofile",
      params: { profile: this.requestedProfileId },
    });
    if (this.profileRequested) {
      this.setState(`Cargando perfil: ${match.profile.name}`);
    }
  }

  handleConfig(config) {
    if (!config || typeof config !== "object") return;
    this.config = mergeOpenWebRxConfig(this.config, config);
    if (this.profileRequested && !this.profileReady) {
      if (
        !configMatchesOpenWebRxProfile(
          this.config,
          this.requestedProfileId,
          this.channel,
        )
      ) {
        this.setState("Esperando que OpenWebRX cargue el perfil seleccionado…");
        return;
      }
      this.audioCompression = this.config.audio_compression ?? "none";
      this.profileReady = true;
      this.setState("Perfil cargado; sintonizando canal…");
      this.applyTune(true);
    }
  }

  tune(frequencyHz, mode) {
    this.pendingMode = mappedMode(this.receiver, this.channel, mode);
    const tuning = clampOpenWebRxFrequency(
      Number(frequencyHz),
      this.channel,
      this.config?.center_freq ?? this.channel.center_freq_hz,
      this.config?.samp_rate ?? this.channel.sample_rate_hz,
    );
    if (!tuning.allowed) {
      this.setState("La frecuencia solicitada está fuera del rango del canal");
      return false;
    }
    this.pendingFrequency = tuning.clampedFrequencyHz;
    this.pendingWasClamped = tuning.clamped;
    if (!this.profileReady) return true;
    return this.applyTune(!this.dspStarted);
  }

  applyTune(start) {
    const mode = this.pendingMode;
    const tuning = clampOpenWebRxFrequency(
      this.pendingFrequency,
      this.channel,
      this.config?.center_freq ?? this.channel.center_freq_hz,
      this.config?.samp_rate ?? this.channel.sample_rate_hz,
    );
    if (!tuning.allowed) {
      this.setState("La frecuencia solicitada está fuera del rango del perfil");
      return false;
    }

    const frequencyHz = tuning.clampedFrequencyHz;
    const frequencyWasClamped = this.pendingWasClamped || tuning.clamped;
    const centerHz = tuning.centerHz;
    const offsetFrequency = Math.round(frequencyHz - centerHz);
    if (start) {
      const [lowCut, highCut] = modePassband(mode);
      this.send({
        type: "dspcontrol",
        params: {
          low_cut: lowCut,
          high_cut: highCut,
          offset_freq: offsetFrequency,
          mod: mode,
          squelch_level: -150,
        },
      });
      this.send({ type: "dspcontrol", action: "start" });
      this.dspStarted = true;
    } else if (
      frequencyHz !== this.currentFrequency ||
      mode !== this.currentMode
    ) {
      this.send({
        type: "dspcontrol",
        params: { offset_freq: offsetFrequency, mod: mode },
      });
    }
    this.currentFrequency = frequencyHz;
    this.currentMode = mode;
    this.pendingFrequency = frequencyHz;
    this.pendingWasClamped = false;
    this.setState(
      frequencyWasClamped
        ? `Doppler limitado al canal: ${(frequencyHz / 1e6).toFixed(6)} MHz`
        : `Sintonizado en ${(frequencyHz / 1e6).toFixed(6)} MHz`,
    );
    return true;
  }

  async startAudio() {
    if (typeof AudioContext !== "function") {
      throw new Error("Este navegador no soporta reproducción de audio");
    }
    if (!this.audioContext) {
      this.audioContext = new AudioContext();
      this.gain = this.audioContext.createGain();
      this.gain.connect(this.audioContext.destination);
    }
    await this.audioContext.resume();
    this.gain.gain.value = this.muted ? 0 : 1;
    this.setState("Audio activo");
  }

  setMuted(muted) {
    this.muted = muted;
    if (this.gain) this.gain.gain.value = muted ? 0 : 1;
  }

  handleBinary(buffer) {
    if (!this.audioContext || this.audioContext.state !== "running") return;
    const bytes = new Uint8Array(buffer);
    if (bytes.length < 2 || bytes[0] !== 2) return;
    const payload = bytes.subarray(1);
    const samples =
      this.audioCompression === "adpcm"
        ? this.decodeAdpcm(payload)
        : this.decodePcm(payload);
    if (samples.length === 0) return;

    const audioBuffer = this.audioContext.createBuffer(
      1,
      samples.length,
      this.audioRate,
    );
    audioBuffer.copyToChannel(samples, 0);
    const source = this.audioContext.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(this.gain);
    const now = this.audioContext.currentTime;
    if (this.nextAudioTime < now || this.nextAudioTime > now + 1) {
      this.nextAudioTime = now;
    }
    source.start(this.nextAudioTime);
    this.nextAudioTime += audioBuffer.duration;
  }

  decodePcm(bytes) {
    const sampleCount = Math.floor(bytes.length / 2);
    const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2);
    const samples = new Float32Array(sampleCount);
    for (let index = 0; index < sampleCount; index += 1) {
      samples[index] = view.getInt16(index * 2, true) / 32768;
    }
    return samples;
  }

  decodeAdpcm(bytes) {
    const output = [];
    for (const byte of bytes) {
      const codec = this.codec;
      if (codec.phase === 0) {
        if (byte === this.syncWord[codec.syncIndex]) {
          codec.syncIndex += 1;
          if (codec.syncIndex === this.syncWord.length) {
            codec.syncIndex = 0;
            codec.syncBytes = [];
            codec.phase = 1;
          }
        } else {
          codec.syncIndex = 0;
        }
      } else if (codec.phase === 1) {
        codec.syncBytes.push(byte);
        if (codec.syncBytes.length === 4) {
          const view = new DataView(Uint8Array.from(codec.syncBytes).buffer);
          codec.stepIndex = Math.min(88, view.getInt16(0, true));
          codec.predictor = view.getInt16(2, true);
          codec.step = IMA_STEP_TABLE[codec.stepIndex];
          codec.syncCounter = 1000;
          codec.phase = 2;
        }
      } else {
        output.push(this.decodeNibble(byte & 0x0f) / 32768);
        output.push(this.decodeNibble(byte >>> 4) / 32768);
        if (codec.syncCounter-- === 0) {
          codec.syncIndex = 0;
          codec.phase = 0;
        }
      }
    }
    return Float32Array.from(output);
  }

  decodeNibble(nibble) {
    const codec = this.codec;
    codec.stepIndex = Math.min(
      88,
      Math.max(0, codec.stepIndex + IMA_INDEX_TABLE[nibble]),
    );
    let difference = codec.step >> 3;
    if (nibble & 1) difference += codec.step >> 2;
    if (nibble & 2) difference += codec.step >> 1;
    if (nibble & 4) difference += codec.step;
    if (nibble & 8) difference = -difference;
    codec.predictor = Math.min(
      32767,
      Math.max(-32768, codec.predictor + difference),
    );
    codec.step = IMA_STEP_TABLE[codec.stepIndex];
    return codec.predictor;
  }

  destroy() {
    this.destroyed = true;
    if (this.socket.readyState < WebSocket.CLOSING) this.socket.close();
    if (this.audioContext) void this.audioContext.close();
  }
}
