import express from "express";
import fs from "node:fs";
import nodemailer from "nodemailer";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildAirTravelHealth, parseFlightAwareDailyTotals } from "./server/airTravelHealth.js";
import {
  isTrackedAircraftPosition,
  matchingRegistrationAircraft,
  shouldUseTrackedPosition,
} from "./server/aircraftTracking.js";
import { summarizeAirportOperations } from "./server/airportOperations.js";
import { parseFlightAwareHistory, summarizeFlightHistory } from "./server/flightStatistics.js";
import { createNotificationState, evaluateFlightNotificationPolicy } from "./server/notificationPolicy.js";
import { ExpiringRequestCache } from "./server/requestCache.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
const port = process.env.PORT ?? 8772;
const appVersion = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version;
const healthFailureTestPath = "/tmp/triptracker-health-failure-test";
fs.rmSync(healthFailureTestPath, { force: true });
const flightAwareBaseUrl = "https://aeroapi.flightaware.com/aeroapi";
const airplanesLiveBaseUrl = "https://api.airplanes.live/v2";
const adsbLolBaseUrl = "https://api.adsb.lol/v2";
const adsbFiBaseUrl = "https://opendata.adsb.fi/api";
const faaNasBaseUrl = "https://nasstatus.faa.gov/api";
const flightAwareMiseryBaseUrl = "https://www.flightaware.com/ajax/ignoreall/miserymap";
const flightAwareCancellationUrl = "https://www.flightaware.com/live/cancelled";
const smsRecipient = process.env.TRIPTRACKER_SMS_TO ?? "James.schliesske@gmail.com";
const smsRecipients = smsRecipient.split(",").map((recipient) => recipient.trim()).filter(Boolean);
const smsFrom = process.env.TRIPTRACKER_SMTP_USER ?? "James.schliesske@gmail.com";
const smsAppPassword = process.env.TRIPTRACKER_SMTP_APP_PASSWORD;
const milesToNauticalMiles = 0.868976;
const earthRadiusMiles = 3958.7613;
const adsbCacheMs = 30000;
const adsbMaxRadiusNm = 250;
const flightSearchCacheMs = 60 * 1000;
const flightLookupCacheMs = 10 * 1000;
const flightStatisticsCacheMs = 6 * 60 * 60 * 1000;
const airportOperationsCacheMs = 60 * 1000;
const airTravelHealthCacheMs = 60 * 1000;
const airTravelHistoryCacheMs = 15 * 60 * 1000;
const airTravelDailyCacheMs = 5 * 60 * 1000;
const serverTrackingPollMs = Math.max(5000, Number(process.env.TRIPTRACKER_POLL_MS) || 30000);
const serverTrackingConcurrency = Math.max(1, Math.min(8, Number(process.env.TRIPTRACKER_POLL_CONCURRENCY) || 4));
const healthCacheMs = 1000;
const conclusionSweepIntervalMs = 1000;
const landedDisplayMs = 10 * 60 * 1000;
const runtimeDataDir = process.env.TRIPTRACKER_DATA_DIR ?? path.join(__dirname, "data");
const serverTrackedFlightsPath = path.join(runtimeDataDir, "server-tracked-flights.json");
const notificationEventsPath = path.join(runtimeDataDir, "notification-events.json");
const untrackedFlightsPath = path.join(runtimeDataDir, "untracked-flights.json");
const generatedAirports = JSON.parse(fs.readFileSync(path.join(__dirname, "src", "airportCatalog.generated.json"), "utf8"));
const generatedAirlines = JSON.parse(fs.readFileSync(path.join(__dirname, "src", "airlineCatalog.generated.json"), "utf8"));
const generatedRunways = JSON.parse(fs.readFileSync(path.join(__dirname, "src", "runwayCatalog.generated.json"), "utf8"));
const adsbPointCache = new Map();
const flightSearchCache = new Map();
const flightLookupCache = new ExpiringRequestCache({ ttlMs: flightLookupCacheMs, maxEntries: 200 });
const flightStatisticsCache = new Map();
let airportOperationsCache = null;
let airportOperationsRequest = null;
let airTravelHealthCache = null;
let airTravelHealthRequest = null;
let airTravelHistoryCache = null;
let airTravelDailyCache = null;
let healthCache = null;
let serverTrackingPollInProgress = false;
let conclusionSweepPromise = null;
let lastConclusionSweepAt = 0;
const serverTrackedFlights = new Map();
const untrackedFlights = new Set();
const notificationDeliveryKeys = new Map();
const notificationEvents = [];
const trackedObservationQueues = new Map();

const airlineIcaoByIata = Object.fromEntries(
  generatedAirlines
    .filter((airline) => airline.code && airline.icao)
    .map((airline) => [airline.code, airline.icao]),
);

const airlineIataByIcao = Object.fromEntries(
  Object.entries(airlineIcaoByIata).map(([iata, icao]) => [icao, iata]),
);

const airlineBrands = Object.fromEntries(
  generatedAirlines.map((airline) => [airline.code, { name: airline.name, logoUrl: airline.logoUrl }]),
);

const airportCatalog = Object.fromEntries(generatedAirports.map((airport) => [airport.code, airport]));
app.use(express.json({ limit: "1mb" }));
app.set("trust proxy", true);
app.use((request, response, next) => {
  if (request.path.endsWith(".html") || request.path === "/" || request.path === "/trip" || request.path === "/trip/") {
    response.setHeader("Cache-Control", "no-store");
  }
  next();
});
app.get(["/healthz", "/trip/healthz"], (_request, response) => {
  const now = Date.now();
  if (healthCache && now - healthCache.checkedAt < healthCacheMs) {
    response.status(healthCache.status).json(healthCache.payload);
    return;
  }
  const checks = {
    webAssets: healthFileCheck(path.join(__dirname, "dist", "index.html"), fs.constants.R_OK),
    runtimeData: healthRuntimeDataCheck(runtimeDataDir, [
      serverTrackedFlightsPath,
      notificationEventsPath,
      untrackedFlightsPath,
    ]),
    failureTest: healthFailureTestCheck(),
  };
  const healthy = Object.values(checks).every((check) => check.ok);
  const status = healthy ? 200 : 503;
  const payload = {
    status: healthy ? "healthy" : "unhealthy",
    version: appVersion,
    uptimeSeconds: Math.floor(process.uptime()),
    checks,
  };
  healthCache = { checkedAt: now, status, payload };
  response.status(status).json(payload);
});

app.get(["/api/air-travel-health", "/trip/api/air-travel-health"], async (_request, response) => {
  try {
    const payload = await fetchAirTravelHealth();
    response.setHeader("Cache-Control", "no-store");
    response.json(payload);
  } catch (error) {
    response.status(502).json({
      error: "National air travel health is temporarily unavailable.",
      detail: error instanceof Error ? error.message : "Live national operations lookup failed.",
    });
  }
});

function healthFileCheck(filePath, mode) {
  try {
    fs.accessSync(filePath, mode);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "File check failed." };
  }
}

function healthFailureTestCheck() {
  return fs.existsSync(healthFailureTestPath)
    ? { ok: false, error: "Intentional health-failure test is active." }
    : { ok: true };
}

function healthRuntimeDataCheck(directoryPath, filePaths) {
  try {
    fs.mkdirSync(directoryPath, { recursive: true });
    fs.accessSync(directoryPath, fs.constants.R_OK | fs.constants.W_OK);
    filePaths.forEach((filePath) => {
      if (fs.existsSync(filePath)) fs.accessSync(filePath, fs.constants.R_OK | fs.constants.W_OK);
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Directory check failed." };
  }
}

function addDays(date, days) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString();
}

function normalizeAirport(airport) {
  if (!airport) return null;
  const code = airport.code_iata ?? airport.code?.replace(/^K(?=[A-Z]{3}$)/, "") ?? "UNK";
  const knownAirport = airportCatalog[code];
  if (knownAirport) {
    return {
      ...knownAirport,
      name: airport.name ?? knownAirport.name,
      city: airport.city ?? knownAirport.city,
      timeZone: airport.timezone ?? knownAirport.timeZone,
    };
  }

  return {
    code,
    name: airport.name ?? "Unknown airport",
    city: airport.city ?? "Unknown",
    lat: 0,
    lon: 0,
    timeZone: airport.timezone ?? "America/New_York",
  };
}

function statusFromFlight(flight) {
  if (flight.cancelled) return "Cancelled";
  if (flight.actual_in || flight.actual_on) return "Arrived";
  if (flight.actual_off || flight.progress_percent > 0) return "En Route";
  if (flight.status?.toLowerCase().includes("delay")) return "Delayed";
  if (flight.actual_out) return "Boarding";
  return "Scheduled";
}

function usefulAirportValue(value) {
  const normalized = String(value ?? "").trim();
  return normalized && !/^(?:n\/?a|na|none|null|unknown|tbd|-|--|\?)$/i.test(normalized) ? normalized : "TBD";
}

function usefulOptionalValue(value) {
  const normalized = usefulAirportValue(value);
  return normalized === "TBD" ? undefined : normalized;
}

function optionalIsoTimestamp(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const numeric = Number(value);
  const timestamp = Number.isFinite(numeric)
    ? numeric * (numeric < 1e12 ? 1000 : 1)
    : new Date(value).getTime();
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : undefined;
}

function mapFlightAwareFlight(flight, requestedDate) {
  const origin = normalizeAirport(flight.origin);
  const destination = normalizeAirport(flight.destination);
  if (!origin || !destination) {
    throw new Error("FlightAware response did not include origin and destination airports.");
  }

  const scheduledDepartureTime = flight.scheduled_out ?? flight.scheduled_off;
  const scheduledArrivalTime = flight.scheduled_in ?? flight.scheduled_on;
  const boardingTime = optionalIsoTimestamp(
    flight.boarding_time ?? flight.scheduled_boarding_time ?? flight.boardingTime ?? flight.scheduled_boarding,
  );
  const departureTime = flight.actual_out ?? flight.estimated_out ?? flight.scheduled_out ?? flight.actual_off ?? flight.estimated_off ?? flight.scheduled_off;
  const arrivalTime = flight.actual_in ?? flight.estimated_in ?? flight.scheduled_in ?? flight.actual_on ?? flight.estimated_on ?? flight.scheduled_on;
  if (!departureTime || !arrivalTime) {
    throw new Error("FlightAware response did not include usable departure and arrival times.");
  }

  const status = statusFromFlight(flight);
  const alerts = [
    {
      id: `${flight.fa_flight_id}-status`,
      type: "status",
      priority: status === "Delayed" || status === "Cancelled" ? "critical" : status === "En Route" ? "high" : "normal",
      title: status,
      message: flight.status ?? `FlightAware reports ${status.toLowerCase()} status.`,
      timestamp: new Date().toISOString(),
    },
  ];

  if (flight.gate_origin || flight.gate_destination) {
    alerts.unshift({
      id: `${flight.fa_flight_id}-gate`,
      type: "gate",
      priority: "high",
      title: "Gate information available",
      message: `Departure ${flight.gate_origin ?? "TBD"} / arrival ${flight.gate_destination ?? "TBD"}.`,
      timestamp: new Date().toISOString(),
    });
  }

  const flightNumber = flight.operator_iata && flight.flight_number
    ? `${flight.operator_iata} ${flight.flight_number}`
    : flight.ident_iata ?? flight.ident ?? `${flight.operator_iata ?? ""} ${flight.flight_number ?? ""}`.trim();
  const airlineCode = flight.operator_iata ?? flightNumber.match(/^([A-Z0-9]{2})/)?.[1] ?? "";
  const brand = airlineBrands[airlineCode];

  return {
    id: flight.fa_flight_id,
    airline: flight.operator ?? brand?.name ?? flight.operator_iata ?? "FlightAware",
    airlineCode,
    airlineLogoUrl: brand?.logoUrl,
    flightNumber,
    date: requestedDate,
    origin,
    destination,
    departureTime,
    arrivalTime,
    scheduledDepartureTime,
    scheduledArrivalTime,
    boardingTime,
    boardingGate: usefulAirportValue(flight.gate_origin),
    arrivalGate: usefulAirportValue(flight.gate_destination),
    terminal: usefulAirportValue(flight.terminal_origin),
    arrivalTerminal: usefulAirportValue(flight.terminal_destination),
    status,
    progress: flight.progress_percent ?? (status === "Arrived" ? 100 : status === "En Route" ? 50 : 0),
    altitudeFt: flight.filed_altitude ? flight.filed_altitude * 100 : 0,
    groundSpeedMph: flight.filed_airspeed ? Math.round(flight.filed_airspeed * 1.15078) : 0,
    tailNumber: usefulOptionalValue(flight.registration),
    inboundFlightId: usefulOptionalValue(flight.inbound_fa_flight_id),
    lastUpdated: new Date().toISOString(),
    dataSource: "FlightAware AeroAPI",
    alerts,
  };
}

async function enrichFlightAwarePosition(mappedFlight, apiKey) {
  const [position, track, inboundFlight] = await Promise.all([
    fetchFlightAwarePosition(mappedFlight.id, apiKey).catch(() => null),
    fetchFlightAwareTrack(mappedFlight.id, apiKey).catch(() => []),
    mappedFlight.inboundFlightId ? fetchFlightAwareFlightById(mappedFlight.inboundFlightId, apiKey).catch(() => null) : Promise.resolve(null),
  ]);
  const inboundFrom = inboundFlight?.origin ? normalizeAirport(inboundFlight.origin) : undefined;
  const inboundFlightNumber = inboundFlight ? flightNumberFromFlightAware(inboundFlight) : undefined;
  const inboundStatus = inboundFlight ? statusFromFlight(inboundFlight) : undefined;

  return {
    ...mappedFlight,
    aircraftPosition: position ?? track.at(-1),
    track: track.length > 0 ? track : undefined,
    altitudeFt: position?.altitudeFt ?? track.at(-1)?.altitudeFt ?? mappedFlight.altitudeFt,
    groundSpeedMph: position?.groundSpeedMph ?? track.at(-1)?.groundSpeedMph ?? mappedFlight.groundSpeedMph,
    tailNumber: mappedFlight.tailNumber ?? position?.tailNumber ?? track.at(-1)?.tailNumber,
    inboundFrom,
    inboundFlightNumber,
    inboundStatus,
    inboundSource: inboundFrom ? "FlightAware AeroAPI" : undefined,
  };
}

async function enrichAdsbPosition(mappedFlight, requestedIdent) {
  if (mappedFlight.status === "Arrived" || mappedFlight.status === "Cancelled") {
    return mappedFlight;
  }
  if (isTrackedAircraftPosition(mappedFlight.aircraftPosition)) {
    return mappedFlight;
  }

  const identifiers = callsignCandidates(mappedFlight, requestedIdent);
  const tailNumber = usefulOptionalValue(mappedFlight.tailNumber ?? mappedFlight.aircraftPosition?.tailNumber);
  if (identifiers.length === 0 && !tailNumber) {
    return mappedFlight;
  }

  const directCallsignMatch = identifiers.length > 0
    ? await findAdsbPositionByCallsigns(identifiers, mappedFlight).catch(() => null)
    : null;
  if (directCallsignMatch) {
    return applyTrackedAircraftPosition(mappedFlight, directCallsignMatch);
  }

  const directRegistrationMatch = tailNumber
    ? await findAdsbPositionByRegistration(tailNumber, mappedFlight).catch(() => null)
    : null;
  if (directRegistrationMatch) {
    return applyTrackedAircraftPosition(mappedFlight, directRegistrationMatch);
  }

  const searchPoints = routeSearchPoints(mappedFlight.origin, mappedFlight.destination);
  const aircraftLists = await Promise.all(
    searchPoints.map((point) => fetchAdsbPoint(point.lat, point.lon, point.radiusNm).catch(() => [])),
  );
  const aircraft = dedupeAircraft(aircraftLists.flat());
  const match = bestAdsbMatch(aircraft, identifiers, mappedFlight) ??
    await findAirportSurfaceTailForTurnaround(mappedFlight.origin, mappedFlight.destination, mappedFlight.airlineCode, identifiers);
  if (!match) {
    return mappedFlight;
  }

  return applyTrackedAircraftPosition(mappedFlight, match);
}

function applyTrackedAircraftPosition(mappedFlight, match) {
  const source = match.source;
  const dataSource = mappedFlight.dataSource.includes(source)
    ? mappedFlight.dataSource
    : `${mappedFlight.dataSource} + ${source}`;

  return {
    ...mappedFlight,
    aircraftPosition: match,
    altitudeFt: match.altitudeFt ?? mappedFlight.altitudeFt,
    groundSpeedMph: match.groundSpeedMph ?? mappedFlight.groundSpeedMph,
    tailNumber: mappedFlight.tailNumber ?? match.tailNumber,
    lastUpdated: new Date().toISOString(),
    dataSource,
  };
}

function flightNumberFromFlightAware(flight) {
  if (flight.operator_iata && flight.flight_number) {
    return `${flight.operator_iata} ${flight.flight_number}`;
  }
  return flight.ident_iata ?? flight.ident ?? undefined;
}

async function fetchFlightAwarePosition(faFlightId, apiKey) {
  const response = await fetch(`${flightAwareBaseUrl}/flights/${encodeURIComponent(faFlightId)}/position`, {
    headers: { "x-apikey": apiKey },
  });
  if (!response.ok) return null;
  const payload = await response.json();
  const position = payload.last_position ?? payload.position ?? payload;
  return mapFlightAwarePosition(position, "FlightAware live position");
}

async function fetchFlightAwareTrack(faFlightId, apiKey) {
  const params = new URLSearchParams({ include_estimated_positions: "true" });
  const response = await fetch(`${flightAwareBaseUrl}/flights/${encodeURIComponent(faFlightId)}/track?${params.toString()}`, {
    headers: { "x-apikey": apiKey },
  });
  if (!response.ok) return [];
  const payload = await response.json();
  const positions = payload.positions ?? payload.track ?? [];
  return positions.map((position) => mapFlightAwarePosition(position, "FlightAware track")).filter(Boolean);
}

async function fetchFlightAwareFlightById(faFlightId, apiKey) {
  const response = await fetch(`${flightAwareBaseUrl}/flights/${encodeURIComponent(faFlightId)}`, {
    headers: { "x-apikey": apiKey },
  });
  if (!response.ok) return null;
  const payload = await response.json();
  return (payload.flights ?? [payload]).find(Boolean) ?? null;
}

function mapFlightAwarePosition(position, source) {
  const lat = Number(position.latitude ?? position.lat);
  const lon = Number(position.longitude ?? position.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const altitude = Number(position.altitude ?? position.altitude_ft ?? 0);
  const groundSpeed = Number(position.groundspeed ?? position.groundspeed_mph ?? position.speed ?? 0);

  return {
    lat,
    lon,
    altitudeFt: altitude > 1000 ? Math.round(altitude) : Math.round(altitude * 100),
    groundSpeedMph: Number.isFinite(groundSpeed) ? Math.round(groundSpeed * (source.includes("FlightAware") ? 1.15078 : 1)) : undefined,
    headingDeg: Number(position.heading ?? position.course ?? position.heading_deg),
    timestamp: position.timestamp ?? position.time,
    source,
    tailNumber: usefulOptionalValue(position.registration ?? position.tailnumber ?? position.tail_number),
  };
}

function isTrackableInFlight(flight) {
  return flight.status === "En Route" || flight.progress > 0 && flight.progress < 100;
}

function callsignCandidates(flight, requestedIdent) {
  const values = new Set();
  const compactFlight = compactIdent(flight.flightNumber);
  const [, , flightDigits = ""] = compactFlight.match(/^([A-Z0-9]{2,3})(\d+)$/) ?? [];
  for (const value of [requestedIdent, compactFlight]) {
    if (value) values.add(compactIdent(value));
  }
  const airlineCode = normalizeAirlineCode(String(flight.airlineCode ?? ""));
  const airlineIcao = airlineIcaoByIata[airlineCode] ?? airlineCode;
  if (airlineIcao && flightDigits) values.add(`${airlineIcao}${flightDigits}`);
  if (airlineCode && flightDigits) values.add(`${airlineCode}${flightDigits}`);
  return [...values].filter(Boolean);
}

function compactIdent(value) {
  return String(value ?? "").replace(/[^A-Z0-9]/gi, "").toUpperCase();
}

function hasAirportCoordinates(airport) {
  return Boolean(
    airport &&
    Number.isFinite(Number(airport.lat)) &&
    Number.isFinite(Number(airport.lon)) &&
    !(Number(airport.lat) === 0 && Number(airport.lon) === 0),
  );
}

function hasPositionCoordinates(position) {
  return Boolean(
    position &&
    Number.isFinite(Number(position.lat)) &&
    Number.isFinite(Number(position.lon)) &&
    !(Number(position.lat) === 0 && Number(position.lon) === 0),
  );
}

function routeSearchPoints(origin, destination) {
  if (!hasAirportCoordinates(origin) || !hasAirportCoordinates(destination)) return [];
  const distance = haversineMiles(origin.lat, origin.lon, destination.lat, destination.lon);
  if (!Number.isFinite(distance) || distance <= 0) return [];
  const segments = Math.max(1, Math.min(7, Math.ceil(distance / 420)));
  const radiusMiles = distance / segments / 2 + 80;
  const radiusNm = Math.min(adsbMaxRadiusNm, Math.max(120, Math.ceil(radiusMiles * milesToNauticalMiles)));
  return Array.from({ length: segments + 1 }, (_, index) => {
    const fraction = index / segments;
    const point = interpolateGreatCircle(origin, destination, fraction);
    return { lat: point.lat, lon: point.lon, radiusNm };
  });
}

async function fetchAdsbPoint(lat, lon, radiusNm) {
  const key = `${lat.toFixed(2)},${lon.toFixed(2)},${Math.round(radiusNm)}`;
  const cached = adsbPointCache.get(key);
  const now = Date.now();
  if (cached && now - cached.fetchedAt < adsbCacheMs) {
    return cached.aircraft;
  }

  const aircraft = [];
  for (const provider of adsbProviders()) {
    const url = provider.pointUrl?.(lat, lon, radiusNm);
    if (!url) continue;
    try {
      const response = await fetch(url, { headers: provider.headers });
      if (!response.ok) continue;
      const payload = await response.json();
      const providerAircraft = Array.isArray(payload.ac) ? payload.ac : [];
      aircraft.push(...providerAircraft.map((item) => ({ ...item, _triptrackerAdsbSource: provider.name })));
    } catch {
      // Public ADS-B endpoints can reject or throttle individual requests; keep trying the provider chain.
    }
  }
  adsbPointCache.set(key, { fetchedAt: now, aircraft });
  pruneAdsbCache(now);
  return aircraft;
}

async function fetchAdsbCallsign(callsign) {
  const normalized = compactIdent(callsign);
  if (!normalized) return [];
  const key = `callsign:${normalized}`;
  const cached = adsbPointCache.get(key);
  const now = Date.now();
  if (cached && now - cached.fetchedAt < adsbCacheMs) {
    return cached.aircraft;
  }

  const aircraft = [];
  for (const provider of adsbProviders()) {
    const url = provider.callsignUrl?.(normalized);
    if (!url) continue;
    try {
      const response = await fetch(url, { headers: provider.headers });
      if (!response.ok) continue;
      const payload = await response.json();
      const providerAircraft = Array.isArray(payload.ac) ? payload.ac : [];
      aircraft.push(...providerAircraft.map((item) => ({ ...item, _triptrackerAdsbSource: provider.name })));
      if (providerAircraft.length > 0) break;
    } catch {
      // Keep the provider chain best-effort; callsign endpoints are public and can throttle.
    }
  }
  adsbPointCache.set(key, { fetchedAt: now, aircraft });
  pruneAdsbCache(now);
  return aircraft;
}

async function fetchAdsbRegistration(registration) {
  const normalized = compactIdent(registration);
  if (!normalized) return [];
  const key = `registration:${normalized}`;
  const cached = adsbPointCache.get(key);
  const now = Date.now();
  if (cached && now - cached.fetchedAt < adsbCacheMs) {
    return cached.aircraft;
  }

  const aircraft = [];
  for (const provider of adsbProviders()) {
    const url = provider.registrationUrl?.(normalized);
    if (!url) continue;
    try {
      const response = await fetch(url, { headers: provider.headers });
      if (!response.ok) continue;
      const payload = await response.json();
      const providerAircraft = Array.isArray(payload.ac) ? payload.ac : [];
      aircraft.push(...providerAircraft.map((item) => ({ ...item, _triptrackerAdsbSource: provider.name })));
      if (providerAircraft.length > 0) break;
    } catch {
      // Registration lookups are best-effort and continue through the provider chain.
    }
  }
  adsbPointCache.set(key, { fetchedAt: now, aircraft });
  pruneAdsbCache(now);
  return aircraft;
}

function adsbProviders() {
  return [
    {
      name: "Airplanes.live ADS-B",
      headers: airplanesLiveHeaders(),
      pointUrl: (lat, lon, radiusNm) => `${airplanesLiveBaseUrl}/point/${lat.toFixed(5)}/${lon.toFixed(5)}/${radiusNm.toFixed(2)}`,
      callsignUrl: (callsign) => `${airplanesLiveBaseUrl}/callsign/${encodeURIComponent(callsign)}`,
      registrationUrl: (registration) => `${airplanesLiveBaseUrl}/reg/${encodeURIComponent(registration)}`,
    },
    {
      name: "ADSB.lol ADS-B",
      headers: browserHeaders(),
      pointUrl: (lat, lon, radiusNm) => `${adsbLolBaseUrl}/point/${lat.toFixed(5)}/${lon.toFixed(5)}/${radiusNm.toFixed(2)}`,
      callsignUrl: (callsign) => `${adsbLolBaseUrl}/callsign/${encodeURIComponent(callsign)}`,
      registrationUrl: (registration) => `${adsbLolBaseUrl}/reg/${encodeURIComponent(registration)}`,
    },
    {
      name: "ADSB.fi ADS-B",
      headers: browserHeaders(),
      callsignUrl: (callsign) => `${adsbFiBaseUrl}/v2/callsign/${encodeURIComponent(callsign)}`,
      registrationUrl: (registration) => `${adsbFiBaseUrl}/v2/registration/${encodeURIComponent(registration)}`,
    },
  ];
}

function pruneAdsbCache(now) {
  for (const [key, value] of adsbPointCache.entries()) {
    if (now - value.fetchedAt > adsbCacheMs * 4) {
      adsbPointCache.delete(key);
    }
  }
}

function dedupeAircraft(aircraft) {
  const byKey = new Map();
  for (const item of aircraft) {
    const key = item.hex ?? item.r ?? cleanAdsbCallsign(item) ?? JSON.stringify([item.lat, item.lon]);
    const existing = byKey.get(key);
    if (!existing || Number(item.seen_pos ?? item.seen ?? 999) < Number(existing.seen_pos ?? existing.seen ?? 999)) {
      byKey.set(key, item);
    }
  }
  return [...byKey.values()];
}

function bestAdsbMatch(aircraft, identifiers, flight) {
  if (!hasAirportCoordinates(flight?.origin) || !hasAirportCoordinates(flight?.destination)) return null;
  const identifierSet = new Set(identifiers.map(compactIdent));
  let best = null;
  for (const item of aircraft) {
    const callsign = cleanAdsbCallsign(item);
    if (!callsign || !identifierSet.has(callsign)) continue;
    const lat = Number(item.lat);
    const lon = Number(item.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const crossTrack = crossTrackMiles(flight.origin, flight.destination, { lat, lon });
    if (!Number.isFinite(crossTrack) || crossTrack > 250) continue;
    const seenPositionSeconds = Number(item.seen_pos ?? item.seen ?? 0);
    const altitude = item.alt_baro ?? item.alt_geom;
    const altitudeFt = normalizeAdsbAltitude(altitude);
    const groundSpeedMph = Number.isFinite(Number(item.gs)) ? Math.round(Number(item.gs) * 1.15078) : undefined;
    const score = crossTrack + Math.max(0, seenPositionSeconds) / 4;
    const candidate = {
      lat,
      lon,
      altitudeFt,
      groundSpeedMph,
      headingDeg: Number(item.track),
      timestamp: new Date(Date.now() - Math.max(0, seenPositionSeconds) * 1000).toISOString(),
      source: item._triptrackerAdsbSource ?? "ADS-B",
      callsign,
      aircraftHex: item.hex ?? undefined,
      tailNumber: item.r ?? undefined,
      seenPositionSeconds: Number.isFinite(seenPositionSeconds) ? seenPositionSeconds : undefined,
      crossTrackMiles: Math.round(crossTrack),
      score,
    };
    if (!best || candidate.score < best.score) {
      best = candidate;
    }
  }
  if (!best) return null;
  const { score, ...position } = best;
  return position;
}

function bestAdsbRegistrationMatch(aircraft, tailNumber, flight) {
  if (!hasAirportCoordinates(flight?.origin) || !hasAirportCoordinates(flight?.destination)) return null;
  let best = null;
  for (const item of matchingRegistrationAircraft(aircraft, tailNumber)) {
    const position = aircraftPositionFromAdsbItem(
      item,
      item._triptrackerAdsbSource,
      flight.origin,
      flight.destination,
    );
    if (!position || !Number.isFinite(position.crossTrackMiles) || position.crossTrackMiles > 250) continue;
    if (Number.isFinite(position.seenPositionSeconds) && position.seenPositionSeconds > 300) continue;
    const score = position.crossTrackMiles + Math.max(0, Number(position.seenPositionSeconds ?? 0)) / 4;
    if (!best || score < best.score) {
      best = { ...position, tailNumber: position.tailNumber ?? tailNumber, score };
    }
  }
  if (!best) return null;
  const { score, ...position } = best;
  return position;
}

function aircraftPositionFromAdsbItem(item, source, origin, destination) {
  const lat = Number(item.lat);
  const lon = Number(item.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const seenPositionSeconds = Number(item.seen_pos ?? item.seen ?? 0);
  const altitudeFt = normalizeAdsbAltitude(item.alt_baro ?? item.alt_geom);
  return {
    lat,
    lon,
    altitudeFt,
    groundSpeedMph: Number.isFinite(Number(item.gs)) ? Math.round(Number(item.gs) * 1.15078) : undefined,
    headingDeg: Number(item.track),
    timestamp: new Date(Date.now() - Math.max(0, seenPositionSeconds) * 1000).toISOString(),
    source: source ?? item._triptrackerAdsbSource ?? "ADS-B",
    callsign: cleanAdsbCallsign(item),
    aircraftHex: item.hex ?? undefined,
    tailNumber: usefulOptionalValue(item.r),
    seenPositionSeconds: Number.isFinite(seenPositionSeconds) ? seenPositionSeconds : undefined,
    crossTrackMiles: hasAirportCoordinates(origin) && hasAirportCoordinates(destination) ? Math.round(crossTrackMiles(origin, destination, { lat, lon })) : undefined,
  };
}

async function findAdsbPositionByCallsigns(identifiers, flight) {
  for (const identifier of identifiers) {
    const aircraft = dedupeAircraft(await fetchAdsbCallsign(identifier).catch(() => []));
    const match = bestAdsbMatch(aircraft, [identifier], flight);
    if (match) return match;
  }
  return null;
}

async function findAdsbPositionByRegistration(tailNumber, flight) {
  const aircraft = dedupeAircraft(await fetchAdsbRegistration(tailNumber).catch(() => []));
  return bestAdsbRegistrationMatch(aircraft, tailNumber, flight);
}

function cleanAdsbCallsign(aircraft) {
  return compactIdent(aircraft.flight ?? aircraft.call ?? "");
}

function normalizeAdsbAltitude(value) {
  if (value === "ground") return 0;
  const altitude = Number(value);
  return Number.isFinite(altitude) ? Math.round(altitude) : 0;
}

function haversineMiles(latA, lonA, latB, lonB) {
  const dLat = toRadians(latB - latA);
  const dLon = toRadians(lonB - lonA);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(latA)) * Math.cos(toRadians(latB)) * Math.sin(dLon / 2) ** 2;
  return earthRadiusMiles * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function crossTrackMiles(origin, destination, point) {
  if (!hasAirportCoordinates(origin) || !hasAirportCoordinates(destination) || !hasPositionCoordinates(point)) {
    return Number.NaN;
  }
  const startToPoint = haversineMiles(origin.lat, origin.lon, point.lat, point.lon) / earthRadiusMiles;
  const bearingStartToPoint = bearingRadians(origin.lat, origin.lon, point.lat, point.lon);
  const bearingStartToEnd = bearingRadians(origin.lat, origin.lon, destination.lat, destination.lon);
  return Math.abs(Math.asin(Math.sin(startToPoint) * Math.sin(bearingStartToPoint - bearingStartToEnd)) * earthRadiusMiles);
}

function bearingRadians(latA, lonA, latB, lonB) {
  const phi1 = toRadians(latA);
  const phi2 = toRadians(latB);
  const lambda = toRadians(lonB - lonA);
  return Math.atan2(
    Math.sin(lambda) * Math.cos(phi2),
    Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(lambda),
  );
}

function flightsForRequestedDate(flights, requestedDate) {
  const target = requestedDate.slice(0, 10);
  return flights.filter((flight) => {
    const departureTime = flight.scheduled_out ?? flight.scheduled_off ?? flight.estimated_out ?? flight.estimated_off ?? flight.actual_out ?? flight.actual_off;
    if (!departureTime) return false;
    const origin = normalizeAirport(flight.origin);
    const departureDate = publicFlightDateForTimeZone(
      new Date(departureTime).getTime() / 1000,
      origin?.timeZone ?? "UTC",
    );
    return departureDate === target;
  });
}

function chooseFlight(flights, requestedDate, selectedFlightId) {
  const matchingFlights = flightsForRequestedDate(flights, requestedDate);
  if (selectedFlightId) {
    const selected = matchingFlights.find((flight) => flight.fa_flight_id === selectedFlightId);
    if (selected) return selected;
  }
  return matchingFlights[0];
}

function ambiguousFlightLookup(flights, ident, date) {
  const mappedFlights = flights.map((flight) => mapFlightAwareFlight(flight, date));
  return ambiguousFlightLookupFromMappedFlights(mappedFlights, ident, date);
}

function ambiguousFlightLookupFromMappedFlights(mappedFlights, ident, date) {
  return {
    ambiguous: true,
    message: `${mappedFlights.length} matching ${ident} flights were found for ${date}. Select the route you want to track.`,
    flights: mappedFlights,
  };
}

app.get(["/api/flights/lookup", "/trip/api/flights/lookup"], async (request, response) => {
  const requestedAirline = String(request.query.airline ?? "").toUpperCase();
  const flightNumber = String(request.query.flightNumber ?? "").replace(/\D/g, "");
  const date = String(request.query.date ?? new Date().toISOString().slice(0, 10));
  const selectedFlightId = String(request.query.flightId ?? "").trim();
  const shouldTrack = String(request.query.track ?? "").toLowerCase() === "true";
  const shouldMonitor = String(request.query.monitor ?? "").toLowerCase() === "true";
  try {
    const flight = await lookupFlightData(requestedAirline, flightNumber, date, {
      allowAmbiguous: shouldTrack && !selectedFlightId,
      selectedFlightId,
    });
    if (flight?.ambiguous) {
      response.status(409).json(flight);
      return;
    }
    if (shouldTrack) {
      await registerAndNotifyTrackedFlight(flight);
    } else if (shouldMonitor) {
      await queueTrackedFlightObservation(landedDisplayFlight(flight)).catch((error) => {
        console.warn("TripTracker could not process a browser flight observation", error);
      });
    }
    response.json(flight);
  } catch (error) {
    response.status(404).json({
      error: error instanceof Error ? error.message : "No live flight data found.",
      detail: error instanceof FlightLookupError ? error.detail : "",
    });
  }
});

app.get(["/api/flights/search", "/trip/api/flights/search"], async (request, response) => {
  const requestedAirline = String(request.query.airline ?? "").trim().toUpperCase();
  const flightNumber = String(request.query.flightNumber ?? "").replace(/\D/g, "");
  const date = String(request.query.date ?? "").trim();
  if (!/^[A-Z0-9]{2,3}$/.test(requestedAirline) || !/^\d{1,4}$/.test(flightNumber) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    response.status(400).json({ error: "Airline, flight number, and date are required for live search." });
    return;
  }

  const cacheKey = `${requestedAirline}:${flightNumber}:${date}`;
  const cached = flightSearchCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    response.json(cached.payload);
    return;
  }

  try {
    const result = await lookupFlightData(requestedAirline, flightNumber, date, {
      allowAmbiguous: true,
      summaryOnly: true,
    });
    const flights = result?.ambiguous ? result.flights : result ? [result] : [];
    const payload = {
      flights: flights.slice(0, 8),
      message: flights.length === 1
        ? "1 matching flight found"
        : `${flights.length} matching flights found`,
    };
    cacheFlightSearch(cacheKey, payload);
    response.json(payload);
  } catch {
    const payload = { flights: [], message: "No matching flight found yet" };
    cacheFlightSearch(cacheKey, payload, 15 * 1000);
    response.json(payload);
  }
});

function cacheFlightSearch(key, payload, ttl = flightSearchCacheMs) {
  if (flightSearchCache.size >= 100) {
    flightSearchCache.delete(flightSearchCache.keys().next().value);
  }
  flightSearchCache.set(key, { payload, expiresAt: Date.now() + ttl });
}

app.get(["/api/flights/statistics", "/trip/api/flights/statistics"], async (request, response) => {
  const requestedAirline = String(request.query.airline ?? "").trim().toUpperCase();
  const flightNumber = String(request.query.flightNumber ?? "").replace(/\D/g, "");
  const origin = String(request.query.origin ?? "").trim().toUpperCase();
  const destination = String(request.query.destination ?? "").trim().toUpperCase();
  const date = String(request.query.date ?? "").trim();
  const originTimeZone = String(request.query.originTimeZone ?? "Etc/UTC").trim();
  if (!/^[A-Z0-9]{2,3}$/.test(requestedAirline) || !/^\d{1,4}$/.test(flightNumber) ||
    !/^[A-Z0-9]{3}$/.test(origin) || !/^[A-Z0-9]{3}$/.test(destination) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    response.status(400).json({ error: "Airline, flight number, route, and date are required for flight statistics." });
    return;
  }

  const airline = normalizeAirlineCode(requestedAirline);
  const ident = `${airlineIcaoByIata[airline] ?? airline}${flightNumber}`;
  const cacheKey = `${ident}:${origin}:${destination}:${date}`;
  const cached = flightStatisticsCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    response.json(cached.payload);
    return;
  }

  try {
    const payload = await lookupFlightStatistics({
      ident,
      airline,
      flightNumber,
      origin,
      destination,
      date,
      originTimeZone,
    });
    if (flightStatisticsCache.size >= 100) {
      flightStatisticsCache.delete(flightStatisticsCache.keys().next().value);
    }
    flightStatisticsCache.set(cacheKey, { payload, expiresAt: Date.now() + flightStatisticsCacheMs });
    response.json(payload);
  } catch (error) {
    response.status(502).json({
      error: "Historical flight statistics are temporarily unavailable.",
      detail: error instanceof Error ? error.message : "Flight history lookup failed.",
    });
  }
});

app.get(["/api/airport-delays", "/trip/api/airport-delays"], async (request, response) => {
  const networkScope = String(request.query.scope ?? "").toLowerCase() === "network";
  const requestedAirportCodes = [...new Set(
    String(request.query.airports ?? "")
      .split(",")
      .map((code) => code.trim().toUpperCase())
      .filter(Boolean),
  )];
  if (!networkScope && (
    requestedAirportCodes.length === 0 ||
    requestedAirportCodes.length > 8 ||
    requestedAirportCodes.some((code) => !/^[A-Z0-9]{3}$/.test(code))
  )) {
    response.status(400).json({ error: "Provide between one and eight valid three-character airport codes." });
    return;
  }

  try {
    const feed = await fetchFaaAirportOperations();
    const airportCodes = networkScope
      ? [...new Set([
          ...feed.pacingAirports.map((airport) => String(airport?.airportId ?? "").trim().toUpperCase()),
          ...feed.events.map((event) => String(event?.airportId ?? "").trim().toUpperCase()),
        ])].filter((code) => /^[A-Z0-9]{3}$/.test(code) && airportCatalog[code])
      : requestedAirportCodes;
    const payload = summarizeAirportOperations({
      requestedCodes: airportCodes,
      events: feed.events,
      pacingAirports: feed.pacingAirports,
      fetchedAt: feed.fetchedAt,
    });
    response.setHeader("Cache-Control", "no-store");
    response.json({
      ...payload,
      stale: feed.stale,
      airports: payload.airports.map((airport) => {
        const catalogAirport = airportCatalog[airport.airportCode];
        return {
          ...airport,
          airportName: catalogAirport?.name ?? airport.airportName,
          city: catalogAirport?.city,
          lat: catalogAirport?.lat,
          lon: catalogAirport?.lon,
          timeZone: catalogAirport?.timeZone,
        };
      }),
    });
  } catch (error) {
    response.status(502).json({
      error: "Current FAA airport status is temporarily unavailable.",
      detail: error instanceof Error ? error.message : "FAA airport status lookup failed.",
    });
  }
});

async function fetchFaaAirportOperations() {
  if (airportOperationsCache?.expiresAt > Date.now()) return airportOperationsCache;
  if (airportOperationsRequest) return airportOperationsRequest;

  const staleCache = airportOperationsCache;
  airportOperationsRequest = (async () => {
    try {
      const requestOptions = {
        headers: {
          Accept: "application/json",
          "User-Agent": "TripTracker/airport-status",
        },
        signal: AbortSignal.timeout(10000),
      };
      const [eventResponse, pacingResponse] = await Promise.all([
        fetch(`${faaNasBaseUrl}/airport-events`, requestOptions),
        fetch(`${faaNasBaseUrl}/pacing-airports`, requestOptions).catch(() => null),
      ]);
      if (!eventResponse.ok) throw new Error(`FAA airport-events feed returned ${eventResponse.status}.`);

      const events = await eventResponse.json();
      const pacingAirports = pacingResponse?.ok ? await pacingResponse.json() : [];
      if (!Array.isArray(events)) throw new Error("FAA airport-events feed returned an unexpected response.");

      airportOperationsCache = {
        events,
        pacingAirports: Array.isArray(pacingAirports) ? pacingAirports : [],
        fetchedAt: new Date().toISOString(),
        expiresAt: Date.now() + airportOperationsCacheMs,
        stale: false,
      };
      return airportOperationsCache;
    } catch (error) {
      if (staleCache) return { ...staleCache, stale: true };
      throw error;
    } finally {
      airportOperationsRequest = null;
    }
  })();

  return airportOperationsRequest;
}

async function fetchAirTravelHealth() {
  if (airTravelHealthCache?.expiresAt > Date.now()) return airTravelHealthCache.payload;
  if (airTravelHealthRequest) return airTravelHealthRequest;

  const stalePayload = airTravelHealthCache?.payload;
  airTravelHealthRequest = (async () => {
    try {
      const [realtime, historical, dailyTotals, faaFeed] = await Promise.all([
        fetchFlightAwareMiseryRealtime(),
        fetchFlightAwareMiseryHistory().catch(() => []),
        fetchFlightAwareDailyTotals().catch(() => ({ delayed: 0, cancelled: 0 })),
        fetchFaaAirportOperations().catch(() => null),
      ]);
      const faaAirports = faaFeed
        ? summarizeAirportOperations({
            requestedCodes: [...new Set([
              ...faaFeed.pacingAirports.map((airport) => String(airport?.airportId ?? "").trim().toUpperCase()),
              ...faaFeed.events.map((event) => String(event?.airportId ?? "").trim().toUpperCase()),
            ])].filter((code) => /^[A-Z0-9]{3}$/.test(code)),
            events: faaFeed.events,
            pacingAirports: faaFeed.pacingAirports,
            fetchedAt: faaFeed.fetchedAt,
          }).airports
        : [];
      const payload = {
        ...buildAirTravelHealth({
          realtime,
          historical,
          dailyTotals,
          faaAirports,
          fetchedAt: new Date().toISOString(),
        }),
        stale: false,
      };
      airTravelHealthCache = {
        payload,
        expiresAt: Date.now() + airTravelHealthCacheMs,
      };
      return payload;
    } catch (error) {
      if (stalePayload) {
        return {
          ...stalePayload,
          stale: true,
          fetchedAt: new Date().toISOString(),
        };
      }
      throw error;
    } finally {
      airTravelHealthRequest = null;
    }
  })();

  return airTravelHealthRequest;
}

async function fetchFlightAwareMiseryRealtime() {
  return fetchFlightAwareHealthResource(`${flightAwareMiseryBaseUrl}/realtime.rvt?type=us`, "json");
}

async function fetchFlightAwareMiseryHistory() {
  if (airTravelHistoryCache?.expiresAt > Date.now()) return airTravelHistoryCache.value;
  try {
    const value = await fetchFlightAwareHealthResource(`${flightAwareMiseryBaseUrl}/historical.rvt?type=us`, "json");
    const snapshots = Array.isArray(value) ? value : Array.isArray(value?.data) ? value.data : [];
    airTravelHistoryCache = {
      value: snapshots,
      expiresAt: Date.now() + airTravelHistoryCacheMs,
    };
    return snapshots;
  } catch (error) {
    if (airTravelHistoryCache?.value) return airTravelHistoryCache.value;
    throw error;
  }
}

async function fetchFlightAwareDailyTotals() {
  if (airTravelDailyCache?.expiresAt > Date.now()) return airTravelDailyCache.value;
  try {
    const html = await fetchFlightAwareHealthResource(flightAwareCancellationUrl, "text");
    const value = parseFlightAwareDailyTotals(html);
    airTravelDailyCache = {
      value,
      expiresAt: Date.now() + airTravelDailyCacheMs,
    };
    return value;
  } catch (error) {
    if (airTravelDailyCache?.value) return airTravelDailyCache.value;
    throw error;
  }
}

async function fetchFlightAwareHealthResource(url, format) {
  const response = await fetch(url, {
    headers: {
      ...browserHeaders(),
      Accept: format === "json" ? "application/json" : "text/html,application/xhtml+xml",
      Referer: "https://www.flightaware.com/miserymap/",
    },
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error(`FlightAware national operations returned ${response.status}.`);
  return format === "json" ? response.json() : response.text();
}

async function lookupFlightStatistics({ ident, airline, flightNumber, origin, destination, date, originTimeZone }) {
  const sourceUrl = `https://www.flightaware.com/live/flight/${encodeURIComponent(ident)}/history`;
  const [historyResponse, currentPublicFlight] = await Promise.all([
    fetch(sourceUrl, { headers: browserHeaders() }),
    fetchFlightAwarePublicFlight(`https://www.flightaware.com/live/flight/${encodeURIComponent(ident)}`).catch(() => null),
  ]);
  if (!historyResponse.ok) {
    throw new Error(`FlightAware history returned ${historyResponse.status}.`);
  }

  const currentRouteMatches = publicAirportCode(currentPublicFlight?.origin) === origin &&
    publicAirportCode(currentPublicFlight?.destination) === destination;
  const originAliases = currentRouteMatches
    ? [currentPublicFlight?.origin?.icao, currentPublicFlight?.origin?.altIdent]
    : [];
  const destinationAliases = currentRouteMatches
    ? [currentPublicFlight?.destination?.icao, currentPublicFlight?.destination?.altIdent]
    : [];
  const records = parseFlightAwareHistory(await historyResponse.text(), {
    origin,
    destination,
    originTimeZone,
    targetDate: date,
    originAliases,
    destinationAliases,
    limit: 14,
  });

  return summarizeFlightHistory(records, {
    flightNumber: `${airline} ${flightNumber}`,
    origin,
    destination,
    sourceUrl,
  });
}

app.get(["/api/runways", "/trip/api/runways"], (request, response) => {
  const airportCodes = String(request.query.airports ?? "")
    .split(",")
    .map((code) => code.trim().toUpperCase())
    .filter((code) => /^[A-Z0-9]{3}$/.test(code));
  const uniqueAirportCodes = [...new Set(airportCodes)].slice(0, 8);
  response.json(Object.fromEntries(uniqueAirportCodes.map((code) => [code, generatedRunways[code] ?? []])));
});

async function lookupFlightData(requestedAirline, flightNumber, date, options = {}) {
  const key = [
    normalizeAirlineCode(String(requestedAirline ?? "").toUpperCase()),
    String(flightNumber ?? ""),
    String(date ?? ""),
    String(options.selectedFlightId ?? ""),
    options.allowAmbiguous ? "ambiguous" : "single",
    options.summaryOnly ? "summary" : "full",
  ].join("::");
  return flightLookupCache.getOrLoad(key, () => performFlightLookup(requestedAirline, flightNumber, date, options));
}

async function performFlightLookup(requestedAirline, flightNumber, date, options = {}) {
  const airline = normalizeAirlineCode(String(requestedAirline ?? "").toUpperCase());
  const ident = `${airlineIcaoByIata[airline] ?? airline}${flightNumber}`;
  const errors = [];

  const flightAwareFlight = await lookupFlightAware(ident, date, options).catch((error) => {
    errors.push(error instanceof Error ? error.message : "FlightAware lookup failed.");
    return null;
  });
  if (flightAwareFlight) {
    if (flightAwareFlight.ambiguous) return flightAwareFlight;
    if (options.summaryOnly) return flightAwareFlight;
    const enrichedFlight = await enrichFlightAwarePublicMetadata(flightAwareFlight, ident).catch(() => flightAwareFlight);
    return reconcileEstimatedArrival(await enrichAdsbPosition(enrichedFlight, ident));
  }

  const webFlight = await lookupWebFlight(ident, airline, flightNumber, date, options).catch((error) => {
    errors.push(error instanceof Error ? error.message : "Web search lookup failed.");
    return null;
  });
  if (webFlight) {
    if (webFlight.ambiguous) return webFlight;
    if (options.summaryOnly) return webFlight;
    const enrichedFlight = await enrichFlightAwarePublicMetadata(webFlight, ident).catch(() => webFlight);
    return reconcileEstimatedArrival(await enrichAdsbPosition(enrichedFlight, ident));
  }

  throw new FlightLookupError(`No live flight data found for ${ident} on ${date}.`, errors.join(" "));
}

class FlightLookupError extends Error {
  constructor(message, detail) {
    super(message);
    this.detail = detail;
  }
}

app.post(["/api/notifications/flight-event", "/trip/api/notifications/flight-event"], async (request, response) => {
  try {
    const { eventType, flight, changes = [] } = request.body ?? {};
    if (!flight?.flightNumber || !flight?.origin?.code || !flight?.destination?.code) {
      response.status(400).json({ error: "Notification request did not include a valid flight." });
      return;
    }

    if (eventType !== "tracked" && untrackedFlights.has(trackedFlightKey(flight))) {
      response.json({ ok: true, suppressed: true, concluded: eventType === "concluded" });
      return;
    }

    if (!smsAppPassword && eventType !== "concluded") {
      response.status(503).json({ error: "Email notifications are not configured on the server." });
      return;
    }

    if (eventType === "tracked") {
      resumeTrackingFlight(flight);
      registerServerTrackedFlight(flight);
      await dispatchTextNotification("tracked", flight, changes);
      response.json({ ok: true });
      return;
    }

    if (eventType === "updated") {
      const result = await queueTrackedFlightObservation(landedDisplayFlight(flight));
      response.json({ ok: true, suppressed: result.notificationsSent === 0, ...result });
      return;
    }

    if (eventType === "concluded") {
      const conclusion = await handleConcludedNotificationRequest(flight, changes);
      response.json(conclusion);
      return;
    }

    response.status(400).json({ error: "Unsupported flight notification event." });
  } catch (error) {
    response.status(500).json({
      error: "Email notification failed.",
      detail: error instanceof Error ? error.message : "Unknown notification error.",
    });
  }
});

async function handleConcludedNotificationRequest(flight, changes = []) {
  const key = trackedFlightKey(flight);
  if (untrackedFlights.has(key)) return { ok: true, suppressed: true, concluded: true };
  const record = serverTrackedFlights.get(key);
  const displayFlight = landedDisplayFlight(flight, record?.flight);
  const result = await queueTrackedFlightObservation(displayFlight);
  const latestFlight = serverTrackedFlights.get(key)?.flight ?? displayFlight;

  if (latestFlight.status === "Landed" && !shouldConcludeLandedFlight(latestFlight)) {
    return {
      ok: true,
      deferred: true,
      reason: "Flight is landed and remains in the 10-minute hold window.",
      ...result,
      serverTrackedFlights: serverTrackedFlights.size,
    };
  }

  return {
    ...result,
    ...await queueTrackedFlightConclusion(latestFlight, changes),
  };
}

app.post(["/api/notifications/register-tracked", "/trip/api/notifications/register-tracked"], (request, response) => {
  const flights = Array.isArray(request.body?.flights) ? request.body.flights : [];
  let registered = 0;
  let unchanged = 0;

  for (const flight of flights) {
    if (!flight?.flightNumber || !flight?.origin?.code || !flight?.destination?.code || flight.status === "Arrived") continue;
    if (!lookupArgsFromFlight(flight)) continue;
    const key = trackedFlightKey(flight);
    const alreadyTracked = serverTrackedFlights.has(key);
    if (!registerServerTrackedFlight(flight, { persist: false, preserveExisting: true })) continue;
    if (alreadyTracked) unchanged += 1;
    else registered += 1;
  }

  if (registered > 0) saveServerTrackedFlights();
  response.json({ ok: true, registered, unchanged, serverTrackedFlights: serverTrackedFlights.size });
});

app.get(["/api/tracked-flights", "/trip/api/tracked-flights"], async (request, response) => {
  await concludeExpiredServerTrackedFlights();
  const requestedKeys = [...new Set(String(request.query.keys ?? "")
    .split(",")
    .map((key) => key.trim())
    .filter(Boolean))].slice(0, 200);
  const untrackedFlightKeys = requestedKeys.length > 0
    ? requestedKeys.filter((key) => untrackedFlights.has(key))
    : [...untrackedFlights];
  response.json({
    flights: serverTrackedFlightList(),
    serverTrackedFlights: serverTrackedFlights.size,
    untrackedFlightKeys,
  });
});

app.post(["/api/notifications/untrack", "/trip/api/notifications/untrack"], (request, response) => {
  const flight = request.body?.flight;
  const explicitKey = String(request.body?.key ?? "");
  const keys = trackedFlightKeysForRemoval(flight, explicitKey);
  if (keys.length === 0) {
    response.status(400).json({ error: "Flight is required to stop tracking." });
    return;
  }
  const addedKeys = keys.filter((key) => !untrackedFlights.has(key));
  keys.forEach((key) => untrackedFlights.add(key));
  try {
    saveUntrackedFlights();
  } catch (error) {
    addedKeys.forEach((key) => untrackedFlights.delete(key));
    response.status(500).json({ error: "Could not save the flight removal." });
    return;
  }
  const removedCount = keys.reduce((count, key) => (
    serverTrackedFlights.delete(key) ? count + 1 : count
  ), 0);
  if (removedCount > 0) saveServerTrackedFlights();
  response.json({
    ok: true,
    removed: removedCount > 0,
    removedCount,
    serverTrackedFlights: serverTrackedFlights.size,
  });
});

app.get(["/api/notifications/status", "/trip/api/notifications/status"], (request, response) => {
  response.json({
    configured: Boolean(smsAppPassword),
    recipientConfigured: smsRecipients.length > 0,
    recipientCount: smsRecipients.length,
    senderConfigured: Boolean(smsFrom),
    serverTrackedFlights: serverTrackedFlights.size,
    serverPollSeconds: serverTrackingPollMs / 1000,
    serverPollConcurrency: serverTrackingConcurrency,
    serverPollInProgress: serverTrackingPollInProgress,
    trackedFlights: [...serverTrackedFlights.values()].map((record) => ({
      flightNumber: record.flight?.flightNumber,
      route: record.flight?.origin?.code && record.flight?.destination?.code
        ? `${record.flight.origin.code}-${record.flight.destination.code}`
        : undefined,
      status: record.flight?.status,
      lastCheckedAt: record.lastCheckedAt,
      lastError: record.lastError,
      notificationMilestones: record.notificationState ? {
        takeoff: Boolean(record.notificationState.takeoffSent),
        halfway: Boolean(record.notificationState.halfwaySent),
        descent: Boolean(record.notificationState.descentSent),
        tenMinutes: Boolean(record.notificationState.tenMinutesSent),
        landed: Boolean(record.notificationState.landedSent),
      } : undefined,
    })),
    recentNotifications: notificationEvents.slice(-12),
  });
});

function normalizeAirlineCode(code) {
  return airlineIataByIcao[code] ?? code;
}

let smsTransporter = null;

function textTransporter() {
  if (!smsTransporter) {
    smsTransporter = nodemailer.createTransport({
      service: "gmail",
      auth: {
        user: smsFrom,
        pass: smsAppPassword,
      },
    });
  }
  return smsTransporter;
}

async function sendTextMessage(message, subject, html) {
  return await textTransporter().sendMail({
    from: smsFrom,
    to: smsRecipients.join(", "),
    subject,
    text: message,
    html,
  });
}

async function dispatchTextNotification(eventType, flight, changes = []) {
  if (eventType !== "tracked" && untrackedFlights.has(trackedFlightKey(flight))) return false;
  const deliveryKey = notificationDeliveryKey(eventType, flight, changes);
  const now = Date.now();
  pruneNotificationDeliveryKeys(now);
  if (notificationDeliveryKeys.has(deliveryKey)) {
    recordNotificationEvent(eventType, flight, "deduped", "Duplicate event suppressed.");
    return false;
  }

  const message = formatFlightTextMessage(eventType, flight, changes);
  const subject = formatFlightTextSubject(eventType, flight);
  const html = formatFlightEmailHtml(eventType, flight, changes);
  try {
    const info = await sendTextMessage(message, subject, html);
    notificationDeliveryKeys.set(deliveryKey, now);
    recordNotificationEvent(eventType, flight, "sent", smtpDeliverySummary(info));
    return true;
  } catch (error) {
    recordNotificationEvent(eventType, flight, "failed", error instanceof Error ? error.message : "SMTP send failed.");
    throw error;
  }
}

function recordNotificationEvent(eventType, flight, result, detail) {
  notificationEvents.push({
    timestamp: new Date().toISOString(),
    eventType,
    result,
    flightNumber: flight?.flightNumber,
    route: flight?.origin?.code && flight?.destination?.code ? `${flight.origin.code}-${flight.destination.code}` : undefined,
    status: flight?.status,
    detail,
  });
  while (notificationEvents.length > 50) notificationEvents.shift();
  saveNotificationEvents();
}

function smtpDeliverySummary(info) {
  const accepted = Array.isArray(info?.accepted) ? info.accepted.join(", ") : "";
  const rejected = Array.isArray(info?.rejected) ? info.rejected.join(", ") : "";
  const parts = [];
  if (info?.messageId) parts.push(info.messageId);
  if (accepted) parts.push(`accepted: ${accepted}`);
  if (rejected) parts.push(`rejected: ${rejected}`);
  return parts.join("; ") || "SMTP accepted message.";
}

async function registerAndNotifyTrackedFlight(flight) {
  resumeTrackingFlight(flight);
  const displayFlight = landedDisplayFlight(flight);
  registerServerTrackedFlight(displayFlight);
  await dispatchTextNotification("tracked", displayFlight);
}

function registerServerTrackedFlight(flight, options = {}) {
  const args = lookupArgsFromFlight(flight);
  if (!args) return;
  const key = trackedFlightKey(flight);
  if (untrackedFlights.has(key)) return;
  const existingRecord = serverTrackedFlights.get(key);
  if (existingRecord && options.preserveExisting) return existingRecord;
  const mergedFlight = mergeKnownFlightEnrichment(existingRecord?.flight, flight);
  const record = {
    ...existingRecord,
    flight: compactFlightForTracking(mergedFlight),
    airline: args.airline,
    flightNumber: args.flightNumber,
    date: flight.date,
    lastCheckedAt: new Date().toISOString(),
    notificationState: existingRecord?.notificationState ?? createNotificationState(mergedFlight),
  };
  serverTrackedFlights.set(key, record);
  if (options.persist !== false) saveServerTrackedFlights();
  return record;
}

function queueTrackedFlightObservation(flight, options = {}) {
  const key = trackedFlightKey(flight);
  return queueTrackedFlightWork(key, () => processTrackedFlightObservation(flight, options));
}

function queueTrackedFlightConclusion(flight, changes = []) {
  const key = trackedFlightKey(flight);
  return queueTrackedFlightWork(key, () => concludeTrackedFlight(key, flight, changes));
}

function queueTrackedFlightWork(key, task) {
  const previousWork = trackedObservationQueues.get(key) ?? Promise.resolve();
  const work = previousWork
    .catch(() => undefined)
    .then(task);
  trackedObservationQueues.set(key, work);
  void work.finally(() => {
    if (trackedObservationQueues.get(key) === work) trackedObservationQueues.delete(key);
  }).catch(() => undefined);
  return work;
}

async function concludeTrackedFlight(key, flight, changes = []) {
  if (untrackedFlights.has(key)) {
    const removed = serverTrackedFlights.delete(key);
    if (removed) saveServerTrackedFlights();
    return { ok: true, concluded: true, suppressed: true, serverTrackedFlights: serverTrackedFlights.size };
  }

  const record = serverTrackedFlights.get(key);
  const displayFlight = landedDisplayFlight(record?.flight ?? flight, record?.flight);
  if (displayFlight.status !== "Landed" || !shouldConcludeLandedFlight(displayFlight)) {
    return {
      ok: true,
      deferred: true,
      reason: "Flight has not completed its 10-minute landed display window.",
      serverTrackedFlights: serverTrackedFlights.size,
    };
  }

  const conclusionChanges = changes.length > 0
    ? changes
    : ["The 10-minute landed display period is complete; tracking has ended."];
  const notificationSent = smsAppPassword
    ? await dispatchTextNotification("concluded", displayFlight, conclusionChanges)
    : false;

  untrackedFlights.add(key);
  try {
    saveUntrackedFlights();
  } catch (error) {
    untrackedFlights.delete(key);
    throw error;
  }

  const removed = serverTrackedFlights.delete(key);
  if (removed) saveServerTrackedFlights();
  return {
    ok: true,
    concluded: true,
    notificationSent,
    serverTrackedFlights: serverTrackedFlights.size,
  };
}

async function processTrackedFlightObservation(flight, options = {}) {
  const key = trackedFlightKey(flight);
  if (untrackedFlights.has(key)) return { notificationsSent: 0, suppressed: true };
  const existingRecord = serverTrackedFlights.get(key);
  if (!existingRecord) {
    registerServerTrackedFlight(flight, { persist: options.persist !== false });
    return { notificationsSent: 0, registered: true };
  }

  const displayFlight = landedDisplayFlight(flight, existingRecord.flight);
  const mergedFlight = mergeKnownFlightEnrichment(existingRecord.flight, displayFlight);
  const assessment = evaluateFlightNotificationPolicy(
    existingRecord.flight,
    mergedFlight,
    existingRecord.notificationState,
  );
  let notificationsSent = 0;

  if (smsAppPassword) {
    for (const notification of assessment.notifications) {
      const changes = notification.changes.map((change) => formatPolicyNotificationChange(change, mergedFlight));
      if (await dispatchTextNotification(notification.eventType, mergedFlight, changes)) {
        notificationsSent += 1;
      }
    }
  }

  if (untrackedFlights.has(key) || !serverTrackedFlights.has(key)) {
    return { notificationsSent, suppressed: true };
  }

  serverTrackedFlights.set(key, {
    ...existingRecord,
    flight: compactFlightForTracking(mergedFlight),
    lastCheckedAt: new Date().toISOString(),
    lastError: undefined,
    notificationState: assessment.state,
  });
  if (options.persist !== false || notificationsSent > 0) saveServerTrackedFlights();
  return {
    notificationsSent,
    notificationTypes: assessment.notifications.map((notification) => notification.eventType),
    suppressed: assessment.notifications.length === 0,
  };
}

function serverTrackedFlightList() {
  return [...serverTrackedFlights.values()]
    .map((record) => record.flight)
    .filter(Boolean)
    .sort((a, b) => new Date(b.lastUpdated ?? b.departureTime ?? 0).getTime() - new Date(a.lastUpdated ?? a.departureTime ?? 0).getTime());
}

async function concludeExpiredServerTrackedFlights() {
  if (serverTrackedFlights.size === 0) return;
  const now = Date.now();
  if (conclusionSweepPromise) return conclusionSweepPromise;
  if (now - lastConclusionSweepAt < conclusionSweepIntervalMs) return;
  lastConclusionSweepAt = now;
  conclusionSweepPromise = sweepExpiredServerTrackedFlights();
  try {
    await conclusionSweepPromise;
  } finally {
    conclusionSweepPromise = null;
  }
}

async function sweepExpiredServerTrackedFlights() {
  for (const [key, record] of [...serverTrackedFlights.entries()]) {
    if (shouldConcludeLandedFlight(record.flight)) {
      await queueTrackedFlightConclusion(record.flight).catch((error) => {
        serverTrackedFlights.set(key, {
          ...record,
          lastCheckedAt: new Date().toISOString(),
          lastError: error instanceof Error ? error.message : "Flight conclusion failed.",
        });
        saveServerTrackedFlights();
      });
    }
  }
}

async function pollServerTrackedFlights() {
  if (serverTrackingPollInProgress || serverTrackedFlights.size === 0) return;
  serverTrackingPollInProgress = true;
  try {
    const entries = [...serverTrackedFlights.entries()];
    let nextIndex = 0;
    let registryChanged = false;

    async function worker() {
      while (nextIndex < entries.length) {
        const entry = entries[nextIndex];
        nextIndex += 1;
        if (await pollServerTrackedFlight(...entry)) registryChanged = true;
      }
    }

    const workerCount = Math.min(serverTrackingConcurrency, entries.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    if (registryChanged) saveServerTrackedFlights();
  } finally {
    serverTrackingPollInProgress = false;
  }
}

async function pollServerTrackedFlight(key, record) {
  try {
    if (shouldConcludeLandedFlight(record.flight)) {
      await queueTrackedFlightConclusion(record.flight);
      return false;
    }

    const nextFlight = await lookupFlightData(record.airline, record.flightNumber, record.date, { selectedFlightId: record.flight?.id });
    if (untrackedFlights.has(key) || !serverTrackedFlights.has(key)) return false;
    const displayFlight = landedDisplayFlight(nextFlight, record.flight);
    await queueTrackedFlightObservation(displayFlight, { persist: false });
    return true;
  } catch (error) {
    if (untrackedFlights.has(key) || !serverTrackedFlights.has(key)) return false;
    serverTrackedFlights.set(key, {
      ...record,
      lastCheckedAt: new Date().toISOString(),
      lastError: error instanceof Error ? error.message : "Flight refresh failed.",
    });
    return true;
  }
}

function compactFlightForTracking(flight) {
  if (!flight) return flight;
  return {
    ...flight,
    track: Array.isArray(flight.track) ? flight.track.slice(-120) : undefined,
    alerts: Array.isArray(flight.alerts) ? flight.alerts.slice(0, 4) : [],
  };
}

function mergeKnownFlightEnrichment(previous, next) {
  if (!previous || !next) return next;
  const previousTail = usefulOptionalValue(previous.tailNumber) || usefulOptionalValue(previous.aircraftPosition?.tailNumber);
  const nextTail = usefulOptionalValue(next.tailNumber) || usefulOptionalValue(next.aircraftPosition?.tailNumber);
  const merged = { ...next };

  merged.scheduledDepartureTime = next.scheduledDepartureTime ?? previous.scheduledDepartureTime;
  merged.scheduledArrivalTime = next.scheduledArrivalTime ?? previous.scheduledArrivalTime;
  merged.boardingTime = next.boardingTime ?? previous.boardingTime;

  if (!nextTail && previousTail) {
    merged.tailNumber = previousTail;
    if (merged.aircraftPosition) {
      merged.aircraftPosition = {
        ...merged.aircraftPosition,
        tailNumber: previousTail,
      };
    }
  }

  if (!merged.inboundFrom && previous.inboundFrom) {
    merged.inboundFrom = previous.inboundFrom;
    merged.inboundFlightNumber = previous.inboundFlightNumber;
    merged.inboundStatus = previous.inboundStatus;
    merged.inboundSource = previous.inboundSource;
  } else if (merged.inboundFrom && previous.inboundFrom && inboundNotificationSummary(merged) === inboundNotificationSummary(previous)) {
    merged.inboundFlightNumber = merged.inboundFlightNumber ?? previous.inboundFlightNumber;
    merged.inboundStatus = merged.inboundStatus ?? previous.inboundStatus;
    merged.inboundSource = merged.inboundSource ?? previous.inboundSource;
  }

  return merged;
}

function landedDisplayFlight(flight, previous) {
  if (!flight || flight.status !== "Arrived") return flight;
  const landedAt = previous?.landedAt ?? new Date().toISOString();
  return {
    ...flight,
    status: "Landed",
    landedAt,
    alerts: replaceStatusAlert(flight, "Landed", `${flight.flightNumber} has landed at ${flight.destination.code}. Tracking will conclude in 10 minutes.`),
  };
}

function landedTimestamp(flight) {
  const timestamp = new Date(flight?.landedAt ?? flight?.arrivalTime).getTime();
  return Number.isFinite(timestamp) ? timestamp : Date.now();
}

function shouldConcludeLandedFlight(flight) {
  return flight?.status === "Landed" && Date.now() - landedTimestamp(flight) >= landedDisplayMs;
}

function loadServerTrackedFlights() {
  if (!fs.existsSync(serverTrackedFlightsPath)) return;
  try {
    const records = JSON.parse(fs.readFileSync(serverTrackedFlightsPath, "utf8"));
    if (!Array.isArray(records)) return;
    for (const record of records) {
      if (!record?.flight || !record?.airline || !record?.flightNumber || !record?.date) continue;
      if (record.flight.status === "Arrived") continue;
      const key = trackedFlightKey(record.flight);
      if (!untrackedFlights.has(key)) serverTrackedFlights.set(key, record);
    }
  } catch (error) {
    console.warn("TripTracker could not restore server tracked flights", error);
  }
}

function loadUntrackedFlights() {
  if (!fs.existsSync(untrackedFlightsPath)) return;
  try {
    const keys = JSON.parse(fs.readFileSync(untrackedFlightsPath, "utf8"));
    if (Array.isArray(keys)) keys.filter((key) => typeof key === "string").forEach((key) => untrackedFlights.add(key));
  } catch (error) {
    console.warn("TripTracker could not restore removed flights", error);
  }
}

function saveUntrackedFlights() {
  fs.mkdirSync(runtimeDataDir, { recursive: true });
  fs.writeFileSync(untrackedFlightsPath, JSON.stringify([...untrackedFlights], null, 2));
}

function resumeTrackingFlight(flight) {
  const key = trackedFlightKey(flight);
  if (!untrackedFlights.delete(key)) return;
  try {
    saveUntrackedFlights();
  } catch (error) {
    untrackedFlights.add(key);
    throw error;
  }
}

function saveServerTrackedFlights() {
  try {
    fs.mkdirSync(runtimeDataDir, { recursive: true });
    fs.writeFileSync(serverTrackedFlightsPath, JSON.stringify([...serverTrackedFlights.values()], null, 2));
  } catch (error) {
    console.warn("TripTracker could not persist server tracked flights", error);
  }
}

function loadNotificationEvents() {
  if (!fs.existsSync(notificationEventsPath)) return;
  try {
    const events = JSON.parse(fs.readFileSync(notificationEventsPath, "utf8"));
    if (!Array.isArray(events)) return;
    notificationEvents.push(...events.slice(-50));
  } catch (error) {
    console.warn("TripTracker could not restore notification events", error);
  }
}

function saveNotificationEvents() {
  try {
    fs.mkdirSync(runtimeDataDir, { recursive: true });
    fs.writeFileSync(notificationEventsPath, JSON.stringify(notificationEvents.slice(-50), null, 2));
  } catch (error) {
    console.warn("TripTracker could not persist notification events", error);
  }
}

function inboundNotificationSummary(flight) {
  if (!flight.inboundFrom) return "";
  return `${flight.inboundFrom.code}${flight.inboundFlightNumber ? ` via ${flight.inboundFlightNumber}` : ""}${flight.inboundStatus ? ` ${flight.inboundStatus}` : ""}`;
}

function formatPolicyNotificationChange(change, flight) {
  const previous = change.previous || "Pending";
  switch (change.kind) {
    case "takeoff":
      return `Flight has taken off from ${flight.origin.code}`;
    case "halfway":
      return `Flight is ${Math.max(50, Math.round(change.progress ?? 50))}% through its route`;
    case "descent":
      return `Aircraft has entered descent toward ${flight.destination.code}${change.altitudeFt ? ` at ${Math.round(change.altitudeFt).toLocaleString("en-US")} ft` : ""}`;
    case "ten-minutes":
      return `Aircraft is approximately ${change.remainingMinutes ?? 10} minutes from touchdown at ${flight.destination.code}`;
    case "landed":
      return `Flight has landed at ${flight.destination.code}`;
    case "status":
      return `Status changed from ${previous} to ${change.next}`;
    case "departure-gate":
      return `Departure gate ${change.previous ? `changed from ${change.previous} to` : "assigned"} ${change.next}`;
    case "arrival-gate":
      return `Arrival gate ${change.previous ? `changed from ${change.previous} to` : "assigned"} ${change.next}`;
    case "departure-time":
      return materialTimeChangeText("Departure", change, flight.origin?.timeZone);
    case "arrival-time":
      return materialTimeChangeText("Arrival", change, flight.destination?.timeZone);
    default:
      return "Critical flight information changed";
  }
}

function materialTimeChangeText(label, change, timeZone) {
  const delta = Number(change.deltaMinutes) || 0;
  const direction = delta >= 0 ? "later" : "earlier";
  return `${label} moved ${Math.abs(delta)} minutes ${direction} to ${formatSmsTime(change.next, timeZone)}`;
}

function lookupArgsFromFlight(flight) {
  const match = String(flight.flightNumber ?? "").trim().match(/^([A-Z0-9]{2,3})\s*(\d+[A-Z]?)$/i);
  if (!match || !flight.date) return null;
  return {
    airline: match[1].toUpperCase(),
    flightNumber: match[2].replace(/\D/g, ""),
  };
}

function trackedFlightKey(flight) {
  const args = lookupArgsFromFlight(flight);
  const designator = args ? `${args.airline}-${args.flightNumber}` : flight.flightNumber;
  return `${designator}-${flight.date}-${flight.origin?.code ?? ""}-${flight.destination?.code ?? ""}`;
}

function trackedFlightKeysForRemoval(flight, explicitKey = "") {
  const keys = new Set();
  if (explicitKey) keys.add(explicitKey);
  if (!flight) return [...keys];

  keys.add(trackedFlightKey(flight));
  if (flight.id) {
    for (const [key, record] of serverTrackedFlights.entries()) {
      if (record.flight?.id === flight.id) keys.add(key);
    }
  }
  return [...keys].filter(Boolean);
}

function notificationDeliveryKey(eventType, flight, changes) {
  if (["takeoff", "halfway", "descent", "ten_minutes", "landed"].includes(eventType)) {
    return `${eventType}::${trackedFlightKey(flight)}`;
  }
  const changeFingerprint = eventType === "concluded" ? "" : Array.isArray(changes) ? changes.join("|") : "";
  return [
    eventType,
    trackedFlightKey(flight),
    flight.status,
    flight.departureTime,
    flight.arrivalTime,
    gateText(flight.terminal, flight.boardingGate),
    gateText(flight.arrivalTerminal, flight.arrivalGate),
    usefulOptionalValue(flight.tailNumber) || usefulOptionalValue(flight.aircraftPosition?.tailNumber),
    changeFingerprint,
  ].join("::");
}

function pruneNotificationDeliveryKeys(now) {
  const ttlMs = 10 * 60 * 1000;
  for (const [key, timestamp] of notificationDeliveryKeys.entries()) {
    if (now - timestamp > ttlMs) {
      notificationDeliveryKeys.delete(key);
    }
  }
}

function formatFlightTextSubject(eventType, flight) {
  const route = `${flight.origin.code}-${flight.destination.code}`;
  const prefix = notificationEventCopy(eventType).subject;
  return `TripTracker ${prefix}: ${flight.flightNumber} ${route} ${flight.status}`.slice(0, 120);
}

function formatFlightTextMessage(eventType, flight, changes) {
  const route = `${flight.origin.code}-${flight.destination.code}`;
  const label = notificationEventCopy(eventType).text;
  const header = `TripTracker ${label}: ${flight.flightNumber} ${route}`;
  const status = `Status: ${flight.status}`;
  const departure = flightTimeLine("Departure", flight.origin, flight.departureTime);
  const arrival = flightTimeLine("Arrival", flight.destination, flight.arrivalTime);
  const departureYourTime = easternTimeLine("Departure your time", flight.departureTime, flight.origin.timeZone);
  const arrivalYourTime = easternTimeLine("Arrival your time", flight.arrivalTime, flight.destination.timeZone);
  const boardingGate = `Boarding: ${gateText(flight.terminal, flight.boardingGate)}`;
  const arrivalGate = `Arrival gate: ${gateText(flight.arrivalTerminal, flight.arrivalGate)}`;
  const tailNumber = usefulOptionalValue(flight.tailNumber) || usefulOptionalValue(flight.aircraftPosition?.tailNumber);
  const tail = tailNumber ? `Tail: ${tailNumber}` : "Tail: Pending";
  const inbound = flight.inboundFrom
    ? `Inbound: ${flight.inboundFrom.code}${flight.inboundFlightNumber ? ` via ${flight.inboundFlightNumber}` : ""}${flight.inboundStatus ? ` ${flight.inboundStatus}` : ""}`
    : undefined;
  const changeText = Array.isArray(changes) && changes.length > 0 ? `Changes: ${changes.join("; ")}` : undefined;
  const source = `Source: ${flight.dataSource}${flight.sourceUrl ? ` (${flight.sourceUrl})` : ""}`;

  return [header, status, changeText, departure, departureYourTime, arrival, arrivalYourTime, boardingGate, arrivalGate, tail, inbound, source]
    .filter(Boolean)
    .join("\n")
    .slice(0, 2000);
}

function formatFlightEmailHtml(eventType, flight, changes) {
  const route = `${flight.origin.code}-${flight.destination.code}`;
  const eventLabel = notificationEventCopy(eventType).label;
  const tailNumber = usefulOptionalValue(flight.tailNumber) || usefulOptionalValue(flight.aircraftPosition?.tailNumber);
  const progress = Math.max(0, Math.min(100, Number(flight.progress) || 0));
  const logoUrl = usefulOptionalValue(flight.airlineLogoUrl) || airlineLogoFor(flight.airlineCode);
  const statusColor = emailStatusColor(flight.status);
  const changesList = Array.isArray(changes) && changes.length > 0
    ? changes.map((change) => `<li>${escapeHtml(change)}</li>`).join("")
    : "<li>No material changes reported.</li>";
  const sourceLink = flight.sourceUrl
    ? `<a href="${escapeAttribute(flight.sourceUrl)}" style="color:#0f766e;text-decoration:none;font-weight:700;">Open source</a>`
    : "";
  const inbound = flight.inboundFrom
    ? `${flight.inboundFrom.code}${flight.inboundFrom.city ? ` ${flight.inboundFrom.city}` : ""}${flight.inboundFlightNumber ? ` via ${flight.inboundFlightNumber}` : ""}${flight.inboundStatus ? `, ${flight.inboundStatus}` : ""}`
    : "Pending";

  return `<!doctype html>
<html>
  <body style="margin:0;background:#eef4f3;font-family:Arial,Helvetica,sans-serif;color:#111827;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#eef4f3;padding:24px 12px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:680px;background:#101820;border-radius:18px;overflow:hidden;border:1px solid #26343f;">
            <tr>
              <td style="padding:24px 24px 18px 24px;background:#101820;">
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                  <tr>
                    <td style="width:72px;vertical-align:top;">
                      ${logoUrl ? `<img src="${escapeAttribute(logoUrl)}" alt="${escapeAttribute(flight.airline)}" width="56" height="56" style="display:block;border-radius:12px;background:#ffffff;padding:6px;border:1px solid #d8e2e0;">` : `<div style="width:56px;height:56px;border-radius:12px;background:#ffffff;color:#0f766e;text-align:center;line-height:56px;font-size:20px;font-weight:800;">${escapeHtml(flight.airlineCode)}</div>`}
                    </td>
                    <td style="vertical-align:top;">
                      <div style="color:#7dd3fc;font-size:12px;font-weight:800;letter-spacing:.08em;text-transform:uppercase;">${escapeHtml(eventLabel)}</div>
                      <div style="color:#ffffff;font-size:34px;line-height:1.1;font-weight:800;margin-top:4px;">${escapeHtml(flight.flightNumber)}</div>
                      <div style="color:#b6c4c2;font-size:15px;font-weight:700;margin-top:6px;">${escapeHtml(flight.airline)} &bull; ${escapeHtml(formatEmailDate(flight.date))}</div>
                    </td>
                    <td align="right" style="vertical-align:top;">
                      <span style="display:inline-block;background:${statusColor.background};color:${statusColor.text};border:1px solid ${statusColor.border};border-radius:999px;padding:8px 12px;font-size:13px;font-weight:800;text-transform:uppercase;">${escapeHtml(flight.status)}</span>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
            <tr>
              <td style="padding:18px 24px;background:#12351f;color:#b9fbc0;font-size:20px;font-weight:800;">
                ${escapeHtml(route)} &nbsp; ${escapeHtml(statusLeadText(flight))}
              </td>
            </tr>
            <tr>
              <td style="padding:24px;background:#111827;">
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                  <tr>
                    <td width="42%" style="vertical-align:top;">
                      <div style="color:#8aa09d;font-size:12px;font-weight:800;text-transform:uppercase;">Origin</div>
                      <div style="color:#ffffff;font-size:30px;font-weight:800;margin-top:4px;">${escapeHtml(flight.origin.code)}</div>
                      <div style="color:#d2d9d7;font-size:14px;font-weight:700;">${escapeHtml(flight.origin.name)}</div>
                      <div style="color:#62d982;font-size:26px;font-weight:800;margin-top:12px;">${escapeHtml(formatSmsTime(flight.departureTime, flight.origin.timeZone))}</div>
                      <div style="color:#b6c4c2;font-size:13px;font-weight:800;margin-top:4px;">Your time: ${escapeHtml(formatSmsTime(flight.departureTime, "America/New_York"))}</div>
                    </td>
                    <td width="16%" align="center" style="vertical-align:middle;">
                      <div style="height:4px;background:#3b5350;border-radius:999px;position:relative;">
                        <div style="width:${progress}%;height:4px;background:#8ff7ed;border-radius:999px;"></div>
                      </div>
                      <div style="color:#7dd3fc;font-size:13px;font-weight:800;margin-top:8px;">${progress}%</div>
                    </td>
                    <td width="42%" align="right" style="vertical-align:top;">
                      <div style="color:#8aa09d;font-size:12px;font-weight:800;text-transform:uppercase;">Destination</div>
                      <div style="color:#ffffff;font-size:30px;font-weight:800;margin-top:4px;">${escapeHtml(flight.destination.code)}</div>
                      <div style="color:#d2d9d7;font-size:14px;font-weight:700;">${escapeHtml(flight.destination.name)}</div>
                      <div style="color:#62d982;font-size:26px;font-weight:800;margin-top:12px;">${escapeHtml(formatSmsTime(flight.arrivalTime, flight.destination.timeZone))}</div>
                      <div style="color:#b6c4c2;font-size:13px;font-weight:800;margin-top:4px;">Your time: ${escapeHtml(formatSmsTime(flight.arrivalTime, "America/New_York"))}</div>
                    </td>
                  </tr>
                </table>
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-top:22px;">
                  <tr>
                    ${emailMetricCell("Boarding", gateText(flight.terminal, flight.boardingGate))}
                    ${emailMetricCell("Arrival", gateText(flight.arrivalTerminal, flight.arrivalGate))}
                  </tr>
                  <tr>
                    ${emailMetricCell("Tail", tailNumber || "Pending")}
                    ${emailMetricCell("Inbound", inbound)}
                  </tr>
                </table>
              </td>
            </tr>
            <tr>
              <td style="padding:22px 24px;background:#17212b;border-top:1px solid #26343f;">
                <div style="color:#e5e7eb;font-size:16px;font-weight:800;margin-bottom:10px;">Changes</div>
                <ul style="margin:0;padding-left:20px;color:#cbd5d1;font-size:14px;line-height:1.6;">${changesList}</ul>
              </td>
            </tr>
            <tr>
              <td style="padding:18px 24px;background:#101820;color:#9ca3af;font-size:12px;line-height:1.5;">
                Source: ${escapeHtml(flight.dataSource)} ${sourceLink}<br>
                Updated: ${escapeHtml(formatSmsTime(flight.lastUpdated, "America/New_York"))}
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

function notificationEventCopy(eventType) {
  const copy = {
    tracked: { subject: "Tracking", text: "tracking", label: "Tracking started" },
    critical: { subject: "Critical update", text: "critical update", label: "Critical flight update" },
    takeoff: { subject: "Takeoff", text: "takeoff", label: "Takeoff" },
    halfway: { subject: "Halfway", text: "halfway milestone", label: "Halfway milestone" },
    descent: { subject: "Descent", text: "descent", label: "Descent started" },
    ten_minutes: { subject: "Landing soon", text: "landing soon", label: "10 minutes to touchdown" },
    landed: { subject: "Landed", text: "landed", label: "Flight landed" },
    concluded: { subject: "Concluded", text: "concluded", label: "Tracking concluded" },
    updated: { subject: "Update", text: "update", label: "Flight update" },
  };
  return copy[eventType] ?? copy.updated;
}

function emailMetricCell(label, value) {
  return `<td width="50%" style="padding:8px 6px 8px 0;">
    <div style="background:#1f2933;border:1px solid #33424f;border-radius:12px;padding:14px 16px;">
      <div style="color:#9ca3af;font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.04em;">${escapeHtml(label)}</div>
      <div style="color:#fde047;font-size:20px;font-weight:800;margin-top:6px;line-height:1.2;">${escapeHtml(value)}</div>
    </div>
  </td>`;
}

function emailStatusColor(status) {
  if (status === "Landed") return { background: "#dcfce7", text: "#166534", border: "#86efac" };
  if (status === "Arrived") return { background: "#dcfce7", text: "#166534", border: "#86efac" };
  if (status === "En Route") return { background: "#dbeafe", text: "#1d4ed8", border: "#93c5fd" };
  if (status === "Delayed" || status === "Cancelled") return { background: "#fee2e2", text: "#991b1b", border: "#fca5a5" };
  if (status === "Boarding") return { background: "#fef3c7", text: "#92400e", border: "#fcd34d" };
  return { background: "#e5e7eb", text: "#374151", border: "#d1d5db" };
}

function statusLeadText(flight) {
  const now = Date.now();
  const departure = new Date(flight.departureTime).getTime();
  const arrival = new Date(flight.arrivalTime).getTime();
  if (flight.status === "Landed") return `landed ${durationText(now - landedTimestamp(flight))} ago`;
  if (flight.status === "Arrived") return `arrived ${durationText(now - arrival)} ago`;
  if (flight.status === "En Route") return `arriving in ${durationText(arrival - now)}`;
  if (flight.status === "Delayed") return `delayed departure ${formatSmsTime(flight.departureTime, flight.origin?.timeZone)}`;
  if (flight.status === "Boarding") return `boarding, departs in ${durationText(departure - now)}`;
  if (flight.status === "Cancelled") return "cancelled";
  return `departs in ${durationText(departure - now)}`;
}

function durationText(ms) {
  const absoluteMinutes = Math.max(0, Math.round(Math.abs(ms) / 60000));
  const hours = Math.floor(absoluteMinutes / 60);
  const minutes = absoluteMinutes % 60;
  if (hours === 0) return `${minutes}m`;
  return `${hours}h ${minutes.toString().padStart(2, "0")}m`;
}

function formatEmailDate(value) {
  try {
    return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" }).format(new Date(`${value}T00:00:00`));
  } catch {
    return value;
  }
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeAttribute(value) {
  return escapeHtml(value).replace(/`/g, "&#96;");
}

function flightTimeLine(label, airport, value) {
  const airportName = usefulOptionalValue(airport?.name);
  const city = usefulOptionalValue(airport?.city);
  const airportDetail = airportName ? `${airport.code} / ${airportName}` : airport?.code;
  const cityText = city ? `, ${city}` : "";
  return `${label}: ${formatSmsTime(value, airport?.timeZone)} ${airportDetail}${cityText}`;
}

function easternTimeLine(label, value, airportTimeZone) {
  if (!value) return undefined;
  return `${label}: ${formatSmsTime(value, "America/New_York")}`;
}

function formatSmsTime(value, timeZone) {
  if (!value) return "pending";
  try {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "pending";
    return new Intl.DateTimeFormat("en-US", {
      hour: "numeric",
      minute: "2-digit",
      timeZone: timeZone ?? "America/New_York",
      timeZoneName: "short",
    }).format(date);
  } catch {
    return "pending";
  }
}

function gateText(terminal, gate) {
  const cleanTerminal = usefulOptionalValue(terminal);
  const cleanGate = usefulOptionalValue(gate);
  if (cleanTerminal && cleanGate) return `${cleanTerminal} / ${cleanGate}`;
  if (cleanGate) return cleanGate;
  if (cleanTerminal) return `Terminal ${cleanTerminal}`;
  return "Pending";
}

async function lookupFlightAware(ident, date, options = {}) {
  const apiKey = process.env.FLIGHTAWARE_AEROAPI_KEY;
  if (!apiKey) {
    throw new Error("FlightAware API key is not configured.");
  }

  if (options.selectedFlightId) {
    const selectedFlight = await fetchFlightAwareFlightById(options.selectedFlightId, apiKey);
    if (!selectedFlight) return null;
    const mappedFlight = mapFlightAwareFlight(selectedFlight, date);
    return options.summaryOnly ? mappedFlight : enrichFlightAwarePosition(mappedFlight, apiKey);
  }

  const params = new URLSearchParams({
    ident_type: "designator",
    start: addDays(date, -1),
    end: addDays(date, 2),
    max_pages: "1",
  });
  const flightAwareResponse = await fetch(`${flightAwareBaseUrl}/flights/${encodeURIComponent(ident)}?${params.toString()}`, {
    headers: { "x-apikey": apiKey },
  });

  if (!flightAwareResponse.ok) {
    throw new Error(`FlightAware returned ${flightAwareResponse.status}.`);
  }

  const payload = await flightAwareResponse.json();
  const candidates = flightsForRequestedDate(payload.flights ?? [], date);
  if (options.allowAmbiguous && candidates.length > 1) {
    return ambiguousFlightLookup(candidates, ident, date);
  }
  const flight = chooseFlight(payload.flights ?? [], date);
  if (!flight) return null;
  const mappedFlight = mapFlightAwareFlight(flight, date);
  return options.summaryOnly ? mappedFlight : enrichFlightAwarePosition(mappedFlight, apiKey);
}

async function lookupWebFlight(ident, airline, flightNumber, date, options = {}) {
  const errors = [];
  const candidateDates = webLookupDates(date);

  for (const lookupDate of candidateDates) {
    try {
      const flightStatsUrl = flightStatsUrlFor(airline, flightNumber, lookupDate);
      const flightStatsResponse = await fetch(flightStatsUrl, { headers: browserHeaders() });
      if (!flightStatsResponse.ok) {
        throw new Error(`FlightStats returned ${flightStatsResponse.status}.`);
      }
      const html = await flightStatsResponse.text();
      const candidates = parseFlightStatsSegmentCandidates(html, ident, airline, flightNumber, lookupDate, flightStatsUrl);
      if (options.selectedFlightId) {
        const selected = candidates.find((candidate) => candidate.id === options.selectedFlightId);
        if (selected) return await enrichFlightStatsSegmentCandidate(selected, ident, airline, flightNumber, lookupDate);
      } else if (options.allowAmbiguous && candidates.length > 1) {
        return ambiguousFlightLookupFromMappedFlights(candidates, ident, lookupDate);
      } else if (options.summaryOnly && candidates.length === 1) {
        return candidates[0];
      }
    } catch (error) {
      errors.push(error instanceof Error ? `FlightStats candidates ${lookupDate}: ${error.message}` : `FlightStats candidates ${lookupDate}: parse failed.`);
    }
  }

  for (const lookupDate of candidateDates) {
    try {
      const flightAwarePublicFlight = await lookupFlightAwarePublic(ident, airline, flightNumber, lookupDate);
      if (!flightAwarePublicFlight) {
        throw new Error("FlightAware public page did not expose this flight.");
      }
      return flightAwarePublicFlight;
    } catch (error) {
      errors.push(error instanceof Error ? `FlightAware public ${lookupDate}: ${error.message}` : `FlightAware public ${lookupDate}: parse failed.`);
    }
  }

  for (const lookupDate of candidateDates) {
    const query = `${ident} ${airline} ${flightNumber} flight status ${lookupDate}`;
    const url = `https://www.google.com/search?${new URLSearchParams({ q: query, hl: "en" }).toString()}`;
    try {
      const searchResponse = await fetch(url, { headers: browserHeaders() });
      if (!searchResponse.ok) {
        throw new Error(`Google flight search returned ${searchResponse.status}.`);
      }
      const html = await searchResponse.text();
      return parseGoogleFlightCard(html, ident, airline, flightNumber, lookupDate, url);
    } catch (error) {
      errors.push(error instanceof Error ? `Google ${lookupDate}: ${error.message}` : `Google ${lookupDate}: flight card parse failed.`);
    }
  }

  for (const lookupDate of candidateDates) {
    try {
      const flightStatsUrl = flightStatsUrlFor(airline, flightNumber, lookupDate);
      const flightStatsResponse = await fetch(flightStatsUrl, { headers: browserHeaders() });
      if (!flightStatsResponse.ok) {
        throw new Error(`FlightStats returned ${flightStatsResponse.status}.`);
      }
      const html = await flightStatsResponse.text();
      return parseFlightStatsPage(html, ident, airline, flightNumber, lookupDate, flightStatsUrl);
    } catch (error) {
      errors.push(error instanceof Error ? `FlightStats ${lookupDate}: ${error.message}` : `FlightStats ${lookupDate}: parse failed.`);
    }
  }

  throw new Error(errors.join(" "));
}

async function lookupFlightAwarePublic(ident, airline, flightNumber, date) {
  const sourceUrl = `https://www.flightaware.com/live/flight/${encodeURIComponent(ident)}`;
  const publicFlight = await fetchFlightAwarePublicFlight(sourceUrl);
  if (!publicFlight) return null;

  const publicIdent = compactIdent(publicFlight.displayIdent ?? publicFlight.iataIdent ?? publicFlight.ident ?? "");
  const expectedIdent = compactIdent(ident);
  const expectedIataIdent = compactIdent(`${airline}${flightNumber}`);
  if (![expectedIdent, expectedIataIdent].includes(publicIdent)) return null;

  const origin = airportFromPublicFlightAware(publicFlight.origin);
  const destination = airportFromPublicFlightAware(publicFlight.destination);
  if (!origin || !destination) return null;

  const departureTimes = publicTimeValue(publicFlight.takeoffTimes) ? publicFlight.takeoffTimes : publicFlight.gateDepartureTimes;
  const arrivalTimes = publicTimeValue(publicFlight.landingTimes) ? publicFlight.landingTimes : publicFlight.gateArrivalTimes;
  const departureEpoch = publicTimeValue(departureTimes);
  const arrivalEpoch = publicTimeValue(arrivalTimes);
  if (!departureEpoch || !arrivalEpoch || !publicFlightMatchesDepartureDate(departureEpoch, date, origin.timeZone)) return null;

  const departureTime = new Date(departureEpoch * 1000).toISOString();
  const arrivalTime = new Date(arrivalEpoch * 1000).toISOString();
  const scheduledDepartureEpoch = publicScheduledTimeValue(departureTimes);
  const scheduledArrivalEpoch = publicScheduledTimeValue(arrivalTimes);
  const boardingEpoch = publicTimeValue(publicFlight.boardingTimes);
  const status = inboundStatusFromPublicFlight(publicFlight);
  const track = publicFlightTrack(publicFlight);
  const position = publicTrackPositionWithTelemetry(track) ?? estimatedPosition(origin, destination, status, departureTime, arrivalTime);
  const tailNumber = usefulOptionalValue(publicFlight.aircraft?.tail);

  return {
    id: `flightaware-public-${expectedIdent}-${date}`,
    airline: airlineNameFromCode(airline),
    airlineCode: airline,
    airlineLogoUrl: airlineLogoFor(airline),
    flightNumber: `${airline} ${flightNumber}`,
    date,
    origin,
    destination,
    departureTime,
    arrivalTime,
    scheduledDepartureTime: scheduledDepartureEpoch ? new Date(scheduledDepartureEpoch * 1000).toISOString() : undefined,
    scheduledArrivalTime: scheduledArrivalEpoch ? new Date(scheduledArrivalEpoch * 1000).toISOString() : undefined,
    boardingTime: boardingEpoch
      ? new Date(boardingEpoch * 1000).toISOString()
      : optionalIsoTimestamp(publicFlight.boardingTime ?? publicFlight.boarding_time),
    boardingGate: usefulAirportValue(publicFlight.origin?.gate),
    arrivalGate: usefulAirportValue(publicFlight.destination?.gate),
    terminal: usefulAirportValue(publicFlight.origin?.terminal),
    arrivalTerminal: usefulAirportValue(publicFlight.destination?.terminal),
    status,
    progress: progressFromTimes(status, departureTime, arrivalTime),
    altitudeFt: position?.altitudeFt ?? 0,
    groundSpeedMph: position?.groundSpeedMph ?? 0,
    tailNumber,
    aircraftPosition: position,
    track: track.length > 0 ? track : undefined,
    lastUpdated: new Date().toISOString(),
    dataSource: "FlightAware public page",
    sourceUrl,
    alerts: [
      {
        id: `flightaware-public-${expectedIdent}-${date}-status`,
        type: "status",
        priority: status === "Delayed" || status === "Cancelled" ? "critical" : "high",
        title: status,
        message: `Parsed ${origin.code} to ${destination.code} from FlightAware public tracking data.`,
        timestamp: new Date().toISOString(),
      },
    ],
  };
}

async function enrichFlightAwarePublicMetadata(mappedFlight, ident) {
  if (mappedFlight.inboundFrom && mappedFlight.tailNumber && isTrackedAircraftPosition(mappedFlight.aircraftPosition)) {
    return mappedFlight;
  }

  const publicFlight = await fetchFlightAwarePublicFlight(`https://www.flightaware.com/live/flight/${encodeURIComponent(ident)}`);
  if (!publicFlight || !publicFlightMatches(publicFlight, mappedFlight, ident)) {
    return mappedFlight;
  }

  const matchingDate = publicFlightMatchesMappedDate(publicFlight, mappedFlight);
  const publicTrack = matchingDate ? publicFlightTrack(publicFlight) : [];
  const publicPosition = publicTrackPositionWithTelemetry(publicTrack);
  const usePublicPosition = shouldUseTrackedPosition(mappedFlight.aircraftPosition, publicPosition);
  const tailNumber = mappedFlight.tailNumber ?? usefulOptionalValue(publicFlight.aircraft?.tail) ?? usefulOptionalValue(publicPosition?.tailNumber);
  const positionEnrichedFlight = usePublicPosition
    ? {
        ...mappedFlight,
        tailNumber,
        aircraftPosition: publicPosition,
        track: publicTrack,
        altitudeFt: publicPosition.altitudeFt ?? mappedFlight.altitudeFt,
        groundSpeedMph: publicPosition.groundSpeedMph ?? mappedFlight.groundSpeedMph,
        lastUpdated: new Date().toISOString(),
        dataSource: mappedFlight.dataSource.includes(publicPosition.source)
          ? mappedFlight.dataSource
          : `${mappedFlight.dataSource} + ${publicPosition.source}`,
      }
    : {
        ...mappedFlight,
        tailNumber,
      };
  const inboundLink = publicFlight.inboundFlight?.linkUrl;
  if (!inboundLink || mappedFlight.inboundFrom) {
    return positionEnrichedFlight;
  }

  const inboundFlight = await fetchFlightAwarePublicFlight(new URL(inboundLink, "https://www.flightaware.com").toString()).catch(() => null);
  const inboundDestinationCode = publicAirportCode(inboundFlight?.destination);
  if (!inboundFlight || inboundDestinationCode !== mappedFlight.origin.code) {
    return positionEnrichedFlight;
  }

  const inboundFrom = airportFromPublicFlightAware(inboundFlight.origin);
  if (!inboundFrom) {
    return positionEnrichedFlight;
  }
  const inboundFlightNumber = flightNumberFromPublicIdent(inboundFlight.displayIdent ?? inboundFlight.ident);
  const outboundIdentifiers = callsignCandidates(mappedFlight, ident);
  const inboundIdentifiers = callsignCandidates({
    airlineCode: inboundFlightNumber?.split(" ")[0],
    flightNumber: inboundFlightNumber,
    origin: inboundFrom,
    destination: mappedFlight.origin,
  }, inboundFlight.displayIdent ?? inboundFlight.ident);
  const directInboundPosition = await findAdsbPositionByCallsigns(
    [...outboundIdentifiers, ...inboundIdentifiers],
    { origin: inboundFrom, destination: mappedFlight.origin },
  ).catch(() => null);
  const surfaceTurnaroundPosition = await findAirportSurfaceTailForTurnaround(
    mappedFlight.origin,
    mappedFlight.destination,
    mappedFlight.airlineCode,
    [...outboundIdentifiers, ...inboundIdentifiers],
  ).catch(() => null);
  const inboundTailNumber = tailNumber ??
    usefulOptionalValue(inboundFlight.aircraft?.tail) ??
    usefulOptionalValue(directInboundPosition?.tailNumber) ??
    usefulOptionalValue(surfaceTurnaroundPosition?.tailNumber) ??
    await findAdsbTailForInboundFlight(inboundFrom, mappedFlight.origin, inboundFlightNumber, inboundFlight.displayIdent ?? inboundFlight.ident).catch(() => undefined);

  return {
    ...positionEnrichedFlight,
    tailNumber: inboundTailNumber,
    aircraftPosition: positionEnrichedFlight.aircraftPosition ?? directInboundPosition ?? surfaceTurnaroundPosition ?? undefined,
    altitudeFt: positionEnrichedFlight.altitudeFt || directInboundPosition?.altitudeFt || surfaceTurnaroundPosition?.altitudeFt || 0,
    groundSpeedMph: positionEnrichedFlight.groundSpeedMph || directInboundPosition?.groundSpeedMph || surfaceTurnaroundPosition?.groundSpeedMph || 0,
    inboundFrom,
    inboundFlightNumber,
    inboundStatus: inboundStatusFromPublicFlight(inboundFlight),
    inboundSource: "FlightAware public page",
  };
}

function inboundStatusFromPublicFlight(flight) {
  if (!flight) return undefined;
  if (flight.cancelled) return "Cancelled";

  const nowSeconds = Date.now() / 1000;
  const actualLanding = Number(flight.landingTimes?.actual);
  const actualTakeoff = Number(flight.takeoffTimes?.actual);
  const estimatedTakeoff = Number(flight.takeoffTimes?.estimated ?? flight.takeoffTimes?.scheduled);
  const estimatedLanding = Number(flight.landingTimes?.estimated ?? flight.landingTimes?.scheduled);
  const statusText = String(flight.flightStatus ?? "").toLowerCase();

  if (Number.isFinite(actualLanding) && actualLanding > 0) return "Arrived";
  if (Number.isFinite(actualTakeoff) && actualTakeoff > 0) return "En Route";
  if (/\b(arrived|landed)\b/.test(statusText)) return "Arrived";
  if (/\b(en route|departed|airborne|in air)\b/.test(statusText)) return "En Route";
  if (/\bdelayed\b/.test(statusText)) return "Delayed";
  if (/\bboarding\b/.test(statusText)) return "Boarding";
  if (Number.isFinite(estimatedTakeoff) && estimatedTakeoff <= nowSeconds && (!Number.isFinite(estimatedLanding) || estimatedLanding > nowSeconds)) return "En Route";
  return "Scheduled";
}

function publicTimeValue(times) {
  const actual = Number(times?.actual);
  const estimated = Number(times?.estimated);
  const scheduled = Number(times?.scheduled);
  if (Number.isFinite(actual) && actual > 0) return actual;
  if (Number.isFinite(estimated) && estimated > 0) return estimated;
  if (Number.isFinite(scheduled) && scheduled > 0) return scheduled;
  return null;
}

function publicScheduledTimeValue(times) {
  const scheduled = Number(times?.scheduled);
  return Number.isFinite(scheduled) && scheduled > 0 ? scheduled : null;
}

function publicFlightMatchesDepartureDate(departureEpoch, date, originTimeZone) {
  return publicFlightDateForTimeZone(departureEpoch, originTimeZone) === date;
}

function publicFlightDateForTimeZone(epochSeconds, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timeZone ?? "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date(epochSeconds * 1000));
    const part = (type) => parts.find((item) => item.type === type)?.value ?? "";
    return `${part("year")}-${part("month")}-${part("day")}`;
  } catch {
    return "";
  }
}

function publicFlightTrack(publicFlight) {
  const rawTrack = Array.isArray(publicFlight.track) ? publicFlight.track : [];
  return rawTrack
    .map((point) => {
      const coordinates = Array.isArray(point.coord) ? point.coord : [];
      const lon = Number(coordinates[0]);
      const lat = Number(coordinates[1]);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
      const altitude = numberFromPublicTrackValue(point.alt);
      const groundSpeed = numberFromPublicTrackValue(point.gs);
      const timestamp = Number(point.timestamp);
      return {
        lat,
        lon,
        altitudeFt: Number.isFinite(altitude) ? Math.round(altitude * 100) : undefined,
        groundSpeedMph: Number.isFinite(groundSpeed) ? Math.round(groundSpeed * 1.15078) : undefined,
        headingDeg: Number(publicFlight.heading),
        timestamp: Number.isFinite(timestamp) ? new Date(timestamp * 1000).toISOString() : undefined,
        source: "FlightAware public track",
        callsign: compactIdent(publicFlight.displayIdent ?? publicFlight.ident),
        aircraftHex: publicFlight.hexid ?? undefined,
        tailNumber: usefulOptionalValue(publicFlight.aircraft?.tail),
      };
    })
    .filter(Boolean);
}

function numberFromPublicTrackValue(value) {
  if (value === null || value === undefined || value === "") return NaN;
  return Number(value);
}

function publicTrackPositionWithTelemetry(track) {
  const latestPosition = track.at(-1);
  if (!latestPosition) return null;
  const latestTelemetry = [...track].reverse().find((point) => (
    Number.isFinite(point.altitudeFt) && point.altitudeFt > 0 ||
    Number.isFinite(point.groundSpeedMph) && point.groundSpeedMph > 0 ||
    usefulOptionalValue(point.tailNumber)
  ));
  if (!latestTelemetry) return latestPosition;

  return {
    ...latestPosition,
    altitudeFt: latestPosition.altitudeFt ?? latestTelemetry.altitudeFt,
    groundSpeedMph: latestPosition.groundSpeedMph ?? latestTelemetry.groundSpeedMph,
    tailNumber: latestPosition.tailNumber ?? latestTelemetry.tailNumber,
  };
}

async function findAdsbTailForInboundFlight(origin, destination, inboundFlightNumber, publicIdent) {
  if (!origin || !destination || !inboundFlightNumber) return undefined;
  const [airlineCode = ""] = inboundFlightNumber.split(" ");
  const identifiers = callsignCandidates({
    airlineCode,
    flightNumber: inboundFlightNumber,
    origin,
    destination,
  }, publicIdent);
  if (identifiers.length === 0) return undefined;

  const searchPoints = routeSearchPoints(origin, destination);
  const aircraftLists = await Promise.all(
    searchPoints.map((point) => fetchAdsbPoint(point.lat, point.lon, point.radiusNm).catch(() => [])),
  );
  const aircraft = dedupeAircraft(aircraftLists.flat());
  const match = bestAdsbMatch(aircraft, identifiers, { origin, destination });
  return usefulOptionalValue(match?.tailNumber);
}

async function findAirportSurfaceTailForTurnaround(origin, destination, airlineCode, identifiers = []) {
  if (!origin || !destination) return null;
  const aircraft = dedupeAircraft(await fetchAdsbPoint(origin.lat, origin.lon, 12).catch(() => []));
  const identifierSet = new Set(identifiers.map(compactIdent).filter(Boolean));
  const exactCallsignMatches = aircraft
    .filter((item) => identifierSet.has(cleanAdsbCallsign(item)))
    .map((item) => aircraftPositionFromAdsbItem(item, item._triptrackerAdsbSource, origin, destination))
    .filter((position) => position?.tailNumber);
  if (exactCallsignMatches.length > 0) {
    return exactCallsignMatches.sort((a, b) => Number(a.seenPositionSeconds ?? 999) - Number(b.seenPositionSeconds ?? 999))[0];
  }

  const airline = normalizeAirlineCode(String(airlineCode ?? ""));
  if (airline !== "WN") return null;

  const southwestSurfaceMatches = aircraft
    .filter((item) => isLikelySouthwestRegistration(item.r))
    .map((item) => aircraftPositionFromAdsbItem(item, item._triptrackerAdsbSource, origin, destination))
    .filter((position) => position?.tailNumber && position.altitudeFt <= 1000 && haversineMiles(position.lat, position.lon, origin.lat, origin.lon) <= 5);
  const uniqueTailNumbers = new Set(southwestSurfaceMatches.map((position) => position.tailNumber));
  return uniqueTailNumbers.size === 1 ? southwestSurfaceMatches[0] : null;
}

function isLikelySouthwestRegistration(value) {
  const tailNumber = usefulOptionalValue(value);
  return Boolean(tailNumber && /^N[A-Z0-9]+WN$/i.test(tailNumber));
}

async function fetchFlightAwarePublicFlight(url) {
  const response = await fetch(url, { headers: browserHeaders() });
  if (!response.ok) return null;
  const html = await response.text();
  const bootstrap = parseFlightAwareBootstrap(html);
  const flights = Object.values(bootstrap?.flights ?? {});
  return flights.find(Boolean) ?? null;
}

function parseFlightAwareBootstrap(html) {
  const match = html.match(/var trackpollBootstrap = (\{[\s\S]*?\});\s*<\/script>/);
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

function publicFlightMatches(publicFlight, mappedFlight, ident) {
  const publicIdent = compactIdent(publicFlight.displayIdent ?? publicFlight.ident ?? "");
  const requestedIdent = compactIdent(ident);
  const publicOrigin = publicAirportCode(publicFlight.origin);
  const publicDestination = publicAirportCode(publicFlight.destination);
  return publicIdent === requestedIdent &&
    publicOrigin === mappedFlight.origin.code &&
    publicDestination === mappedFlight.destination.code;
}

function publicFlightMatchesMappedDate(publicFlight, mappedFlight) {
  const departureTimes = publicTimeValue(publicFlight.takeoffTimes)
    ? publicFlight.takeoffTimes
    : publicFlight.gateDepartureTimes;
  const departureEpoch = publicTimeValue(departureTimes);
  return Boolean(
    departureEpoch &&
    mappedFlight.date &&
    publicFlightMatchesDepartureDate(departureEpoch, mappedFlight.date, mappedFlight.origin?.timeZone),
  );
}

function publicAirportCode(airport) {
  return String(airport?.iata ?? airport?.altIdent ?? airport?.icao ?? "")
    .replace(/^K(?=[A-Z]{3}$)/, "")
    .toUpperCase();
}

function airportFromPublicFlightAware(airport) {
  const code = publicAirportCode(airport);
  if (!code) return null;
  const known = airportCatalog[code];
  if (known) return known;

  const coordinates = Array.isArray(airport?.coord) ? airport.coord : [];
  const lon = Number(coordinates[0]);
  const lat = Number(coordinates[1]);
  return {
    code,
    name: airport?.friendlyName ?? `${code} Airport`,
    city: String(airport?.friendlyLocation ?? code).split(",")[0],
    lat: Number.isFinite(lat) ? lat : 0,
    lon: Number.isFinite(lon) ? lon : 0,
    timeZone: String(airport?.TZ ?? "America/New_York").replace(/^:/, ""),
  };
}

function flightNumberFromPublicIdent(ident) {
  const normalized = String(ident ?? "").toUpperCase();
  const match = normalized.match(/^([A-Z]{3})(\d+[A-Z]?)$/);
  if (match) {
    return `${airlineIataByIcao[match[1]] ?? match[1]} ${match[2]}`;
  }
  const shortMatch = normalized.match(/^([A-Z0-9]{2})(\d+[A-Z]?)$/);
  return shortMatch ? `${shortMatch[1]} ${shortMatch[2]}` : usefulOptionalValue(normalized);
}

function webLookupDates(date) {
  return [date];
}

function browserHeaders() {
  return {
    "accept-language": "en-US,en;q=0.9",
    "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36",
  };
}

function airplanesLiveHeaders() {
  return {
    ...browserHeaders(),
    "referer": "https://airplanes.live/",
  };
}

function flightStatsUrlFor(airline, flightNumber, date) {
  const [year, month, day] = date.split("-");
  return `https://www.flightstats.com/v2/flight-tracker/${airline}/${flightNumber}?${new URLSearchParams({
    year,
    month: String(Number(month)),
    date: String(Number(day)),
  }).toString()}`;
}

function parseGoogleFlightCard(html, ident, airline, flightNumber, date, sourceUrl) {
  const text = decodeHtml(html)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const route = findRoute(text);
  if (!route) {
    throw new Error("Web search did not expose a parseable flight-card route.");
  }

  const origin = airportForRouteCode(route.origin, text);
  const destination = airportForRouteCode(route.destination, text);

  const status = findStatus(text);
  const times = findFlightTimes(text, date, origin.timeZone, destination.timeZone);
  const gates = [...text.matchAll(/Terminal\s+([A-Z0-9/]+)\s+Gate\s+([A-Z0-9/]+)/gi)];
  const updated = text.match(/Updated\s+([^.;]+?)(?:\s+·|\s+-|\s+Cirium|\s*$)/i)?.[1]?.trim();

  return {
    id: `web-${ident}-${date}`,
    airline: airlineNameFromCode(airline),
    airlineCode: airline,
    airlineLogoUrl: airlineLogoFor(airline),
    flightNumber: `${airline} ${flightNumber}`,
    date,
    origin,
    destination,
    departureTime: times.departureTime,
    arrivalTime: times.arrivalTime,
    boardingGate: usefulAirportValue(gates[0]?.[2]),
    arrivalGate: usefulAirportValue(gates[1]?.[2]),
    terminal: usefulAirportValue(gates[0]?.[1]),
    arrivalTerminal: usefulAirportValue(gates[1]?.[1]),
    status,
    progress: progressFromTimes(status, times.departureTime, times.arrivalTime),
    altitudeFt: 0,
    groundSpeedMph: 0,
    aircraftPosition: estimatedPosition(origin, destination, status, times.departureTime, times.arrivalTime),
    lastUpdated: new Date().toISOString(),
    dataSource: `Web search flight card${updated ? `, updated ${updated}` : ""}`,
    sourceUrl,
    alerts: [
      {
        id: `web-${ident}-${date}-status`,
        type: "status",
        priority: status === "Delayed" || status === "Cancelled" ? "critical" : "high",
        title: status,
        message: `Parsed ${route.origin} to ${route.destination} from public web-search flight results.`,
        timestamp: new Date().toISOString(),
      },
    ],
  };
}

function parseFlightStatsSegmentCandidates(html, ident, airline, flightNumber, date, sourceUrl) {
  const [year, month, day] = date.split("-");
  const candidates = [];
  const rowPattern = /<a[^>]+href="([^"]*\/v2\/flight-tracker\/[^"]*flightId=\d+[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = rowPattern.exec(html))) {
    const href = decodeHtml(match[1]).replace(/&amp;/g, "&");
    let url;
    try {
      url = new URL(href, "https://www.flightstats.com");
    } catch {
      continue;
    }
    if (!url.pathname.toUpperCase().endsWith(`/${airline}/${flightNumber}`)) continue;
    if (url.searchParams.get("year") !== year) continue;
    if (Number(url.searchParams.get("month")) !== Number(month)) continue;
    if (Number(url.searchParams.get("date")) !== Number(day)) continue;

    const text = plainText(match[2]);
    const row = text.match(/^(\d{1,2}:\d{2})\s+[A-Z]{2,4}\s+([A-Z0-9]{3})\s+(.+?)\s+([A-Z0-9]{3})\s+(.+?)\s+(\d{1,2}:\d{2})\s+[A-Z]{2,4}$/i);
    if (!row) continue;

    const [, departureWallTime, originCode, originCity, destinationCode, destinationCity, arrivalWallTime] = row;
    const origin = airportForRouteCode(originCode.toUpperCase(), `${originCity} ${originCode}`);
    const destination = airportForRouteCode(destinationCode.toUpperCase(), `${destinationCity} ${destinationCode}`);
    const times = normalizeFlightTimeRange(
      wallTimeToUtcIso(date, departureWallTime, origin.timeZone),
      wallTimeToUtcIso(date, arrivalWallTime, destination.timeZone),
    );
    const status = findStatus(text);
    const id = `flightstats-${ident}-${date}-${url.searchParams.get("flightId")}`;
    candidates.push({
      id,
      airline: airlineNameFromCode(airline),
      airlineCode: airline,
      airlineLogoUrl: airlineLogoFor(airline),
      flightNumber: `${airline} ${flightNumber}`,
      date,
      origin,
      destination,
      departureTime: times.departureTime,
      arrivalTime: times.arrivalTime,
      scheduledDepartureTime: times.departureTime,
      scheduledArrivalTime: times.arrivalTime,
      boardingGate: "TBD",
      arrivalGate: "TBD",
      terminal: "TBD",
      arrivalTerminal: "TBD",
      status,
      progress: progressFromTimes(status, times.departureTime, times.arrivalTime),
      altitudeFt: 0,
      groundSpeedMph: 0,
      aircraftPosition: estimatedPosition(origin, destination, status, times.departureTime, times.arrivalTime),
      lastUpdated: new Date().toISOString(),
      dataSource: "FlightStats schedule list, powered by Cirium",
      sourceUrl: url.toString(),
      alerts: [
        {
          id: `${id}-status`,
          type: "status",
          priority: status === "Delayed" || status === "Cancelled" ? "critical" : "high",
          title: status,
          message: `Parsed ${origin.code} to ${destination.code} from FlightStats same-day segment list.`,
          timestamp: new Date().toISOString(),
        },
      ],
    });
  }
  return candidates;
}

async function enrichFlightStatsSegmentCandidate(candidate, ident, airline, flightNumber, date) {
  if (!candidate?.sourceUrl) return candidate;
  const response = await fetch(candidate.sourceUrl, { headers: browserHeaders() });
  if (!response.ok) return candidate;
  const html = await response.text();
  try {
    const detailedFlight = parseFlightStatsPage(html, ident, airline, flightNumber, date, candidate.sourceUrl, candidate.id);
    if (detailedFlight.origin.code !== candidate.origin.code || detailedFlight.destination.code !== candidate.destination.code) {
      return candidate;
    }
    return mergeKnownFlightEnrichment(candidate, detailedFlight);
  } catch {
    return candidate;
  }
}

function parseFlightStatsPage(html, ident, airline, flightNumber, date, sourceUrl, flightId) {
  const text = plainText(html);
  const route = findFlightStatsRoute(text, airline, flightNumber) ?? findRoute(text);
  if (!route) {
    throw new Error("FlightStats page did not expose a parseable route.");
  }

  const origin = airportForRouteCode(route.origin, text);
  const destination = airportForRouteCode(route.destination, text);

  const status = findStatus(text);
  const departureTimeText =
    text.match(/Flight Departure Times.*?Actual\s+(\d{1,2}:\d{2}(?:\s*[AP]M)?)/i)?.[1] ??
    text.match(/Flight Departure Times.*?Estimated\s+(\d{1,2}:\d{2}(?:\s*[AP]M)?)/i)?.[1] ??
    text.match(/Flight Departure Times.*?Scheduled\s+(\d{1,2}:\d{2}(?:\s*[AP]M)?)/i)?.[1];
  const arrivalTimeText =
    text.match(/Flight Arrival Times.*?Actual\s+(\d{1,2}:\d{2}(?:\s*[AP]M)?)/i)?.[1] ??
    text.match(/Flight Arrival Times.*?Estimated\s+(\d{1,2}:\d{2}(?:\s*[AP]M)?)/i)?.[1] ??
    text.match(/Flight Arrival Times.*?Scheduled\s+(\d{1,2}:\d{2}(?:\s*[AP]M)?)/i)?.[1];
  const scheduledDepartureTimeText = text.match(/Flight Departure Times.*?Scheduled\s+(\d{1,2}:\d{2}(?:\s*[AP]M)?)/i)?.[1];
  const scheduledArrivalTimeText = text.match(/Flight Arrival Times.*?Scheduled\s+(\d{1,2}:\d{2}(?:\s*[AP]M)?)/i)?.[1];
  const boardingTimeText = text.match(/(?:Scheduled\s+)?Boarding(?:\s+(?:Start|Time))?\s+(\d{1,2}:\d{2}(?:\s*[AP]M)?)/i)?.[1];
  const gates = [...text.matchAll(/Terminal\s+([A-Z0-9/]+)\s+Gate\s+([A-Z0-9/]+)/gi)];
  const flightTime = text.match(/Flight Time Total\s+([^ ]+\s+[^ ]+)/i)?.[1];

  if (!departureTimeText || !arrivalTimeText) {
    throw new Error("FlightStats page did not expose usable departure and arrival times.");
  }

  const times = normalizeFlightTimeRange(
    wallTimeToUtcIso(date, departureTimeText, origin.timeZone),
    wallTimeToUtcIso(date, arrivalTimeText, destination.timeZone),
  );
  const scheduledTimes = scheduledDepartureTimeText && scheduledArrivalTimeText
    ? normalizeFlightTimeRange(
      wallTimeToUtcIso(date, scheduledDepartureTimeText, origin.timeZone),
      wallTimeToUtcIso(date, scheduledArrivalTimeText, destination.timeZone),
    )
    : null;
  const altitudeText = text.match(/ALTITUDE\s+(\d+)\s*ft/i)?.[1];
  const speedText = text.match(/Speed\s+(\d+)\s+kts/i)?.[1];
  const altitudeFt = Number(altitudeText ?? 0);
  const speedMph = Math.round(Number(speedText ?? 0) * 1.15078);

  return {
    id: flightId ?? `flightstats-${ident}-${date}`,
    airline: airlineNameFromCode(airline),
    airlineCode: airline,
    airlineLogoUrl: airlineLogoFor(airline),
    flightNumber: `${airline} ${flightNumber}`,
    date,
    origin,
    destination,
    departureTime: times.departureTime,
    arrivalTime: times.arrivalTime,
    scheduledDepartureTime: scheduledTimes?.departureTime,
    scheduledArrivalTime: scheduledTimes?.arrivalTime,
    boardingTime: boardingTimeText ? wallTimeToUtcIso(date, boardingTimeText, origin.timeZone) : undefined,
    boardingGate: usefulAirportValue(gates[0]?.[2]),
    arrivalGate: usefulAirportValue(gates[1]?.[2]),
    terminal: usefulAirportValue(gates[0]?.[1]),
    arrivalTerminal: usefulAirportValue(gates[1]?.[1]),
    status,
    progress: progressFromTimes(status, times.departureTime, times.arrivalTime),
    altitudeFt,
    groundSpeedMph: speedMph,
    aircraftPosition: estimatedPosition(origin, destination, status, times.departureTime, times.arrivalTime, altitudeFt, speedMph),
    lastUpdated: new Date().toISOString(),
    dataSource: "FlightStats public page, powered by Cirium",
    sourceUrl,
    alerts: [
      {
        id: `flightstats-${ident}-${date}-status`,
        type: "status",
        priority: status === "Delayed" || status === "Cancelled" ? "critical" : "high",
        title: status,
        message: `Parsed ${route.origin} to ${route.destination}${flightTime ? `, flight time ${flightTime}` : ""}.`,
        timestamp: new Date().toISOString(),
      },
    ],
  };
}

function estimatedPosition(origin, destination, status, departureTime, arrivalTime, altitudeFt = 0, groundSpeedMph = 0) {
  if (status !== "En Route") return undefined;
  if (!hasAirportCoordinates(origin) || !hasAirportCoordinates(destination)) return undefined;
  const progress = progressFromTimes(status, departureTime, arrivalTime) / 100;
  const point = interpolateGreatCircle(origin, destination, progress);
  return {
    lat: point.lat,
    lon: point.lon,
    altitudeFt,
    groundSpeedMph,
    timestamp: new Date().toISOString(),
    source: "Estimated from schedule",
  };
}

function reconcileEstimatedArrival(flight) {
  if (flight.status !== "En Route" || flight.aircraftPosition?.source !== "Estimated from schedule") {
    return flight;
  }
  if (!hasAirportCoordinates(flight.destination) || !hasPositionCoordinates(flight.aircraftPosition)) {
    return flight;
  }

  const arrivalTime = new Date(flight.arrivalTime).getTime();
  const now = Date.now();
  if (!Number.isFinite(arrivalTime)) return flight;

  const minutesUntilArrival = (arrivalTime - now) / 60000;
  const estimatedDistanceToDestination = flight.aircraftPosition
    ? haversineMiles(flight.aircraftPosition.lat, flight.aircraftPosition.lon, flight.destination.lat, flight.destination.lon)
    : Number.POSITIVE_INFINITY;

  if (now >= arrivalTime) {
    return {
      ...flight,
      status: "Arrived",
      progress: 100,
      altitudeFt: 0,
      groundSpeedMph: 0,
      aircraftPosition: {
        lat: flight.destination.lat,
        lon: flight.destination.lon,
        altitudeFt: 0,
        groundSpeedMph: 0,
        timestamp: new Date().toISOString(),
        source: "Estimated from schedule",
      },
      lastUpdated: new Date().toISOString(),
      alerts: replaceStatusAlert(flight, "Arrived", "Schedule estimate reached arrival time; no live ADS-B position was available."),
    };
  }

  if (minutesUntilArrival <= 12 && estimatedDistanceToDestination <= 45) {
    return {
      ...flight,
      altitudeFt: 0,
      groundSpeedMph: 0,
      aircraftPosition: {
        ...flight.aircraftPosition,
        altitudeFt: 0,
        groundSpeedMph: 0,
        timestamp: new Date().toISOString(),
      },
      lastUpdated: new Date().toISOString(),
    };
  }

  return flight;
}

function replaceStatusAlert(flight, title, message) {
  const statusAlert = {
    id: `${flight.id}-status`,
    type: "status",
    priority: "high",
    title,
    message,
    timestamp: new Date().toISOString(),
  };
  return [statusAlert, ...flight.alerts.filter((alert) => alert.type !== "status")];
}

function interpolateGreatCircle(origin, destination, fraction) {
  const lat1 = toRadians(origin.lat);
  const lon1 = toRadians(origin.lon);
  const lat2 = toRadians(destination.lat);
  const lon2 = toRadians(destination.lon);
  const delta = 2 * Math.asin(Math.sqrt(
    Math.sin((lat2 - lat1) / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin((lon2 - lon1) / 2) ** 2,
  ));

  if (delta === 0) return { lat: origin.lat, lon: origin.lon };
  const a = Math.sin((1 - fraction) * delta) / Math.sin(delta);
  const b = Math.sin(fraction * delta) / Math.sin(delta);
  const x = a * Math.cos(lat1) * Math.cos(lon1) + b * Math.cos(lat2) * Math.cos(lon2);
  const y = a * Math.cos(lat1) * Math.sin(lon1) + b * Math.cos(lat2) * Math.sin(lon2);
  const z = a * Math.sin(lat1) + b * Math.sin(lat2);
  return { lat: toDegrees(Math.atan2(z, Math.sqrt(x ** 2 + y ** 2))), lon: toDegrees(Math.atan2(y, x)) };
}

function toRadians(value) {
  return value * Math.PI / 180;
}

function toDegrees(value) {
  return value * 180 / Math.PI;
}

function progressFromTimes(status, departureTime, arrivalTime) {
  if (status === "Arrived") return 100;
  if (status !== "En Route") return 0;
  const start = new Date(departureTime).getTime();
  const end = new Date(arrivalTime).getTime();
  const now = Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 70;
  return Math.max(5, Math.min(98, Math.round(((now - start) / (end - start)) * 100)));
}

function plainText(html) {
  return decodeHtml(html)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function decodeHtml(value) {
  return value
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;/g, " ")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function findRoute(text) {
  const explicit = text.match(/\b([A-Z]{3})\s*(?:to|→|-)\s*([A-Z]{3})\b/);
  if (explicit) return { origin: explicit[1], destination: explicit[2] };

  const airportBlocks = [...text.matchAll(/\b([A-Z]{3})\s+[^,]+,\s+[A-Z]{2,},\s+(?:US|MX|CA)\s+[^.]*?\bAirport\b/gi)]
    .map((match) => match[1].toUpperCase());
  const uniqueAirportBlocks = [...new Set(airportBlocks)];
  if (uniqueAirportBlocks.length >= 2) {
    return { origin: uniqueAirportBlocks[0], destination: uniqueAirportBlocks[1] };
  }

  const codes = [...text.matchAll(/\b([A-Z]{3})\b/g)]
    .map((match) => match[1])
    .filter((code) => airportCatalog[code]);
  const uniqueCodes = [...new Set(codes)];
  return uniqueCodes.length >= 2 ? { origin: uniqueCodes[0], destination: uniqueCodes[1] } : null;
}

function findFlightStatsRoute(text, airline, flightNumber) {
  const marker = `Flight Status ${airline} ${flightNumber}`;
  const markerIndex = text.indexOf(marker);
  if (markerIndex === -1) return null;

  const slice = text.slice(markerIndex, markerIndex + 320);
  const airlineIcao = airlineIcaoByIata[airline];
  const codes = [...slice.matchAll(/\b([A-Z]{3})\b/g)]
    .map((match) => match[1])
    .filter((code) => code !== airline && code !== airlineIcao && code !== "N/A");
  return codes.length >= 2 ? { origin: codes[0], destination: codes[1] } : null;
}

function airportForRouteCode(code, text) {
  const known = airportCatalog[code];
  if (known) return known;

  const airportPattern = new RegExp(`${code}\\s+([^,]+),\\s*([A-Z]{2,}),\\s*(US|MX|CA)\\s+([^]*? Airport)`, "i");
  const match = text.match(airportPattern);
  return {
    code,
    name: match?.[4]?.trim() ?? `${code} Airport`,
    city: match?.[1]?.trim() ?? code,
    lat: 0,
    lon: 0,
    timeZone: "America/New_York",
  };
}

function findStatus(text) {
  if (/\b(cancelled|canceled)\b/i.test(text)) return "Cancelled";
  if (/\b(landed|arrived)\b/i.test(text)) return "Arrived";
  if (/\ben route|in air|departed\b/i.test(text)) return "En Route";
  if (/\bdelayed\b/i.test(text)) return "Delayed";
  if (/\bboarding\b/i.test(text)) return "Boarding";
  return "Scheduled";
}

function findFlightTimes(text, date, originTimeZone, destinationTimeZone) {
  const departed = text.match(/\b(?:Departed|Departure)\s+(\d{1,2}:\d{2}\s*[AP]M)\b/i)?.[1];
  const landed = text.match(/\b(?:Landed|Arrived|Arrival)\s+(\d{1,2}:\d{2}\s*[AP]M)\b/i)?.[1];
  const genericTimes = [...text.matchAll(/\b(\d{1,2}:\d{2}\s*[AP]M)\b/gi)].map((match) => match[1]);

  return normalizeFlightTimeRange(
    wallTimeToUtcIso(date, departed ?? genericTimes[0] ?? "12:00 PM", originTimeZone),
    wallTimeToUtcIso(date, landed ?? genericTimes[1] ?? genericTimes[0] ?? "12:00 PM", destinationTimeZone),
  );
}

function normalizeFlightTimeRange(departureTime, arrivalTime) {
  const departure = new Date(departureTime);
  const arrival = new Date(arrivalTime);
  if (Number.isFinite(departure.getTime()) && Number.isFinite(arrival.getTime()) && arrival <= departure) {
    arrival.setUTCDate(arrival.getUTCDate() + 1);
  }
  return {
    departureTime: departure.toISOString(),
    arrivalTime: arrival.toISOString(),
  };
}

function wallTimeToUtcIso(date, time, timeZone) {
  const [, hourText, minuteText, suffix] = time.match(/^(\d{1,2}):(\d{2})(?:\s*([AP]M))?$/i) ?? [];
  let hour = Number(hourText ?? 12);
  const minute = Number(minuteText ?? 0);
  if (suffix?.toUpperCase() === "PM" && hour !== 12) hour += 12;
  if (suffix?.toUpperCase() === "AM" && hour === 12) hour = 0;

  const candidate = new Date(`${date}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00Z`);
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    timeZoneName: "shortOffset",
    hour: "2-digit",
  });
  const offsetName = formatter.formatToParts(candidate).find((part) => part.type === "timeZoneName")?.value ?? "GMT";
  const offset = offsetName.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
  if (!offset) return candidate.toISOString();
  const offsetMinutes = (Number(offset[2]) * 60 + Number(offset[3] ?? 0)) * (offset[1] === "+" ? 1 : -1);
  return new Date(candidate.getTime() - offsetMinutes * 60000).toISOString();
}

function airlineNameFromCode(code) {
  return airlineBrands[code]?.name ?? code;
}

function airlineLogoFor(code) {
  return airlineBrands[code]?.logoUrl ?? "";
}

const staticAssetOptions = {
  setHeaders(response, filePath) {
    if (filePath.includes(`${path.sep}assets${path.sep}`)) {
      response.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    }
  },
};
app.use(express.static(path.join(__dirname, "dist"), staticAssetOptions));
app.use("/trip", express.static(path.join(__dirname, "dist"), staticAssetOptions));
app.use((request, response) => {
  if (request.path.startsWith("/trip")) {
    response.sendFile(path.join(__dirname, "dist", "index.html"));
    return;
  }
  response.sendFile(path.join(__dirname, "dist", "index.html"));
});

loadUntrackedFlights();
loadServerTrackedFlights();
loadNotificationEvents();

app.listen(port, () => {
  console.log(`TripTracker server listening on port ${port}`);
  console.log(`Email notifications ${smsAppPassword ? "configured" : "not configured"}`);
});

setInterval(() => {
  pollServerTrackedFlights().catch((error) => {
    console.warn("TripTracker server-side tracking poll failed", error);
  });
}, serverTrackingPollMs);
