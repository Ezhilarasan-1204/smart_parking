/* =====================================================================
   SmartPark - frontend logic
   Every number and table on screen comes from the backend (MySQL).
   ===================================================================== */
const API = 'https://smart-parking-3ru2.onrender.com/api';
const VIEWS = ['home', 'dashboard', 'navigation', 'billing', 'history'];
const TITLES = { home: 'Home', dashboard: 'Dashboard', navigation: 'Navigation', billing: 'Pricing & Billing', history: 'Parking History' };
const RUPEE = '\u20B9';

const state = {
  slots: null,            // null until the first successful load
  routeSlotId: null,      // slot to highlight on the floor map
  routeVehicle: '',
  receipt: null,
  historyLoaded: false,
  billsLoaded: false,
  statsLoaded: false,
  scrollToReceipt: false
};

/* ------------------------------------------------------------------ helpers */
const $ = id => document.getElementById(id);

// Escape text before putting it into HTML (stops names like <script> from running)
function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const rupees = n => (n === null || n === undefined) ? '\u2014' : RUPEE + Number(n).toFixed(2);
const when = iso => iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '\u2014';
const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');

function normVehicle(value) { return String(value || '').replace(/[\s-]/g, '').toUpperCase(); }
function validVehicle(no) { return /^[A-Z0-9]{4,12}$/.test(no); }
const VEHICLE_HELP = 'Enter a valid vehicle number: 4-12 letters or digits, for example TN01AB1234.';

function show(id, text, ok = true) {
  const el = $(id);
  el.hidden = false;
  el.className = 'message ' + (ok ? 'ok' : 'err');
  el.textContent = text;
}
function hide(id) { const el = $(id); el.hidden = true; el.textContent = ''; }

const loadingHtml = text => `<div class="loading" role="status"><span class="spinner"></span><span>${esc(text)}</span></div>`;
const errorHtml = (msg, retry) => `<div class="error-box" role="alert"><span>${esc(msg)}</span>
  <button class="btn-link" type="button" onclick="${retry}">Try again</button></div>`;
const emptyHtml = text => `<div class="empty">${esc(text)}</div>`;

function setBusy(ids, busy) { ids.forEach(id => { $(id).disabled = busy; }); }
function setConnected(ok) { $('connBanner').hidden = ok; }

// One function for every call to the backend, with friendly errors
async function api(path, options) {
  let res;
  try {
    res = await fetch(API + path, options);
  } catch (err) {
    setConnected(false);
    throw new Error('Cannot reach the server. Make sure "python app.py" is running.');
  }
  setConnected(true);
  let data = {};
  try { data = await res.json(); } catch (err) { /* empty body */ }
  if (!res.ok) throw new Error(data.error || 'Request failed (' + res.status + ')');
  return data;
}
const post = (path, body) => api(path, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body)
});

/* ------------------------------------------------------------------ navigation bar and routing */
function currentView() {
  const name = location.hash.replace('#', '');
  return VIEWS.includes(name) ? name : 'home';
}
function goTo(view) { location.hash = view; }

let lastView = null;
function route() {
  const view = currentView();
  VIEWS.forEach(v => { $('view-' + v).hidden = v !== view; });
  document.querySelectorAll('#navLinks a').forEach(a => {
    if (a.dataset.view === view) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  closeMenu();
  document.title = (view === 'home' ? '' : TITLES[view] + ' - ') + 'SmartPark';
  if (view !== lastView) { window.scrollTo(0, 0); lastView = view; }
  loadView(view);
  if (state.scrollToReceipt) focusReceipt();
}

function loadView(view) {
  if (view === 'home' || view === 'navigation') loadSlots();
  else if (view === 'dashboard') loadStats();
  else if (view === 'billing') { loadRates(); loadBills(); }
  else if (view === 'history') loadRecords();
}

function openMenu() {
  $('navLinks').classList.add('open');
  $('navToggle').setAttribute('aria-expanded', 'true');
  $('navToggle').setAttribute('aria-label', 'Close menu');
}
function closeMenu() {
  $('navLinks').classList.remove('open');
  $('navToggle').setAttribute('aria-expanded', 'false');
  $('navToggle').setAttribute('aria-label', 'Open menu');
}
$('navToggle').addEventListener('click', () => {
  $('navToggle').getAttribute('aria-expanded') === 'true' ? closeMenu() : openMenu();
});
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeMenu(); });
window.addEventListener('hashchange', route);

/* ------------------------------------------------------------------ parking slots (home availability + floor map) */
async function loadSlots(manual) {
  const first = state.slots === null;
  if (first || manual) {
    $('availSlots').innerHTML = loadingHtml('Loading parking slots...');
    if (first) $('map').innerHTML = loadingHtml('Loading floor map...');
  }
  try {
    state.slots = await api('/slots');
    renderAvailability();
    renderMap();
  } catch (err) {
    if (first || manual) {
      state.slots = null;
      $('availSummary').innerHTML = '';
      $('availSlots').innerHTML = errorHtml(err.message, 'loadSlots(true)');
      $('map').innerHTML = errorHtml(err.message, 'loadSlots(true)');
    }
  }
}

function renderAvailability() {
  const slots = state.slots;
  const free = slots.filter(s => !s.is_occupied).length;
  $('availSummary').innerHTML = `
    <div class="summary-card"><b>${slots.length}</b><span>Total parking slots</span></div>
    <div class="summary-card good"><b>${free}</b><span>Available slots</span></div>
    <div class="summary-card bad"><b>${slots.length - free}</b><span>Occupied slots</span></div>`;

  if (!slots.length) { $('availSlots').innerHTML = emptyHtml('No parking slots are set up in the database yet.'); return; }

  const zones = {};
  slots.forEach(s => { (zones[s.zone] = zones[s.zone] || []).push(s); });
  $('availSlots').innerHTML = Object.keys(zones).sort().map(z => {
    const types = [...new Set(zones[z].map(s => s.slot_type))].join(', ');
    return `<div class="zone"><h3>Zone ${esc(z)} <small>${esc(types)}</small></h3><div class="slot-grid">` +
      zones[z].map(s => `<div class="slot-tile ${s.is_occupied ? 'busy' : 'free'}">
          <b>${esc(s.slot_name)}</b><span>${esc(s.slot_type)}</span><span>${s.is_occupied ? 'Occupied' : 'Available'}</span></div>`).join('') +
      '</div></div>';
  }).join('');
}

// Floor map: every (zone,row) becomes one aisle line + one line of slots.
// Layout comes from zone / row_no / col_no stored in the parking_slots table.
function renderMap() {
  const slots = state.slots;
  const map = $('map');
  if (!slots) return;
  if (!slots.length) { map.innerHTML = emptyHtml('No parking slots are set up in the database yet.'); return; }

  const keys = [...new Set(slots.map(s => s.zone + '|' + s.row_no))].sort((a, b) => {
    const [za, ra] = a.split('|'), [zb, rb] = b.split('|');
    return za.localeCompare(zb) || Number(ra) - Number(rb);
  });
  const aisleRow = k => 2 + 2 * keys.indexOf(k);
  const slotRow = k => aisleRow(k) + 1;
  const maxCol = Math.max(...slots.map(s => s.col_no));
  const lastRow = 1 + keys.length * 2;
  const slotCol = s => s.col_no + 2;                 // column 1 = label, column 2 = driveway

  let target = slots.find(s => s.slot_id === state.routeSlotId && s.is_occupied);
  if (!target) state.routeSlotId = null;             // vehicle has left: forget the route

  map.style.gridTemplateColumns = `46px 40px repeat(${maxCol}, minmax(64px, 1fr))`;
  map.style.gridTemplateRows = '34px ' + keys.map(() => '18px 62px').join(' ');

  let html = `<div class="entrance ${target ? 'on-path' : ''}" style="grid-row:1;grid-column:1/3">ENTRANCE</div>`;
  html += `<div class="road" style="grid-row:2/${lastRow + 1};grid-column:2"></div>`;
  keys.forEach(k => {
    html += `<div class="aisle" style="grid-row:${aisleRow(k)};grid-column:3/${maxCol + 3}"></div>`;
    const [zone, row] = k.split('|');
    html += `<div class="row-label" style="grid-row:${slotRow(k)};grid-column:1" title="Zone ${esc(zone)}, row ${esc(row)}">${esc(zone)}-${esc(row)}</div>`;
  });

  if (target) {                                      // down the driveway, along the aisle, into the slot
    const k = target.zone + '|' + target.row_no;
    html += `<div class="path path-v" style="grid-row:2/${aisleRow(k) + 1};grid-column:2"></div>`;
    html += `<div class="path path-h" style="grid-row:${aisleRow(k)};grid-column:3/${slotCol(target) + 1}"></div>`;
  }

  slots.forEach(s => {
    const k = s.zone + '|' + s.row_no;
    const isTarget = target && s.slot_id === target.slot_id;
    const cls = isTarget ? 'target' : (s.is_occupied ? 'busy' : 'free');
    const line2 = s.is_occupied ? esc(s.vehicle_no || 'Occupied') : esc(s.slot_type);
    html += `<div class="slot ${cls}" style="grid-row:${slotRow(k)};grid-column:${slotCol(s)}"
               title="${esc(s.slot_name)} - ${esc(s.slot_type)} - ${s.is_occupied ? 'Occupied' : 'Available'}">
               ${esc(s.slot_name)}<small>${line2}</small></div>`;
  });
  map.innerHTML = html;

  const info = $('routeInfo');
  if (target) {
    info.className = 'route-info active';
    info.textContent = `${state.routeVehicle ? 'Route for ' + state.routeVehicle + ': ' : 'Route: '}` +
      `from the entrance drive down the main lane to Zone ${target.zone}, Row ${target.row_no}, ` +
      `turn right and stop at position ${target.col_no} - slot ${target.slot_name}.`;
  } else {
    info.className = 'route-info';
    info.textContent = 'Search for a parked vehicle to see the route from the entrance to its slot.';
  }
}

/* ------------------------------------------------------------------ vehicle entry / exit */
function resultCard(title, items, extra, cls) {
  return `<div class="result ${cls || ''}"><h3>${esc(title)}</h3>
    <dl class="kv">${items.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>${extra || ''}</div>`;
}

async function parkVehicle() {
  const no = normVehicle($('parkVehicleNo').value);
  if (!validVehicle(no)) { show('msg', VEHICLE_HELP, false); return; }
  $('parkVehicleNo').value = no;
  setBusy(['parkBtn', 'exitBtn'], true);
  try {
    const data = await post('/park', { vehicle_no: no });
    show('msg', data.message, true);
    state.routeSlotId = data.slot.slot_id;
    state.routeVehicle = no;
    $('opResult').innerHTML = resultCard('Vehicle parked', [
      ['Vehicle', no], ['Assigned slot', data.slot.slot_name],
      ['Zone / row', `Zone ${data.slot.zone}, Row ${data.slot.row_no}`],
      ['Record', data.record_no], ['Entry time', when(data.entry_time)]
    ], '<div class="actions"><button class="btn btn-outline btn-sm" type="button" onclick="goTo(\'navigation\')">Show route to my slot</button></div>');
    refreshAfterOperation();
  } catch (err) {
    show('msg', err.message, false);
    $('opResult').innerHTML = '';
  } finally { setBusy(['parkBtn', 'exitBtn'], false); }
}

async function exitVehicle() {
  const no = normVehicle($('parkVehicleNo').value);
  if (!validVehicle(no)) { show('msg', VEHICLE_HELP, false); return; }
  $('parkVehicleNo').value = no;
  setBusy(['parkBtn', 'exitBtn'], true);
  try {
    const data = await post('/exit', { vehicle_no: no });
    const r = data.receipt;
    show('msg', data.message, true);
    state.routeSlotId = null;
    state.receipt = r;
    $('opResult').innerHTML = resultCard('Vehicle exited', [
      ['Vehicle', r.vehicle_no], ['Type', r.vehicle_type], ['Slot released', r.slot_name],
      ['Entry time', when(r.entry_time)], ['Exit time', when(r.exit_time)],
      ['Duration', r.duration_text], ['Parking fee', rupees(r.fee)], ['Payment', r.payment_status]
    ], `<div class="actions"><button class="btn btn-primary btn-sm" type="button" data-act="receipt" data-id="${r.record_id}">View receipt</button></div>`, 'exit');
    refreshAfterOperation();
  } catch (err) {
    show('msg', err.message, false);
    $('opResult').innerHTML = '';
  } finally { setBusy(['parkBtn', 'exitBtn'], false); }
}

// After a successful operation every part of the app is refreshed from the database
function refreshAfterOperation() {
  loadSlots(); loadRecords(); loadBills(); loadStats();
}

/* ------------------------------------------------------------------ register vehicle */
async function addVehicle() {
  const owner = $('vOwner').value.trim();
  const no = normVehicle($('vNo').value);
  if (owner.length < 2) { show('regMsg', 'Please enter the owner name (at least 2 characters).', false); return; }
  if (!validVehicle(no)) { show('regMsg', VEHICLE_HELP, false); return; }
  setBusy(['saveVehicleBtn'], true);
  try {
    const data = await post('/vehicles', { owner_name: owner, vehicle_no: no, vehicle_type: $('vType').value });
    show('regMsg', data.message, true);
    $('vOwner').value = '';
    $('vNo').value = '';
    $('vType').selectedIndex = 0;
    loadStats();
  } catch (err) {
    show('regMsg', err.message, false);
  } finally { setBusy(['saveVehicleBtn'], false); }
}

/* ------------------------------------------------------------------ dashboard */
async function loadStats(manual) {
  const first = !state.statsLoaded;
  if (first || manual) $('dashStats').innerHTML = loadingHtml('Loading statistics...');
  try {
    const s = await api('/stats');
    state.statsLoaded = true;
    const unbilled = s.completed_sessions - s.billed_sessions;
    $('dashStats').innerHTML = `
      <div class="dash-grid">
        <div class="dash-card"><span class="label"><i></i>Occupancy</span>
          <div class="occupancy"><div class="ring" style="--p:${s.occupancy_percent}"><span>${s.occupancy_percent}%</span></div>
          <small>${plural(s.occupied, 'slot')} in use<br>out of ${s.total}</small></div></div>
        <div class="dash-card"><span class="label"><i></i>Total parking slots</span><b>${s.total}</b></div>
        <div class="dash-card good"><span class="label"><i></i>Available slots</span><b>${s.available}</b></div>
        <div class="dash-card bad"><span class="label"><i></i>Occupied slots</span><b>${s.occupied}</b></div>
        <div class="dash-card"><span class="label"><i></i>Registered vehicles</span><b>${s.total_vehicles}</b></div>
        <div class="dash-card"><span class="label"><i></i>Completed parking sessions</span><b>${s.completed_sessions}</b></div>
        <div class="dash-card"><span class="label"><i></i>Recorded parking revenue</span><b>${rupees(s.total_revenue)}</b>
          <small>From ${plural(s.billed_sessions, 'billed session')}. ${rupees(s.paid_revenue)} marked as paid.
          ${unbilled > 0 ? plural(unbilled, 'older session') + ' without a fee are not counted.' : ''}</small></div>
      </div>
      <div class="type-grid">${['Bike', 'Car', 'Cycle'].map(t => {
        const x = s.by_type[t];
        const pct = x.total ? Math.round(x.occupied * 100 / x.total) : 0;
        return `<div class="type-card"><header><span>${t} slots</span><span>${x.available} free</span></header>
          <div class="bar" role="img" aria-label="${pct}% of ${t} slots occupied"><div style="width:${pct}%"></div></div>
          <p>${x.occupied} occupied of ${x.total}</p></div>`;
      }).join('')}</div>`;
  } catch (err) {
    if (first || manual) { state.statsLoaded = false; $('dashStats').innerHTML = errorHtml(err.message, 'loadStats(true)'); }
  }
}

/* ------------------------------------------------------------------ navigation: find a vehicle */
async function locateVehicle() {
  const no = normVehicle($('locateNo').value);
  if (!validVehicle(no)) { show('locateMsg', VEHICLE_HELP, false); return; }
  setBusy(['locateBtn'], true);
  try {
    const rows = await api('/records?status=Parked&vehicle_no=' + encodeURIComponent(no));
    const hit = rows.find(r => r.vehicle_no === no);
    if (!hit) {
      state.routeSlotId = null;
      show('locateMsg', `${no} is not parked right now.`, false);
      await loadSlots();
      return;
    }
    state.routeSlotId = hit.slot_id;
    state.routeVehicle = no;
    await loadSlots();
    show('locateMsg', `${no} is parked in slot ${hit.slot_name} (Zone ${hit.zone}).`, true);
  } catch (err) {
    show('locateMsg', err.message, false);
  } finally { setBusy(['locateBtn'], false); }
}

function clearRoute() {
  state.routeSlotId = null;
  state.routeVehicle = '';
  $('locateNo').value = '';
  hide('locateMsg');
  renderMap();
}

/* ------------------------------------------------------------------ pricing & billing */
async function loadRates() {
  const box = $('ratesBox');
  if (!box.dataset.loaded) box.innerHTML = loadingHtml('Loading rates...');
  try {
    const rates = await api('/rates');
    box.dataset.loaded = '1';
    box.innerHTML = `<div class="table-wrap" style="margin-top:0"><table>
      <thead><tr><th>Vehicle type</th><th>First hour (${RUPEE})</th><th>Each additional hour (${RUPEE})</th><th>Daily maximum (${RUPEE})</th><th></th></tr></thead>
      <tbody>${rates.map(r => `<tr data-type="${esc(r.vehicle_type)}">
        <td><b>${esc(r.vehicle_type)}</b></td>
        <td><input class="num" type="number" min="0" step="0.5" value="${r.first_hour_rate}" data-f="first_hour_rate" aria-label="${esc(r.vehicle_type)} first hour rate"></td>
        <td><input class="num" type="number" min="0" step="0.5" value="${r.additional_hour_rate}" data-f="additional_hour_rate" aria-label="${esc(r.vehicle_type)} additional hour rate"></td>
        <td><input class="num" type="number" min="0" step="0.5" value="${r.daily_rate}" data-f="daily_rate" aria-label="${esc(r.vehicle_type)} daily maximum"></td>
        <td><button class="btn btn-primary btn-sm" type="button" data-act="save-rate">Save</button></td></tr>`).join('')}</tbody></table></div>`;
  } catch (err) {
    if (!box.dataset.loaded) box.innerHTML = errorHtml(err.message, 'loadRates()');
  }
}

async function saveRate(btn) {
  const row = btn.closest('tr');
  const body = { vehicle_type: row.dataset.type };
  row.querySelectorAll('input').forEach(i => { body[i.dataset.f] = i.value; });
  btn.disabled = true;
  try {
    const data = await post('/rates', body);
    show('rateMsg', data.message, true);
    await loadRates();
  } catch (err) {
    show('rateMsg', err.message, false);
  } finally { btn.disabled = false; }
}

async function loadBills(manual) {
  const box = $('billsBox');
  const first = !state.billsLoaded;
  if (first || manual) box.innerHTML = loadingHtml('Loading completed sessions...');
  const search = $('bVehicle').value.trim();
  const qs = 'status=Exited' + (search ? '&vehicle_no=' + encodeURIComponent(search) : '');
  try {
    const rows = await api('/records?' + qs);
    state.billsLoaded = true;
    if (!rows.length) { box.innerHTML = emptyHtml(search ? 'No completed sessions match your search.' : 'No vehicle has exited yet. Receipts appear here after a vehicle exits.'); return; }
    box.innerHTML = `<div class="table-wrap"><table>
      <thead><tr><th>Record</th><th>Vehicle</th><th>Type</th><th>Exit time</th><th>Duration</th><th>Fee</th><th>Payment</th><th></th></tr></thead>
      <tbody>${rows.map(r => `<tr>
        <td>${esc(r.record_no)}</td><td>${esc(r.vehicle_no)}</td><td>${esc(r.vehicle_type)}</td>
        <td>${when(r.exit_time)}</td><td>${esc(r.duration_text)}</td><td>${rupees(r.fee)}</td>
        <td>${paymentBadge(r)}</td>
        <td><button class="btn btn-outline btn-sm" type="button" data-act="receipt" data-id="${r.record_id}">Receipt</button></td></tr>`).join('')}</tbody></table></div>
      <p class="count">${plural(rows.length, 'completed session')} shown.</p>`;
  } catch (err) {
    if (first || manual) { state.billsLoaded = false; box.innerHTML = errorHtml(err.message, 'loadBills(true)'); }
  }
}

function paymentBadge(r) {
  if (r.status === 'Parked') return '\u2014';
  if (r.fee === null) return 'Not billed';
  return `<span class="badge ${r.payment_status === 'Paid' ? 'paid' : 'pending'}">${esc(r.payment_status)}</span>`;
}

/* ------------------------------------------------------------------ receipt and payment status */
function renderReceipt(r) {
  state.receipt = r;
  const paid = r.payment_status === 'Paid';
  const lines = r.breakdown.map(l =>
    `<dt>${esc(l.label)}</dt><dd>${l.amount < 0 ? '-' : ''}${rupees(Math.abs(l.amount))}</dd>`).join('');

  let feeBlock;
  if (r.billed) {
    feeBlock = `<hr>
      <dl><dt>Rate: first hour</dt><dd>${rupees(r.rates.first_hour_rate)}</dd>
          <dt>Rate: each additional hour</dt><dd>${rupees(r.rates.additional_hour_rate)}</dd>
          <dt>Rate: daily maximum</dt><dd>${rupees(r.rates.daily_rate)}</dd></dl>
      <hr><dl>${lines}</dl><hr>
      <dl class="total"><dt>Total fee</dt><dd>${rupees(r.fee)}</dd></dl>
      <dl style="margin-top:8px"><dt>Payment status</dt><dd><span class="badge ${paid ? 'paid' : 'pending'}">${esc(r.payment_status)}</span></dd>
        ${paid ? `<dt>Method</dt><dd>${esc(r.payment_method)}</dd>
                  ${r.payment_reference ? `<dt>Reference</dt><dd>${esc(r.payment_reference)}</dd>` : ''}
                  <dt>Marked paid at</dt><dd>${when(r.paid_at)}</dd>` : ''}</dl>
      ${paid ? '<p class="note">Payment was recorded manually by the operator. It was not verified by a payment gateway.</p>' : ''}`;
  } else {
    feeBlock = '<hr><p class="note">No fee was calculated for this record because it was created before billing was added.</p>';
  }

  $('receiptBody').innerHTML = `
    <div class="receipt">
      <div class="receipt-head"><h3>SmartPark</h3><p>Parking receipt &middot; ${esc(r.record_no)}</p></div>
      <div class="receipt-body">
        <dl>
          <dt>Vehicle number</dt><dd>${esc(r.vehicle_no)}</dd>
          <dt>Owner</dt><dd>${esc(r.owner_name)}</dd>
          <dt>Vehicle type</dt><dd>${esc(r.vehicle_type)}</dd>
          <dt>Parking slot</dt><dd>${esc(r.slot_name)} (Zone ${esc(r.zone)})</dd>
          <dt>Entry time</dt><dd>${when(r.entry_time)}</dd>
          <dt>Exit time</dt><dd>${when(r.exit_time)}</dd>
          <dt>Duration</dt><dd>${esc(r.duration_text)}</dd>
        </dl>
        ${feeBlock}
      </div>
    </div>
    ${r.billed ? paymentControls(paid) : ''}`;
  $('receiptPanel').hidden = false;
}

function paymentControls(paid) {
  if (paid) {
    return '<div class="pay-box no-print"><button class="btn btn-outline btn-sm" type="button" onclick="setPayment(\'Pending\')">Set back to Pending</button></div>';
  }
  return `<div class="pay-box no-print">
      <select id="payMethod" aria-label="Payment method"><option>Cash</option><option>UPI</option><option>Card</option><option>Other</option></select>
      <input id="payRef" placeholder="Reference (optional)" maxlength="60" aria-label="Payment reference">
      <button class="btn btn-primary btn-sm" type="button" onclick="setPayment('Paid')">Mark as paid</button>
    </div>
    <p class="hint no-print" style="text-align:center">Use &ldquo;Mark as paid&rdquo; only after the money has been received. There is no online payment gateway in this project.</p>`;
}

function focusReceipt() {
  state.scrollToReceipt = false;
  if (!$('receiptPanel').hidden) $('receiptPanel').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function openReceipt(recordId) {
  try {
    renderReceipt(await api('/receipt?record_id=' + recordId));
    hide('payMsg');
    if (currentView() === 'billing') focusReceipt();
    else { state.scrollToReceipt = true; goTo('billing'); }
  } catch (err) {
    alert(err.message);
  }
}

function closeReceipt() { $('receiptPanel').hidden = true; state.receipt = null; }

async function setPayment(status) {
  if (!state.receipt) return;
  const body = { record_id: state.receipt.record_id, status };
  if (status === 'Paid') {
    body.payment_method = $('payMethod').value;
    body.payment_reference = $('payRef').value;
  }
  try {
    const data = await post('/payment', body);
    renderReceipt(data.receipt);
    show('payMsg', data.message, true);
    loadBills(); loadRecords(); loadStats();
  } catch (err) { show('payMsg', err.message, false); }
}

/* ------------------------------------------------------------------ parking history */
async function loadRecords(manual) {
  const box = $('historyBox');
  const first = !state.historyLoaded;
  if (first || manual) box.innerHTML = loadingHtml('Loading parking records...');

  const params = new URLSearchParams();
  [['vehicle_no', 'fVehicle'], ['vehicle_type', 'fType'], ['date', 'fDate'], ['status', 'fStatus']]
    .forEach(([key, id]) => { const v = $(id).value.trim(); if (v) params.set(key, v); });
  const filtered = params.toString() !== '';

  try {
    const rows = await api('/records?' + params.toString());
    state.historyLoaded = true;
    if (!rows.length) {
      box.innerHTML = emptyHtml(filtered ? 'No parking records match your filters.' : 'No parking records yet. Park a vehicle from the Home page to create one.');
      return;
    }
    box.innerHTML = `<div class="table-wrap"><table>
      <thead><tr><th>Record ID</th><th>Vehicle</th><th>Owner</th><th>Type</th><th>Slot</th><th>Entry time</th><th>Exit time</th>
        <th>Duration</th><th>Fee</th><th>Payment</th><th>Status</th><th></th></tr></thead>
      <tbody>${rows.map(r => {
        const parked = r.status === 'Parked';
        const action = parked
          ? `<button class="btn btn-outline btn-sm" type="button" data-act="locate" data-slot="${r.slot_id}" data-vehicle="${esc(r.vehicle_no)}">Locate</button>`
          : `<button class="btn btn-outline btn-sm" type="button" data-act="receipt" data-id="${r.record_id}">Receipt</button>`;
        return `<tr>
          <td>${esc(r.record_no)}</td><td>${esc(r.vehicle_no)}</td><td>${esc(r.owner_name)}</td>
          <td>${esc(r.vehicle_type)}</td><td>${esc(r.slot_name)}</td>
          <td>${when(r.entry_time)}</td><td>${parked ? 'Not exited yet' : when(r.exit_time)}</td>
          <td>${esc(r.duration_text)}${parked ? ' (so far)' : ''}</td><td>${rupees(r.fee)}</td>
          <td>${paymentBadge(r)}</td>
          <td><span class="badge ${parked ? 'parked' : 'exited'}">${parked ? 'Currently parked' : 'Exited'}</span></td>
          <td>${action}</td></tr>`;
      }).join('')}</tbody></table></div>
      <p class="count">${plural(rows.length, 'record')} shown${rows.length === 200 ? ' (latest 200)' : ''}.</p>`;
  } catch (err) {
    if (first || manual) { state.historyLoaded = false; box.innerHTML = errorHtml(err.message, 'loadRecords(true)'); }
  }
}

function clearFilters() {
  ['fVehicle', 'fType', 'fDate', 'fStatus'].forEach(id => { $(id).value = ''; });
  loadRecords(true);
}

/* ------------------------------------------------------------------ buttons created by JavaScript (event delegation) */
document.addEventListener('click', e => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const act = btn.dataset.act;
  if (act === 'receipt') openReceipt(Number(btn.dataset.id));
  else if (act === 'save-rate') saveRate(btn);
  else if (act === 'locate') {
    state.routeSlotId = Number(btn.dataset.slot);
    state.routeVehicle = btn.dataset.vehicle;
    $('locateNo').value = btn.dataset.vehicle;
    hide('locateMsg');
    goTo('navigation');
  }
});

// Pressing Enter in a search box runs the search
[['locateNo', locateVehicle], ['bVehicle', () => loadBills(true)], ['fVehicle', () => loadRecords(true)]]
  .forEach(([id, fn]) => $(id).addEventListener('keydown', e => { if (e.key === 'Enter') fn(); }));

/* ------------------------------------------------------------------ start-up and automatic refresh */
route();
setInterval(() => {
  if (document.hidden) return;
  const v = currentView();
  if (v === 'home' || v === 'navigation') loadSlots();
  else if (v === 'dashboard') loadStats();
  else if (v === 'billing') loadBills();
  else if (v === 'history') loadRecords();
}, 15000);
