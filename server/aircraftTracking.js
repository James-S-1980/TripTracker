const estimatedPositionSource = "Estimated from schedule";

export function hasUsableAircraftPosition(position) {
  return Boolean(
    position &&
    Number.isFinite(Number(position.lat)) &&
    Number.isFinite(Number(position.lon)) &&
    !(Number(position.lat) === 0 && Number(position.lon) === 0),
  );
}

export function isTrackedAircraftPosition(position) {
  return hasUsableAircraftPosition(position) && position.source !== estimatedPositionSource;
}

export function shouldUseTrackedPosition(currentPosition, candidatePosition) {
  return hasUsableAircraftPosition(candidatePosition) && !isTrackedAircraftPosition(currentPosition);
}

export function normalizeAircraftRegistration(value) {
  return String(value ?? "").replace(/[^A-Z0-9]/gi, "").toUpperCase();
}

export function matchingRegistrationAircraft(aircraft, registration) {
  const expected = normalizeAircraftRegistration(registration);
  if (!expected) return [];
  return aircraft.filter((item) => normalizeAircraftRegistration(item?.r) === expected);
}
