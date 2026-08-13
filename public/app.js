'use strict';
/**
 * Email Sender — browser client.
 *
 * Responsibilities kept here (never on the server): reading and parsing the
 * user's file, guessing the column mapping, validating and de-duplicating the
 * list, rendering the preview, and driving the send in small batches so the
 * progress bar is real and no single request can time out.
 *
 * The server never sees the file — only the final recipient rows.
 */
(() => {
  /* ── small helpers ─────────────────────────────────────────────────────── */

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // Mirrors the server-side check so the browser never queues a row the API
  // would reject.
  const EMAIL_RE = /^[^\s@,;:<>()[\]\\"]+@[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;
  const isValidEmail = (v) => {
    const s = String(v || '').trim();
    return s.length <= 254 && EMAIL_RE.test(s) && !s.includes('..');
  };

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
    );
  }

  function toast(message, kind = '', ms = 4200) {
    const node = document.createElement('div');
    node.className = `toast ${kind}`;
    node.textContent = message;
    $('#toasts').append(node);
    setTimeout(() => {
      node.style.opacity = '0';
      setTimeout(() => node.remove(), 250);
    }, ms);
  }

  function plural(n, one, many = `${one}s`) {
    return `${n} ${n === 1 ? one : many}`;
  }

  /* ── state ─────────────────────────────────────────────────────────────── */

  const state = {
    password: sessionStorage.getItem('es_pw') || '',
    status: null, // last /api/status payload
    workbook: null, // SheetJS workbook, when a spreadsheet is loaded
    headers: [], // header labels of the loaded sheet
    rows: [], // data rows as arrays of strings
    mapping: { email: -1, name: -1, name2: -1, client: -1 },
    // { id, name, email, client, include, issue, subject?, body?, isHtml? }
    // subject/body are only used in 'individual' mode.
    recipients: [],
    nextId: 1,
    mode: 'template', // 'template' = one message for all | 'individual' = one each
    indIndex: 0, // which included recipient the individual editor is on
    filter: '',
    showAll: false,
    campaign: null, // { id, messages: Map(id -> row) }
    sending: false,
    abort: false,
    pollTimer: null,
  };

  const ROW_RENDER_LIMIT = 400;

  /* ── API ───────────────────────────────────────────────────────────────── */

  async function api(path, { method = 'GET', body } = {}) {
    const res = await fetch(`/api${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(state.password ? { 'x-app-password': state.password } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    let payload = {};
    try {
      payload = await res.json();
    } catch {
      /* empty or non-JSON body */
    }
    if (res.status === 401) {
      lock('Session expired — password required again.');
      throw new Error(payload.error || 'Not authorised');
    }
    if (!res.ok) {
      const err = new Error(payload.error || `Request failed (${res.status})`);
      err.payload = payload;
      throw err;
    }
    return payload;
  }

  /* ── auth gate ─────────────────────────────────────────────────────────── */

  function lock(message) {
    state.password = '';
    sessionStorage.removeItem('es_pw');
    $('#app').hidden = true;
    $('#gate').hidden = false;
    if (message) {
      $('#login-error').textContent = message;
      $('#login-error').hidden = false;
    }
  }

  async function unlock() {
    $('#gate').hidden = true;
    $('#app').hidden = false;
    await refreshStatus();
    loadDraft();
    renderRecipients();
    applyMode(); // also renders the preview and the send summary
    loadHistory();
    loadSignatureFromServer(); // pull the saved signature from the database
  }

  $('#login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const value = $('#password').value;
    $('#login-error').hidden = true;
    try {
      state.password = value;
      await api('/login', { method: 'POST', body: { password: value } });
      sessionStorage.setItem('es_pw', value);
      $('#password').value = '';
      await unlock();
    } catch (err) {
      state.password = '';
      $('#login-error').textContent = err.message;
      $('#login-error').hidden = false;
    }
  });

  $('#logout').addEventListener('click', () => lock(null));

  /* ── status chips ──────────────────────────────────────────────────────── */

  async function refreshStatus() {
    try {
      state.status = await api('/status');
    } catch (err) {
      toast(err.message, 'bad');
      return;
    }
    const s = state.status;
    const chips = [];

    chips.push(`<span class="chip">From <b>${escapeHtml(s.from.name)} &lt;${escapeHtml(s.from.email)}&gt;</b></span>`);

    const left = s.limits.remaining;
    const quotaClass = left === 0 ? 'bad' : left < 25 ? 'warn' : '';
    chips.push(
      `<span class="chip ${quotaClass}" title="Rolling 24-hour window">Quota <b>${left}</b> of ${s.limits.dailySendLimit} left</span>`
    );

    chips.push(
      s.tracking.enabled
        ? `<span class="chip ok" title="Bounces are read from your mailbox over IMAP">Tracking on</span>`
        : `<span class="chip warn" title="No IMAP credentials — bounces will not be detected">Tracking off</span>`
    );

    chips.push(`<span class="chip">Store <b>${escapeHtml(s.storage.driver)}</b></span>`);
    $('#status-chips').innerHTML = chips.join('');

    const problems = [...s.config.errors, ...s.config.warnings];
    $('#foot-info').textContent = problems.length
      ? `Configuration notes: ${problems.join(' · ')}`
      : `SMTP ${s.smtp.host}:${s.smtp.port} · bounces marked after ${s.tracking.graceMinutes} min without a failure report` +
        (s.tracking.lastScanAt ? ` · last mailbox check ${new Date(s.tracking.lastScanAt).toLocaleTimeString()}` : '');

    $('#pv-from').textContent = `${s.from.name} <${s.from.email}>`;
    renderSendSummary();
  }

  /* ── file import ───────────────────────────────────────────────────────── */

  const dropzone = $('#dropzone');
  const fileInput = $('#file-input');

  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInput.click();
    }
  });
  ['dragenter', 'dragover'].forEach((type) =>
    dropzone.addEventListener(type, (e) => {
      e.preventDefault();
      dropzone.classList.add('drag');
    })
  );
  ['dragleave', 'drop'].forEach((type) =>
    dropzone.addEventListener(type, (e) => {
      e.preventDefault();
      dropzone.classList.remove('drag');
    })
  );
  dropzone.addEventListener('drop', (e) => {
    const file = e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) handleFile(file);
  });
  fileInput.addEventListener('change', () => {
    if (fileInput.files[0]) handleFile(fileInput.files[0]);
  });

  async function handleFile(file) {
    $('#file-name').textContent = `${file.name} · ${(file.size / 1024).toFixed(0)} KB`;
    const extension = (file.name.split('.').pop() || '').toLowerCase();

    try {
      if (extension === 'json') {
        loadJson(await file.text());
      } else if (extension === 'xlsx' || extension === 'xls') {
        if (typeof XLSX === 'undefined') {
          throw new Error(
            'The Excel reader could not load (offline or blocked by a network filter). ' +
              'Save the file as CSV and import that instead.'
          );
        }
        loadWorkbook(new Uint8Array(await file.arrayBuffer()));
      } else {
        loadDelimitedText(await file.text());
      }
    } catch (err) {
      toast(err.message, 'bad', 8000);
    }
  }

  function loadWorkbook(bytes) {
    state.workbook = XLSX.read(bytes, { type: 'array', cellDates: false, raw: false });
    const select = $('#sheet-select');
    select.innerHTML = state.workbook.SheetNames.map(
      (n) => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`
    ).join('');
    $('#sheet-controls').hidden = false;
    readActiveSheet();
  }

  function readActiveSheet() {
    const name = $('#sheet-select').value || state.workbook.SheetNames[0];
    const sheet = state.workbook.Sheets[name];
    // header:1 gives raw rows, which lets us pick the header row ourselves —
    // spreadsheets from the wild often have a title line above the real header.
    const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', blankrows: false, raw: false });
    ingestMatrix(matrix.map((row) => row.map((cell) => String(cell ?? '').trim())));
  }

  $('#sheet-select').addEventListener('change', readActiveSheet);
  $('#header-row').addEventListener('change', () => {
    if (state.workbook) readActiveSheet();
    else if (state.lastMatrix) ingestMatrix(state.lastMatrix, true);
  });

  /** Minimal but correct CSV/TSV reader — quotes, escaped quotes, CRLF. */
  function parseDelimited(text, delimiter) {
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;

    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (inQuotes) {
        if (ch === '"') {
          if (text[i + 1] === '"') {
            field += '"';
            i += 1;
          } else inQuotes = false;
        } else field += ch;
        continue;
      }
      if (ch === '"') inQuotes = true;
      else if (ch === delimiter) {
        row.push(field);
        field = '';
      } else if (ch === '\n') {
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
      } else if (ch !== '\r') field += ch;
    }
    if (field.length || row.length) {
      row.push(field);
      rows.push(row);
    }
    return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
  }

  function guessDelimiter(text) {
    const line = text.split(/\r?\n/).find((l) => l.trim()) || '';
    const counts = [
      [';', (line.match(/;/g) || []).length],
      ['\t', (line.match(/\t/g) || []).length],
      [',', (line.match(/,/g) || []).length],
    ].sort((a, b) => b[1] - a[1]);
    return counts[0][1] > 0 ? counts[0][0] : ',';
  }

  function loadDelimitedText(text) {
    // Strip a UTF-8 BOM, which Excel loves to add and which otherwise ends up
    // glued to the first header name.
    const clean = text.replace(/^﻿/, '');
    const matrix = parseDelimited(clean, guessDelimiter(clean)).map((r) => r.map((c) => c.trim()));
    if (!matrix.length) throw new Error('That file contained no rows.');
    state.workbook = null;
    $('#sheet-controls').hidden = false;
    $('#sheet-select').innerHTML = '<option>(text file)</option>';
    ingestMatrix(matrix);
  }

  function loadJson(text) {
    let data = JSON.parse(text);
    if (data && !Array.isArray(data)) {
      data = data.recipients || data.data || data.items || data.rows || data.list;
    }
    if (!Array.isArray(data)) {
      throw new Error('Expected a JSON array, or an object with a "recipients" / "data" array.');
    }
    if (!data.length) throw new Error('That JSON array was empty.');

    // A bare array of address strings needs no mapping at all.
    if (data.every((entry) => typeof entry === 'string')) {
      const added = addRecipients(data.map((email) => ({ email, name: '', client: '' })));
      toast(`Added ${plural(added, 'address', 'addresses')} from JSON.`, 'ok');
      $('#mapping').hidden = true;
      $('#sheet-controls').hidden = true;
      return;
    }

    const headers = [...new Set(data.flatMap((entry) => Object.keys(entry || {})))];
    const matrix = [headers, ...data.map((entry) => headers.map((h) => String((entry || {})[h] ?? '').trim()))];
    state.workbook = null;
    $('#sheet-controls').hidden = true;
    ingestMatrix(matrix);
  }

  /** Takes a raw matrix, picks the header row, and prepares the mapping UI. */
  function ingestMatrix(matrix, keepHeaderChoice = false) {
    state.lastMatrix = matrix;
    if (!keepHeaderChoice) {
      $('#header-row').value = String(detectHeaderRow(matrix) + 1);
    }
    const headerIndex = Math.min(Math.max(Number($('#header-row').value) - 1, 0), matrix.length - 1);

    state.headers = (matrix[headerIndex] || []).map((h, i) => String(h || '').trim() || `Column ${i + 1}`);
    state.rows = matrix.slice(headerIndex + 1).filter((r) => r.some((c) => String(c).trim() !== ''));

    if (!state.rows.length) {
      toast('No data rows below the header row — check the header row number.', 'warn');
    }
    autoMap();
    renderMappingUi();
    $('#mapping').hidden = false;
  }

  /** The header row is the first row that looks like labels rather than data. */
  function detectHeaderRow(matrix) {
    const limit = Math.min(matrix.length, 8);
    for (let i = 0; i < limit; i += 1) {
      const cells = (matrix[i] || []).map((c) => String(c).toLowerCase());
      const filled = cells.filter((c) => c.trim() !== '').length;
      const looksLikeLabels = cells.some((c) => /mail|name|kunde|client|firma|company|contact/.test(c));
      const holdsData = cells.some((c) => c.includes('@'));
      if (filled >= 2 && looksLikeLabels && !holdsData) return i;
    }
    // Fall back to the first row with at least two filled cells.
    for (let i = 0; i < limit; i += 1) {
      if ((matrix[i] || []).filter((c) => String(c).trim() !== '').length >= 2) return i;
    }
    return 0;
  }

  /* ── column mapping ────────────────────────────────────────────────────── */

  // English and German labels, because real client lists are rarely in English.
  const HINTS = {
    email: ['email', 'e-mail', 'mail', 'emailaddress', 'email address', 'e-mail-adresse', 'mailadresse', 'e mail'],
    name: ['name', 'full name', 'fullname', 'contact', 'ansprechpartner', 'kontakt', 'person', 'vorname', 'first name', 'firstname'],
    name2: ['nachname', 'last name', 'lastname', 'surname', 'familienname'],
    client: ['client', 'company', 'kunde', 'firma', 'unternehmen', 'organisation', 'organization', 'account', 'customer', 'mandant', 'projekt', 'project'],
  };

  function scoreHeader(header, hints) {
    const h = header.toLowerCase().replace(/[_\-.]+/g, ' ').trim();
    let best = 0;
    for (const hint of hints) {
      if (h === hint) best = Math.max(best, 100);
      else if (h.startsWith(hint)) best = Math.max(best, 70);
      else if (h.includes(hint)) best = Math.max(best, 50);
    }
    return best;
  }

  function autoMap() {
    const used = new Set();
    const pick = (hints) => {
      let bestIndex = -1;
      let bestScore = 0;
      state.headers.forEach((header, index) => {
        if (used.has(index)) return;
        const score = scoreHeader(header, hints);
        if (score > bestScore) {
          bestScore = score;
          bestIndex = index;
        }
      });
      if (bestIndex >= 0) used.add(bestIndex);
      return bestIndex;
    };

    // Email first: a column whose values contain "@" beats any label guess.
    let emailIndex = -1;
    const sample = state.rows.slice(0, 25);
    state.headers.forEach((_, index) => {
      const hits = sample.filter((r) => String(r[index] || '').includes('@')).length;
      if (hits > sample.length * 0.5 && emailIndex === -1) emailIndex = index;
    });
    if (emailIndex >= 0) used.add(emailIndex);
    else emailIndex = pick(HINTS.email);

    state.mapping = {
      email: emailIndex,
      name: pick(HINTS.name),
      name2: pick(HINTS.name2),
      client: pick(HINTS.client),
    };
  }

  function renderMappingUi() {
    const options = (selected) =>
      ['<option value="-1">— none —</option>']
        .concat(
          state.headers.map(
            (h, i) => `<option value="${i}" ${i === selected ? 'selected' : ''}>${escapeHtml(h)}</option>`
          )
        )
        .join('');

    $('#map-email').innerHTML = options(state.mapping.email);
    $('#map-name').innerHTML = options(state.mapping.name);
    $('#map-name2').innerHTML = options(state.mapping.name2);
    $('#map-client').innerHTML = options(state.mapping.client);
    renderMappingPreview();
  }

  function mappedRow(row) {
    const cell = (index) => (index >= 0 ? String(row[index] ?? '').trim() : '');
    const first = cell(state.mapping.name);
    const second = cell(state.mapping.name2);
    return {
      name: [first, second].filter(Boolean).join(' ').trim(),
      email: cell(state.mapping.email),
      client: cell(state.mapping.client),
    };
  }

  function renderMappingPreview() {
    const sample = state.rows.slice(0, 5).map(mappedRow);
    $('#map-preview').innerHTML =
      '<thead><tr><th>Name</th><th>Email</th><th>Client</th></tr></thead><tbody>' +
      sample
        .map(
          (r) =>
            `<tr><td>${escapeHtml(r.name) || '<span class="muted">—</span>'}</td>` +
            `<td${isValidEmail(r.email) ? '' : ' style="color:var(--bad)"'}>${escapeHtml(r.email) || '<span class="muted">—</span>'}</td>` +
            `<td>${escapeHtml(r.client) || '<span class="muted">—</span>'}</td></tr>`
        )
        .join('') +
      '</tbody>';

    const all = state.rows.map(mappedRow);
    const valid = all.filter((r) => isValidEmail(r.email)).length;
    $('#map-summary').textContent =
      `${plural(state.rows.length, 'row')} · ${valid} with a valid address` +
      (valid < state.rows.length ? ` · ${state.rows.length - valid} would be flagged` : '');
  }

  ['#map-email', '#map-name', '#map-name2', '#map-client'].forEach((sel) =>
    $(sel).addEventListener('change', () => {
      state.mapping = {
        email: Number($('#map-email').value),
        name: Number($('#map-name').value),
        name2: Number($('#map-name2').value),
        client: Number($('#map-client').value),
      };
      renderMappingPreview();
    })
  );

  $('#apply-mapping').addEventListener('click', () => {
    if (state.mapping.email < 0) return toast('Pick the column that holds the email address.', 'warn');
    const added = addRecipients(state.rows.map(mappedRow));
    toast(added ? `Added ${plural(added, 'recipient')}.` : 'Nothing new to add — all of those are already in the list.', added ? 'ok' : 'warn');
    if (added) document.querySelector('#step-recipients').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  /* ── paste box ─────────────────────────────────────────────────────────── */

  $('#parse-paste').addEventListener('click', () => {
    const text = $('#paste-box').value;
    const parsed = [];

    for (const rawLine of text.split(/\r?\n/)) {
      // Guard the regex: skip lines with no '@', and cap length. The address
      // pattern is unanchored, so a very long line with no match would retry
      // from every position (O(L²)) and freeze the tab.
      if (!rawLine.includes('@')) continue;
      const line = rawLine.length > 2000 ? rawLine.slice(0, 2000) : rawLine;
      if (!line.trim()) continue;
      const match = line.match(/[^\s@,;<>()[\]"]+@[a-z0-9][a-z0-9.-]*\.[a-z]{2,}/i);
      if (!match) continue;
      const email = match[0];
      // Whatever is left over is treated as name, then client.
      const rest = line
        .replace(email, '')
        .replace(/[<>]/g, '')
        .split(/[,;|\t]+/)
        .map((part) => part.trim())
        .filter(Boolean);
      parsed.push({ email, name: rest[0] || '', client: rest[1] || '' });
    }

    if (!parsed.length) return toast('No email addresses found in that text.', 'warn');
    const added = addRecipients(parsed);
    $('#paste-box').value = '';
    toast(`Added ${plural(added, 'recipient')} from pasted text.`, 'ok');
  });

  /* ── company finder (OpenStreetMap) ─────────────────────────────────────── */

  let finderCategoriesLoaded = false;
  const FINDER_PAGE_SIZE = 10;
  state.finderResults = [];
  state.finderSelected = new Set(); // indices selected, tracked across pages
  state.finderPage = 0;

  let finderCategories = [];
  async function loadFinderCategories() {
    if (finderCategoriesLoaded) return;
    try {
      const { categories } = await api('/find-companies/categories');
      finderCategories = categories || [];
      renderFinderCategoryOptions();
      finderCategoriesLoaded = true;
    } catch {
      /* leave empty; the server defaults the category anyway */
    }
  }

  // Category labels are localised; re-render them when the language changes.
  function renderFinderCategoryOptions() {
    if (!finderCategories.length) return;
    const lang = window.I18N ? window.I18N.lang : 'de';
    const sel = $('#finder-category');
    const prev = sel.value;
    sel.innerHTML = finderCategories
      .map((c) => `<option value="${escapeHtml(c.key)}">${escapeHtml(lang === 'de' ? c.de : c.en)}</option>`)
      .join('');
    if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
  }

  // Load the type list the first time the panel is expanded.
  $('#finder-panel').addEventListener('toggle', (event) => {
    if (event.target.open) loadFinderCategories();
  });

  // A progress bar that eases toward ~95% while the map lookup runs, then snaps
  // to 100% when results arrive. It isn't real progress (the search is one
  // query), but it keeps the wait feeling alive and the user engaged.
  let finderTimer = null;
  let finderPct = 0;
  function startFinderProgress() {
    stopFinderProgress();
    finderPct = 0;
    $('#finder-progress').hidden = false;
    $('#finder-bar').style.width = '0%';
    $('#finder-pct').textContent = '0%';
    finderTimer = setInterval(() => {
      finderPct += (95 - finderPct) * 0.06; // ease toward 95, never past it
      const shown = Math.min(95, Math.round(finderPct));
      $('#finder-bar').style.width = shown + '%';
      $('#finder-pct').textContent = shown + '%';
    }, 300);
  }
  function finishFinderProgress() {
    stopFinderProgress();
    $('#finder-bar').style.width = '100%';
    $('#finder-pct').textContent = '100%';
    setTimeout(() => {
      $('#finder-progress').hidden = true;
    }, 600);
  }
  function stopFinderProgress() {
    if (finderTimer) {
      clearInterval(finderTimer);
      finderTimer = null;
    }
  }

  // One request: the server sweeps cities until it has up to 40 NEW results,
  // skipping anything already in your database. Nothing is pre-selected — you
  // tick what you want (the header box selects the current page only).
  $('#finder-search').addEventListener('click', async () => {
    const location = $('#finder-location').value.trim();
    if (!location) return toast(t('toast.type_location'), 'warn');
    const button = $('#finder-search');
    const category = $('#finder-category').value || 'clinic';
    const emailOnly = $('#finder-email-only').checked;

    button.disabled = true;
    state.finderResults = [];
    state.finderSelected = new Set(); // manual selection only — start empty
    state.finderPage = 0;
    $('#finder-body').innerHTML = '';
    $('#finder-results-wrap').hidden = true;
    $('#finder-pager').hidden = true;
    $('#finder-actions').hidden = true;
    $('#finder-status').textContent = t('finder.searching');
    startFinderProgress();

    try {
      const r = await api('/find-companies', { method: 'POST', body: { location, category, emailOnly } });
      state.finderResults = r.companies || [];
      const place = r.place || location;

      if (!state.finderResults.length) {
        $('#finder-status').innerHTML = t('finder.nothing', { place: escapeHtml(place) });
        return;
      }

      $('#finder-status').innerHTML =
        t('finder.found', { n: `<b>${state.finderResults.length}</b>`, place: escapeHtml(place) }) +
        (r.known ? t('finder.flagged', { n: r.known }) : '') +
        t('finder.pick_hint');
      $('#finder-results-wrap').hidden = false;
      $('#finder-actions').hidden = false;
      renderFinderPage();
    } catch (err) {
      $('#finder-status').textContent = '';
      toast(err.message, 'bad', 9000);
    } finally {
      finishFinderProgress();
      button.disabled = false;
    }
  });

  // Renders only the current 10-row page from the full result set in state.
  function renderFinderPage() {
    const all = state.finderResults;
    const pageCount = Math.max(1, Math.ceil(all.length / FINDER_PAGE_SIZE));
    if (state.finderPage >= pageCount) state.finderPage = pageCount - 1;
    if (state.finderPage < 0) state.finderPage = 0;
    const start = state.finderPage * FINDER_PAGE_SIZE;
    const slice = all.slice(start, start + FINDER_PAGE_SIZE);

    $('#finder-body').innerHTML = slice
      .map((c, j) => {
        const i = start + j;
        const hasEmail = Boolean(c.email);
        // Only linkify real http(s) URLs — never render an untrusted href scheme.
        const safeSite = /^https?:\/\//i.test(c.website || '') ? c.website : '';
        const siteCell = safeSite
          ? `<a href="${escapeHtml(safeSite)}" target="_blank" rel="noopener noreferrer">link</a>`
          : c.website
            ? escapeHtml(c.website)
            : '<span class="muted">—</span>';
        const checked = state.finderSelected.has(i) ? 'checked' : '';
        const flag = c.known
          ? ` <span class="badge b-skipped" title="${escapeHtml(t('finder.known_t'))}">${t('finder.known')}</span>`
          : '';
        return `<tr data-i="${i}" class="${c.known ? 'known-row' : ''}">
          <td class="ck"><input type="checkbox" data-finder-check ${checked} ${hasEmail ? '' : 'disabled'} aria-label="Select ${escapeHtml(c.name)}"></td>
          <td>${escapeHtml(c.name)}${flag}</td>
          <td class="${hasEmail ? '' : 'no-email'}">${hasEmail ? escapeHtml(c.email) : t('finder.no_email')}</td>
          <td>${siteCell}</td>
          <td>${escapeHtml(c.phone || '') || '<span class="muted">—</span>'}</td>
          <td class="small muted">${escapeHtml(c.address || '')}</td>
        </tr>`;
      })
      .join('');

    $('#finder-pager').hidden = all.length <= FINDER_PAGE_SIZE;
    $('#finder-page-label').textContent = t('finder.page_label', {
      from: start + 1,
      to: Math.min(start + FINDER_PAGE_SIZE, all.length),
      total: all.length,
      page: state.finderPage + 1,
      pages: pageCount,
    });
    $('#finder-prev').disabled = state.finderPage === 0;
    $('#finder-next').disabled = state.finderPage >= pageCount - 1;

    // Header checkbox reflects whether all emailable rows on THIS page are ticked.
    const pageEmailIdx = slice.map((c, j) => (c.email ? start + j : -1)).filter((i) => i >= 0);
    $('#finder-head-check').checked =
      pageEmailIdx.length > 0 && pageEmailIdx.every((i) => state.finderSelected.has(i));

    updateFinderSummary();
  }

  function updateFinderSummary() {
    const n = state.finderSelected ? state.finderSelected.size : 0;
    $('#finder-summary').textContent = n ? t('finder.selected', { n }) : t('finder.tick_hint');
    $('#finder-add').disabled = n === 0;
  }

  $('#finder-body').addEventListener('change', (event) => {
    const cb = event.target;
    if (!cb.matches('input[data-finder-check]')) return;
    const i = Number(cb.closest('tr').dataset.i);
    if (cb.checked) state.finderSelected.add(i);
    else state.finderSelected.delete(i);
    updateFinderSummary();
  });

  // Header checkbox toggles every emailable row on the current page.
  $('#finder-head-check').addEventListener('change', (event) => {
    const start = state.finderPage * FINDER_PAGE_SIZE;
    state.finderResults.slice(start, start + FINDER_PAGE_SIZE).forEach((c, j) => {
      if (!c.email) return;
      const i = start + j;
      if (event.target.checked) state.finderSelected.add(i);
      else state.finderSelected.delete(i);
    });
    renderFinderPage();
  });

  $('#finder-prev').addEventListener('click', () => {
    state.finderPage -= 1;
    renderFinderPage();
  });
  $('#finder-next').addEventListener('click', () => {
    state.finderPage += 1;
    renderFinderPage();
  });

  // Adds every selected row across all pages to recipients AND saves them to
  // the database (with category + location) so they persist as leads and are
  // skipped in future searches. The company name becomes the client.
  $('#finder-add').addEventListener('click', async () => {
    const category = $('#finder-category').value || '';
    const location = $('#finder-location').value.trim();
    const picked = [];
    const contacts = [];
    for (const i of state.finderSelected) {
      const c = state.finderResults[i];
      if (c && c.email) {
        picked.push({ name: '', email: c.email, client: c.name });
        contacts.push({ email: c.email, name: '', client: c.name, category, location });
      }
    }
    if (!picked.length) return toast(t('toast.pick_company'), 'warn');

    const added = addRecipients(picked);

    let saved = false;
    try {
      await api('/contacts', { method: 'POST', body: { contacts } });
      saved = true;
    } catch {
      /* saving is best-effort; the recipients were still added locally */
    }

    toast(
      added
        ? t('toast.added_companies', { n: added }) + (saved ? t('toast.saved_db') : '')
        : t('toast.already_in_list'),
      added || saved ? 'ok' : 'warn'
    );
    if (added) document.querySelector('#step-recipients').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  /* ── manual add ────────────────────────────────────────────────────────── */

  $('#manual-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const email = $('#m-email').value.trim();
    if (!isValidEmail(email)) return toast('That address does not look valid.', 'bad');
    const added = addRecipients([{ name: $('#m-name').value.trim(), email, client: $('#m-client').value.trim() }]);
    if (!added) return toast('That address is already in the list.', 'warn');
    $('#manual-form').reset();
    $('#m-name').focus();
    toast('Added.', 'ok');
  });

  /* ── contacts & history ────────────────────────────────────────────────── */

  let contactsLoaded = false;

  // Load the "who have I mailed" table the first time the panel is opened.
  $('#lookup-panel').addEventListener('toggle', (event) => {
    if (event.target.open && !contactsLoaded) loadContacts();
  });

  async function loadContacts() {
    $('#lookup-status').textContent = t('common.loading');
    try {
      const { contacts } = await api('/contacts?limit=1000');
      state.contacts = contacts || [];
      contactsLoaded = true;
      $('#lookup-status').textContent = '';
      renderContactsTable('');
    } catch (err) {
      $('#lookup-status').textContent = err.message;
    }
  }

  $('#lookup-filter').addEventListener('input', () =>
    renderContactsTable($('#lookup-filter').value.trim().toLowerCase())
  );

  function renderContactsTable(filter) {
    const all = state.contacts || [];
    if (!all.length) {
      $('#lookup-status').textContent = t('lookup.none_any');
      $('#lookup-table-wrap').hidden = true;
      return;
    }
    const rows = filter
      ? all.filter((c) => `${c.email} ${c.client || ''} ${c.name || ''}`.toLowerCase().includes(filter))
      : all;
    $('#lookup-table-wrap').hidden = false;
    $('#lookup-body').innerHTML = rows
      .slice(0, 500)
      .map(
        (c) => `<tr data-email="${escapeHtml(c.email)}">
          <td class="small">${escapeHtml(c.email)}</td>
          <td class="small">${escapeHtml(c.client || '')}</td>
          <td><b>${c.times_sent || 0}</b></td>
          <td class="small muted">${c.last_sent_at ? new Date(c.last_sent_at).toLocaleDateString() : '—'}</td>
          <td class="row gap">
            <button class="btn ghost small" data-act="hist" type="button">${t('lookup.history')}</button>
            <button class="btn ghost small" data-act="add" type="button">${t('lookup.add')}</button>
          </td>
        </tr>`
      )
      .join('');
  }

  $('#lookup-body').addEventListener('click', async (event) => {
    const btn = event.target.closest('button[data-act]');
    if (!btn) return;
    const email = btn.closest('tr').dataset.email;
    const c = (state.contacts || []).find((x) => x.email === email) || {};
    if (btn.dataset.act === 'add') {
      const added = addRecipients([{ name: c.name || '', email, client: c.client || '' }]);
      toast(added ? t('lookup.added') : t('toast.already_in_list'), added ? 'ok' : 'warn');
      return;
    }
    btn.disabled = true;
    try {
      const r = await api('/contact-history?email=' + encodeURIComponent(email));
      renderHistoryDetail(email, r);
    } catch (err) {
      toast(err.message, 'bad');
    } finally {
      btn.disabled = false;
    }
  });

  function renderHistoryDetail(email, r) {
    const msgs = r.messages || [];
    const box = $('#lookup-result');
    const head = `<div class="small" style="margin:10px 0 6px"><b>${escapeHtml(email)}</b></div>`;
    if (!msgs.length) {
      box.innerHTML = head + `<p class="muted small">${t('lookup.none')}</p>`;
      box.hidden = false;
      return;
    }
    box.innerHTML =
      head +
      '<div class="table-wrap"><table class="grid"><thead><tr>' +
      `<th>${t('th.subject_sent')}</th><th>${t('th.status')}</th><th>${t('lookup.when')}</th>` +
      '</tr></thead><tbody>' +
      msgs
        .slice(0, 30)
        .map((m) => {
          const [label, cls] = statusLabel(m.status);
          return `<tr><td class="small">${escapeHtml(String(m.subject || '').slice(0, 60))}</td>` +
            `<td><span class="badge ${cls}">${label}</span></td>` +
            `<td class="small muted">${m.sent_at ? new Date(m.sent_at).toLocaleString() : '—'}</td></tr>`;
        })
        .join('') +
      '</tbody></table></div>';
    box.hidden = false;
  }

  /* ── recipient list ────────────────────────────────────────────────────── */

  function addRecipients(rows) {
    const existing = new Set(state.recipients.map((r) => r.email.toLowerCase()));
    let added = 0;
    for (const row of rows) {
      const email = String(row.email || '').trim();
      if (!email) continue;
      const key = email.toLowerCase();
      if (existing.has(key)) continue; // silent de-duplication across imports
      existing.add(key);
      state.recipients.push({
        id: state.nextId++,
        name: String(row.name || '').trim(),
        email,
        client: String(row.client || '').trim(),
        include: isValidEmail(email),
      });
      added += 1;
    }
    if (added) {
      renderRecipients();
      renderPreview();
      saveDraft();
    }
    return added;
  }

  function issueFor(recipient, seen) {
    if (!recipient.email) return 'no address';
    if (!isValidEmail(recipient.email)) return 'invalid address';
    if (seen.has(recipient.email.toLowerCase())) return 'duplicate';
    return '';
  }

  function annotate() {
    const seen = new Set();
    for (const recipient of state.recipients) {
      recipient.issue = issueFor(recipient, seen);
      if (recipient.email) seen.add(recipient.email.toLowerCase());
      if (recipient.issue) recipient.include = false;
    }
  }

  function included() {
    return state.recipients.filter((r) => r.include && !r.issue);
  }

  function renderRecipients() {
    annotate();
    const term = state.filter.trim().toLowerCase();
    const visible = term
      ? state.recipients.filter((r) =>
          `${r.name} ${r.email} ${r.client}`.toLowerCase().includes(term)
        )
      : state.recipients;

    const shown = state.showAll ? visible : visible.slice(0, ROW_RENDER_LIMIT);
    const body = $('#recipients-body');
    body.innerHTML = shown
      .map(
        (r) => `
      <tr data-id="${r.id}" class="${r.issue ? 'invalid' : ''} ${r.include ? '' : 'excluded'}">
        <td class="ck"><input type="checkbox" data-field="include" ${r.include ? 'checked' : ''} ${r.issue ? 'disabled' : ''} aria-label="Include ${escapeHtml(r.email)}"></td>
        <td><input type="text" data-field="name" value="${escapeHtml(r.name)}" placeholder="—"></td>
        <td><input type="text" data-field="email" value="${escapeHtml(r.email)}" spellcheck="false"></td>
        <td><input type="text" data-field="client" value="${escapeHtml(r.client)}" placeholder="—"></td>
        <td class="st">${r.issue ? `<span class="badge b-bounced">${r.issue}</span>` : '<span class="muted small">ok</span>'}</td>
        <td class="rm"><button class="rm-btn" data-action="remove" title="Remove" aria-label="Remove">×</button></td>
      </tr>`
      )
      .join('');

    const hiddenCount = visible.length - shown.length;
    $('#table-note').innerHTML = state.recipients.length
      ? hiddenCount > 0
        ? `Showing ${shown.length} of ${visible.length} rows. <button class="btn ghost small" id="show-all">Show all</button>`
        : `${plural(visible.length, 'row')} shown${term ? ` (filtered from ${state.recipients.length})` : ''}.`
      : 'No recipients yet — import a file, paste addresses, or add one manually.';

    const showAllBtn = $('#show-all');
    if (showAllBtn) {
      showAllBtn.addEventListener('click', () => {
        state.showAll = true;
        renderRecipients();
      });
    }

    renderTallies();
    renderPreviewRecipientOptions();
    // The individual editor walks the selected recipients, so it has to follow
    // any change to who is selected.
    if (state.mode === 'individual') renderIndividual();
    try { populateCanvasRecipient(); refreshTokenSamples(); } catch { /* canvas not ready */ }
    renderSendSummary();
    $('#count-recipients').textContent = String(included().length);
  }

  function renderTallies() {
    const total = state.recipients.length;
    const ok = included().length;
    const invalid = state.recipients.filter((r) => r.issue === 'invalid address' || r.issue === 'no address').length;
    const duplicate = state.recipients.filter((r) => r.issue === 'duplicate').length;
    const excluded = total - ok - invalid - duplicate;

    $('#tallies').innerHTML = [
      [t('tally.will_send'), ok, 'ok'],
      [t('tally.invalid'), invalid, invalid ? 'bad' : ''],
      [t('tally.duplicates'), duplicate, duplicate ? 'warn' : ''],
      [t('tally.unticked'), excluded, ''],
      [t('tally.in_list'), total, ''],
    ]
      .map(([label, value, kind]) => `<div class="tally ${kind}"><b>${value}</b><span>${label}</span></div>`)
      .join('');
  }

  $('#recipients-body').addEventListener('input', (event) => {
    const input = event.target.closest('input[data-field]');
    if (!input) return;
    const id = Number(input.closest('tr').dataset.id);
    const recipient = state.recipients.find((r) => r.id === id);
    if (!recipient) return;
    const field = input.dataset.field;

    if (field === 'include') recipient.include = input.checked;
    else recipient[field] = input.value;

    if (field === 'email') {
      // Re-validate on the fly without re-rendering the whole table, so the
      // caret does not jump while the user is still typing.
      annotate();
      const row = input.closest('tr');
      row.classList.toggle('invalid', Boolean(recipient.issue));
      row.querySelector('.st').innerHTML = recipient.issue
        ? `<span class="badge b-bounced">${recipient.issue}</span>`
        : '<span class="muted small">ok</span>';
      const check = row.querySelector('input[data-field="include"]');
      check.disabled = Boolean(recipient.issue);
      check.checked = recipient.include;
      renderTallies();
      $('#count-recipients').textContent = String(included().length);
    } else {
      renderTallies();
    }
    renderPreviewRecipientOptions();
    renderSendSummary();
    saveDraft();
  });

  $('#recipients-body').addEventListener('click', (event) => {
    const button = event.target.closest('[data-action="remove"]');
    if (!button) return;
    const id = Number(button.closest('tr').dataset.id);
    state.recipients = state.recipients.filter((r) => r.id !== id);
    renderRecipients();
    renderPreview();
    saveDraft();
  });

  $('#filter').addEventListener('input', (event) => {
    state.filter = event.target.value;
    state.showAll = false;
    renderRecipients();
  });

  $('#select-all').addEventListener('click', () => {
    state.recipients.forEach((r) => {
      if (!r.issue) r.include = true;
    });
    renderRecipients();
    saveDraft();
  });
  $('#select-none').addEventListener('click', () => {
    state.recipients.forEach((r) => {
      r.include = false;
    });
    renderRecipients();
    saveDraft();
  });
  $('#head-check').addEventListener('change', (event) => {
    state.recipients.forEach((r) => {
      if (!r.issue) r.include = event.target.checked;
    });
    renderRecipients();
    saveDraft();
  });
  $('#drop-invalid').addEventListener('click', () => {
    annotate();
    const before = state.recipients.length;
    state.recipients = state.recipients.filter((r) => !r.issue);
    renderRecipients();
    renderPreview();
    saveDraft();
    toast(`Removed ${plural(before - state.recipients.length, 'row')}.`, 'ok');
  });
  $('#clear-all').addEventListener('click', () => {
    if (!state.recipients.length) return;
    if (!confirm(`Remove all ${state.recipients.length} recipients from the list?`)) return;
    state.recipients = [];
    renderRecipients();
    renderPreview();
    saveDraft();
  });

  /* ── message + preview ─────────────────────────────────────────────────── */

  const subjectInput = $('#subject');
  const bodyInput = $('#body');
  const indSubject = $('#ind-subject');
  const indBody = $('#ind-body');

  const bodyEditor = $('#body-editor');

  // A real, friendly value to show for a merge field — the first actual
  // recipient if there is one, otherwise a German sample. So you see "Max",
  // never "{{first_name}}".
  const TOKEN_SAMPLES = {
    name: 'Max Mustermann',
    first_name: 'Max',
    last_name: 'Mustermann',
    client: 'Muster GmbH',
    email: 'kontakt@muster.de',
  };
  // The recipient whose real name/client fills the canvas chips — the one picked
  // in the "preview name from" select, else the first selected recipient.
  function currentCanvasRecipient() {
    const id = Number(state.canvasRecipientId);
    return state.recipients.find((r) => r.id === id && r.include && !r.issue) || included()[0] || null;
  }
  function sampleFor(key) {
    const r = currentCanvasRecipient();
    if (r) {
      const v = fieldsFor(r)[key];
      if (v) return v;
    }
    return TOKEN_SAMPLES[key] || key;
  }
  // Fill the "preview name from" picker with the currently selected recipients.
  function populateCanvasRecipient() {
    const sel = $('#canvas-recipient');
    if (!sel) return;
    const list = included();
    const prev = sel.value;
    sel.innerHTML = list.length
      ? list
          .slice(0, 300)
          .map((r) => `<option value="${r.id}">${escapeHtml(r.name || r.email)}${r.client ? ` · ${escapeHtml(r.client)}` : ''}</option>`)
          .join('')
      : '<option value="">—</option>';
    if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
    else if (list.length) sel.value = String(list[0].id);
    state.canvasRecipientId = sel.value ? Number(sel.value) : null;
  }

  // Merge fields live in the canvas as small non-editable chips that display a
  // real name, while the stored body keeps {{token}} for per-recipient sending.
  //   tokenize:  {{first_name}} -> <span class="mm-token" data-token=…>Max</span>
  //   serialize: chip           -> {{first_name}}
  function tokenChip(key) {
    return (
      `<span class="mm-token" contenteditable="false" data-token="${key}" title="${escapeHtml(t('mm.tooltip'))}">` +
      `${escapeHtml(sampleFor(key))}</span>`
    );
  }
  function tokenizeForCanvas(html) {
    return String(html).replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, (m, tok) =>
      KNOWN_TOKENS.includes(tok.toLowerCase()) ? tokenChip(tok.toLowerCase()) : m
    );
  }
  function serializeCanvas() {
    const clone = bodyEditor.cloneNode(true);
    clone.querySelectorAll('.mm-token').forEach((el) =>
      el.replaceWith(document.createTextNode(`{{${el.dataset.token}}}`))
    );
    return clone.innerHTML;
  }
  // Refresh chip labels when the recipient list changes (no structural edit,
  // so it never disturbs what you've typed).
  function refreshTokenSamples() {
    if (!bodyEditor) return;
    bodyEditor.querySelectorAll('.mm-token').forEach((el) => {
      el.textContent = sampleFor(el.dataset.token);
    });
  }

  // Put HTML into the editable canvas (as chips) and mirror the real template
  // (with {{tokens}}) to the hidden #body field the send pipeline reads.
  function loadCanvas(html) {
    bodyEditor.innerHTML = tokenizeForCanvas(html || '');
    bodyInput.value = serializeCanvas();
    $('#is-html').checked = true;
  }

  // The signature used in templates and "Insert signature". Source of truth is
  // the database (loaded into state.signature on sign-in); localStorage is a
  // fast cache/offline fallback; the bundled default is the last resort.
  function getSignature() {
    if (state.signature && state.signature.trim()) return state.signature;
    const cached = localStorage.getItem('pw_signature');
    if (cached && cached.trim()) return cached;
    return window.EMAIL_SIGNATURE || '';
  }

  // Pull the saved signature from the database after sign-in.
  async function loadSignatureFromServer() {
    try {
      const { signature } = await api('/signature');
      if (signature && signature.trim()) {
        state.signature = signature;
        localStorage.setItem('pw_signature', signature);
        const ed = $('#sig-editor');
        if (ed) ed.innerHTML = signature;
      }
    } catch {
      /* offline / not authed yet — fall back to cache/default */
    }
  }

  function insertIntoInput(el, text) {
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? start;
    el.value = el.value.slice(0, start) + text + el.value.slice(end);
    el.focus();
    el.setSelectionRange(start + text.length, start + text.length);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }

  // Insert a merge-field chip at the caret in the canvas.
  function insertTokenChip(key) {
    bodyEditor.focus();
    const chip = document.createElement('span');
    chip.className = 'mm-token';
    chip.contentEditable = 'false';
    chip.dataset.token = key;
    chip.title = t('mm.tooltip');
    chip.textContent = sampleFor(key);
    const spacer = document.createTextNode(' ');
    const sel = window.getSelection();
    if (sel && sel.rangeCount && bodyEditor.contains(sel.anchorNode)) {
      const range = sel.getRangeAt(0);
      range.deleteContents();
      range.insertNode(chip);
      chip.after(spacer);
      range.setStartAfter(spacer);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
    } else {
      bodyEditor.appendChild(chip);
      bodyEditor.appendChild(spacer);
    }
    bodyInput.value = serializeCanvas();
    computeWarnings();
    renderSendSummary();
    saveDraft();
  }

  // Chips: subject and the individual-mode textareas take the literal {{token}}
  // (plain text fields); the WYSIWYG canvas gets a friendly chip.
  $$('.chip-btn').forEach((button) =>
    button.addEventListener('click', () => {
      const key = button.dataset.token;
      const lf = state.lastFocused;
      if (lf === subjectInput || lf === indSubject || lf === indBody) insertIntoInput(lf, `{{${key}}}`);
      else if (state.mode === 'individual') insertIntoInput(indBody, `{{${key}}}`);
      else insertTokenChip(key);
    })
  );

  [subjectInput, indSubject, indBody].forEach((node) =>
    node.addEventListener('focus', () => {
      state.lastFocused = node;
    })
  );
  bodyEditor.addEventListener('focus', () => {
    state.lastFocused = bodyEditor;
  });

  // Typing in the canvas is the source of truth for the HTML body.
  bodyEditor.addEventListener('input', () => {
    bodyInput.value = serializeCanvas();
    computeWarnings();
    renderSendSummary();
    saveDraft();
  });

  subjectInput.addEventListener('input', () => {
    computeWarnings();
    renderPreview();
    renderSendSummary();
    saveDraft();
  });
  $('#preview-for').addEventListener('change', renderPreview);

  // Change which recipient's real name fills the canvas chips.
  $('#canvas-recipient').addEventListener('change', () => {
    state.canvasRecipientId = $('#canvas-recipient').value ? Number($('#canvas-recipient').value) : null;
    refreshTokenSamples();
  });

  /* ── mode switching ────────────────────────────────────────────────────── */

  $$('input[name="send-mode"]').forEach((radio) =>
    radio.addEventListener('change', () => {
      if (!radio.checked) return;
      state.mode = radio.value;
      applyMode();
      saveDraft();
    })
  );

  function applyMode() {
    const individual = state.mode === 'individual';
    $('#template-mode').hidden = individual;
    $('#individual-mode').hidden = !individual;
    // Template mode edits inside the big canvas itself, so the separate preview
    // block is only needed for the read-only per-recipient view in individual mode.
    $('#preview-block').hidden = !individual;
    $('#preview-for-wrap').hidden = individual;
    if (individual) {
      renderIndividual();
      renderPreview();
    } else {
      loadCanvas(bodyInput.value); // fill the canvas from the current body
    }
    computeWarnings();
    renderSendSummary();
  }

  /** The recipients the individual editor walks through: the selected ones. */
  function indList() {
    return included();
  }

  function indCurrent() {
    const list = indList();
    if (!list.length) return null;
    state.indIndex = Math.min(Math.max(state.indIndex, 0), list.length - 1);
    return list[state.indIndex];
  }

  const hasOwnMessage = (r) => Boolean(r && String(r.subject || '').trim() && String(r.body || '').trim());

  function renderIndividual() {
    const list = indList();
    const current = indCurrent();

    $('#ind-list').innerHTML = list.length
      ? list
          .map(
            (r, i) => `<li><button type="button" class="ind-item ${i === state.indIndex ? 'active' : ''}" data-index="${i}">
              <span class="tick ${hasOwnMessage(r) ? 'done' : 'todo'}">${hasOwnMessage(r) ? '✓' : '○'}</span>
              <span class="who">${escapeHtml(r.name || r.email)}<small>${escapeHtml(r.client || r.email)}</small></span>
            </button></li>`
          )
          .join('')
      : '<li class="muted small" style="padding:10px">No recipients selected yet — add them in step 2.</li>';

    const written = list.filter(hasOwnMessage).length;
    const progress = $('#ind-progress');
    progress.innerHTML = list.length
      ? written === list.length
        ? `<span style="color:var(--ok)">✓ all ${list.length} messages written</span>`
        : `<span style="color:var(--warn)">${written} of ${list.length} written — ${list.length - written} still empty</span>`
      : '';

    if (current) {
      $('#ind-who').textContent = `${current.name || '(no name)'} <${current.email}>${current.client ? ` · ${current.client}` : ''}`;
      indSubject.value = current.subject || '';
      indBody.value = current.body || '';
      $('#ind-is-html').checked = Boolean(current.isHtml);
    } else {
      $('#ind-who').textContent = '—';
      indSubject.value = '';
      indBody.value = '';
    }
    indSubject.disabled = !current;
    indBody.disabled = !current;
    $('#ind-prev').disabled = !current || state.indIndex === 0;
    $('#ind-next').disabled = !current || state.indIndex >= list.length - 1;
  }

  $('#ind-list').addEventListener('click', (event) => {
    const button = event.target.closest('.ind-item');
    if (!button) return;
    state.indIndex = Number(button.dataset.index);
    renderIndividual();
    renderPreview();
  });

  // Writing into the editor updates that one recipient only.
  [indSubject, indBody, $('#ind-is-html')].forEach((node) =>
    node.addEventListener('input', () => {
      const current = indCurrent();
      if (!current) return;
      current.subject = indSubject.value;
      current.body = indBody.value;
      current.isHtml = $('#ind-is-html').checked;
      // Refresh only the tick and the counter — re-rendering the whole list
      // here would steal focus mid-keystroke.
      const active = $(`.ind-item[data-index="${state.indIndex}"]`);
      if (active) {
        const tick = active.querySelector('.tick');
        const done = hasOwnMessage(current);
        tick.className = `tick ${done ? 'done' : 'todo'}`;
        tick.textContent = done ? '✓' : '○';
      }
      const list = indList();
      const written = list.filter(hasOwnMessage).length;
      $('#ind-progress').innerHTML =
        written === list.length
          ? `<span style="color:var(--ok)">✓ all ${list.length} messages written</span>`
          : `<span style="color:var(--warn)">${written} of ${list.length} written — ${list.length - written} still empty</span>`;
      renderPreview();
      renderSendSummary();
      saveDraft();
    })
  );
  $('#ind-is-html').addEventListener('change', () => indSubject.dispatchEvent(new Event('input')));

  $('#ind-prev').addEventListener('click', () => {
    state.indIndex -= 1;
    renderIndividual();
    renderPreview();
  });
  $('#ind-next').addEventListener('click', () => {
    state.indIndex += 1;
    renderIndividual();
    renderPreview();
  });

  $('#ind-clear').addEventListener('click', () => {
    const current = indCurrent();
    if (!current) return;
    current.subject = '';
    current.body = '';
    renderIndividual();
    renderPreview();
    renderSendSummary();
    saveDraft();
  });

  // Seeds the empty ones from the shared editor, as a starting point to edit.
  // Placeholders are resolved per person so each copy already reads correctly.
  $('#ind-fill-all').addEventListener('click', () => {
    if (!subjectInput.value.trim() && !bodyInput.value.trim()) {
      return toast('Write something in "One message for everyone" first — that is what gets copied.', 'warn', 6000);
    }
    let filled = 0;
    for (const r of indList()) {
      if (hasOwnMessage(r)) continue;
      r.subject = render(subjectInput.value, r);
      r.body = render(bodyInput.value, r);
      r.isHtml = $('#is-html').checked;
      filled += 1;
    }
    renderIndividual();
    renderPreview();
    renderSendSummary();
    saveDraft();
    toast(filled ? `Filled ${plural(filled, 'empty message')}. Edit any of them individually now.` : 'Every recipient already has their own message.', 'ok');
  });

  const KNOWN_TOKENS = ['name', 'first_name', 'last_name', 'client', 'email'];

  function fieldsFor(recipient) {
    const name = String(recipient.name || '').trim();
    const parts = name.split(/\s+/).filter(Boolean);
    return {
      name,
      first_name: parts[0] || '',
      last_name: parts.length > 1 ? parts[parts.length - 1] : '',
      client: String(recipient.client || '').trim(),
      email: String(recipient.email || '').trim(),
    };
  }

  function render(template, recipient) {
    const fields = fieldsFor(recipient);
    return String(template).replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, (match, token) => {
      const key = token.toLowerCase();
      return Object.prototype.hasOwnProperty.call(fields, key) ? fields[key] : match;
    });
  }

  /** Mirrors the server's plain-text -> HTML conversion so the preview is honest. */
  function textToHtml(text) {
    const paragraphs = String(text)
      .replace(/\r\n/g, '\n')
      .split(/\n{2,}/)
      .map((block) =>
        escapeHtml(block.trim())
          .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" style="color:#2563eb">$1</a>')
          .replace(/\n/g, '<br>')
      )
      .filter(Boolean)
      .map((html) => `<p style="margin:0 0 16px">${html}</p>`)
      .join('');
    return (
      '<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;' +
      'font-size:15px;line-height:1.6;color:#1f2937;max-width:640px">' +
      paragraphs +
      '</div>'
    );
  }

  function renderPreviewRecipientOptions() {
    const list = included();
    const select = $('#preview-for');
    const previous = select.value;
    select.innerHTML = list.length
      ? list
          .slice(0, 200)
          .map((r, i) => `<option value="${r.id}">${escapeHtml(r.name || r.email)}${r.client ? ` · ${escapeHtml(r.client)}` : ''}</option>`)
          .join('')
      : '<option value="">(no recipients yet)</option>';
    if (previous && [...select.options].some((o) => o.value === previous)) select.value = previous;
  }

  function currentPreviewRecipient() {
    const id = Number($('#preview-for').value);
    return (
      state.recipients.find((r) => r.id === id) ||
      included()[0] || { name: 'Anna Weber', email: 'anna@example.com', client: 'Example GmbH' }
    );
  }

  /** Whatever is being edited right now, plus the person it is addressed to. */
  function activeContent() {
    if (state.mode === 'individual') {
      const current = indCurrent();
      return {
        recipient: current || currentPreviewRecipient(),
        subject: current ? current.subject || '' : '',
        body: current ? current.body || '' : '',
        isHtml: Boolean(current && current.isHtml),
      };
    }
    return {
      recipient: currentPreviewRecipient(),
      subject: subjectInput.value,
      body: bodyInput.value,
      isHtml: $('#is-html').checked,
    };
  }

  function renderPreview() {
    // Template mode edits directly in the WYSIWYG canvas, so there is nothing to
    // re-render here — just refresh the warnings/summary. The read-only iframe
    // preview is only used in individual mode.
    if (state.mode !== 'individual') {
      computeWarnings();
      renderSendSummary();
      return;
    }
    const { recipient, subject: rawSubject, body: rawBody, isHtml } = activeContent();
    const subject = render(rawSubject, recipient) || '(no subject)';
    const bodyRendered = render(rawBody, recipient);

    $('#pv-subject').textContent = subject;
    $('#pv-to').textContent = recipient.name ? `${recipient.name} <${recipient.email}>` : recipient.email;
    // Sandboxed iframe: the preview cannot run scripts or touch this page.
    $('#pv-body').srcdoc = isHtml ? bodyRendered : textToHtml(bodyRendered);
    computeWarnings();
    renderSendSummary();
  }

  // Placeholder / missing-field warnings, shown in both modes (the warnings
  // element sits at card level, above the preview block).
  function computeWarnings() {
    const { recipient, subject: rawSubject, body: rawBody } = activeContent();
    const combined = `${rawSubject}\n${rawBody}`;
    const warnings = [];

    const unknown = [
      ...new Set(
        [...combined.matchAll(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi)]
          .map((m) => m[1])
          .filter((t) => !KNOWN_TOKENS.includes(t.toLowerCase()))
      ),
    ];
    if (unknown.length) {
      warnings.push(`Unknown placeholder${unknown.length > 1 ? 's' : ''} ${unknown.map((t) => `{{${t}}}`).join(', ')} — these will be sent literally.`);
    }

    // In individual mode only the person being edited is affected by a missing
    // field; in template mode one gap affects everyone the template reaches.
    const scope = state.mode === 'individual' ? [recipient] : included();
    if (/\{\{\s*(name|first_name|last_name)\s*\}\}/i.test(combined)) {
      const missing = scope.filter((r) => !r.name).length;
      if (missing) {
        warnings.push(
          state.mode === 'individual'
            ? 'This recipient has no name, so the name placeholder will render empty.'
            : `${plural(missing, 'recipient')} ${missing === 1 ? 'has' : 'have'} no name — the placeholder will render empty for them.`
        );
      }
    }
    if (/\{\{\s*client\s*\}\}/i.test(combined)) {
      const missing = scope.filter((r) => !r.client).length;
      if (missing) {
        warnings.push(
          state.mode === 'individual'
            ? 'This recipient has no client name.'
            : `${plural(missing, 'recipient')} ${missing === 1 ? 'has' : 'have'} no client name.`
        );
      }
    }

    $('#template-warnings').innerHTML = warnings.join('<br>');
    $('#template-warnings').hidden = warnings.length === 0;
  }

  /* ── draft persistence ─────────────────────────────────────────────────── */

  function saveDraft() {
    try {
      localStorage.setItem(
        'es_draft',
        JSON.stringify({
          mode: state.mode,
          subject: subjectInput.value,
          body: bodyInput.value,
          isHtml: $('#is-html').checked,
          // Per-recipient subject/body ride along on the recipient objects, so
          // individually written messages survive a reload too.
          recipients: state.recipients.slice(0, 3000),
          nextId: state.nextId,
        })
      );
    } catch {
      /* quota exceeded — a lost draft is not worth interrupting the user for */
    }
  }

  function loadDraft() {
    try {
      const draft = JSON.parse(localStorage.getItem('es_draft') || 'null');
      if (!draft) return;
      subjectInput.value = draft.subject || '';
      bodyInput.value = draft.body || '';
      $('#is-html').checked = Boolean(draft.isHtml);
      state.recipients = Array.isArray(draft.recipients) ? draft.recipients : [];
      state.nextId = draft.nextId || state.recipients.length + 1;
      state.mode = draft.mode === 'individual' ? 'individual' : 'template';
      const radio = $(`input[name="send-mode"][value="${state.mode}"]`);
      if (radio) radio.checked = true;
      if (state.recipients.length) toast(t('toast.restored', { n: state.recipients.length }));
    } catch {
      /* ignore a corrupt draft */
    }
  }

  /* ── send ──────────────────────────────────────────────────────────────── */

  function renderSendSummary() {
    const list = included();
    const status = state.status;
    const individual = state.mode === 'individual';
    const unwritten = individual ? list.filter((r) => !hasOwnMessage(r)) : [];

    const perMessage = status ? status.limits.sendDelayMs : 1200;
    const seconds = Math.ceil((list.length * (perMessage + 900)) / 1000);
    const eta = seconds < 90 ? `${seconds} s` : `${Math.ceil(seconds / 60)} min`;

    const messageLine = individual
      ? unwritten.length
        ? t('sum.msgs_incomplete', { a: unwritten.length, b: list.length }) +
          ' — ' +
          escapeHtml(unwritten.slice(0, 3).map((r) => r.name || r.email).join(', ')) +
          (unwritten.length > 3 ? ` +${unwritten.length - 3}` : '')
        : t('sum.msgs_complete', { n: list.length })
      : escapeHtml(subjectInput.value || '—');

    $('#send-summary').innerHTML = [
      [t('sum.mode'), individual ? t('sum.mode_each') : t('sum.mode_one')],
      [t('sum.recipients'), t('sum.recipients_v', { n: list.length })],
      [individual ? t('sum.messages') : t('sum.subject'), messageLine],
      [t('sum.quota_left'), status ? t('sum.quota_v', { used: status.limits.remaining, limit: status.limits.dailySendLimit }) : '…'],
      [t('sum.est_time'), list.length ? t('sum.est_v', { eta }) : t('sum.dash')],
      [
        t('sum.confirmation'),
        status && status.tracking.enabled ? t('sum.conf_on', { min: status.tracking.graceMinutes }) : t('sum.conf_off'),
      ],
    ]
      .map(([label, value]) => `<div class="line"><span>${label}</span><span>${value}</span></div>`)
      .join('');

    const contentReady = individual
      ? list.length > 0 && unwritten.length === 0
      : Boolean(subjectInput.value.trim() && bodyInput.value.trim());
    const ready = list.length > 0 && contentReady && !state.sending;

    $('#send-now').disabled = !ready;
    $('#send-now').textContent = !list.length
      ? t('send.now')
      : individual && unwritten.length
        ? t('send.empty_n', { n: unwritten.length })
        : t('send.now_n', { n: list.length });
  }

  /** Shapes the recipient rows for the API according to the current mode. */
  function sendPayloadFor(list) {
    return list.map((r) =>
      state.mode === 'individual'
        ? { name: r.name, email: r.email, client: r.client, subject: r.subject, body: r.body, isHtml: Boolean(r.isHtml) }
        : { name: r.name, email: r.email, client: r.client }
    );
  }

  $('#send-now').addEventListener('click', async () => {
    const list = included();
    if (!list.length) return;
    const individual = state.mode === 'individual';
    const confirmed = confirm(
      individual ? t('confirm.each', { n: list.length }) : t('confirm.one', { n: list.length })
    );
    if (!confirmed) return;
    await runSend(sendPayloadFor(list));
  });

  $('#stop-send').addEventListener('click', () => {
    state.abort = true;
    toast(t('toast.stopping'), 'warn');
  });

  async function runSend(recipients) {
    state.sending = true;
    state.abort = false;
    $('#send-now').disabled = true;
    $('#stop-send').hidden = false;
    $('#progress-block').hidden = false;
    setProgress(0, recipients.length, t('send.creating'));

    try {
      const created = await api('/campaigns', {
        method: 'POST',
        body: {
          mode: state.mode,
          // In individual mode these are only a label for the history list —
          // each recipient's own subject/body travels with their row.
          subject: subjectInput.value,
          body: bodyInput.value,
          isHtml: $('#is-html').checked,
          recipients,
        },
      });

      (created.warnings || []).forEach((w) => toast(w, 'warn'));
      if (created.rejected && created.rejected.length) {
        toast(`${plural(created.rejected.length, 'address', 'addresses')} were rejected by validation.`, 'warn');
      }

      state.campaign = { id: created.campaignId };
      const ids = created.messages.map((m) => m.id);
      const batchSize = created.batchSize || 10;
      renderResults(created.messages.map((m) => ({ ...m, status: 'queued' })));
      $('#results-block').hidden = false;

      let done = 0;
      const started = Date.now();

      for (let offset = 0; offset < ids.length; offset += batchSize) {
        if (state.abort) break;
        const batch = ids.slice(offset, offset + batchSize);
        setProgress(
          done,
          ids.length,
          t('send.sending_range', { from: done + 1, to: Math.min(done + batch.length, ids.length), total: ids.length }),
          started
        );

        try {
          await api(`/campaigns/${created.campaignId}/send`, { method: 'POST', body: { messageIds: batch } });
        } catch (err) {
          toast(err.message, 'bad', 9000);
          // Keep going: one bad batch should not abandon the rest of the list.
        }
        done += batch.length;
        setProgress(done, ids.length, t('send.sent_n', { done, total: ids.length }), started);
        await refreshCampaign();
      }

      await refreshStatus();
      await refreshCampaign();

      const counts = state.lastCounts || {};
      const sent = (counts.sent || 0) + (counts.presumed_delivered || 0) + (counts.delivered || 0);
      const bad = (counts.failed || 0) + (counts.bounced || 0);
      setProgress(
        done,
        ids.length,
        state.abort ? t('send.stopped', { done, total: ids.length }) : t('send.finished', { ok: sent, bad })
      );
      toast(t('toast.done', { ok: sent, bad }), bad ? 'warn' : 'ok', 7000);

      startPolling();
    } catch (err) {
      toast(err.message, 'bad', 10000);
      setProgress(0, recipients.length, err.message);
    } finally {
      state.sending = false;
      $('#stop-send').hidden = true;
      renderSendSummary();
      loadHistory();
    }
  }

  function setProgress(done, total, text, startedAt) {
    const pct = total ? Math.round((done / total) * 100) : 0;
    $('#progress-bar').style.width = `${pct}%`;
    $('#progress-text').textContent = text;
    if (startedAt && done > 0 && done < total) {
      const perItem = (Date.now() - startedAt) / done;
      const remaining = Math.ceil((perItem * (total - done)) / 1000);
      $('#progress-eta').textContent = `~${remaining < 90 ? `${remaining} s` : `${Math.ceil(remaining / 60)} min`} left`;
    } else {
      $('#progress-eta').textContent = total ? `${pct}%` : '';
    }
  }

  /* ── status tracking ───────────────────────────────────────────────────── */

  const STATUS_CLASS = {
    queued: 'b-queued',
    sending: 'b-sending',
    sent: 'b-sent',
    presumed_delivered: 'b-presumed',
    delivered: 'b-delivered',
    bounced: 'b-bounced',
    failed: 'b-failed',
    skipped: 'b-skipped',
  };
  const STATUS_KEY = {
    queued: 'st.queued',
    sending: 'st.sending',
    sent: 'st.sent',
    presumed_delivered: 'st.presumed',
    delivered: 'st.delivered',
    bounced: 'st.bounced',
    failed: 'st.failed',
    skipped: 'st.skipped',
  };
  // [localised label, badge class] for a status — resolved live so a language
  // switch re-labels existing rows on the next render.
  function statusLabel(k) {
    return [STATUS_KEY[k] ? t(STATUS_KEY[k]) : k, STATUS_CLASS[k] || 'b-queued'];
  }

  function renderResults(messages) {
    $('#results-body').innerHTML = messages
      .map((m) => {
        const [label, cls] = statusLabel(m.status);
        const detail = m.bounceReason || m.error || (m.sentAt ? new Date(m.sentAt).toLocaleTimeString() : '');
        return `<tr>
          <td>${escapeHtml(m.email)}</td>
          <td>${escapeHtml(m.name || '')}</td>
          <td>${escapeHtml(m.client || '')}</td>
          <td class="small">${escapeHtml(String(m.subject || '').slice(0, 80))}</td>
          <td><span class="badge ${cls}">${label}</span></td>
          <td class="muted small">${escapeHtml(String(detail).slice(0, 160))}</td>
        </tr>`;
      })
      .join('');

    $('#status-legend').innerHTML = [
      `<span>${t('legend.sent')}</span>`,
      `<span>${t('legend.presumed')}</span>`,
      `<span>${t('legend.bounced')}</span>`,
      `<span>${t('legend.failed')}</span>`,
    ].join('');
  }

  async function refreshCampaign() {
    if (!state.campaign) return;
    try {
      const data = await api(`/campaigns/${state.campaign.id}`);
      state.lastCounts = data.counts;
      state.lastMessages = data.messages;
      renderResults(data.messages);
    } catch {
      /* transient — the next poll will retry */
    }
  }

  function startPolling() {
    stopPolling();
    const startedAt = Date.now();
    state.pollTimer = setInterval(async () => {
      await refreshCampaign();
      const stillWaiting = (state.lastMessages || []).some((m) => m.status === 'sent' || m.status === 'sending');
      const graceMs = ((state.status && state.status.tracking.graceMinutes) || 15) * 60_000;
      // Stop once every row has resolved, or once the grace window plus a
      // margin has passed — polling forever would be pointless traffic.
      if (!stillWaiting || Date.now() - startedAt > graceMs + 10 * 60_000) stopPolling();
    }, 20_000);
  }

  function stopPolling() {
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = null;
  }

  $('#check-now').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    button.textContent = t('send.checking');
    try {
      const result = await api('/scan', { method: 'POST', body: {} });
      await refreshCampaign();
      await refreshStatus();
      if (result.skipped) toast(`Bounce tracking is off: ${result.skipped}`, 'warn');
      else if (result.error) toast(result.error, 'bad', 9000);
      else
        toast(
          `Checked ${plural(result.scanned || 0, 'new message')} · ${result.bounced || 0} bounced · ${result.presumed || 0} promoted to presumed delivered.`,
          'ok'
        );
    } catch (err) {
      toast(err.message, 'bad');
    } finally {
      button.disabled = false;
      button.textContent = t('send.check_now');
    }
  });

  /* ── export ────────────────────────────────────────────────────────────── */

  function download(filename, text, type) {
    const url = URL.createObjectURL(new Blob([text], { type }));
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function csvCell(value) {
    let s = String(value ?? '');
    // Neutralise spreadsheet formula injection: Excel/Sheets/LibreOffice execute
    // a cell whose text starts with = + - @ (or tab/CR), even when quoted. A
    // name/client from an imported file, or a bounce reason scraped from an
    // inbound report, could carry such a payload. Prefix it with an apostrophe.
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  $('#export-csv').addEventListener('click', () => {
    const rows = state.lastMessages || [];
    if (!rows.length) return toast(t('toast.nothing_export'), 'warn');
    const header = ['email', 'name', 'client', 'subject', 'status', 'sent_at', 'bounce_type', 'detail'];
    const csv = [
      header.join(','),
      ...rows.map((m) =>
        [
          m.email,
          m.name,
          m.client,
          m.subject || '',
          m.status,
          m.sentAt || '',
          m.bounceType || '',
          m.bounceReason || m.error || '',
        ]
          .map(csvCell)
          .join(',')
      ),
    ].join('\r\n');
    // BOM so Excel opens UTF-8 correctly instead of mangling umlauts.
    download(`delivery-${state.campaign.id}.csv`, `﻿${csv}`, 'text/csv;charset=utf-8');
  });

  $('#export-json').addEventListener('click', () => {
    const rows = state.lastMessages || [];
    if (!rows.length) return toast(t('toast.nothing_export'), 'warn');
    download(
      `delivery-${state.campaign.id}.json`,
      JSON.stringify({ campaignId: state.campaign.id, counts: state.lastCounts, messages: rows }, null, 2),
      'application/json'
    );
  });

  /* ── history ───────────────────────────────────────────────────────────── */

  async function loadHistory() {
    try {
      const { campaigns } = await api('/campaigns?limit=15');
      if (!campaigns.length) {
        $('#history-list').textContent = t('hist.nothing');
        return;
      }
      $('#history-list').innerHTML = campaigns
        .map((c) => {
          const counts = c.counts || {};
          const parts = Object.entries(counts)
            .map(([k, v]) => {
              const [label, cls] = statusLabel(k);
              return `<span class="badge ${cls}">${v} ${label}</span>`;
            })
            .join(' ');
          return `<div class="row gap between" style="padding:6px 0;border-bottom:1px solid var(--border)">
            <span><b>${escapeHtml(c.subject)}</b><br><span class="muted small">${new Date(c.created_at).toLocaleString()} · ${plural(c.total, 'recipient')}</span></span>
            <span class="row gap">${parts}<button class="btn ghost" data-open="${c.id}">${t('hist.open')}</button></span>
          </div>`;
        })
        .join('');

      $$('#history-list [data-open]').forEach((button) =>
        button.addEventListener('click', async () => {
          state.campaign = { id: button.dataset.open };
          await refreshCampaign();
          $('#results-block').hidden = false;
          $('#results-block').scrollIntoView({ behavior: 'smooth', block: 'start' });
        })
      );
    } catch {
      $('#history-list').textContent = t('hist.load_fail');
    }
  }

  /* ── step rail scroll-spy ──────────────────────────────────────────────── */

  // Highlight the step whose section is currently in view, so the rail acts
  // as a "where am I" indicator and not just a set of jump links.
  (function stepSpy() {
    const links = [...document.querySelectorAll('.steps .step')];
    const sections = links
      .map((a) => document.querySelector(a.getAttribute('href')))
      .filter(Boolean);
    if (!('IntersectionObserver' in window) || sections.length !== links.length) return;
    const spy = new IntersectionObserver(
      (entries) => {
        const visible = entries.filter((e) => e.isIntersecting);
        if (!visible.length) return;
        const top = visible.sort(
          (a, b) => a.boundingClientRect.top - b.boundingClientRect.top
        )[0];
        for (const a of links) {
          a.classList.toggle('active', a.getAttribute('href') === `#${top.target.id}`);
        }
      },
      // A band across the upper third of the viewport decides which step "owns"
      // the scroll position.
      { rootMargin: '-15% 0px -55% 0px' }
    );
    sections.forEach((s) => spy.observe(s));
  })();

  /* ── email templates ───────────────────────────────────────────────────── */

  (function initTemplates() {
    const sel = $('#template-select');
    if (!sel || !window.EMAIL_TEMPLATES) return;

    function renderTemplateOptions() {
      const lang = window.I18N ? window.I18N.lang : 'de';
      sel.innerHTML =
        `<option value="">${t('tpl.choose')}</option>` +
        window.EMAIL_TEMPLATES.map(
          (tp) => `<option value="${escapeHtml(tp.id)}">${escapeHtml(tp.name[lang] || tp.name.de)}</option>`
        ).join('');
    }
    renderTemplateOptions();
    sel._renderOptions = renderTemplateOptions; // re-labelled on language switch

    sel.addEventListener('change', () => {
      const tp = window.EMAIL_TEMPLATES.find((x) => x.id === sel.value);
      if (!tp) return;
      const lang = window.I18N ? window.I18N.lang : 'de';
      subjectInput.value = tp.subject[lang] || tp.subject.de;
      // Wrap the message with the current (possibly edited) signature.
      loadCanvas(window.EMAIL_WRAP(tp.body, getSignature()));
      renderPreview();
      saveDraft();
      toast(t('toast.tpl_loaded'), 'ok', 6000);
    });

    $('#insert-sig').addEventListener('click', () => {
      const hasText = bodyEditor.textContent.trim().length > 0;
      bodyEditor.insertAdjacentHTML('beforeend', (hasText ? '<br>' : '') + getSignature());
      $('#is-html').checked = true;
      bodyInput.value = serializeCanvas();
      computeWarnings();
      renderSendSummary();
      saveDraft();
      toast(t('toast.sig_inserted'), 'ok');
    });
  })();

  // Signature editor: edit the company signature once; it's saved locally and
  // used everywhere the signature appears.
  (function initSignatureEditor() {
    const ed = $('#sig-editor');
    if (!ed) return;
    ed.innerHTML = getSignature();
    let saveTimer = null;

    // Debounced save to the database (with a localStorage cache for instant reuse).
    ed.addEventListener('input', () => {
      const html = ed.innerHTML;
      state.signature = html;
      localStorage.setItem('pw_signature', html);
      $('#sig-saved').textContent = t('sig.saving');
      clearTimeout(saveTimer);
      saveTimer = setTimeout(async () => {
        try {
          await api('/signature', { method: 'PUT', body: { signature: html } });
          $('#sig-saved').textContent = t('sig.saved');
        } catch {
          $('#sig-saved').textContent = t('sig.save_fail');
        }
        setTimeout(() => {
          $('#sig-saved').textContent = '';
        }, 2500);
      }, 700);
    });

    $('#sig-reset').addEventListener('click', async () => {
      state.signature = '';
      localStorage.removeItem('pw_signature');
      ed.innerHTML = window.EMAIL_SIGNATURE || '';
      try {
        await api('/signature', { method: 'PUT', body: { signature: '' } });
      } catch {
        /* best effort */
      }
      $('#sig-saved').textContent = t('sig.reset_done');
    });
  })();

  /* ── language ──────────────────────────────────────────────────────────── */

  // Re-render the parts of the UI that JS produces (static markup is handled by
  // I18N.applyI18n) so a language switch updates everything, not just labels.
  function retranslateDynamic() {
    try { renderFinderCategoryOptions(); } catch { /* not loaded yet */ }
    try { const s = $('#template-select'); if (s && s._renderOptions) s._renderOptions(); } catch {}
    if ($('#app').hidden) return;
    try { renderRecipients(); } catch {}
    try { renderPreview(); } catch {}
    try { renderSendSummary(); } catch {}
    try { if (state.lastMessages) renderResults(state.lastMessages); } catch {}
    try { loadHistory(); } catch {}
    try { refreshStatus(); } catch {}
  }

  if (window.I18N) {
    window.I18N.applyI18n(); // translate the static markup (gate + app) on load
    const langSel = $('#lang-select');
    if (langSel) {
      langSel.value = window.I18N.lang;
      langSel.addEventListener('change', () => window.I18N.setLang(langSel.value, retranslateDynamic));
    }
  }

  /* ── theme ─────────────────────────────────────────────────────────────── */

  const savedTheme = localStorage.getItem('es_theme');
  if (savedTheme) document.documentElement.dataset.theme = savedTheme;
  $('#theme-toggle').addEventListener('click', () => {
    const current =
      document.documentElement.dataset.theme ||
      (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    const next = current === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('es_theme', next);
  });

  /* ── boot ──────────────────────────────────────────────────────────────── */

  // Apply the (white-label-able) product name, tagline and creator credit
  // supplied by the server, so a company can rebrand without touching the HTML.
  function applyBranding(brand) {
    if (!brand) return;
    if (brand.name) {
      const gb = $('#gate-brand');
      const tb = $('#top-brand');
      if (gb) gb.textContent = brand.name;
      if (tb) tb.textContent = brand.name;
      document.title = brand.name;
    }
    // Tagline is owned by i18n (data-i18n="gate.tagline") so it translates.
    if (brand.creator) {
      const gc = $('#gate-creator');
      const fc = $('#foot-creator');
      if (gc) gc.textContent = brand.creator;
      if (fc) fc.textContent = brand.creator;
    }
    if (brand.creatorUrl) {
      const gl = $('#gate-creator-link');
      const flk = $('#foot-creator-link');
      if (gl) gl.href = brand.creatorUrl;
      if (flk) flk.href = brand.creatorUrl;
    }
  }

  (async function boot() {
    let bootstrap = { configured: true, errors: [], warnings: [] };
    try {
      bootstrap = await (await fetch('/api/bootstrap')).json();
    } catch {
      /* server unreachable — the login attempt will surface it */
    }

    applyBranding(bootstrap.brand);

    if (bootstrap.errors.length || bootstrap.warnings.length) {
      $('#config-problems').hidden = false;
      $('#config-problems').innerHTML = [
        ...bootstrap.errors.map((e) => `<p class="error">${escapeHtml(e)}</p>`),
        ...bootstrap.warnings.map((w) => `<p class="warn">${escapeHtml(w)}</p>`),
      ].join('');
    }

    if (state.password) {
      try {
        await api('/status');
        await unlock();
        return;
      } catch {
        /* stored password no longer valid */
      }
    }
    lock(null);
    $('#password').focus();
  })();

  window.addEventListener('beforeunload', (event) => {
    if (state.sending) {
      event.preventDefault();
      event.returnValue = '';
    }
  });
})();
