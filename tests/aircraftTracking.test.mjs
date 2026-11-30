import assert from "node:assert/strict";
import test from "node:test";
import {
  isTrackedAircraftPosition,
  matchingRegistrationAircraft,
  normalizeAircraftRegistration,
  shouldUseTrackedPosition,
} from "../server/aircraftTracking.js";

const estimated = {
  lat: 35.2,
  lon: -112.8,
  source: "Estimated from schedule",
};

const tracked = {
  lat: 35.45,
  lon: -113.7,
  source: "FlightAware public track",
};

test("tracked coordinates replace a schedule estimate", () => {
  assert.equal(shouldUseTrackedPosition(estimated, tracked), true);
  assert.equal(isTrackedAircraftPosition(tracked), true);
});

test("an existing tracked position is retained over another provider", () => {
  const adsb = { ...tracked, source: "ADSB.fi ADS-B" };
  assert.equal(shouldUseTrackedPosition(tracked, adsb), false);
});

test("registration matching is normalized and exact", () => {
  const aircraft = [
    { r: "N8881L", hex: "ac3e13" },
    { r: "N8881", hex: "aaaaaa" },
    { r: " n-8881l ", hex: "bbbbbb" },
  ];

  assert.equal(normalizeAircraftRegistration(" n-8881l "), "N8881L");
  assert.deepEqual(
    matchingRegistrationAircraft(aircraft, "N8881L").map((item) => item.hex),
    ["ac3e13", "bbbbbb"],
  );
});

test("invalid candidate coordinates do not replace an estimate", () => {
  assert.equal(shouldUseTrackedPosition(estimated, { source: "ADSB.fi ADS-B" }), false);
});
