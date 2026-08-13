'use strict';

/**
 * Company finder — turns "clinics in Tunis" into a reviewable list of real
 * businesses, using only open data:
 *
 *   1. Nominatim (OpenStreetMap geocoder) resolves the place to a bounding box.
 *   2. Overpass (OpenStreetMap query API) returns businesses of the chosen type
 *      inside that box, with whatever contact tags their owners published.
 *
 * Deliberate boundaries, so this stays on the right side of the line:
 *   - No website scraping. Emails come only from OSM's own public
 *     `email` / `contact:email` tags, which businesses added themselves.
 *   - Results are returned for the operator to REVIEW and add manually — never
 *     auto-sent. Cold outreach must be B2B, relevant, and carry an unsubscribe
 *     (the app already sets List-Unsubscribe and keeps a suppression list).
 *
 * Both services are free community infrastructure with usage policies: a
 * descriptive User-Agent and gentle, interactive use only.
 */

const NOMINATIM = 'https://nominatim.openstreetmap.org/search';
// Two Overpass mirrors: if the first is busy (429/502/503/504) or slow, the
// query is retried on the second before giving up.
const OVERPASS_ENDPOINTS = [
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];
const USER_AGENT = 'EmailSender/1.0 (personal company finder)';

// Business type -> the OSM tag filters that capture it. Kept small and
// practical; each key becomes one entry in the UI dropdown.
const CATEGORIES = {
  clinic: {
    label: 'Clinics & doctors',
    filters: ['["amenity"="clinic"]', '["healthcare"="clinic"]', '["amenity"="doctors"]'],
  },
  hospital: { label: 'Hospitals', filters: ['["amenity"="hospital"]'] },
  pharmacy: { label: 'Pharmacies', filters: ['["amenity"="pharmacy"]'] },
  dentist: { label: 'Dentists', filters: ['["amenity"="dentist"]', '["healthcare"="dentist"]'] },
  university: {
    label: 'Universities & colleges',
    filters: ['["amenity"="university"]', '["amenity"="college"]'],
  },
  school: { label: 'Schools', filters: ['["amenity"="school"]'] },
  company: { label: 'Companies / offices', filters: ['["office"]'] },
  veterinary: { label: 'Veterinary', filters: ['["amenity"="veterinary"]'] },
};

function categoryList() {
  return Object.entries(CATEGORIES).map(([key, v]) => ({ key, label: v.label }));
}

// Germany's OSM relation id, and bounding boxes [south, west, north, east] for
// its major metros. A single query that sweeps these boxes covers most of the
// country's businesses while staying fast — a whole-country Overpass scan gets
// throttled (502/503) or times out on the public instance.
const GERMANY_REL = 51477;
const GERMAN_METROS = [
  [52.34, 13.09, 52.68, 13.76], // Berlin
  [53.39, 9.73, 53.74, 10.33], // Hamburg
  [48.06, 11.36, 48.25, 11.72], // München
  [50.83, 6.77, 51.09, 7.16], // Köln
  [50.02, 8.47, 50.24, 8.8], // Frankfurt
  [48.69, 9.04, 48.87, 9.32], // Stuttgart
];

/** A caller-facing error that the route turns into a clean HTTP response. */
function finderError(status, userMessage) {
  const err = new Error(userMessage);
  err.status = status;
  err.userMessage = userMessage;
  return err;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 30_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: { 'User-Agent': USER_AGENT, ...(options.headers || {}) },
    });
  } finally {
    clearTimeout(timer);
  }
}

/** Resolve a free-text place to a bounding box via Nominatim. */
async function geocode(location) {
  const url = `${NOMINATIM}?q=${encodeURIComponent(location)}&format=json&limit=1&addressdetails=0`;
  let res;
  try {
    res = await fetchWithTimeout(url, {}, 15_000);
  } catch {
    throw finderError(502, 'The map lookup service did not respond. Try again in a moment.');
  }
  if (!res.ok) throw finderError(502, `Location lookup failed (${res.status}). Try again shortly.`);

  const rows = await res.json().catch(() => []);
  if (!Array.isArray(rows) || !rows.length) {
    throw finderError(404, `Couldn't find "${location}". Try a clearer place, e.g. "Tunis, Tunisia".`);
  }
  const hit = rows[0];
  // Nominatim boundingbox is [south, north, west, east] as strings.
  const bb = (hit.boundingbox || []).map(Number);
  if (bb.length !== 4 || bb.some((n) => !Number.isFinite(n))) {
    throw finderError(502, 'That location had no usable map area. Try a nearby city.');
  }
  return {
    displayName: hit.display_name || location,
    south: bb[0],
    north: bb[1],
    west: bb[2],
    east: bb[3],
    // osm_type/osm_id let us query the exact administrative area (e.g. all of
    // Germany) instead of a rough rectangle.
    osmType: hit.osm_type,
    osmId: Number(hit.osm_id),
  };
}

/**
 * POST an Overpass query, falling through to the next mirror on ANY failure —
 * but under a hard overall time budget so a couple of slow mirrors can't stack
 * into a request that outlives the host's function timeout.
 */
async function runOverpass(body) {
  const deadline = Date.now() + 48_000; // keeps the whole call well under 60s
  let lastStatus = 0;
  for (const url of OVERPASS_ENDPOINTS) {
    const remaining = deadline - Date.now();
    if (remaining < 6000) break; // not enough time left for a fresh attempt
    let res;
    try {
      res = await fetchWithTimeout(url, { method: 'POST', body }, Math.min(24_000, remaining));
    } catch {
      continue; // network error or timeout — try the next mirror
    }
    if (res.ok) return res.json().catch(() => ({ elements: [] }));
    lastStatus = res.status; // any non-OK: remember it and try the next mirror
  }
  if ([429, 502, 503, 504].includes(lastStatus)) {
    throw finderError(503, 'The map data service is busy right now — wait ~20 seconds and try again.');
  }
  throw finderError(502, `Company search failed${lastStatus ? ` (${lastStatus})` : ''}. Try again shortly.`);
}

// Memoise geocoding: a chunked search calls findCompanies once per area, and
// they'd otherwise re-resolve the same place each time and hammer Nominatim.
const geocodeCache = new Map();
async function geocodeCached(location) {
  const key = location.trim().toLowerCase();
  const hit = geocodeCache.get(key);
  if (hit) return hit;
  const geo = await geocode(location);
  if (geocodeCache.size > 200) geocodeCache.clear(); // crude cap; fine at this scale
  geocodeCache.set(key, geo);
  return geo;
}

/** The searchable areas for a place, in the order results should stream in. */
function areasFor(geo) {
  if (geo.osmType === 'relation' && geo.osmId === GERMANY_REL) {
    return GERMAN_METROS.map(([s, w, n, e]) => ({ prelude: '', scope: `(${s},${w},${n},${e})` }));
  }
  if (geo.osmType === 'relation' && geo.osmId > 0) {
    return [{ prelude: `area(${3600000000 + geo.osmId})->.a;`, scope: '(area.a)' }];
  }
  // Overpass bbox order is (south, west, north, east).
  return [{ prelude: '', scope: `(${geo.south},${geo.west},${geo.north},${geo.east})` }];
}

function pickTag(tags, ...keys) {
  for (const k of keys) if (tags[k]) return String(tags[k]).trim();
  return '';
}

function composeAddress(t) {
  return [
    [t['addr:housenumber'], t['addr:street']].filter(Boolean).join(' '),
    t['addr:city'] || t['addr:suburb'] || '',
    t['addr:country'] || '',
  ]
    .filter(Boolean)
    .join(', ');
}

/**
 * Search ONE area (chunk) of a place, so results can stream in progressively.
 * The caller starts at part 0, reads `parts` from the response, then requests
 * parts 1..parts-1 and appends. A single city is just one part.
 *
 * @param {{location:string, category:string, emailOnly:boolean, part:number}} opts
 * @returns {Promise<{place:string, part:number, parts:number, total:number, withEmail:number, companies:Array}>}
 */
async function findCompanies({ location, category, emailOnly, part = 0 }) {
  const cat = CATEGORIES[category] || CATEGORIES.clinic;
  const geo = await geocodeCached(location);

  const areas = areasFor(geo);
  const parts = areas.length;
  const idx = Math.min(Math.max(Number(part) || 0, 0), parts - 1);
  const area = areas[idx];

  // Push the email-existence test into the query when only emailable businesses
  // are wanted — far fewer rows, far faster. `email` and `contact:email` are
  // distinct OSM keys, so each needs its own pass.
  const filters = [];
  for (const f of cat.filters) {
    if (emailOnly) {
      filters.push(`nwr${f}["email"]${area.scope};`);
      filters.push(`nwr${f}["contact:email"]${area.scope};`);
    } else {
      filters.push(`nwr${f}${area.scope};`);
    }
  }
  const body = `[out:json][timeout:25];${area.prelude}(${filters.join('')});out center tags 200;`;

  const data = await runOverpass(body);
  const seen = new Set();
  const companies = [];

  for (const el of data.elements || []) {
    const t = el.tags || {};
    const name = pickTag(t, 'name', 'name:en', 'official_name', 'operator');
    if (!name) continue; // an unnamed node is useless as a contact

    const email = pickTag(t, 'email', 'contact:email');
    const key = `${name.toLowerCase()}|${email.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);

    companies.push({
      name,
      email,
      website: pickTag(t, 'website', 'contact:website', 'url'),
      phone: pickTag(t, 'phone', 'contact:phone'),
      address: composeAddress(t),
      category,
    });
  }

  companies.sort((a, b) => (b.email ? 1 : 0) - (a.email ? 1 : 0)); // emailed ones first
  const withEmail = companies.filter((c) => c.email).length;
  const filtered = emailOnly ? companies.filter((c) => c.email) : companies;

  return { place: geo.displayName, part: idx, parts, total: companies.length, withEmail, companies: filtered };
}

module.exports = { findCompanies, categoryList, CATEGORIES };
