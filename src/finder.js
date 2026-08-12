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
const OVERPASS = 'https://overpass-api.de/api/interpreter';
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
  return { displayName: hit.display_name || location, south: bb[0], north: bb[1], west: bb[2], east: bb[3] };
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
 * @param {{location:string, category:string, emailOnly:boolean}} opts
 * @returns {Promise<{place:string, total:number, withEmail:number, companies:Array}>}
 */
async function findCompanies({ location, category, emailOnly }) {
  const cat = CATEGORIES[category] || CATEGORIES.clinic;
  const geo = await geocode(location);

  // Overpass bbox filter order is (south, west, north, east).
  const bbox = `(${geo.south},${geo.west},${geo.north},${geo.east})`;
  const body =
    `[out:json][timeout:25];(` +
    cat.filters.map((f) => `nwr${f}${bbox};`).join('') +
    `);out center tags 150;`;

  let res;
  try {
    res = await fetchWithTimeout(OVERPASS, { method: 'POST', body }, 30_000);
  } catch {
    throw finderError(502, 'The map data service timed out. Try a smaller area or retry.');
  }
  if (res.status === 429 || res.status === 504) {
    throw finderError(503, 'The map data service is busy right now — wait a few seconds and retry.');
  }
  if (!res.ok) throw finderError(502, `Company search failed (${res.status}). Try again shortly.`);

  const data = await res.json().catch(() => ({ elements: [] }));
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

  return { place: geo.displayName, total: companies.length, withEmail, companies: filtered };
}

module.exports = { findCompanies, categoryList, CATEGORIES };
