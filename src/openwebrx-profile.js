export const MAX_DOPPLER_CLAMP_HZ = 100000;

export function mergeOpenWebRxConfig(previous, update) {
  if (!update || typeof update !== "object" || Array.isArray(update)) {
    return previous ?? {};
  }

  const identityFields = ["sdr_id", "profile_id"];
  const identityChanged = identityFields.some(
    (field) =>
      update[field] != null &&
      previous?.[field] != null &&
      String(update[field]) !== String(previous[field]),
  );
  const identityCleared = identityFields.some(
    (field) => Object.hasOwn(update, field) && update[field] == null,
  );

  return {
    ...(identityChanged || identityCleared ? {} : previous),
    ...update,
  };
}

export function matchOpenWebRxProfile(profiles, channel) {
  if (!Array.isArray(profiles)) return { profileId: null, ambiguous: false };
  const savedProfileId = String(channel.profile_id ?? "");
  const requestedProfileId = `${channel.sdr}|${savedProfileId}`;
  const ids = profiles.map((profile) => ({
    id: String(profile.id),
    profile,
  }));
  const exact = ids.find(
    ({ id }) => id === requestedProfileId || id === savedProfileId,
  );
  if (exact) return { profileId: exact.id, profile: exact.profile, ambiguous: false };

  const matches = ids.filter(({ id }) => id.split("|").at(-1) === savedProfileId);
  if (matches.length === 1) {
    return {
      profileId: matches[0].id,
      profile: matches[0].profile,
      ambiguous: false,
    };
  }
  return { profileId: null, ambiguous: matches.length > 1 };
}

export function configMatchesOpenWebRxProfile(config, profileId, channel) {
  const centerHz = Number(config.center_freq);
  const sampleRateHz = Number(config.samp_rate);
  const expectedCenterHz = Number(channel.center_freq_hz);
  if (
    !Number.isFinite(centerHz) ||
    !Number.isFinite(sampleRateHz) ||
    sampleRateHz <= 0 ||
    !Number.isFinite(expectedCenterHz)
  ) {
    return false;
  }

  const centerMatchesChannel = Math.abs(centerHz - expectedCenterHz) <= 1000;
  if (!centerMatchesChannel) return false;

  const hasProfileIdentity =
    config.sdr_id != null || config.profile_id != null;
  if (hasProfileIdentity) {
    const activeProfileIds = [];
    if (config.sdr_id != null && config.profile_id != null) {
      activeProfileIds.push(`${config.sdr_id}|${config.profile_id}`);
    }
    if (config.profile_id != null) {
      activeProfileIds.push(String(config.profile_id));
    }
    return activeProfileIds.includes(profileId);
  }

  return true;
}

export function clampOpenWebRxFrequency(
  frequencyHz,
  channel,
  centerFrequencyHz = channel.center_freq_hz,
  sampleRateHz = channel.sample_rate_hz,
) {
  const centerHz = Number(centerFrequencyHz);
  const sampleHz = Number(sampleRateHz);
  const leftHz = Number(channel.freq_izq_hz);
  const rightHz = Number(channel.freq_der_hz);
  const lowerHz = Math.max(leftHz, centerHz - sampleHz / 2);
  const upperHz = Math.min(rightHz, centerHz + sampleHz / 2);
  if (
    !Number.isFinite(frequencyHz) ||
    !Number.isFinite(centerHz) ||
    !Number.isFinite(sampleHz) ||
    sampleHz <= 0 ||
    !Number.isFinite(lowerHz) ||
    !Number.isFinite(upperHz) ||
    lowerHz > upperHz
  ) {
    return { allowed: false, centerHz, lowerHz, upperHz };
  }

  const clampedFrequencyHz = Math.min(
    upperHz,
    Math.max(lowerHz, frequencyHz),
  );
  const overrunHz = Math.abs(clampedFrequencyHz - frequencyHz);
  return {
    allowed: overrunHz <= MAX_DOPPLER_CLAMP_HZ,
    centerHz,
    lowerHz,
    upperHz,
    frequencyHz,
    clampedFrequencyHz,
    clamped: overrunHz > 0,
  };
}
