/* powerOn: H3 outage and defect reporting map for Albania.
 * Needs (loaded before this file): Leaflet 1.9.4, h3-js 4.1.0, Supabase JS v2, config.js.
 */
(() => {
  'use strict';

  /* ---------- Settings: match SCHEMA to your database ---------- */

  const SCHEMA = {
    table: 'reports',
    columns: {
      kind: 'kind',
      severity: 'severity',
      notes: 'notes',
      h3: 'h3_index',
      lat: 'lat',            // set to null if the table has no lat/lng
      lng: 'lng',
      photo: 'photo_path',
      status: 'status',      // only read, never written
      createdAt: 'created_at',
    },
    hiddenStatuses: ['resolved', 'closed', 'rejected'],
    // Role is read from JWT app_metadata.role first, then from this table.
    profiles: { table: 'profiles', idColumn: 'id', roleColumn: 'role' },
    electricianRoles: ['electrician', 'admin'],
    photoPrefix: 'reports', // folder inside the bucket; must satisfy Storage policies
  };

  const MAP = {
    center: [41.15, 20.05],
    zoom: 7,
    bounds: [[39.6, 19.1], [42.7, 21.1]], // Albania bounding box
    storeResolution: 9,
  };

  const LIMITS = { pageSize: 1000, maxRows: 5000, photoBytes: 15 * 1024 * 1024, photoEdge: 1600 };
  const SEVERITY_WORDS = { low: 1, minor: 1, medium: 2, moderate: 2, high: 3, major: 3, critical: 4, severe: 4 };
  const SEVERITY_COLORS = ['#8a8f98', '#ffd400', '#ff8a00', '#ff2d2d', '#d100d1'];
  const THEME_KEY = 'poweron-theme';

  /* ---------- Shared state and DOM helpers ---------- */

  const state = {
    db: null,
    map: null,
    hexLayer: null,
    marker: null,
    pickedCell: null,
    location: null,      // { lat, lng }
    reports: [],
    user: null,
    isElectrician: false,
    loadId: 0,
    roleId: 0,
  };

  const $ = (id) => document.getElementById(id);

  function el(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children.filter(Boolean));
    return node;
  }

  function setStatus(message, type = 'info') {
    const box = $('statusMsg');
    if (!box) return;
    box.textContent = message;
    box.dataset.state = type; // info | loading | success | error
    box.setAttribute('role', type === 'error' ? 'alert' : 'status');
  }

  function explainError(error, action) {
    const code = String(error?.code || error?.statusCode || error?.status || '');
    const msg = error?.message || String(error);
    if (code === '42501' || code === '401' || code === '403' || /row-level security|permission denied|unauthorized/i.test(msg)) {
      return `${action}: not permitted. ${state.user ? 'Your account lacks access.' : 'Signing in may be required.'}`;
    }
    if (code === '413' || /maximum allowed size|too large/i.test(msg)) return `${action}: the photo is too large.`;
    if (/mime type/i.test(msg)) return `${action}: this file type is not accepted.`;
    if (['23502', '23503', '23514', '22P02', '22001'].includes(code)) return `${action}: a field has an invalid or missing value. (${msg})`;
    if (['PGRST204', 'PGRST205', '42703', '42P01'].includes(code)) return `${action}: the app and database schema do not match. (${msg})`;
    if (/failed to fetch|networkerror|load failed/i.test(msg)) return `${action}: no connection. Check your network and try again.`;
    return `${action}: ${msg}`;
  }

  /* ---------- Theme ---------- */

  function initTheme() {
    let saved = null;
    try { saved = localStorage.getItem(THEME_KEY); } catch { /* storage blocked */ }
    const preferred = matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
    applyTheme(saved === 'light' || saved === 'dark' ? saved : preferred);

    $('themeToggle')?.addEventListener('click', () => {
      const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      applyTheme(next);
      try { localStorage.setItem(THEME_KEY, next); } catch { /* storage blocked */ }
    });
  }

  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    const button = $('themeToggle');
    if (!button) return;
    const label = `Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`;
    button.setAttribute('aria-label', label);
    button.title = label;
  }

  /* ---------- Map and H3 ---------- */

  function initMap() {
    state.map = L.map('map', { zoomControl: false, minZoom: 6, maxZoom: 19 }).setView(MAP.center, MAP.zoom);
    L.control.zoom({ position: 'bottomright' }).addTo(state.map);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(state.map);

    state.hexLayer = L.layerGroup().addTo(state.map);
    state.map.on('click', (e) => setLocation(e.latlng.lat, e.latlng.lng));
    state.map.on('zoomend', renderHexes);
  }

  const resolutionForZoom = (zoom) => (zoom <= 7 ? 5 : zoom <= 9 ? 6 : zoom <= 11 ? 7 : zoom <= 13 ? 8 : 9);

  function severityRank(value) {
    const number = Number(value);
    const rank = Number.isFinite(number) ? number : SEVERITY_WORDS[String(value).toLowerCase()] || 0;
    return Math.min(Math.max(Math.round(rank), 0), SEVERITY_COLORS.length - 1);
  }

  function cellFor(report, resolution) {
    const c = SCHEMA.columns;
    const stored = report[c.h3];
    if (stored && h3.isValidCell(stored)) {
      return h3.getResolution(stored) > resolution ? h3.cellToParent(stored, resolution) : stored;
    }
    const lat = report[c.lat];
    const lng = report[c.lng];
    if (lat == null || lng == null) return null;
    return h3.latLngToCell(Number(lat), Number(lng), resolution);
  }

  function aggregate(reports, resolution) {
    const cells = new Map();
    for (const report of reports) {
      const cell = cellFor(report, resolution);
      if (!cell) continue;
      const entry = cells.get(cell) || { reports: [], rank: 0 };
      entry.reports.push(report);
      entry.rank = Math.max(entry.rank, severityRank(report[SCHEMA.columns.severity]));
      cells.set(cell, entry);
    }
    return cells;
  }

  function renderHexes() {
    state.hexLayer.clearLayers();
    for (const [cell, entry] of aggregate(state.reports, resolutionForZoom(state.map.getZoom()))) {
      const color = SEVERITY_COLORS[entry.rank];
      const polygon = L.polygon(h3.cellToBoundary(cell), {
        color,
        weight: 3,
        fillColor: color,
        fillOpacity: Math.min(0.35 + entry.reports.length * 0.08, 0.8),
        bubblingMouseEvents: false, // inspecting a hex must not move the pin
      });
      polygon.on('click', (e) => openInspector(e.latlng, entry));
      polygon.addTo(state.hexLayer);
    }
  }

  /* ---------- Inspection popup ---------- */

  function openInspector(latlng, entry) {
    const c = SCHEMA.columns;
    const count = entry.reports.length;
    const list = el('ul', { className: 'report-list' });

    for (const report of entry.reports.slice(0, 20)) {
      const when = report[c.createdAt] ? new Date(report[c.createdAt]).toLocaleString() : '';
      const item = el('li', {},
        el('strong', { textContent: `${report[c.kind] ?? 'Report'} · severity ${report[c.severity] ?? '?'}` }),
        el('small', { textContent: [when, report[c.status]].filter(Boolean).join(' · ') }),
        report[c.notes] && el('p', { textContent: report[c.notes] }),
      );
      if (state.isElectrician && report[c.photo]) item.append(photoButton(report[c.photo]));
      list.append(item);
    }

    const pickHere = el('button', { type: 'button', className: 'btn-secondary', textContent: 'Report a problem here' });
    pickHere.addEventListener('click', () => {
      setLocation(latlng.lat, latlng.lng);
      state.map.closePopup();
      $('reportForm')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });

    const content = el('div', { className: 'inspector' },
      el('h3', { textContent: `${count} report${count === 1 ? '' : 's'} in this area` }),
      list,
      count > 20 && el('small', { textContent: 'Showing the 20 newest. Zoom in to narrow the area.' }),
      pickHere,
    );
    L.popup({ maxWidth: 300, maxHeight: 320 }).setLatLng(latlng).setContent(content).openOn(state.map);
  }

  function photoButton(path) {
    const button = el('button', { type: 'button', className: 'btn-link', textContent: 'View photo' });
    button.addEventListener('click', async () => {
      button.disabled = true;
      button.textContent = 'Loading photo…';
      const { data, error } = await state.db.storage
        .from(window.POWERON_CONFIG.defectBucket)
        .createSignedUrl(path, 300);
      if (error) {
        button.textContent = 'Photo not available';
        return;
      }
      button.replaceWith(el('img', { src: data.signedUrl, alt: 'Photo of the reported defect' }));
    });
    return button;
  }

  /* ---------- Location picking ---------- */

  function initLocationControls() {
    const form = $('reportForm');
    const readout = el('output', { id: 'locationReadout', textContent: 'No location selected. Tap the map.' });
    const gps = el('button', { type: 'button', id: 'gpsBtn', className: 'btn-secondary', textContent: 'Use my location' });
    gps.addEventListener('click', () => useGps(gps));
    const group = el('div', { className: 'location-picker' }, readout, gps);
    const submit = form.querySelector('[type="submit"], button:not([type])');
    if (submit && submit.parentNode) submit.parentNode.insertBefore(group, submit);
    else form.append(group);
  }

  function useGps(button) {
    if (!navigator.geolocation) {
      setStatus('This device cannot share its location. Tap the map instead.', 'error');
      return;
    }
    button.disabled = true;
    setStatus('Finding your location…', 'loading');
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => {
        button.disabled = false;
        if (setLocation(coords.latitude, coords.longitude)) {
          state.map.setView([coords.latitude, coords.longitude], 16);
          setStatus(`Location set (accurate to about ${Math.round(coords.accuracy)} m).`, 'success');
        }
      },
      (error) => {
        button.disabled = false;
        const reason = error.code === error.PERMISSION_DENIED ? 'Location permission was denied.' : 'Could not get your location.';
        setStatus(`${reason} Tap the map instead.`, 'error');
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 30000 },
    );
  }

  function setLocation(lat, lng) {
    if (!L.latLngBounds(MAP.bounds).contains([lat, lng])) {
      setStatus('That point is outside Albania.', 'error');
      return false;
    }
    state.location = { lat, lng };
    clearPin();
    state.pickedCell = L.polygon(h3.cellToBoundary(h3.latLngToCell(lat, lng, MAP.storeResolution)), {
      className: 'picked-cell', weight: 3, dashArray: '6 4', fill: false, interactive: false,
    }).addTo(state.map);
    state.marker = L.circleMarker([lat, lng], {
      className: 'picked-pin', radius: 8, weight: 3, fillOpacity: 1, interactive: false,
    }).addTo(state.map);
    $('locationReadout').textContent = `Selected: ${lat.toFixed(5)}, ${lng.toFixed(5)}`;
    if ($('statusMsg')?.dataset.state === 'error') setStatus('Location selected.');
    return true;
  }

  function clearPin() {
    state.marker?.remove();
    state.pickedCell?.remove();
  }

  function clearLocation() {
    state.location = null;
    clearPin();
    $('locationReadout').textContent = 'No location selected. Tap the map.';
  }

  /* ---------- Data ---------- */

  async function loadReports() {
    if (!state.db) return;
    const id = ++state.loadId;
    const c = SCHEMA.columns;
    const rows = [];

    for (let from = 0; from < LIMITS.maxRows; from += LIMITS.pageSize) {
      const { data, error } = await state.db
        .from(SCHEMA.table)
        .select('*')
        .order(c.createdAt, { ascending: false })
        .range(from, from + LIMITS.pageSize - 1);
      if (id !== state.loadId) return; // a newer load replaced this one
      if (error) {
        state.reports = [];
        renderHexes();
        setStatus(explainError(error, 'Could not load reports'), 'error');
        return;
      }
      rows.push(...data);
      if (data.length < LIMITS.pageSize) break;
    }

    state.reports = rows.filter((row) => !SCHEMA.hiddenStatuses.includes(String(row[c.status]).toLowerCase()));
    renderHexes();
  }

  /** Re-encodes to JPEG: smaller upload, and EXIF data (including GPS) is dropped. */
  async function preparePhoto(file) {
    if (!file.type.startsWith('image/')) throw new Error('Choose an image file.');
    if (file.size > LIMITS.photoBytes) throw new Error('The photo is larger than 15 MB.');

    let bitmap;
    try {
      bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch {
      throw new Error('This image format cannot be read. Use JPEG, PNG or WebP.');
    }
    const scale = Math.min(1, LIMITS.photoEdge / Math.max(bitmap.width, bitmap.height));
    const canvas = el('canvas', { width: Math.round(bitmap.width * scale), height: Math.round(bitmap.height * scale) });
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.82));
    if (!blob) throw new Error('Could not process the photo.');
    return blob;
  }

  async function uploadPhoto(file) {
    const blob = await preparePhoto(file);
    const id = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const path = `${SCHEMA.photoPrefix}/${id}.jpg`;
    const { error } = await state.db.storage
      .from(window.POWERON_CONFIG.defectBucket)
      .upload(path, blob, { contentType: 'image/jpeg', upsert: false });
    if (error) throw error;
    return path;
  }

  /* ---------- Report form ---------- */

  const field = (form, name) => form.elements.namedItem(name) || $(name);

  function buildRow(form, photoPath) {
    const c = SCHEMA.columns;
    const { lat, lng } = state.location;
    const row = {
      [c.kind]: field(form, 'kind').value,
      [c.severity]: field(form, 'severity').value,
      [c.notes]: field(form, 'notes').value.trim() || null,
      [c.h3]: h3.latLngToCell(lat, lng, MAP.storeResolution),
    };
    if (c.lat && c.lng) Object.assign(row, { [c.lat]: lat, [c.lng]: lng });
    if (photoPath) row[c.photo] = photoPath;
    return row;
  }

  async function onSubmit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    if (form.dataset.busy) return;

    if (!state.db) return setStatus('Reporting is unavailable: Supabase is not configured.', 'error');
    if (!form.reportValidity()) return setStatus('Fill in the required fields.', 'error');
    if (!field(form, 'kind').value || !field(form, 'severity').value) return setStatus('Choose a type and severity.', 'error');
    if (!state.location) return setStatus('Select a location: tap the map or use your location.', 'error');

    const button = form.querySelector('[type="submit"], button:not([type])');
    form.dataset.busy = 'true';
    if (button) button.disabled = true;
    let photoPath = null;

    try {
      const file = field(form, 'photo')?.files?.[0];
      if (file) {
        setStatus('Uploading photo…', 'loading');
        photoPath = await uploadPhoto(file);
      }
      setStatus('Sending report…', 'loading');
      // No .select(): reporters may be allowed to insert but not to read back.
      const { error } = await state.db.from(SCHEMA.table).insert(buildRow(form, photoPath));
      if (error) {
        // Best-effort cleanup; Storage policies may forbid deletion.
        if (photoPath) await state.db.storage.from(window.POWERON_CONFIG.defectBucket).remove([photoPath]);
        throw error;
      }
      form.reset();
      clearLocation();
      setStatus('Report sent. Thank you.', 'success');
      loadReports();
    } catch (error) {
      console.error(error);
      setStatus(explainError(error, 'Report not sent'), 'error');
    } finally {
      delete form.dataset.busy;
      if (button) button.disabled = false;
    }
  }

  /* ---------- Electrician auth ---------- */

  function createAuthDialog() {
    const email = el('input', { type: 'email', required: true, autocomplete: 'username' });
    const password = el('input', { type: 'password', required: true, autocomplete: 'current-password' });
    const message = el('p', { className: 'auth-error' });
    message.setAttribute('role', 'alert');
    const submit = el('button', { type: 'submit', textContent: 'Sign in' });
    const cancel = el('button', { type: 'button', className: 'btn-secondary', textContent: 'Cancel' });

    const form = el('form', {},
      el('h2', { textContent: 'Electrician sign in' }),
      el('label', {}, 'Email', email),
      el('label', {}, 'Password', password),
      message, submit, cancel,
    );
    const dialog = el('dialog', { id: 'authDialog' }, form);
    document.body.append(dialog);

    cancel.addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => { form.reset(); message.textContent = ''; });
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      submit.disabled = true;
      message.textContent = '';
      try {
        const { error } = await state.db.auth.signInWithPassword({ email: email.value.trim(), password: password.value });
        if (error) message.textContent = error.message;
        else dialog.close();
      } catch (error) {
        message.textContent = explainError(error, 'Sign in failed');
      } finally {
        submit.disabled = false;
      }
    });
    return dialog;
  }

  /** Controls what the UI shows. RLS is what actually enforces access. */
  async function hasElectricianRole(user) {
    const claim = user.app_metadata?.role; // user_metadata is user-editable, so never trusted
    if (SCHEMA.electricianRoles.includes(claim)) return true;
    const { table, idColumn, roleColumn } = SCHEMA.profiles;
    const { data, error } = await state.db.from(table).select(roleColumn).eq(idColumn, user.id).maybeSingle();
    if (error) console.warn('Role lookup failed:', error.message);
    return SCHEMA.electricianRoles.includes(data?.[roleColumn]);
  }

  async function applySession(session) {
    const id = ++state.roleId;
    const user = session?.user ?? null;
    const isElectrician = user ? await hasElectricianRole(user) : false;
    if (id !== state.roleId) return;

    state.user = user;
    state.isElectrician = isElectrician;
    document.body.dataset.role = isElectrician ? 'electrician' : user ? 'user' : 'public';

    const button = $('authBtn');
    if (button) {
      button.textContent = user ? 'Sign out' : 'Sign in';
      button.title = user?.email ?? 'Electrician sign in';
    }
    let badge = $('roleBadge');
    if (!badge && button) {
      badge = el('span', { id: 'roleBadge' });
      button.before(badge);
    }
    if (badge) {
      badge.hidden = !user;
      badge.textContent = isElectrician ? 'Electrician' : 'No electrician role';
    }

    state.map.closePopup();
    loadReports(); // visible rows depend on who is signed in
  }

  function initAuth() {
    const dialog = createAuthDialog();
    let lastUserId;

    $('authBtn')?.addEventListener('click', async () => {
      if (!state.db) return setStatus('Sign in is unavailable: Supabase is not configured.', 'error');
      if (!state.user) return dialog.showModal();
      const { error } = await state.db.auth.signOut({ scope: 'local' });
      setStatus(error ? explainError(error, 'Sign out failed') : 'Signed out.', error ? 'error' : 'success');
    });

    state.db?.auth.onAuthStateChange((_event, session) => {
      const userId = session?.user?.id ?? null;
      if (userId === lastUserId) return; // ignore token refreshes
      lastUserId = userId;
      // Deferred: calling Supabase inside this callback can deadlock the client.
      setTimeout(() => applySession(session).catch((e) => setStatus(explainError(e, 'Sign in check failed'), 'error')), 0);
    });
  }

  /* ---------- Start ---------- */

  function createClient() {
    const config = window.POWERON_CONFIG;
    if (!config?.supabaseUrl || !config?.supabaseAnonKey || !config?.defectBucket) {
      setStatus('Missing settings. Copy config.example.js to config.js and fill it in.', 'error');
      return null;
    }
    if (!window.supabase?.createClient) {
      setStatus('Could not load the Supabase library. Reload the page.', 'error');
      return null;
    }
    try {
      return window.supabase.createClient(config.supabaseUrl, config.supabaseAnonKey);
    } catch (error) {
      setStatus(explainError(error, 'Invalid Supabase settings'), 'error');
      return null;
    }
  }

  function init() {
    initTheme();
    if (!window.L || !window.h3) {
      setStatus('Could not load the map libraries. Reload the page.', 'error');
      return;
    }
    initMap();
    initLocationControls();
    $('reportForm').addEventListener('submit', onSubmit);
    state.db = createClient();
    initAuth(); // the first auth event also triggers the first report load
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') loadReports();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();