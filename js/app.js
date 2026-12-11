"use strict";

const STORAGE_KEY = "bayline-yard-v1";
const VIEWS = ["map", "customers", "ledger", "reports"];
const STATUSES = [
  ["all", "All"],
  ["occupied", "Occupied"],
  ["paid", "Paid"],
  ["pending", "Pending"],
  ["overdue", "Overdue"],
  ["available", "Available"],
  ["reserved", "Reserved"],
];
const STATUS_LABEL = {
  paid: "Paid",
  pending: "Pending",
  overdue: "Overdue",
  available: "Available",
  reserved: "Reserved",
};

const state = {
  spots: [],
  meta: { sheetSync: null, qbSync: null, sheetSnapshot: [], activity: [] },
  view: "map",
  selectedId: null,
  query: "",
  statusFilter: "all",
  powerOnly: false,
  scale: 1,
  editing: false,
  formErrors: null,
  formDraft: null,
  modal: null,
  popover: null,
  toast: "",
  syncing: false,
  sortKey: "id",
  sortDir: 1,
};

let mapSig = "";
let userZoomed = false;
let didFit = false;
let toastTimer = 0;
let lastView = "";
const flashing = new Set();

const yard = document.getElementById("yard");
const world = document.getElementById("world");
const sizer = document.getElementById("sizer");
const viewport = document.getElementById("viewport");
const drawer = document.getElementById("drawer");
const drawerBody = document.getElementById("drawer-body");
const backdrop = document.getElementById("backdrop");
const tip = document.getElementById("tip");
const modalRoot = document.getElementById("modal-root");
const toastEl = document.getElementById("toast");
const searchEl = document.getElementById("search");

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[ch]));
}

function money(n) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  }).format(Math.round(Number(n) || 0));
}

function isoDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return y + "-" + m + "-" + day;
}

function parseISO(iso) {
  if (!iso) return null;
  const [y, m, d] = String(iso).split("-").map(Number);
  if (!y || !m || !d) return null;
  return new Date(y, m - 1, d);
}

function prettyDate(iso) {
  const d = parseISO(iso);
  if (!d) return "—";
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

function todayISO() {
  return isoDate(new Date());
}

function firstOfNextMonth(from) {
  const base = from || new Date();
  return isoDate(new Date(base.getFullYear(), base.getMonth() + 1, 1));
}

function addDays(date, days) {
  const d = new Date(date);
  d.setDate(d.getDate() + days);
  return d;
}

function ago(iso) {
  if (!iso) return "Not synced";
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 15) return "Just now";
  if (s < 60) return s + "s ago";
  const m = Math.round(s / 60);
  if (m < 60) return m + "m ago";
  const h = Math.round(m / 60);
  if (h < 24) return h + "h ago";
  return Math.round(h / 24) + "d ago";
}

function whenLabel(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

function clone(value) {
  return typeof structuredClone === "function" ? structuredClone(value) : JSON.parse(JSON.stringify(value));
}

function isLeased(status) {
  return status === "paid" || status === "pending" || status === "overdue";
}

function byId(id) {
  return state.spots.find((s) => s.id === id) || null;
}

function parseSpotCode(raw) {
  const match = String(raw || "").trim().toUpperCase().match(/^([A-Z]{1,3})\s*-?\s*(\d{1,3})$/);
  if (!match) return null;
  const slot = Number(match[2]);
  if (slot < 1 || slot > 200) return null;
  return { row: match[1], slot: slot, id: match[1] + String(slot).padStart(2, "0") };
}

function nextSlot(row) {
  const used = new Set(state.spots.filter((s) => s.row === row).map((s) => s.slot));
  let n = 1;
  while (used.has(n)) n += 1;
  return n;
}

function suggestCode() {
  const rows = "ABCDEFGHIJ".split("");
  let best = "J";
  let bestCount = Infinity;
  rows.forEach((row) => {
    const count = state.spots.filter((s) => s.row === row).length;
    if (count < bestCount) {
      best = row;
      bestCount = count;
    }
  });
  return best + String(nextSlot(best)).padStart(2, "0");
}

function nextInvoice() {
  const nums = state.spots.map((s) => {
    const match = /INV-(\d+)/.exec(s.invoice || "");
    return match ? Number(match[1]) : 0;
  });
  return "INV-" + (Math.max(24000, ...nums) + 1);
}

function sheetFingerprint(spots) {
  return spots
    .map((s) => [s.id, s.row, s.slot, s.status, s.customer, s.vehicleType, s.vehicle, s.rent, s.power ? 1 : 0, s.startDate, s.dueDate, s.balance, s.invoice, s.notes].join("~"))
    .sort()
    .join("|");
}

function isDirty() {
  return sheetFingerprint(state.spots) !== sheetFingerprint(state.meta.sheetSnapshot || []);
}

function layoutSignature(spots) {
  return spots.map((s) => s.row + ":" + s.slot + ":" + s.id).sort().join("|");
}

function statusOk(spot) {
  if (state.statusFilter === "all") return true;
  if (state.statusFilter === "occupied") return isLeased(spot.status);
  return spot.status === state.statusFilter;
}

function exactCustomerQuery(q) {
  return state.spots.some((s) => s.customer && s.customer.toLowerCase() === q);
}

function matches(spot) {
  if (!statusOk(spot)) return false;
  if (state.powerOnly && !spot.power) return false;
  const q = state.query.trim().toLowerCase();
  if (!q) return true;
  if (exactCustomerQuery(q)) return spot.customer.toLowerCase() === q;
  const hay = [spot.id, spot.customer, spot.vehicle, spot.invoice, spot.vehicleType, spot.notes, spot.row].join(" ").toLowerCase();
  return hay.includes(q);
}

function filtersActive() {
  return state.statusFilter !== "all" || state.powerOnly || state.query.trim() !== "";
}

function stats(spots) {
  const list = spots || state.spots;
  const leased = list.filter((s) => isLeased(s.status));
  const paid = leased.filter((s) => s.status === "paid");
  const pending = leased.filter((s) => s.status === "pending");
  const overdue = leased.filter((s) => s.status === "overdue");
  const available = list.filter((s) => s.status === "available");
  const reserved = list.filter((s) => s.status === "reserved");
  const accounts = overdueAccounts(list);
  return {
    total: list.length,
    occupied: leased.length,
    available: available.length,
    reserved: reserved.length,
    paid: paid.length,
    pending: pending.length,
    overdue: overdue.length,
    rentRoll: leased.reduce((sum, s) => sum + Number(s.rent || 0), 0),
    collected: paid.reduce((sum, s) => sum + Number(s.rent || 0), 0),
    pendingRent: pending.reduce((sum, s) => sum + Number(s.rent || 0), 0),
    overdueRent: overdue.reduce((sum, s) => sum + Number(s.rent || 0), 0),
    unpaid: list.reduce((sum, s) => sum + Number(s.balance || 0), 0),
    overdueBalance: overdue.reduce((sum, s) => sum + Number(s.balance || 0), 0),
    overdueAccounts: accounts.length,
    overdueSpots: overdue.length,
    availableRent: available.reduce((sum, s) => sum + Number(s.rent || 0), 0),
    powerLeased: leased.filter((s) => s.power),
    dryLeased: leased.filter((s) => !s.power),
  };
}

function overdueAccounts(list) {
  const map = new Map();
  (list || state.spots).filter((s) => s.status === "overdue").forEach((s) => {
    const key = s.customer || s.id;
    if (!map.has(key)) {
      map.set(key, { name: s.customer || "Unassigned", spots: [], balance: 0, monthly: 0, oldest: s.dueDate, id: s.id });
    }
    const row = map.get(key);
    row.spots.push(s);
    row.balance += Number(s.balance || 0);
    row.monthly += Number(s.rent || 0);
    if (s.dueDate && (!row.oldest || s.dueDate < row.oldest)) row.oldest = s.dueDate;
  });
  return Array.from(map.values()).sort((a, b) => b.balance - a.balance);
}

function customerGroups() {
  const map = new Map();
  state.spots.forEach((s) => {
    if (!s.customer) return;
    if (!map.has(s.customer)) map.set(s.customer, { name: s.customer, spots: [], rent: 0, balance: 0 });
    const row = map.get(s.customer);
    row.spots.push(s);
    if (isLeased(s.status)) row.rent += Number(s.rent || 0);
    row.balance += Number(s.balance || 0);
  });
  return Array.from(map.values()).sort((a, b) => b.balance - a.balance || a.name.localeCompare(b.name));
}

function rowsInUse() {
  return Array.from(new Set(state.spots.map((s) => s.row))).sort();
}

function dueHint(spot) {
  if (spot.status === "available") return "Open to rent";
  if (spot.status === "reserved") return spot.notes || "Held";
  if (!spot.dueDate) return "";
  const due = parseISO(spot.dueDate);
  if (!due) return "";
  const days = Math.round((due - startOfToday()) / 86400000);
  if (spot.status === "overdue" || days < 0) return Math.abs(days) + " days overdue";
  if (days === 0) return "Due today";
  if (spot.status === "paid") return "Next due " + prettyDate(spot.dueDate);
  return "Due in " + days + " days";
}

function pushActivity(text) {
  state.meta.activity = state.meta.activity || [];
  state.meta.activity.unshift({ t: new Date().toISOString(), text: text });
  state.meta.activity = state.meta.activity.slice(0, 15);
}

function load() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data || !Array.isArray(data.spots) || !data.spots.length) return null;
    data.spots = data.spots.map((s) => ({
      qbQueued: false,
      notes: "",
      invoice: "",
      balance: 0,
      vehicle: "",
      vehicleType: "",
      customer: "",
      power: false,
      rent: 0,
      startDate: "",
      dueDate: "",
      ...s,
    }));
    data.meta = data.meta || {};
    if (!Array.isArray(data.meta.sheetSnapshot)) data.meta.sheetSnapshot = clone(data.spots);
    if (!Array.isArray(data.meta.activity)) data.meta.activity = [];
    return data;
  } catch (err) {
    return null;
  }
}

function save() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ spots: state.spots, meta: state.meta }));
  } catch (err) {
    showToast("Could not save in this browser.");
  }
}

function writeHash() {
  const hash = "#" + state.view + (state.selectedId ? "/" + state.selectedId : "");
  if (location.hash !== hash) history.replaceState(null, "", hash);
}

function readHash() {
  const raw = location.hash.replace(/^#/, "");
  const [view, id] = raw.split("/");
  state.view = VIEWS.indexOf(view) >= 0 ? view : "map";
  state.selectedId = id || null;
  if (state.selectedId && !byId(state.selectedId)) state.selectedId = null;
}

function showToast(message) {
  state.toast = message;
  toastEl.hidden = !message;
  toastEl.textContent = message || "";
  clearTimeout(toastTimer);
  if (message) toastTimer = setTimeout(() => showToast(""), 3400);
}

function flash(id) {
  flashing.add(id);
  setTimeout(() => {
    flashing.delete(id);
    paintSpots();
  }, 1600);
}

function normalizeLease(spot) {
  spot.customer = String(spot.customer || "").trim();
  spot.vehicle = String(spot.vehicle || "").trim();
  spot.notes = String(spot.notes || "").trim();
  spot.rent = Math.max(0, Math.round(Number(spot.rent) || 0));
  spot.balance = Math.max(0, Math.round(Number(spot.balance) || 0));
  spot.power = !!spot.power;
  if (spot.status === "available") {
    spot.customer = "";
    spot.vehicle = "";
    spot.vehicleType = "";
    spot.balance = 0;
    spot.invoice = "";
    spot.qbQueued = false;
    spot.startDate = "";
    spot.dueDate = "";
    return;
  }
  if (spot.status === "reserved") {
    spot.balance = 0;
    spot.invoice = "";
    spot.qbQueued = false;
    return;
  }
  if (!spot.invoice) spot.invoice = nextInvoice();
  if (!spot.startDate) spot.startDate = todayISO();
  if (spot.status === "paid") {
    spot.balance = 0;
    spot.qbQueued = false;
    if (!spot.dueDate || parseISO(spot.dueDate) < startOfToday()) spot.dueDate = firstOfNextMonth();
  } else if (spot.status === "pending") {
    if (spot.balance <= 0) spot.balance = spot.rent;
    if (!spot.dueDate) spot.dueDate = isoDate(addDays(new Date(), 7));
  } else if (spot.status === "overdue") {
    if (spot.balance <= 0) spot.balance = spot.rent;
    if (!spot.dueDate) {
      const d = new Date();
      d.setDate(1);
      d.setMonth(d.getMonth() - 1);
      spot.dueDate = isoDate(d);
    }
  }
}

function markPaid(id) {
  const spot = byId(id);
  if (!spot) return;
  const amount = spot.balance || spot.rent;
  spot.status = "paid";
  spot.balance = 0;
  spot.qbQueued = false;
  spot.dueDate = firstOfNextMonth();
  if (!spot.startDate) spot.startDate = todayISO();
  if (!spot.invoice) spot.invoice = nextInvoice();
  pushActivity("Payment posted for " + spot.id + (spot.customer ? " · " + spot.customer : ""));
  save();
  flash(spot.id);
  render();
  showToast(spot.id + " marked paid" + (amount ? " · " + money(amount) : "") + ".");
}

function releaseSpot(id) {
  const spot = byId(id);
  if (!spot) return;
  spot.status = "available";
  spot.customer = "";
  spot.vehicle = "";
  spot.vehicleType = "";
  spot.invoice = "";
  spot.balance = 0;
  spot.qbQueued = false;
  spot.startDate = "";
  spot.dueDate = "";
  spot.notes = "";
  state.modal = null;
  state.editing = false;
  pushActivity("Released " + id);
  save();
  render();
  showToast(id + " is available.");
}

function removeSpot(id) {
  state.spots = state.spots.filter((s) => s.id !== id);
  if (state.selectedId === id) state.selectedId = null;
  state.modal = null;
  state.editing = false;
  pushActivity("Removed spot " + id);
  save();
  render();
  showToast("Removed spot " + id + ".");
}

function readLeaseForm(form, existingId) {
  const data = new FormData(form);
  const code = String(data.get("code") || "");
  const parsed = parseSpotCode(code);
  const status = String(data.get("status") || "");
  const customer = String(data.get("customer") || "").trim();
  const rent = Number(data.get("rent"));
  const balance = Number(data.get("balance"));
  const errors = {};
  if (!parsed) errors.code = "Use a row and number, such as A12.";
  else if (state.spots.some((s) => s.id === parsed.id && s.id !== existingId)) errors.code = "That spot number is already on the map.";
  if (!STATUS_LABEL[status]) errors.status = "Choose a status.";
  if (isLeased(status) && !customer) errors.customer = "Add the customer or company.";
  if (!Number.isFinite(rent) || rent < 0) errors.rent = "Enter a monthly amount.";
  if (data.get("balance") !== "" && (!Number.isFinite(balance) || balance < 0)) errors.balance = "Enter a balance, or leave it blank.";
  return {
    errors: errors,
    value: {
      code: parsed ? parsed.id : code.toUpperCase(),
      parsed: parsed,
      status: status,
      customer: customer,
      vehicleType: String(data.get("vehicleType") || ""),
      vehicle: String(data.get("vehicle") || "").trim(),
      rent: rent,
      balance: data.get("balance") === "" ? 0 : balance,
      power: data.get("power") === "on",
      startDate: String(data.get("startDate") || ""),
      dueDate: String(data.get("dueDate") || ""),
      notes: String(data.get("notes") || "").trim(),
    },
  };
}

function applyValue(spot, value, previousStatus) {
  spot.id = value.parsed.id;
  spot.row = value.parsed.row;
  spot.slot = value.parsed.slot;
  spot.status = value.status;
  spot.customer = value.customer;
  spot.vehicleType = value.vehicleType;
  spot.vehicle = value.vehicle;
  spot.rent = value.rent;
  spot.balance = value.balance;
  spot.power = value.power;
  spot.startDate = value.startDate;
  spot.dueDate = value.dueDate;
  spot.notes = value.notes;
  if (value.status === "paid") spot.qbQueued = false;
  normalizeLease(spot);
  if (previousStatus && previousStatus !== spot.status) flash(spot.id);
}

function saveExisting(form) {
  const current = byId(state.selectedId);
  if (!current) return;
  const result = readLeaseForm(form, current.id);
  if (Object.keys(result.errors).length) {
    state.formErrors = result.errors;
    state.formDraft = result.value;
    state.focusField = Object.keys(result.errors)[0];
    render();
    return;
  }
  const previousId = current.id;
  const previousStatus = current.status;
  applyValue(current, result.value, previousStatus);
  state.selectedId = current.id;
  state.editing = false;
  state.formErrors = null;
  state.formDraft = null;
  pushActivity("Updated " + current.id + (current.customer ? " · " + current.customer : ""));
  save();
  render();
  if (current.id !== previousId) requestAnimationFrame(() => centerSpot(current.id));
  showToast("Saved " + current.id + ".");
}

function saveNew(form) {
  const result = readLeaseForm(form, null);
  if (Object.keys(result.errors).length) {
    state.formErrors = result.errors;
    state.formDraft = result.value;
    state.focusField = Object.keys(result.errors)[0];
    render();
    return;
  }
  const spot = {
    id: result.value.parsed.id,
    row: result.value.parsed.row,
    slot: result.value.parsed.slot,
    customer: "",
    vehicleType: "",
    vehicle: "",
    rent: 0,
    power: false,
    startDate: "",
    dueDate: "",
    status: "available",
    balance: 0,
    invoice: "",
    notes: "",
    qbQueued: false,
  };
  applyValue(spot, result.value, null);
  state.spots.push(spot);
  state.modal = null;
  state.formErrors = null;
  state.formDraft = null;
  state.selectedId = spot.id;
  state.view = "map";
  pushActivity("Added spot " + spot.id);
  save();
  render();
  requestAnimationFrame(() => centerSpot(spot.id));
  showToast("Added spot " + spot.id + ".");
}

function syncQB() {
  if (state.syncing) return;
  const queued = state.spots.filter((s) => s.qbQueued);
  if (!queued.length) {
    showToast("QuickBooks is up to date.");
    return;
  }
  state.syncing = true;
  renderSync();
  setTimeout(() => {
    queued.forEach((spot) => {
      spot.status = "paid";
      spot.balance = 0;
      spot.qbQueued = false;
      spot.dueDate = firstOfNextMonth();
      if (!spot.startDate) spot.startDate = todayISO();
      flashing.add(spot.id);
    });
    state.meta.qbSync = new Date().toISOString();
    state.syncing = false;
    state.popover = null;
    state.statusFilter = "all";
    pushActivity("QuickBooks sync · " + queued.length + " payments posted");
    save();
    render();
    showToast("Posted " + queued.length + " QuickBooks payment" + (queued.length === 1 ? "" : "s") + ". Those spots turned green.");
    setTimeout(() => {
      queued.forEach((s) => flashing.delete(s.id));
      paintSpots();
    }, 1600);
  }, 700);
}

function simulateQB() {
  const spot = state.spots.find((s) => (s.status === "pending" || s.status === "overdue") && !s.qbQueued);
  if (!spot) {
    showToast("No open invoices left to simulate.");
    return;
  }
  spot.qbQueued = true;
  pushActivity("QuickBooks received " + money(spot.balance || spot.rent) + " for " + spot.id);
  save();
  render();
  showToast("Payment received for " + spot.id + ". Sync QuickBooks to turn it green.");
}

function pushSheet() {
  if (!isDirty()) {
    state.meta.sheetSync = new Date().toISOString();
    save();
    renderSync();
    showToast("Parking Master already matches this yard.");
    return;
  }
  state.meta.sheetSnapshot = clone(state.spots);
  state.meta.sheetSync = new Date().toISOString();
  pushActivity("Pushed " + state.spots.length + " spots to Parking Master");
  save();
  render();
  showToast("Pushed " + state.spots.length + " spots to Parking Master.");
}

function restoreFromSheet() {
  state.spots = clone(state.meta.sheetSnapshot || []);
  if (state.selectedId && !byId(state.selectedId)) state.selectedId = null;
  state.editing = false;
  state.modal = null;
  state.formErrors = null;
  pushActivity("Imported spots from Parking Master");
  save();
  render();
  showToast("Imported " + state.spots.length + " spots from Parking Master.");
}

function askImport() {
  if (!isDirty()) {
    showToast("The yard already matches Parking Master.");
    return;
  }
  state.popover = null;
  state.modal = { type: "import" };
  render();
}

function clearFilters() {
  state.statusFilter = "all";
  state.powerOnly = false;
  state.query = "";
  if (searchEl) searchEl.value = "";
  render();
}

function selectSpot(id, opts) {
  const options = opts || {};
  state.editing = false;
  state.formErrors = null;
  state.formDraft = null;
  state.selectedId = id;
  if (options.view) state.view = options.view;
  writeHash();
  render();
  if (options.center) requestAnimationFrame(() => centerSpot(id));
}

function closeDrawer() {
  state.selectedId = null;
  state.editing = false;
  state.formErrors = null;
  state.formDraft = null;
  writeHash();
  render();
}

function openEdit() {
  state.editing = true;
  state.formErrors = null;
  state.formDraft = null;
  render();
}

function applyScale(scale) {
  state.scale = scale;
  world.style.transform = "scale(" + scale + ")";
  const w = yard.offsetWidth;
  const h = yard.offsetHeight;
  if (w) {
    sizer.style.width = w * scale + "px";
    sizer.style.height = h * scale + "px";
  }
  const label = document.getElementById("zoom-label");
  if (label) label.textContent = Math.round(scale * 100) + "%";
}

function fitMap() {
  const w = yard.offsetWidth;
  const avail = viewport.clientWidth - 36;
  if (!w || avail < 40) return;
  applyScale(clamp(avail / w, 0.42, 1.15));
  didFit = true;
}

function centerSpot(id) {
  const el = spotEl(id);
  if (!el) return;
  const vb = viewport.getBoundingClientRect();
  const eb = el.getBoundingClientRect();
  viewport.scrollBy({
    left: eb.left - vb.left - vb.width / 2 + eb.width / 2,
    top: eb.top - vb.top - vb.height / 2 + eb.height / 2,
    behavior: "smooth",
  });
}

function spotEl(id) {
  return yard.querySelector('[data-id="' + CSS.escape(id) + '"]');
}

function rowTag(row, spots) {
  if (row.length === 1 && "ABC".includes(row)) return "Power";
  if (row.length === 1 && "DE".includes(row)) return "Partial";
  if (spots.some((s) => s.power)) return "Power";
  return "Standard";
}

function yardHTML() {
  const rows = rowsInUse();
  let html = '<div class="yard-top"><div class="gate"><span>North gate</span><small>Inbound</small></div><div class="yard-title"><strong>Main Yard</strong><span>Drive aisle runs east — west</span></div><div class="office"><span>Office</span><small>Scale</small></div></div>';
  let startedNorth = false;
  let startedSouth = false;
  rows.forEach((row) => {
    const south = row.length === 1 ? row >= "F" : row[0] >= "F";
    if (!south && !startedNorth) {
      html += '<p class="bank-label">North bank</p>';
      startedNorth = true;
    }
    if (south && !startedSouth) {
      if (startedNorth) html += '<div class="aisle"><span>Main drive</span></div>';
      html += '<p class="bank-label">South bank</p>';
      startedSouth = true;
    }
    const inRow = state.spots.filter((s) => s.row === row).sort((a, b) => a.slot - b.slot);
    const max = inRow.reduce((m, s) => Math.max(m, s.slot), 0);
    let stalls = "";
    const cols = Math.max(20, max);
    for (let n = 1; n <= max; n += 1) {
      const spot = inRow.find((s) => s.slot === n);
      if (!spot) stalls += '<span class="gap" aria-hidden="true"></span>';
      else {
        const label = "Spot " + spot.id + ", " + (spot.customer || "no customer") + ", " + STATUS_LABEL[spot.status] + ", " + money(spot.rent) + " per month";
        stalls += '<button type="button" class="spot' + (spot.id.length > 3 ? " is-long" : "") + '" data-id="' + esc(spot.id) + '" data-status="' + esc(spot.status) + '" aria-label="' + esc(label) + '">' + esc(spot.id) + "</button>";
      }
    }
    html += '<div class="bay-row" role="group" aria-label="Row ' + esc(row) + '"><div class="bay-label"><b>' + esc(row) + "</b><small>" + rowTag(row, inRow) + '</small></div><div class="stalls" style="grid-template-columns:repeat(' + cols + ',44px)">' + stalls + "</div></div>";
  });
  if (!rows.length) html += '<p class="empty">No spots yet. Add a spot to build the yard.</p>';
  html += '<div class="yard-foot"><div class="gate"><span>South gate</span><small>Exit</small></div></div>';
  return html;
}

function renderMap() {
  const sig = layoutSignature(state.spots);
  if (sig !== mapSig) {
    mapSig = sig;
    yard.innerHTML = yardHTML();
    requestAnimationFrame(() => applyScale(state.scale));
  }
  paintSpots();
  const summary = stats();
  document.getElementById("lg-paid").textContent = summary.paid;
  document.getElementById("lg-overdue").textContent = summary.overdue;
  document.getElementById("lg-pending").textContent = summary.pending;
  document.getElementById("lg-available").textContent = summary.available;
  document.getElementById("lg-reserved").textContent = summary.reserved;
  const queued = state.spots.filter((s) => s.qbQueued).length;
  document.getElementById("lg-queued").textContent = queued;
  document.getElementById("legend-queued").hidden = queued === 0;
  if (!didFit) requestAnimationFrame(fitMap);
}

function paintSpots() {
  let tabbed = false;
  yard.querySelectorAll(".spot").forEach((el) => {
    const spot = byId(el.dataset.id);
    if (!spot) return;
    el.dataset.status = spot.status;
    el.classList.toggle("has-power", !!spot.power);
    el.classList.toggle("is-selected", spot.id === state.selectedId);
    el.classList.toggle("is-dim", !matches(spot) && spot.id !== state.selectedId);
    el.classList.toggle("is-flash", flashing.has(spot.id));
    el.classList.toggle("is-queued", !!spot.qbQueued);
    el.setAttribute("aria-label", "Spot " + spot.id + ", " + (spot.customer || "no customer") + ", " + STATUS_LABEL[spot.status] + ", " + money(spot.rent) + " per month");
    const focusable = spot.id === state.selectedId || (!state.selectedId && !tabbed && !el.classList.contains("is-dim"));
    el.tabIndex = focusable ? 0 : -1;
    if (focusable) tabbed = true;
  });
}

function field(name, label, control, wide) {
  const errors = state.formErrors || {};
  return '<label class="field' + (wide ? " span-2" : "") + (errors[name] ? " is-bad" : "") + '"><span>' + label + "</span>" + control + (errors[name] ? "<em>" + esc(errors[name]) + "</em>" : "") + "</label>";
}

function leaseFormHTML(draft, mode) {
  const status = draft.status || "available";
  const options = ["paid", "pending", "overdue", "available", "reserved"].map((key) => {
    return '<option value="' + key + '"' + (status === key ? " selected" : "") + ">" + STATUS_LABEL[key] + "</option>";
  }).join("");
  const type = draft.vehicleType || "";
  const focus = state.focusField;
  state.focusField = null;
  return '<form id="' + (mode === "add" ? "add-form" : "lease-form") + '" novalidate><div class="form-grid">' +
    field("code", "Spot number", '<input name="code" value="' + esc(draft.code || draft.id || "") + '" autocomplete="off" spellcheck="false"' + (focus === "code" ? " data-autofocus" : "") + " />", false) +
    field("status", "Status", '<select name="status">' + options + "</select>", false) +
    field("customer", "Customer / company", '<input name="customer" value="' + esc(draft.customer || "") + '" placeholder="Company name"' + (focus === "customer" ? " data-autofocus" : "") + " />", true) +
    field("vehicleType", "Truck or trailer", '<select name="vehicleType"><option value="">Not set</option><option value="truck"' + (type === "truck" ? " selected" : "") + '>Truck</option><option value="trailer"' + (type === "trailer" ? " selected" : "") + ">Trailer</option></select>", false) +
    field("vehicle", "Equipment", '<input name="vehicle" value="' + esc(draft.vehicle || "") + '" placeholder="Year, model, unit, or trailer id" />', false) +
    field("rent", mode === "add" || !isLeased(status) ? "Monthly amount" : "Monthly rent", '<input name="rent" type="number" min="0" step="5" value="' + esc(draft.rent ?? "") + '"' + (focus === "rent" ? " data-autofocus" : "") + " />", false) +
    field("balance", "Outstanding", '<input name="balance" type="number" min="0" step="1" value="' + esc(draft.balance ?? 0) + '"' + (focus === "balance" ? " data-autofocus" : "") + " />", false) +
    field("startDate", "Rental start", '<input name="startDate" type="date" value="' + esc(draft.startDate || "") + '" />', false) +
    field("dueDate", "Payment due", '<input name="dueDate" type="date" value="' + esc(draft.dueDate || "") + '" />', false) +
    '<label class="check span-2"><input type="checkbox" name="power"' + (draft.power ? " checked" : "") + " /> Power option</label>" +
    field("notes", "Notes", '<textarea name="notes" rows="2" placeholder="Gate instructions, hold reason, or other yard notes">' + esc(draft.notes || "") + "</textarea>", true) +
    "</div><div class=\"drawer-actions\"><button class=\"btn primary\" type=\"submit\">" + (mode === "add" ? "Add spot" : "Save spot") + "</button><button class=\"btn ghost\" type=\"button\" data-action=\"cancel-edit\">Cancel</button></div></form>";
}

function drawerHTML(spot) {
  if (state.editing) {
    const draft = state.formDraft || spot;
    return '<header class="drawer-head"><div><p class="eyebrow">Edit spot</p><h2 id="drawer-title">' + esc(spot.id) + '</h2></div><button type="button" class="icon-btn" data-action="close-drawer" aria-label="Close">×</button></header>' + leaseFormHTML(draft, "edit");
  }
  const siblings = state.spots.filter((s) => s.customer && s.customer === spot.customer && s.id !== spot.id).slice(0, 8);
  const equip = spot.vehicle
    ? (spot.vehicleType === "truck" ? "Truck · " : spot.vehicleType === "trailer" ? "Trailer · " : "") + spot.vehicle
    : spot.vehicleType ? (spot.vehicleType === "truck" ? "Truck" : "Trailer") : "No equipment listed";
  let banner = "";
  if (spot.qbQueued) {
    banner = '<div class="banner"><p>A payment for this spot is in QuickBooks and waiting to post.</p><button type="button" class="btn primary" data-action="post-one">Post this payment</button></div>';
  }
  const facts = [
    ["Customer / company", spot.customer || "No customer assigned", true],
    ["Truck or trailer", equip, true],
    [isLeased(spot.status) ? "Monthly rent" : "Listed rate", money(spot.rent), false],
    ["Power", spot.power ? "Power" : "No power", false],
    ["Rental start", prettyDate(spot.startDate), false],
    ["Payment due", prettyDate(spot.dueDate), false],
    ["Outstanding", money(spot.balance || 0), false],
    ["Invoice", spot.invoice || "—", false],
  ];
  const factHTML = facts.map((f) => '<div class="fact' + (f[2] ? " wide" : "") + '"><span>' + f[0] + "</span><strong>" + esc(f[1]) + "</strong></div>").join("");
  let extra = "";
  if (!isLeased(spot.status)) extra += '<p class="small muted">This rate is not included in monthly income.</p>';
  if (spot.notes) extra += '<div class="notes">' + esc(spot.notes) + "</div>";
  if (siblings.length) {
    extra += '<p class="small muted" style="margin-top:12px">Also on the yard</p><div class="siblings">' + siblings.map((s) => '<button type="button" data-action="open-spot" data-id="' + esc(s.id) + '">' + esc(s.id) + "</button>").join("") + "</div>";
  }
  let actions = '<div class="drawer-actions">';
  if (spot.status === "pending" || spot.status === "overdue") actions += '<button type="button" class="btn primary" data-action="record-payment">Record payment</button>';
  if (spot.status === "available") actions += '<button type="button" class="btn primary" data-action="edit">Assign customer</button>';
  else actions += '<button type="button" class="btn ghost" data-action="edit">Edit spot</button>';
  if (spot.status !== "available") actions += '<button type="button" class="btn ghost" data-action="ask-release">Release spot</button>';
  actions += '<button type="button" class="btn danger" data-action="ask-remove">Remove</button></div>';
  return '<header class="drawer-head"><div><p class="eyebrow">Parking spot</p><h2 id="drawer-title">' + esc(spot.id) + '</h2></div><button type="button" class="icon-btn" data-action="close-drawer" id="close-drawer" aria-label="Close">×</button></header>' +
    banner +
    '<div class="status-row"><span class="pill" data-status="' + esc(spot.status) + '">' + STATUS_LABEL[spot.status] + "</span><span class=\"small muted\">" + esc(dueHint(spot)) + "</span></div>" +
    '<div class="facts">' + factHTML + "</div>" + extra + actions;
}

function renderDrawer() {
  const spot = state.selectedId ? byId(state.selectedId) : null;
  const open = !!spot;
  drawer.classList.toggle("is-open", open);
  drawer.setAttribute("aria-hidden", open ? "false" : "true");
  backdrop.classList.toggle("is-on", open);
  if (!open) {
    drawerBody.innerHTML = "";
    drawer.dataset.editId = "";
    return;
  }
  if (state.editing && drawer.dataset.editId === spot.id && drawerBody.querySelector("form") && !state.formErrors) return;
  drawerBody.innerHTML = drawerHTML(spot);
  drawer.dataset.editId = state.editing ? spot.id : "";
  const auto = drawerBody.querySelector("[data-autofocus]");
  if (auto) auto.focus();
}

function kpiButton(key, label, value, hint, tone) {
  return '<button type="button" class="kpi" data-kpi="' + key + '" data-tone="' + (tone || "") + '"><span class="label">' + label + '</span><span class="value">' + esc(value) + '</span><span class="hint">' + esc(hint) + "</span></button>";
}

function renderKpis() {
  const s = stats();
  document.getElementById("kpis").innerHTML = [
    kpiButton("total", "Total spots", s.total, s.reserved + " reserved", ""),
    kpiButton("occupied", "Occupied spots", s.occupied, "leased now", ""),
    kpiButton("available", "Available spots", s.available, "open to rent", "info"),
    kpiButton("income", "Monthly rental income", money(s.rentRoll), "from active leases", ""),
    kpiButton("paid", "Paid rent", money(s.collected), "collected this cycle", "good"),
    kpiButton("unpaid", "Unpaid rent", money(s.unpaid), "open and past due", s.unpaid > 0 ? "bad" : "good"),
    kpiButton("overdue", "Overdue accounts", s.overdueAccounts, s.overdueSpots + " spots", s.overdueAccounts > 0 ? "bad" : "good"),
  ].join("");
}

function renderFilters() {
  const counts = {
    all: state.spots.length,
    occupied: state.spots.filter((s) => isLeased(s.status)).length,
    paid: state.spots.filter((s) => s.status === "paid").length,
    pending: state.spots.filter((s) => s.status === "pending").length,
    overdue: state.spots.filter((s) => s.status === "overdue").length,
    available: state.spots.filter((s) => s.status === "available").length,
    reserved: state.spots.filter((s) => s.status === "reserved").length,
  };
  const chips = STATUSES.map(([key, label]) => {
    const swatch = key === "all" || key === "occupied" ? "" : '<i class="swatch" data-status="' + key + '"></i>';
    const on = state.statusFilter === key;
    return '<button type="button" class="chip' + (on ? " is-on" : "") + '" data-filter="' + key + '" aria-pressed="' + on + '">' + swatch + label + ' <span class="count">' + counts[key] + "</span></button>";
  }).join("");
  const powerOn = state.powerOnly;
  document.getElementById("chips").innerHTML = chips +
    '<button type="button" class="chip' + (powerOn ? " is-on" : "") + '" data-filter="power" aria-pressed="' + powerOn + '">Power</button>' +
    (filtersActive() ? '<button type="button" class="chip" data-filter="clear">Clear</button>' : "");
  const shown = document.getElementById("shown-count");
  const visible = state.spots.filter(matches).length;
  shown.hidden = !filtersActive();
  shown.textContent = visible + " of " + state.spots.length;
  document.getElementById("filters").hidden = state.view === "reports";
}

function sheetPopHTML(dirty) {
  const synced = state.meta.sheetSync ? "Last push " + ago(state.meta.sheetSync) : "Not pushed yet";
  return '<div class="row-between"><h3>Parking Master</h3><em class="demo-tag">Demo</em></div>' +
    '<p class="small muted" style="margin-top:6px">Google Sheet stored in this browser. Import brings the sheet back onto the map. Push writes the yard back to the sheet.</p>' +
    '<div class="pop-list"><div class="pop-item"><span>' + state.spots.length + " spots</span><span>" + (dirty ? "Edits to push" : "In sync") + "</span></div><div class=\"pop-item\"><span>" + esc(synced) + "</span></div></div>" +
    '<div class="pop-actions"><button type="button" class="btn primary" data-action="push-sheet">Push to sheet</button><button type="button" class="btn ghost" data-action="import-sheet">Import sheet</button></div>';
}

function qbPopHTML(queued) {
  const open = state.spots.filter((s) => Number(s.balance) > 0);
  const outstanding = open.reduce((sum, s) => sum + Number(s.balance || 0), 0);
  const items = queued.slice(0, 8).map((s) => '<div class="pop-item"><span><strong>' + esc(s.id) + "</strong> · " + esc(s.customer || "No customer") + "</span><span>" + money(s.balance || s.rent) + "</span></div>").join("");
  const more = queued.length > 8 ? '<p class="small muted">And ' + (queued.length - 8) + " more.</p>" : "";
  const waiting = queued.length ? items + more : '<p class="small muted">No payments are waiting. When QuickBooks receives a payment, it shows up here. Sync turns the spot green.</p>';
  return '<div class="row-between"><h3>QuickBooks Online</h3><em class="demo-tag">Demo</em></div>' +
    '<p class="small muted" style="margin-top:6px">Demo ledger in this browser. Sync posts received payments and updates the map.</p>' +
    '<div class="pop-item" style="margin-top:10px"><span>Outstanding</span><strong>' + money(outstanding) + " · " + open.length + " invoices</strong></div>" +
    '<p class="small" style="margin:10px 0 6px">Waiting to post</p><div class="pop-list">' + waiting + "</div>" +
    '<div class="pop-actions"><button type="button" class="btn primary" data-action="sync-qb"' + (state.syncing ? " disabled" : "") + ">" + (state.syncing ? "Syncing…" : "Sync payments") + '</button><button type="button" class="btn ghost" data-action="simulate-qb">Simulate received payment</button></div>' +
    '<p class="small muted" style="margin-top:8px">' + (state.meta.qbSync ? "Last sync " + ago(state.meta.qbSync) : "Not synced yet") + "</p>";
}

function renderSync() {
  const dirty = isDirty();
  const queued = state.spots.filter((s) => s.qbQueued);
  document.getElementById("sheet-pill").classList.toggle("is-alert", dirty);
  document.getElementById("qb-pill").classList.toggle("is-alert", queued.length > 0);
  document.getElementById("sheet-sub").textContent = dirty ? "Edits to push" : "In sync";
  document.getElementById("qb-sub").textContent = state.syncing ? "Syncing…" : queued.length ? queued.length + " to post" : "Up to date";
  document.getElementById("sheet-pop").hidden = state.popover !== "sheet";
  document.getElementById("qb-pop").hidden = state.popover !== "qb";
  document.getElementById("sheet-pill").setAttribute("aria-expanded", String(state.popover === "sheet"));
  document.getElementById("qb-pill").setAttribute("aria-expanded", String(state.popover === "qb"));
  if (state.popover === "sheet") document.getElementById("sheet-pop").innerHTML = sheetPopHTML(dirty);
  if (state.popover === "qb") document.getElementById("qb-pop").innerHTML = qbPopHTML(queued);
}

function worstStatus(spots) {
  const order = ["overdue", "pending", "paid", "reserved", "available"];
  for (let i = 0; i < order.length; i += 1) {
    if (spots.some((s) => s.status === order[i])) return order[i];
  }
  return "available";
}

function visibleCustomers() {
  const q = state.query.trim().toLowerCase();
  return customerGroups().filter((c) => {
    if (state.statusFilter !== "all" && !c.spots.some(statusOk)) return false;
    if (state.powerOnly && !c.spots.some((s) => s.power && statusOk(s))) return false;
    if (!q) return true;
    if (c.name.toLowerCase() === q || c.name.toLowerCase().includes(q)) return true;
    return c.spots.some((s) => (s.id + " " + s.invoice).toLowerCase().includes(q));
  });
}

function customersHTML() {
  const list = visibleCustomers();
  if (!list.length) return '<p class="empty">No customers match.</p>';
  return '<div class="cards">' + list.map((c) => {
    const spots = c.spots.slice().sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
    const shown = spots.slice(0, 18);
    const extra = spots.length - shown.length;
    const pill = worstStatus(spots);
    return '<button type="button" class="cust" data-customer="' + esc(c.name) + '"><div class="cust-top"><h3>' + esc(c.name) + '</h3><span class="pill" data-status="' + pill + '">' + STATUS_LABEL[pill] + '</span></div><div class="mini">' +
      shown.map((s) => '<i data-status="' + s.status + '"></i>').join("") + (extra > 0 ? '<span class="small muted">+' + extra + "</span>" : "") +
      '</div><p class="meta">' + spots.length + " spots · " + money(c.rent) + '/mo</p><p class="meta" style="margin-top:4px">' +
      (c.balance > 0 ? '<span class="owe">' + money(c.balance) + " outstanding</span>" : '<span class="ok">Current</span>') + "</p></button>";
  }).join("") + "</div>";
}

function sortedSpots(list) {
  const key = state.sortKey;
  const dir = state.sortDir;
  return list.slice().sort((a, b) => {
    let va = a[key];
    let vb = b[key];
    if (typeof va === "boolean") va = va ? 1 : 0;
    if (typeof vb === "boolean") vb = vb ? 1 : 0;
    if (typeof va === "number" && typeof vb === "number") return (va - vb) * dir;
    return String(va ?? "").localeCompare(String(vb ?? ""), undefined, { numeric: true, sensitivity: "base" }) * dir;
  });
}

function sortHeader(key, label) {
  const on = state.sortKey === key;
  return '<th><button type="button" data-sort="' + key + '" class="' + (on ? "is-sort" : "") + '">' + label + (on ? (state.sortDir > 0 ? " ↑" : " ↓") : "") + "</button></th>";
}

function ledgerHTML() {
  const rows = sortedSpots(state.spots.filter(matches));
  const rent = rows.reduce((sum, s) => sum + (isLeased(s.status) ? Number(s.rent || 0) : 0), 0);
  const balance = rows.reduce((sum, s) => sum + Number(s.balance || 0), 0);
  const body = rows.map((s) => {
    return "<tr data-id=\"" + esc(s.id) + "\" class=\"" + (s.id === state.selectedId ? "is-selected" : "") + "\" tabindex=\"0\"><td><strong>" + esc(s.id) + "</strong></td><td>" + esc(s.customer || "—") + "</td><td>" + esc(s.vehicle || "—") + "</td><td class=\"num\">" + money(s.rent) + "</td><td>" + (s.power ? "Power" : "No power") + "</td><td>" + prettyDate(s.startDate) + "</td><td>" + prettyDate(s.dueDate) + "</td><td><span class=\"pill\" data-status=\"" + s.status + "\">" + STATUS_LABEL[s.status] + "</span></td><td class=\"num\">" + money(s.balance || 0) + "</td></tr>";
  }).join("");
  return '<div class="table-wrap"><table><thead><tr>' +
    sortHeader("id", "Spot") + sortHeader("customer", "Customer") + sortHeader("vehicle", "Equipment") + sortHeader("rent", "Monthly") + sortHeader("power", "Power") + sortHeader("startDate", "Start") + sortHeader("dueDate", "Due") + sortHeader("status", "Status") + sortHeader("balance", "Balance") +
    "</tr></thead><tbody>" + (body || '<tr><td colspan="9">No spots match.</td></tr>') + "</tbody><tfoot><tr><td colspan=\"3\">" + rows.length + " rows</td><td class=\"num\">" + money(rent) + "</td><td colspan=\"4\"></td><td class=\"num\">" + money(balance) + "</td></tr></tfoot></table></div>";
}

function incomeByRow() {
  const map = new Map();
  state.spots.forEach((s) => {
    if (!map.has(s.row)) map.set(s.row, { row: s.row, rent: 0, count: 0, occupied: 0 });
    const row = map.get(s.row);
    row.count += 1;
    if (isLeased(s.status)) {
      row.rent += Number(s.rent || 0);
      row.occupied += 1;
    }
  });
  return Array.from(map.values()).sort((a, b) => a.row.localeCompare(b.row));
}

function donutStyle(parts) {
  const total = parts.reduce((sum, p) => sum + p.value, 0);
  if (!total) return "conic-gradient(#efeae2 0 100%)";
  let acc = 0;
  const stops = parts.map((p) => {
    const start = (acc / total) * 100;
    acc += p.value;
    return p.color + " " + start + "% " + (acc / total) * 100 + "%";
  });
  return "conic-gradient(" + stops.join(",") + ")";
}

function reportsHTML() {
  const s = stats();
  const parts = [
    { color: "#1c8a4b", value: s.collected, label: "Collected" },
    { color: "#e0ac1a", value: s.pendingRent, label: "Pending" },
    { color: "#d14343", value: s.overdueRent, label: "Overdue this month" },
  ];
  const mix = [
    ["paid", s.paid],
    ["pending", s.pending],
    ["overdue", s.overdue],
    ["available", s.available],
    ["reserved", s.reserved],
  ];
  const mixBar = '<div class="mixbar">' + mix.map(([key, count]) => '<span data-status="' + key + '" style="width:' + (s.total ? (count / s.total) * 100 : 0) + '%"></span>').join("") + "</div>";
  const statusLines = mix.map(([key, count]) => {
    const amount = key === "paid" ? s.collected : key === "pending" ? s.pendingRent : key === "overdue" ? s.overdueRent : key === "available" ? s.availableRent : 0;
    return '<div class="status-line"><i class="swatch" data-status="' + key + '"></i><span>' + STATUS_LABEL[key] + "</span><strong>" + count + (amount ? " · " + money(amount) : "") + "</strong></div>";
  }).join("");
  const rows = incomeByRow();
  const maxRent = Math.max(1, ...rows.map((r) => r.rent));
  const bars = rows.map((r) => '<div class="bar-row"><span>' + esc(r.row) + '</span><div class="bar-track"><div class="bar-fill" style="width:' + (r.rent / maxRent) * 100 + '%"></div></div><span class="num">' + money(r.rent) + "</span></div>").join("");
  const top = customerGroups().slice().sort((a, b) => b.rent - a.rent).slice(0, 6);
  const ranks = top.map((c) => '<div class="rank"><button type="button" class="linkish" data-customer="' + esc(c.name) + '">' + esc(c.name) + "</button><span class=\"num\">" + money(c.rent) + "</span></div>").join("");
  const accounts = overdueAccounts();
  const overdueTable = accounts.length
    ? '<div class="table-wrap"><table><thead><tr><th>Customer</th><th>Spots</th><th>Monthly</th><th>Outstanding</th><th>Oldest due</th></tr></thead><tbody>' +
      accounts.map((a) => "<tr data-id=\"" + esc(a.id) + "\"><td><button type=\"button\" class=\"linkish\" data-jump-spot=\"" + esc(a.id) + "\">" + esc(a.name) + "</button></td><td>" + esc(a.spots.map((x) => x.id).join(", ")) + "</td><td class=\"num\">" + money(a.monthly) + "</td><td class=\"num\">" + money(a.balance) + "</td><td>" + prettyDate(a.oldest) + "</td></tr>").join("") +
      "</tbody></table></div>"
    : '<p class="empty">No overdue accounts. Every leased spot is current or still inside its due window.</p>';
  const pending = state.spots.filter((s) => s.status === "pending").sort((a, b) => String(a.dueDate).localeCompare(String(b.dueDate)));
  const pendingTable = pending.length
    ? '<div class="card span-2"><h3>Open invoices</h3><p class="small muted">Payment pending. Not overdue yet.</p><div class="table-wrap" style="margin-top:10px"><table><thead><tr><th>Spot</th><th>Customer</th><th>Due</th><th>Amount</th></tr></thead><tbody>' +
      pending.map((s) => "<tr><td><button type=\"button\" class=\"linkish\" data-jump-spot=\"" + esc(s.id) + "\">" + esc(s.id) + "</button></td><td>" + esc(s.customer || "—") + "</td><td>" + prettyDate(s.dueDate) + "</td><td class=\"num\">" + money(s.balance || s.rent) + "</td></tr>").join("") +
      "</tbody></table></div></div>"
    : "";
  const activity = (state.meta.activity || []).slice(0, 8);
  const activityHTML = activity.length
    ? '<div class="card span-2"><h3>Recent activity</h3><div class="activity">' + activity.map((item) => "<div><span class=\"muted\">" + esc(whenLabel(item.t)) + "</span><span>" + esc(item.text) + "</span></div>").join("") + "</div></div>"
    : "";
  const powerRent = s.powerLeased.reduce((sum, spot) => sum + Number(spot.rent || 0), 0);
  const dryRent = s.dryLeased.reduce((sum, spot) => sum + Number(spot.rent || 0), 0);
  return '<div class="report-grid"><article class="card"><h3>Rent roll</h3><p class="small muted">This month, from occupied spots.</p><div class="donut-wrap"><div class="donut" style="background:' + donutStyle(parts) + '"><div class="donut-hole"><strong>' + money(s.rentRoll) + '</strong><small>rent roll</small></div></div><div class="legend-list">' +
    parts.map((p) => "<div><span>" + p.label + "</span><strong>" + money(p.value) + "</strong></div>").join("") +
    "<div><span>Past-due balance</span><strong>" + money(s.overdueBalance) + "</strong></div></div></div>" +
    '<p class="small muted" style="margin-top:8px">Power leases ' + s.powerLeased.length + " · " + money(powerRent) + " · Standard leases " + s.dryLeased.length + " · " + money(dryRent) + "</p></article>" +
    '<article class="card"><h3>Spot status</h3>' + mixBar + statusLines + "</article>" +
    '<article class="card span-2"><div class="split"><div><h3>Income by row</h3>' + bars + '</div><div><h3>Top customers</h3>' + (ranks || '<p class="small muted">No active leases.</p>') + "</div></div></article>" +
    '<article class="card span-2"><h3>Overdue accounts</h3><p class="small muted" style="margin-bottom:10px">' + accounts.length + " customers · " + money(accounts.reduce((sum, a) => sum + a.balance, 0)) + " outstanding</p>" + overdueTable + "</article>" +
    pendingTable + activityHTML + "</div>";
}

function renderHeading() {
  const s = stats();
  const titles = { map: "Yard map", customers: "Customers", ledger: "Ledger", reports: "Reports" };
  const month = new Date().toLocaleDateString("en-US", { month: "long", year: "numeric" });
  document.getElementById("view-title").textContent = titles[state.view];
  const subs = {
    map: s.total + " spots · " + month,
    customers: customerGroups().length + " customers · " + month,
    ledger: state.spots.filter(matches).length + " rows · " + month,
    reports: month,
  };
  document.getElementById("view-sub").textContent = subs[state.view];
  document.title = titles[state.view] + " · Bayline";
  document.querySelectorAll("[data-nav]").forEach((btn) => {
    const on = btn.dataset.nav === state.view;
    btn.classList.toggle("is-active", on);
    if (on) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  });
}

function renderViews() {
  VIEWS.forEach((name) => {
    document.getElementById("view-" + name).hidden = state.view !== name;
  });
  if (state.view !== lastView) {
    const el = document.getElementById("view-" + state.view);
    el.classList.remove("enter");
    void el.offsetWidth;
    el.classList.add("enter");
    lastView = state.view;
  }
  if (state.view === "map") renderMap();
  if (state.view === "customers") document.getElementById("view-customers").innerHTML = customersHTML();
  if (state.view === "ledger") document.getElementById("view-ledger").innerHTML = ledgerHTML();
  if (state.view === "reports") document.getElementById("view-reports").innerHTML = reportsHTML();
}

function modalHTML() {
  const modal = state.modal;
  if (!modal) return "";
  if (modal.type === "add") {
    const draft = state.formDraft || {
      code: suggestCode(),
      status: "available",
      customer: "",
      vehicleType: "",
      vehicle: "",
      rent: 275,
      balance: 0,
      power: false,
      startDate: "",
      dueDate: "",
      notes: "",
    };
    if (!state.focusField && !state.formErrors) state.focusField = "code";
    return '<div class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><h3 id="modal-title">Add a spot</h3><p class="small muted" style="margin-bottom:12px">A new letter adds a row. The next open number fills a gap.</p>' + leaseFormHTML(draft, "add") + "</div>";
  }
  if (modal.type === "remove") {
    const spot = byId(modal.id);
    return '<div class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><h3 id="modal-title">Remove ' + esc(modal.id) + '</h3><p class="small">This deletes the spot from the map' + (spot && spot.customer ? " and drops " + esc(spot.customer) + " from it" : "") + '.</p><div class="modal-actions"><button type="button" class="btn ghost" data-action="cancel">Cancel</button><button type="button" class="btn danger" data-action="confirm-remove" data-autofocus>Remove spot</button></div></div>';
  }
  if (modal.type === "release") {
    const spot = byId(modal.id);
    return '<div class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><h3 id="modal-title">Release ' + esc(modal.id) + '</h3><p class="small">' + (spot && spot.customer ? esc(spot.customer) + " will be cleared. " : "") + 'The spot will show as available.</p><div class="modal-actions"><button type="button" class="btn ghost" data-action="cancel">Cancel</button><button type="button" class="btn primary" data-action="confirm-release" data-autofocus>Release spot</button></div></div>';
  }
  if (modal.type === "import") {
    return '<div class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><h3 id="modal-title">Import Parking Master</h3><p class="small">Replace the yard with the last sheet snapshot. Local edits that were not pushed will be replaced.</p><div class="modal-actions"><button type="button" class="btn ghost" data-action="cancel">Cancel</button><button type="button" class="btn primary" data-action="confirm-import" data-autofocus>Import sheet</button></div></div>';
  }
  return "";
}

function renderModal() {
  const html = modalHTML();
  modalRoot.hidden = !html;
  modalRoot.innerHTML = html;
  document.body.classList.toggle("modal-open", !!html);
  const auto = modalRoot.querySelector("[data-autofocus]");
  if (auto) auto.focus();
}

function render() {
  if (state.selectedId && !byId(state.selectedId)) state.selectedId = null;
  renderHeading();
  renderKpis();
  renderFilters();
  renderSync();
  renderViews();
  renderDrawer();
  renderModal();
}

function openCustomer(name) {
  state.query = name;
  state.statusFilter = "all";
  state.powerOnly = false;
  if (searchEl) searchEl.value = name;
  const spots = state.spots.filter((s) => s.customer === name);
  const rank = { overdue: 0, pending: 1, paid: 2, reserved: 3, available: 4 };
  spots.sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9));
  selectSpot(spots[0] ? spots[0].id : null, { view: "map", center: true });
}

function onKpi(key) {
  if (key === "available" || key === "paid" || key === "overdue") {
    state.statusFilter = key;
    state.powerOnly = false;
    state.view = "map";
    writeHash();
    render();
    return;
  }
  if (key === "occupied") {
    state.statusFilter = "occupied";
    state.view = "map";
    writeHash();
    render();
    return;
  }
  if (key === "income" || key === "unpaid") {
    state.view = "reports";
    writeHash();
    render();
    return;
  }
  state.view = "map";
  clearFilters();
}

function bind() {
  document.querySelectorAll("[data-nav]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.view = btn.dataset.nav;
      state.popover = null;
      writeHash();
      render();
    });
  });

  document.getElementById("kpis").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-kpi]");
    if (!btn) return;
    onKpi(btn.dataset.kpi);
  });

  document.getElementById("chips").addEventListener("click", (e) => {
    const chip = e.target.closest("[data-filter]");
    if (!chip) return;
    const filter = chip.dataset.filter;
    if (filter === "clear") {
      clearFilters();
      return;
    }
    if (filter === "power") state.powerOnly = !state.powerOnly;
    else state.statusFilter = filter;
    render();
  });

  searchEl.addEventListener("input", () => {
    state.query = searchEl.value;
    render();
  });

  document.getElementById("add-btn").addEventListener("click", () => {
    state.modal = { type: "add" };
    state.formErrors = null;
    state.formDraft = null;
    state.popover = null;
    render();
  });

  document.getElementById("sheet-pill").addEventListener("click", () => {
    state.popover = state.popover === "sheet" ? null : "sheet";
    renderSync();
  });
  document.getElementById("qb-pill").addEventListener("click", () => {
    state.popover = state.popover === "qb" ? null : "qb";
    renderSync();
  });
  document.getElementById("sheet-pop").addEventListener("click", (e) => {
    e.stopPropagation();
    const btn = e.target.closest("[data-action]");
    if (!btn) return;
    if (btn.dataset.action === "push-sheet") pushSheet();
    if (btn.dataset.action === "import-sheet") askImport();
  });
  document.getElementById("qb-pop").addEventListener("click", (e) => {
    e.stopPropagation();
    const btn = e.target.closest("[data-action]");
    if (!btn) return;
    if (btn.dataset.action === "sync-qb") syncQB();
    if (btn.dataset.action === "simulate-qb") simulateQB();
  });
  document.addEventListener("click", (e) => {
    if (e.target.closest(".pop-wrap")) return;
    if (!state.popover) return;
    state.popover = null;
    renderSync();
  });

  yard.addEventListener("click", (e) => {
    const btn = e.target.closest(".spot");
    if (!btn) return;
    tip.hidden = true;
    selectSpot(btn.dataset.id);
  });
  yard.addEventListener("keydown", (e) => {
    const arrows = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"];
    if (arrows.indexOf(e.key) === -1) return;
    const current = byId(state.selectedId) || state.spots.find(matches);
    if (!current) return;
    e.preventDefault();
    let row = current.row;
    let slot = current.slot;
    if (e.key === "ArrowLeft") slot -= 1;
    if (e.key === "ArrowRight") slot += 1;
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      const rows = rowsInUse();
      const index = rows.indexOf(row) + (e.key === "ArrowDown" ? 1 : -1);
      if (rows[index]) row = rows[index];
    }
    const next = state.spots.find((s) => s.row === row && s.slot === slot);
    if (!next) return;
    selectSpot(next.id);
    const el = spotEl(next.id);
    if (el) el.focus();
  });
  yard.addEventListener("pointermove", (e) => {
    const btn = e.target.closest(".spot");
    if (!btn || e.pointerType !== "mouse") {
      tip.hidden = true;
      return;
    }
    const spot = byId(btn.dataset.id);
    if (!spot) {
      tip.hidden = true;
      return;
    }
    tip.hidden = false;
    tip.innerHTML = "<strong>" + esc(spot.id) + " · " + esc(spot.customer || "No customer") + '</strong><span class="pill" data-status="' + esc(spot.status) + '">' + STATUS_LABEL[spot.status] + "</span><span>" + money(spot.rent) + "/mo · " + (spot.power ? "Power" : "No power") + "</span>";
    tip.style.left = "-9999px";
    tip.style.top = "0px";
    const w = tip.offsetWidth;
    const h = tip.offsetHeight;
    let x = e.clientX + 14;
    let y = e.clientY + 16;
    if (x + w > window.innerWidth - 8) x = e.clientX - w - 14;
    if (y + h > window.innerHeight - 8) y = e.clientY - h - 12;
    tip.style.left = x + "px";
    tip.style.top = y + "px";
  });
  yard.addEventListener("pointerleave", () => { tip.hidden = true; });

  let drag = null;
  viewport.addEventListener("pointerdown", (e) => {
    if (e.pointerType !== "mouse" || e.button !== 0) return;
    if (e.target.closest(".spot, button, a, input")) return;
    drag = { x: e.clientX, y: e.clientY, l: viewport.scrollLeft, t: viewport.scrollTop };
    viewport.classList.add("is-panning");
    viewport.setPointerCapture(e.pointerId);
  });
  viewport.addEventListener("pointermove", (e) => {
    if (!drag) return;
    viewport.scrollLeft = drag.l - (e.clientX - drag.x);
    viewport.scrollTop = drag.t - (e.clientY - drag.y);
  });
  function endDrag() {
    drag = null;
    viewport.classList.remove("is-panning");
  }
  viewport.addEventListener("pointerup", endDrag);
  viewport.addEventListener("pointercancel", endDrag);
  viewport.addEventListener("wheel", (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    userZoomed = true;
    const next = clamp(state.scale * (e.deltaY < 0 ? 1.06 : 0.94), 0.42, 1.85);
    const rect = viewport.getBoundingClientRect();
    const ox = e.clientX - rect.left + viewport.scrollLeft;
    const oy = e.clientY - rect.top + viewport.scrollTop;
    const k = next / state.scale;
    applyScale(next);
    viewport.scrollLeft = ox * k - (e.clientX - rect.left);
    viewport.scrollTop = oy * k - (e.clientY - rect.top);
  }, { passive: false });

  document.getElementById("zoom-in").addEventListener("click", () => zoomBy(1.12));
  document.getElementById("zoom-out").addEventListener("click", () => zoomBy(1 / 1.12));
  document.getElementById("zoom-fit").addEventListener("click", () => {
    userZoomed = false;
    fitMap();
  });

  drawer.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-action]");
    if (!btn) return;
    const action = btn.dataset.action;
    const id = state.selectedId;
    if (action === "close-drawer") closeDrawer();
    if (action === "edit") openEdit();
    if (action === "cancel-edit") {
      state.editing = false;
      state.formErrors = null;
      state.formDraft = null;
      render();
    }
    if (action === "record-payment" || action === "post-one") markPaid(id);
    if (action === "ask-release") {
      state.modal = { type: "release", id: id };
      render();
    }
    if (action === "ask-remove") {
      state.modal = { type: "remove", id: id };
      render();
    }
    if (action === "open-spot") selectSpot(btn.dataset.id);
  });
  drawer.addEventListener("submit", (e) => {
    if (e.target.id !== "lease-form") return;
    e.preventDefault();
    saveExisting(e.target);
  });

  modalRoot.addEventListener("click", (e) => {
    if (e.target === modalRoot) {
      state.modal = null;
      state.formErrors = null;
      state.formDraft = null;
      render();
      return;
    }
    const btn = e.target.closest("[data-action]");
    if (!btn || !state.modal) return;
    const action = btn.dataset.action;
    if (action === "cancel" || action === "cancel-edit") {
      state.modal = null;
      state.formErrors = null;
      state.formDraft = null;
      render();
    }
    if (action === "confirm-remove") removeSpot(state.modal.id);
    if (action === "confirm-release") releaseSpot(state.modal.id);
    if (action === "confirm-import") restoreFromSheet();
  });
  modalRoot.addEventListener("submit", (e) => {
    if (e.target.id !== "add-form") return;
    e.preventDefault();
    saveNew(e.target);
  });

  document.getElementById("view-customers").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-customer]");
    if (btn) openCustomer(btn.dataset.customer);
  });
  document.getElementById("view-ledger").addEventListener("click", (e) => {
    const sort = e.target.closest("[data-sort]");
    if (sort) {
      const key = sort.dataset.sort;
      if (state.sortKey === key) state.sortDir *= -1;
      else {
        state.sortKey = key;
        state.sortDir = 1;
      }
      render();
      return;
    }
    const row = e.target.closest("tr[data-id]");
    if (row) selectSpot(row.dataset.id);
  });
  document.getElementById("view-ledger").addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    const row = e.target.closest("tr[data-id]");
    if (row) selectSpot(row.dataset.id);
  });
  document.getElementById("view-reports").addEventListener("click", (e) => {
    const customer = e.target.closest("[data-customer]");
    if (customer) {
      openCustomer(customer.dataset.customer);
      return;
    }
    const jump = e.target.closest("[data-jump-spot]");
    if (jump) selectSpot(jump.dataset.id, { view: "map", center: true });
  });

  backdrop.addEventListener("click", () => {
    if (window.matchMedia("(max-width: 700px)").matches) closeDrawer();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "/" && document.activeElement && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) {
      e.preventDefault();
      searchEl.focus();
    }
    if (e.key !== "Escape") return;
    if (state.modal) {
      state.modal = null;
      state.formErrors = null;
      state.formDraft = null;
      render();
      return;
    }
    if (state.popover) {
      state.popover = null;
      renderSync();
      return;
    }
    if (state.editing) {
      state.editing = false;
      state.formErrors = null;
      state.formDraft = null;
      render();
      return;
    }
    if (state.selectedId) closeDrawer();
  });

  window.addEventListener("hashchange", () => {
    readHash();
    render();
  });
  window.addEventListener("resize", () => {
    if (!userZoomed && state.view === "map") fitMap();
  });
  setInterval(() => {
    if (document.hidden) return;
    renderSync();
  }, 30000);
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => {
      if (!userZoomed && state.view === "map") fitMap();
    });
  }
}

function zoomBy(factor) {
  userZoomed = true;
  const next = clamp(state.scale * factor, 0.42, 1.85);
  const cx = viewport.scrollLeft + viewport.clientWidth / 2;
  const cy = viewport.scrollTop + viewport.clientHeight / 2;
  const k = next / state.scale || 1;
  applyScale(next);
  viewport.scrollLeft = cx * k - viewport.clientWidth / 2;
  viewport.scrollTop = cy * k - viewport.clientHeight / 2;
}

function init() {
  const saved = load();
  if (saved) {
    state.spots = saved.spots;
    state.meta = saved.meta;
  } else {
    state.spots = window.buildSeed();
    state.meta = {
      sheetSync: new Date().toISOString(),
      qbSync: null,
      sheetSnapshot: clone(state.spots),
      activity: [{ t: new Date().toISOString(), text: "Imported 200 spots from Parking Master" }],
    };
    save();
  }
  readHash();
  bind();
  render();
  if (!saved) showToast("Imported 200 spots from Parking Master.");
  requestAnimationFrame(() => {
    if (state.view === "map") fitMap();
    if (state.selectedId) centerSpot(state.selectedId);
  });
}

init();
