export function modeMapFor(receiver) {
  if (typeof receiver.mapa_modos === "string") {
    return JSON.parse(receiver.mapa_modos);
  }
  return receiver.mapa_modos ?? {};
}

function inRange(frequencyHz, nodeChannel) {
  const minimum = Number(nodeChannel.freq_izq_hz ?? nodeChannel.freq_min_hz);
  const maximum = Number(nodeChannel.freq_der_hz ?? nodeChannel.freq_max_hz);
  const center = Number(nodeChannel.center_freq_hz);
  const sampleRate = Number(nodeChannel.sample_rate_hz);
  const lower = Number.isFinite(center) && sampleRate > 0
    ? Math.max(minimum, center - sampleRate / 2)
    : minimum;
  const upper = Number.isFinite(center) && sampleRate > 0
    ? Math.min(maximum, center + sampleRate / 2)
    : maximum;
  return (
    Number.isFinite(frequencyHz) &&
    frequencyHz > 0 &&
    Number.isFinite(lower) &&
    Number.isFinite(upper) &&
    lower <= upper &&
    frequencyHz >= lower &&
    frequencyHz <= upper
  );
}

export function compatibleSdrChannels(receiver, satelliteChannel) {
  const rxHz = Number(satelliteChannel.rx_hz);

  return receiver.canales.flatMap((nodeChannel) => {
    if (inRange(rxHz, nodeChannel)) {
      return [{ nodeChannel, frequencyHz: rxHz, frequencyRole: "RX" }];
    }
    return [];
  });
}

export function preferredSdrChannels(receiver, satelliteChannel) {
  const matches = compatibleSdrChannels(receiver, satelliteChannel);
  if (Number(receiver.tipo_sdr_id) !== 1) return matches;

  return matches
    .filter(({ nodeChannel }) => nodeChannel.sdr && nodeChannel.profile_id)
    .sort((a, b) => {
      const defaultDifference =
        Number(b.nodeChannel.es_defecto) - Number(a.nodeChannel.es_defecto);
      const centerDifference =
        Math.abs(
          Number(a.nodeChannel.center_freq_hz) -
            Number(satelliteChannel.rx_hz),
        ) -
        Math.abs(
          Number(b.nodeChannel.center_freq_hz) -
            Number(satelliteChannel.rx_hz),
        );
      return (
        defaultDifference ||
        centerDifference ||
        Number(a.nodeChannel.id) - Number(b.nodeChannel.id)
      );
    })
    .slice(0, 1);
}

function appendParameter(url, parameter) {
  if (parameter.startsWith("#")) {
    const hashIndex = url.indexOf("#");
    return `${hashIndex < 0 ? url : url.slice(0, hashIndex)}${parameter}`;
  }
  if (parameter.startsWith("/")) {
    const hashIndex = url.indexOf("#");
    const base = hashIndex < 0 ? url : url.slice(0, hashIndex);
    const hash = hashIndex < 0 ? "" : url.slice(hashIndex);
    return `${base.replace(/\/+$/, "")}${parameter}${hash}`;
  }

  const query = parameter.startsWith("?") ? parameter.slice(1) : parameter;
  const hashIndex = url.indexOf("#");
  const base = hashIndex < 0 ? url : url.slice(0, hashIndex);
  const hash = hashIndex < 0 ? "" : url.slice(hashIndex);
  return `${base}${base.includes("?") ? "&" : "?"}${query}${hash}`;
}

export function receiverUrl(receiver, frequencyHz, mode, nodeChannel) {
  const base = String(receiver.url_base).replace(/\/+$/, "");
  const modes = modeMapFor(receiver);
  const mappedMode =
    modes[String(mode).toUpperCase()] ??
    nodeChannel.modo_defecto ??
    String(mode).toLowerCase();
  const values = {
    base,
    freq_hz: String(Math.round(frequencyHz)),
    freq_khz: String(frequencyHz / 1000),
    freq_mhz: String(frequencyHz / 1e6),
    modo: String(mappedMode),
  };
  const expand = (template) =>
    String(template).replace(
      /\{(base|freq_hz|freq_khz|freq_mhz|modo|param)\}/g,
      (_placeholder, key) => values[key] ?? "",
    );
  const parameter = nodeChannel.param_url ? expand(nodeChannel.param_url) : "";
  const template = String(receiver.plantilla_url);
  let url = expand(template.replaceAll("{param}", parameter));
  if (parameter && !template.includes("{param}")) {
    url = appendParameter(url, parameter);
  }

  const parsedUrl = new URL(url);
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error("La plantilla del SDR debe usar HTTP o HTTPS");
  }
  return url;
}
