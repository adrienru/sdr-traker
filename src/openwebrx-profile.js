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
