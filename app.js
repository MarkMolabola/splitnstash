'use strict';

// ── Constants ────────────────────────────────────────────────────────────────
const GEMINI_MODEL = 'gemini-3-flash-preview';

function getApiKey() {
  return localStorage.getItem('sns_gemini_key') || '';
}

function getGeminiUrl() {
  return `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${getApiKey()}`;
}

// ── Data Layer (localStorage) ─────────────────────────────────────────────────
const DB = {
  _get(key)      { return JSON.parse(localStorage.getItem(key) || '[]'); },
  _set(key, val) { localStorage.setItem(key, JSON.stringify(val)); },
  _nextId(arr)   { return arr.length === 0 ? 1 : Math.max(...arr.map(x => x.id)) + 1; },

  getReceipts()  { return this._get('sns_receipts'); },
  getItems()     { return this._get('sns_items'); },
  getPeople()    { return this._get('sns_people'); },
  getSplits()    { return this._get('sns_splits'); },

  insertReceipt(r) {
    const list = this.getReceipts();
    r.id = this._nextId(list);
    list.push(r);
    this._set('sns_receipts', list);
    return r.id;
  },

  getReceiptById(id) {
    return this.getReceipts().find(r => r.id === id) || null;
  },

  deleteReceipt(id) {
    this._set('sns_receipts', this.getReceipts().filter(r => r.id !== id));
    this._set('sns_items',    this.getItems().filter(i => i.receiptId !== id));
    this._set('sns_splits',   this.getSplits().filter(s => s.receiptId !== id));
  },

  insertItems(items) {
    const list = this.getItems();
    items.forEach(item => { item.id = this._nextId(list); list.push(item); });
    this._set('sns_items', list);
  },

  getItemsByReceipt(receiptId) {
    return this.getItems().filter(i => i.receiptId === receiptId);
  },

  insertPerson(p) {
    const list = this.getPeople();
    p.id = this._nextId(list);
    list.push(p);
    this._set('sns_people', list);
    return p.id;
  },

  deletePerson(id) {
    this._set('sns_people', this.getPeople().filter(p => p.id !== id));
  },

  saveSplitsForReceipt(splits, receiptId) {
    const kept = this.getSplits().filter(s => s.receiptId !== receiptId);
    const next = splits.map((s, i) => ({ ...s, id: Date.now() + i }));
    this._set('sns_splits', [...kept, ...next]);
  },

  getReceiptsByDateRange(from, to) {
    return this.getReceipts()
      .filter(r => { const d = new Date(r.date); return d >= from && d <= to; })
      .sort((a, b) => new Date(b.date) - new Date(a.date));
  },
};

// ── Image Compression ─────────────────────────────────────────────────────────
function compressImage(file, maxWidth = 600, quality = 0.6) {
  return new Promise(resolve => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const scale  = Math.min(1, maxWidth / img.width);
      const canvas = document.createElement('canvas');
      canvas.width  = img.width  * scale;
      canvas.height = img.height * scale;
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL('image/jpeg', quality));
    };
    img.src = url;
  });
}

// Read file as base64 data URL (full quality, for sending to Gemini)
function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload  = e => resolve(e.target.result);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

// ── Gemini API ────────────────────────────────────────────────────────────────
async function parseReceiptWithGemini(file) {
  const dataUrl    = await readFileAsDataUrl(file);
  const base64data = dataUrl.split(',')[1];
  const mimeType   = file.type || 'image/jpeg';

  const prompt = `Parse this receipt image and return ONLY a valid JSON object with this exact structure (no markdown, no code blocks, just raw JSON):
{
  "store": "store name or Unknown",
  "date": "YYYY-MM-DD",
  "items": [
    { "name": "item name", "quantity": 1, "unit_price": 0.00 }
  ],
  "subtotal": 0.00,
  "tax": 0.00,
  "tip": 0.00,
  "total": 0.00
}
If a value is not visible, use 0.00 for numbers or today's date for date.`;

  const body = {
    contents: [{
      parts: [
        { inline_data: { mime_type: mimeType, data: base64data } },
        { text: prompt },
      ],
    }],
    generationConfig: { temperature: 0.1, responseMimeType: 'application/json' },
  };

  const url = getGeminiUrl();
  let res = await fetch(url, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify(body),
  });

  // Retry once on rate limit
  if (res.status === 429) {
    await new Promise(r => setTimeout(r, 15000));
    res = await fetch(url, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify(body),
    });
  }

  if (!res.ok) {
    const msg = {
      400: 'The image could not be read. Please try a clearer photo.',
      401: 'API key is invalid or unauthorized.',
      403: 'API key is invalid or unauthorized.',
      429: 'Gemini API quota exceeded. Please wait a minute and try again.',
    }[res.status] || `Service error (${res.status}). Please try again.`;
    throw new Error(msg);
  }

  const json = await res.json();
  let text = json?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) return null;

  text = text.trim();
  if (text.startsWith('```')) text = text.slice(text.indexOf('\n') + 1);
  if (text.endsWith('```'))   text = text.slice(0, text.lastIndexOf('```'));
  text = text.trim();

  return JSON.parse(text);
}

// ── Navigation State ──────────────────────────────────────────────────────────
const state = {
  activeTab:      'scan',
  detailReceiptId: null,
  splitReceiptId:  null,
};

// ── Tab Navigation ────────────────────────────────────────────────────────────
function switchTab(tabName) {
  document.querySelectorAll('.tab-page').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
  document.getElementById(`tab-${tabName}`).classList.add('active');
  document.querySelector(`.nav-btn[data-tab="${tabName}"]`).classList.add('active');
  state.activeTab = tabName;

  if (tabName === 'receipts') renderReceiptsList();
  if (tabName === 'report')   renderReport();
  if (tabName === 'scan' && !getApiKey()) switchTab('settings');
}

// ── Panel Navigation ──────────────────────────────────────────────────────────
function openPanel(id) {
  const panel = document.getElementById(id);
  panel.classList.remove('hidden');
  // Trigger reflow before adding 'visible' so the CSS transition fires
  panel.getBoundingClientRect();
  panel.classList.add('visible');
  document.getElementById('app').style.overflow = 'hidden';
}

function closePanel(id) {
  const panel = document.getElementById(id);
  panel.classList.remove('visible');
  panel.addEventListener('transitionend', () => {
    panel.classList.add('hidden');
    document.getElementById('app').style.overflow = '';
  }, { once: true });
}

// ── Formatting Helpers ────────────────────────────────────────────────────────
const fmt  = n => `$${Number(n).toFixed(2)}`;
const fmtDate = iso => {
  const d = new Date(iso + 'T12:00:00');
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
};

// ── SCAN PAGE ─────────────────────────────────────────────────────────────────
function initScan() {
  const cameraInput  = document.getElementById('camera-input');
  const galleryInput = document.getElementById('gallery-input');

  document.getElementById('btn-camera').addEventListener('click', () => cameraInput.click());
  document.getElementById('btn-gallery').addEventListener('click', () => galleryInput.click());

  cameraInput.addEventListener('change', e => handleFileSelected(e.target.files[0]));
  galleryInput.addEventListener('change', e => handleFileSelected(e.target.files[0]));
}

async function handleFileSelected(file) {
  if (!file) return;

  const spinner  = document.getElementById('scan-spinner');
  const status   = document.getElementById('scan-status');
  const preview  = document.getElementById('receipt-preview');
  const placeholder = document.getElementById('preview-placeholder');
  const btnCam   = document.getElementById('btn-camera');
  const btnGal   = document.getElementById('btn-gallery');

  // Show compressed preview immediately
  const thumbUrl = await compressImage(file);
  preview.src = thumbUrl;
  preview.classList.remove('hidden');
  placeholder.classList.add('hidden');

  spinner.classList.remove('hidden');
  status.textContent = 'Analyzing receipt with Gemini AI…';
  btnCam.disabled = true;
  btnGal.disabled = true;

  try {
    if (!getApiKey()) {
      status.textContent = 'No API key set. Go to Settings tab to add one.';
      spinner.classList.add('hidden');
      btnCam.disabled = false;
      btnGal.disabled = false;
      return;
    }
    const result = await parseReceiptWithGemini(file);
    if (!result) throw new Error('Could not parse receipt. Please try again.');

    const receipt = {
      store:    result.store?.trim() || 'Unknown Store',
      date:     result.date || new Date().toISOString().split('T')[0],
      subtotal: Number(result.subtotal) || 0,
      tax:      Number(result.tax) || 0,
      tip:      Number(result.tip) || 0,
      total:    Number(result.total) || (Number(result.subtotal) + Number(result.tax) + Number(result.tip)),
      thumb:    thumbUrl,
    };

    const receiptId = DB.insertReceipt(receipt);

    const items = (result.items || []).map(i => ({
      receiptId,
      name:      i.name || 'Item',
      quantity:  Number(i.quantity) || 1,
      unitPrice: Number(i.unit_price) || 0,
    }));
    DB.insertItems(items);

    status.textContent = 'Scan a receipt to get started';
    openDetail(receiptId);
  } catch (err) {
    status.textContent = `Error: ${err.message}`;
  } finally {
    spinner.classList.add('hidden');
    btnCam.disabled = false;
    btnGal.disabled = false;
    // Reset file inputs so same file can be picked again
    document.getElementById('camera-input').value  = '';
    document.getElementById('gallery-input').value = '';
  }
}

// ── RECEIPTS PAGE ─────────────────────────────────────────────────────────────
function renderReceiptsList() {
  const list    = document.getElementById('receipts-list');
  const empty   = document.getElementById('receipts-empty');
  const receipts = DB.getReceipts().sort((a, b) => new Date(b.date) - new Date(a.date));

  if (receipts.length === 0) {
    empty.classList.remove('hidden');
    list.innerHTML = '';
    return;
  }

  empty.classList.add('hidden');
  list.innerHTML = receipts.map(r => `
    <div class="receipt-card" data-id="${r.id}">
      <div class="receipt-card-left">
        <div class="receipt-card-store">${esc(r.store)}</div>
        <div class="receipt-card-date">${fmtDate(r.date)}</div>
      </div>
      <div class="receipt-card-total">${fmt(r.total)}</div>
    </div>
  `).join('');

  list.querySelectorAll('.receipt-card').forEach(card => {
    card.addEventListener('click', () => openDetail(Number(card.dataset.id)));
  });
}

// ── DETAIL PANEL ──────────────────────────────────────────────────────────────
function openDetail(receiptId) {
  state.detailReceiptId = receiptId;
  const receipt = DB.getReceiptById(receiptId);
  const items   = DB.getItemsByReceipt(receiptId);

  if (!receipt) return;

  document.getElementById('detail-store-name').textContent = receipt.store;
  document.getElementById('detail-date').textContent       = fmtDate(receipt.date);
  document.getElementById('detail-subtotal').textContent   = fmt(receipt.subtotal);
  document.getElementById('detail-tax').textContent        = fmt(receipt.tax);
  document.getElementById('detail-tip').textContent        = fmt(receipt.tip);
  document.getElementById('detail-total').textContent      = fmt(receipt.total);

  document.getElementById('detail-items').innerHTML = items.length === 0
    ? '<p class="muted">No items found</p>'
    : items.map(i => `
        <div class="item-row">
          <div class="item-info">
            <div class="item-name">${esc(i.name)}</div>
            <div class="item-qty">x${i.quantity} @ ${fmt(i.unitPrice)}</div>
          </div>
          <div class="item-price">${fmt(i.quantity * i.unitPrice)}</div>
        </div>
      `).join('');

  openPanel('panel-detail');
}

function initDetail() {
  document.getElementById('detail-back').addEventListener('click', () => {
    closePanel('panel-detail');
  });

  document.getElementById('detail-delete').addEventListener('click', async () => {
    if (!confirm('Delete this receipt?')) return;
    DB.deleteReceipt(state.detailReceiptId);
    closePanel('panel-detail');
    if (state.activeTab === 'receipts') renderReceiptsList();
  });

  document.getElementById('btn-go-split').addEventListener('click', () => {
    openSplit(state.detailReceiptId);
  });
}

// ── SPLIT PANEL ───────────────────────────────────────────────────────────────
let splitState = {
  receiptId: null,
  receipt:   null,
  items:     [],
  // assignments: { [itemId]: Set<personId> }
  assignments: {},
};

function openSplit(receiptId) {
  splitState.receiptId   = receiptId;
  splitState.receipt     = DB.getReceiptById(receiptId);
  splitState.items       = DB.getItemsByReceipt(receiptId);
  splitState.assignments = {};
  splitState.items.forEach(i => { splitState.assignments[i.id] = new Set(); });

  renderPeopleChips();
  renderSplitItems();
  document.getElementById('split-totals').classList.add('hidden');
  document.getElementById('person-input').value = '';
  openPanel('panel-split');
}

function renderPeopleChips() {
  const people = DB.getPeople();
  document.getElementById('people-chips').innerHTML = people.map(p => `
    <div class="chip">
      <span class="chip-name">${esc(p.name)}</span>
      <button class="chip-remove" data-id="${p.id}" title="Remove">✕</button>
    </div>
  `).join('');

  document.querySelectorAll('.chip-remove').forEach(btn => {
    btn.addEventListener('click', () => {
      const pid = Number(btn.dataset.id);
      DB.deletePerson(pid);
      // Remove from all assignments
      Object.values(splitState.assignments).forEach(s => s.delete(pid));
      renderPeopleChips();
      renderSplitItems();
      document.getElementById('split-totals').classList.add('hidden');
    });
  });
}

function renderSplitItems() {
  const people  = DB.getPeople();
  const container = document.getElementById('split-items-list');

  if (splitState.items.length === 0) {
    container.innerHTML = '<p class="muted" style="padding:8px 4px">No items on this receipt</p>';
    return;
  }

  container.innerHTML = splitState.items.map(item => `
    <div class="split-item-card">
      <div class="split-item-header">
        <span class="split-item-name">${esc(item.name)}</span>
        <span class="split-item-price">${fmt(item.quantity * item.unitPrice)}</span>
      </div>
      ${people.length === 0
        ? '<p class="muted" style="font-size:13px">Add people above to assign items</p>'
        : people.map(p => `
            <div class="split-person-row">
              <input type="checkbox" class="split-checkbox"
                id="chk-${item.id}-${p.id}"
                data-item="${item.id}" data-person="${p.id}"
                ${splitState.assignments[item.id]?.has(p.id) ? 'checked' : ''}>
              <label for="chk-${item.id}-${p.id}">${esc(p.name)}</label>
            </div>
          `).join('')
      }
    </div>
  `).join('');

  container.querySelectorAll('.split-checkbox').forEach(chk => {
    chk.addEventListener('change', () => {
      const iid = Number(chk.dataset.item);
      const pid = Number(chk.dataset.person);
      if (chk.checked) splitState.assignments[iid].add(pid);
      else             splitState.assignments[iid].delete(pid);
      document.getElementById('split-totals').classList.add('hidden');
    });
  });
}

function calculateSplit() {
  const people  = DB.getPeople();
  const receipt = splitState.receipt;
  if (!receipt || people.length === 0) return [];

  const subtotals = {};
  people.forEach(p => { subtotals[p.id] = 0; });

  splitState.items.forEach(item => {
    const assigned = [...splitState.assignments[item.id]];
    if (assigned.length === 0) return;
    const share = (item.quantity * item.unitPrice) / assigned.length;
    assigned.forEach(pid => { subtotals[pid] += share; });
  });

  const totalSubtotal = Object.values(subtotals).reduce((a, b) => a + b, 0);

  return people.map(p => {
    const sub   = subtotals[p.id];
    const ratio = totalSubtotal > 0 ? sub / totalSubtotal : 0;
    const tax   = receipt.tax * ratio;
    const tip   = receipt.tip * ratio;
    return { person: p, subtotal: sub, tax, tip, total: sub + tax + tip };
  });
}

function initSplit() {
  document.getElementById('split-back').addEventListener('click', () => {
    closePanel('panel-split');
  });

  document.getElementById('btn-add-person').addEventListener('click', addPerson);
  document.getElementById('person-input').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); addPerson(); }
  });

  document.getElementById('btn-calculate').addEventListener('click', () => {
    const totals = calculateSplit();
    if (totals.length === 0) { alert('Add people and assign items first.'); return; }
    renderTotals(totals);
  });

  document.getElementById('split-save').addEventListener('click', () => {
    const totals = calculateSplit();
    const splits = [];
    splitState.items.forEach(item => {
      const assigned = [...splitState.assignments[item.id]];
      if (assigned.length === 0) return;
      const share = Math.round((item.quantity * item.unitPrice) / assigned.length * 100) / 100;
      assigned.forEach(pid => {
        splits.push({ receiptId: splitState.receiptId, lineItemId: item.id, personId: pid, amountOwed: share });
      });
    });
    DB.saveSplitsForReceipt(splits, splitState.receiptId);
    renderTotals(totals);
    alert('Split saved!');
  });
}

function addPerson() {
  const input = document.getElementById('person-input');
  const name  = input.value.trim();
  if (!name) return;

  const person = { name };
  DB.insertPerson(person);
  splitState.items.forEach(i => { splitState.assignments[i.id] = splitState.assignments[i.id] || new Set(); });
  input.value = '';
  renderPeopleChips();
  renderSplitItems();
  document.getElementById('split-totals').classList.add('hidden');
}

function renderTotals(totals) {
  const container = document.getElementById('split-totals-list');
  container.innerHTML = totals.map(t => `
    <div class="totals-card">
      <div class="totals-name">${esc(t.person.name)}</div>
      <div class="totals-row"><span class="muted">Items</span><span>${fmt(t.subtotal)}</span></div>
      <div class="totals-row"><span class="muted">Tax</span><span>${fmt(t.tax)}</span></div>
      <div class="totals-row"><span class="muted">Tip</span><span>${fmt(t.tip)}</span></div>
      <div class="totals-row bold"><span>Owes</span><span>${fmt(t.total)}</span></div>
    </div>
  `).join('');
  document.getElementById('split-totals').classList.remove('hidden');
}

// ── REPORT PAGE ───────────────────────────────────────────────────────────────
function renderReport() {
  const range    = document.getElementById('report-range').value;
  const today    = new Date();
  today.setHours(23, 59, 59, 999);

  let from;
  switch (range) {
    case 'This Week': {
      from = new Date(today);
      from.setDate(today.getDate() - today.getDay());
      from.setHours(0, 0, 0, 0);
      break;
    }
    case 'This Month': {
      from = new Date(today.getFullYear(), today.getMonth(), 1);
      break;
    }
    case 'Last Month': {
      from = new Date(today.getFullYear(), today.getMonth() - 1, 1);
      today.setDate(0); today.setHours(23, 59, 59, 999); // last day of prev month
      break;
    }
    case 'Last 3 Months': {
      from = new Date(today);
      from.setMonth(today.getMonth() - 3);
      from.setHours(0, 0, 0, 0);
      break;
    }
    default: {
      from = new Date(today);
      from.setDate(today.getDate() - 7);
      from.setHours(0, 0, 0, 0);
    }
  }

  const receipts = DB.getReceiptsByDateRange(from, today);
  const total    = receipts.reduce((s, r) => s + Number(r.total), 0);
  const count    = receipts.length;
  const avg      = count > 0 ? total / count : 0;

  document.getElementById('report-total').textContent = fmt(total);
  document.getElementById('report-sub').textContent   =
    `${count} receipt${count !== 1 ? 's' : ''} · ${fmt(avg)} avg`;

  const emptyEl = document.getElementById('report-empty');
  const dataEl  = document.getElementById('report-data');

  if (count === 0) {
    emptyEl.classList.remove('hidden');
    dataEl.classList.add('hidden');
    return;
  }

  emptyEl.classList.add('hidden');
  dataEl.classList.remove('hidden');

  // Top stores
  const storeMap = {};
  receipts.forEach(r => {
    if (!storeMap[r.store]) storeMap[r.store] = { count: 0, total: 0 };
    storeMap[r.store].count++;
    storeMap[r.store].total += Number(r.total);
  });
  const stores = Object.entries(storeMap)
    .map(([name, v]) => ({ name, ...v }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);

  document.getElementById('report-stores').innerHTML = stores.map(s => `
    <div class="store-row">
      <span class="store-name">${esc(s.name)}</span>
      <span class="store-count">${s.count} visit${s.count !== 1 ? 's' : ''}</span>
      <span class="store-total">${fmt(s.total)}</span>
    </div>
  `).join('');

  document.getElementById('report-receipts-list').innerHTML = receipts.map(r => `
    <div class="report-receipt-row">
      <span class="report-receipt-store">${esc(r.store)}</span>
      <span class="report-receipt-date">${fmtDate(r.date)}</span>
      <span class="report-receipt-total">${fmt(r.total)}</span>
    </div>
  `).join('');
}

// ── XSS helper ────────────────────────────────────────────────────────────────
function esc(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ── SETTINGS PAGE ─────────────────────────────────────────────────────────────
function initSettings() {
  const input  = document.getElementById('api-key-input');
  const status = document.getElementById('key-status');

  const saved = getApiKey();
  if (saved) {
    input.value = saved;
    status.textContent = 'Key saved.';
  }

  document.getElementById('btn-save-key').addEventListener('click', () => {
    const key = input.value.trim();
    if (!key) { status.textContent = 'Please enter a key.'; return; }
    localStorage.setItem('sns_gemini_key', key);
    status.textContent = 'Key saved!';
  });
}

// ── Init ──────────────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  // Tab navigation
  document.querySelectorAll('.nav-btn').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Report range change
  document.getElementById('report-range').addEventListener('change', renderReport);

  // Init each section
  initScan();
  initDetail();
  initSplit();
  initSettings();

  // Prompt for API key if not set
  if (!getApiKey()) switchTab('settings');
});
