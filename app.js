let db = null;
let auth = null;
let currentUser = null;
let userReadings = [];
let providersList = [];

let elecCycleStartDay = 28;
let waterCycleStartDay = 28;

// Register Service Worker (with Blob Fallback for GitHub Pages)
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {
      const swCode = `
        self.addEventListener('install', e => self.skipWaiting());
        self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
        self.addEventListener('fetch', e => e.respondWith(fetch(e.request).catch(() => caches.match(e.request))));
      `;
      const blob = new Blob([swCode], { type: 'application/javascript' });
      const swUrl = URL.createObjectURL(blob);
      navigator.serviceWorker.register(swUrl).catch(err => console.warn('SW:', err));
    });
  });
}

// Android PWA Install Banner Listener
let deferredInstallPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  const pwaBanner = document.getElementById('pwaInstallBanner');
  if (pwaBanner) pwaBanner.classList.remove('hidden');
});

const btnInstallPwa = document.getElementById('btnInstallPwa');
if (btnInstallPwa) {
  btnInstallPwa.addEventListener('click', async () => {
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      const { outcome } = await deferredInstallPrompt.userChoice;
      if (outcome === 'accepted') console.log('User installed PWA');
      deferredInstallPrompt = null;
      const pwaBanner = document.getElementById('pwaInstallBanner');
      if (pwaBanner) pwaBanner.classList.add('hidden');
    }
  });
}

// Prevent multi-touch gesture zoom
document.addEventListener('gesturestart', (e) => {
  e.preventDefault();
});

// Explicit Order Normalization
function normalizeProviderOrders() {
  if (!providersList || !providersList.length) return;
  const categoryOrder = { 'REFUSE': 0, 'ELECTRICITY': 1, 'WATER': 2 };

  providersList.sort((a, b) => {
    const catA = categoryOrder[a.type] !== undefined ? categoryOrder[a.type] : 99;
    const catB = categoryOrder[b.type] !== undefined ? categoryOrder[b.type] : 99;
    if (catA !== catB) return catA - catB;
    return (a.order !== undefined ? a.order : 999) - (b.order !== undefined ? b.order : 999);
  });

  ['REFUSE', 'ELECTRICITY', 'WATER'].forEach(type => {
    const items = providersList.filter(p => p.type === type);
    items.forEach((p, idx) => {
      p.order = idx;
      p.isDefault = (idx === 0);
    });
  });
}

function getActiveProvider(type) {
  if (providersList && providersList.length > 0) {
    const match = providersList.find(p => p.type === type && p.isDefault);
    if (match) return match;
    const fallback = providersList.find(p => p.type === type);
    if (fallback) return fallback;
  }
  
  if (type === 'WATER') {
    return { name: 'No Provider Set', model: 'FLAT', flatRate: 0, t1Tariff: 0, t1Wct: 0, t1Wbf: 0, t2Tariff: 0, t2Wct: 0, t2Wbf: 0, gst: 0 };
  }
  if (type === 'ELECTRICITY') {
    return { name: 'No Provider Set', tariff: 0, gst: 0 };
  }
  return { name: 'No Provider Set', fee: 0, gst: 0 };
}

function getDefaultCycleStartDate(type = 'WATER') {
  // If an early cutoff was declared recently, next cycle starts on the very next day
  const cutoffItems = userReadings
    .filter(r => r.type === type && r.isCycleEnd)
    .sort((a, b) => (b.readingDate || b.timestamp || 0) - (a.readingDate || a.timestamp || 0));

  if (cutoffItems.length > 0) {
    const latestCutoff = cutoffItems[0];
    const cutoffTime = latestCutoff.readingDate || latestCutoff.timestamp;
    if (Date.now() - cutoffTime < 45 * 86400000) {
      return formatDateYMD(cutoffTime + 86400000);
    }
  }

  const cycleDay = type === 'ELECTRICITY' ? elecCycleStartDay : waterCycleStartDay;
  const today = new Date();
  let year = today.getFullYear();
  let month = today.getMonth();
  if (today.getDate() < cycleDay) {
    month -= 1;
    if (month < 0) {
      month = 11;
      year -= 1;
    }
  }
  const yyyy = year;
  const mm = String(month + 1).padStart(2, '0');
  const dd = String(cycleDay).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function formatDateDMY(dateMs) {
  const dt = new Date(dateMs || Date.now());
  const dd = String(dt.getDate()).padStart(2, '0');
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const yyyy = dt.getFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

function formatDateYMD(dateMs) {
  const dt = new Date(dateMs || Date.now());
  const yyyy = dt.getFullYear();
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const dd = String(dt.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function getCycleKey(year, month) {
  const dt = new Date(year, month, 1);
  return dt.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
}

// Cycle Assignment Engine: Names cycles by closing/bill month and handles custom cutoffs
function computeCycleAssignments(readings, defaultElecDay, defaultWaterDay) {
  const cycleRanges = { ELECTRICITY: {}, WATER: {} };

  ['ELECTRICITY', 'WATER'].forEach(type => {
    const cycleDay = type === 'ELECTRICITY' ? defaultElecDay : defaultWaterDay;
    const items = readings
      .filter(r => r.type === type)
      .sort((a, b) => (a.readingDate || a.timestamp || 0) - (b.readingDate || b.timestamp || 0));

    // 1. Gather declared cycle end cutoffs
    const cutoffs = {};
    items.forEach(item => {
      if (item.isCycleEnd) {
        const itemTime = item.readingDate || item.timestamp || Date.now();
        const dt = new Date(itemTime);
        let y = dt.getFullYear();
        let m = dt.getMonth();
        if (dt.getDate() >= cycleDay) {
          m += 1;
          if (m > 11) { m = 0; y += 1; }
        }
        const idx = y * 12 + m;
        cutoffs[idx] = { dateMs: itemTime, itemId: item.id };
      }
    });

    // 2. Assign each reading to its cycle
    items.forEach(item => {
      const itemTime = item.readingDate || item.timestamp || Date.now();
      const dt = new Date(itemTime);
      let y = dt.getFullYear();
      let m = dt.getMonth();
      if (dt.getDate() >= cycleDay) {
        m += 1;
        if (m > 11) { m = 0; y += 1; }
      }
      let idx = y * 12 + m;

      while (cutoffs[idx] && item.id !== cutoffs[idx].itemId && itemTime > cutoffs[idx].dateMs) {
        idx += 1;
      }

      const assignedY = Math.floor(idx / 12);
      const assignedM = idx % 12;
      item._cycleYear = assignedY;
      item._cycleMonth = assignedM;
      item._cycleKey = getCycleKey(assignedY, assignedM);
    });

    // 3. Compute dynamic date ranges per cycle
    const allAssignedIndices = new Set(items.map(it => it._cycleYear * 12 + it._cycleMonth));
    
    const nowDt = new Date();
    let curY = nowDt.getFullYear();
    let curM = nowDt.getMonth();
    if (nowDt.getDate() >= cycleDay) {
      curM += 1;
      if (curM > 11) { curM = 0; curY += 1; }
    }
    allAssignedIndices.add(curY * 12 + curM);
    allAssignedIndices.add(curY * 12 + curM + 1);

    allAssignedIndices.forEach(idx => {
      const y = Math.floor(idx / 12);
      const m = idx % 12;
      const key = getCycleKey(y, m);

      let startDate;
      if (cutoffs[idx - 1]) {
        startDate = new Date(cutoffs[idx - 1].dateMs + 86400000);
      } else {
        let startM = m - 1;
        let startY = y;
        if (startM < 0) { startM = 11; startY -= 1; }
        startDate = new Date(startY, startM, cycleDay);
      }

      let endDate;
      if (cutoffs[idx]) {
        endDate = new Date(cutoffs[idx].dateMs);
      } else {
        endDate = new Date(y, m, cycleDay - 1);
      }

      cycleRanges[type][key] = `${formatDateDMY(startDate.getTime())} - ${formatDateDMY(endDate.getTime())}`;
    });
  });

  return cycleRanges;
}

// Calculation Utilities
function calculateTotalForUsage(type, usage) {
  const provider = getActiveProvider(type);
  if (type === 'ELECTRICITY') {
    const tariff = provider.tariff || 0;
    const gst = provider.gst || 0;
    return (usage * tariff) * (1 + (gst / 100));
  } else if (type === 'WATER') {
    let baseAmount = 0;
    if (provider.model === 'FLAT') {
      baseAmount = usage * (provider.flatRate || 0);
    } else {
      const t1Tariff = (provider.t1Tariff || 0) + (provider.t1Wct || 0) + (provider.t1Wbf || 0);
      const t2Tariff = (provider.t2Tariff || 0) + (provider.t2Wct || 0) + (provider.t2Wbf || 0);
      if (usage <= 40) {
        baseAmount = usage * t1Tariff;
      } else {
        baseAmount = (40 * t1Tariff) + ((usage - 40) * t2Tariff);
      }
    }
    const tax = baseAmount * ((provider.gst || 0) / 100);
    return baseAmount + tax;
  }
  return 0;
}

// Auto-Rechain Previous Readings & Recalculate Bills (Chronological)
function rechainAndRecalculateReadings(type) {
  if (!type) return;

  const items = userReadings
    .filter(r => r.type === type)
    .sort((a, b) => (a.readingDate || a.timestamp || 0) - (b.readingDate || b.timestamp || 0));

  if (items.length === 0) return;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (i === 0) {
      const prev = item.previousReading !== undefined ? item.previousReading : 0;
      const curr = item.currentReading !== undefined ? item.currentReading : item.reading;
      item.previousReading = (type === 'ELECTRICITY') ? Math.round(prev) : parseFloat(parseFloat(prev).toFixed(3));
      item.currentReading = (type === 'ELECTRICITY') ? Math.round(curr) : parseFloat(parseFloat(curr).toFixed(3));
      item.reading = item.currentReading;
      item.usage = Math.max(0, item.currentReading - item.previousReading);
      if (type === 'ELECTRICITY') item.usage = Math.round(item.usage);
      else item.usage = parseFloat(item.usage.toFixed(3));
      item.totalAmount = calculateTotalForUsage(type, item.usage);
    } else {
      const prevItem = items[i - 1];
      item.previousReading = prevItem.currentReading;
      const curr = item.currentReading !== undefined ? item.currentReading : item.reading;
      item.currentReading = (type === 'ELECTRICITY') ? Math.round(curr) : parseFloat(parseFloat(curr).toFixed(3));
      item.reading = item.currentReading;
      item.usage = Math.max(0, item.currentReading - item.previousReading);
      if (type === 'ELECTRICITY') item.usage = Math.round(item.usage);
      else item.usage = parseFloat(item.usage.toFixed(3));
      item.totalAmount = calculateTotalForUsage(type, item.usage);
    }
  }
}

function calculateWaterEst() {
  const prevInput = document.getElementById('waterPrevInput');
  const currInput = document.getElementById('waterCurrInput');
  const usageEst = document.getElementById('waterUsageEst');
  const taxEst = document.getElementById('waterTaxEst');
  const totalEst = document.getElementById('waterTotalEst');

  const prev = parseFloat(prevInput ? prevInput.value : 0) || 0;
  const curr = parseFloat(currInput ? currInput.value : 0) || 0;
  const usage = Math.max(0, curr - prev);

  const provider = getActiveProvider('WATER');
  let baseAmount = 0;

  if (provider.model === 'FLAT') {
    baseAmount = usage * (provider.flatRate || 0);
  } else {
    const t1Tariff = (provider.t1Tariff || 0) + (provider.t1Wct || 0) + (provider.t1Wbf || 0);
    const t2Tariff = (provider.t2Tariff || 0) + (provider.t2Wct || 0) + (provider.t2Wbf || 0);

    if (usage <= 40) {
      baseAmount = usage * t1Tariff;
    } else {
      baseAmount = (40 * t1Tariff) + ((usage - 40) * t2Tariff);
    }
  }

  const tax = baseAmount * ((provider.gst || 0) / 100);
  const total = baseAmount + tax;

  if (usageEst) usageEst.innerText = `${usage.toFixed(3)} m³`;
  if (taxEst) taxEst.innerText = `S$${tax.toFixed(2)}`;
  if (totalEst) totalEst.innerText = `S$${total.toFixed(2)}`;

  return { usage, tax, total };
}

function calculateElecEst() {
  const prevInput = document.getElementById('elecPrevInput');
  const currInput = document.getElementById('elecCurrInput');
  const usageEst = document.getElementById('elecUsageEst');
  const totalEst = document.getElementById('elecTotalEst');

  const prev = Math.round(parseFloat(prevInput ? prevInput.value : 0) || 0);
  const curr = Math.round(parseFloat(currInput ? currInput.value : 0) || 0);
  const usage = Math.max(0, curr - prev);

  const provider = getActiveProvider('ELECTRICITY');
  const tariff = provider.tariff || 0;
  const gst = provider.gst || 0;

  const baseAmount = usage * tariff;
  const total = baseAmount * (1 + (gst / 100));

  if (usageEst) usageEst.innerText = `${Math.round(usage)} kWh`;
  if (totalEst) totalEst.innerText = `S$${total.toFixed(2)}`;

  return { usage, total };
}

// Smart Water Formatter: Automatically appends dot after 4 digits (e.g. 1234 -> 1234. -> 1234.567)
function handleWaterInput(e, inputEl, callback) {
  if (!inputEl) return;
  let raw = inputEl.value;
  if (!raw) {
    if (callback) callback();
    return;
  }

  const isDeleting = e && (e.inputType === 'deleteContentBackward' || e.inputType === 'deleteContentForward');

  if (raw.includes('.')) {
    const parts = raw.split('.');
    let intPart = parts[0].replace(/\D/g, '').slice(0, 6);
    let decPart = parts.slice(1).join('').replace(/\D/g, '').slice(0, 3);

    if (parts.length > 1 && parts[1] === '' && isDeleting) {
      inputEl.value = intPart;
    } else if (raw.endsWith('.') && decPart === '') {
      inputEl.value = intPart + '.';
    } else {
      inputEl.value = intPart + '.' + decPart;
    }
  } else {
    let digits = raw.replace(/\D/g, '');
    if (digits.length === 4) {
      if (!isDeleting) {
        inputEl.value = digits + '.';
      } else {
        inputEl.value = digits;
      }
    } else if (digits.length > 4) {
      let intPart = digits.slice(0, 4);
      let decPart = digits.slice(4, 7);
      inputEl.value = intPart + '.' + decPart;
    } else {
      inputEl.value = digits;
    }
  }

  if (callback) callback();
}

function formatElecInputWholeNumber(inputEl, callback) {
  if (!inputEl) return;
  inputEl.addEventListener('input', () => {
    let raw = inputEl.value;
    let digits = raw.replace(/\D/g, '');
    if (!digits) {
      inputEl.value = '';
    } else {
      if (digits.length > 8) digits = digits.slice(0, 8);
      inputEl.value = parseInt(digits, 10).toString();
    }
    if (callback) callback();
  });
}

// Bind Main Screen Form Input Listeners
const waterPrevInp = document.getElementById('waterPrevInput');
const waterCurrInp = document.getElementById('waterCurrInput');
if (waterPrevInp) {
  waterPrevInp.addEventListener('input', (e) => handleWaterInput(e, waterPrevInp, calculateWaterEst));
}
if (waterCurrInp) {
  waterCurrInp.addEventListener('input', (e) => handleWaterInput(e, waterCurrInp, calculateWaterEst));
}

formatElecInputWholeNumber(document.getElementById('elecPrevInput'), calculateElecEst);
formatElecInputWholeNumber(document.getElementById('elecCurrInput'), calculateElecEst);

// Auto-fill Previous & Current Readings Directly from Cloud Memory
function autofillLatestReadings() {
  const waterPrevInput = document.getElementById('waterPrevInput');
  const waterCurrInput = document.getElementById('waterCurrInput');
  const elecPrevInput = document.getElementById('elecPrevInput');
  const elecCurrInput = document.getElementById('elecCurrInput');

  let waterVal = '';
  let elecVal = '';

  if (userReadings && userReadings.length > 0) {
    const waterReadings = userReadings
      .filter(r => r.type === 'WATER' && (r.currentReading !== undefined || r.reading !== undefined))
      .sort((a, b) => (b.readingDate || b.timestamp || 0) - (a.readingDate || a.timestamp || 0));

    if (waterReadings.length > 0) {
      const latest = waterReadings[0];
      waterVal = latest.currentReading !== undefined ? latest.currentReading : latest.reading;
    }

    const elecReadings = userReadings
      .filter(r => r.type === 'ELECTRICITY' && (r.currentReading !== undefined || r.reading !== undefined))
      .sort((a, b) => (b.readingDate || b.timestamp || 0) - (a.readingDate || a.timestamp || 0));

    if (elecReadings.length > 0) {
      const latest = elecReadings[0];
      elecVal = latest.currentReading !== undefined ? latest.currentReading : latest.reading;
    }
  }

  if (waterPrevInput) {
    waterPrevInput.value = (waterVal !== '' && waterVal !== null) ? parseFloat(waterVal).toFixed(3) : '';
  }

  if (elecPrevInput) {
    elecPrevInput.value = (elecVal !== '' && elecVal !== null) ? Math.round(parseFloat(elecVal) || 0).toString() : '';
  }

  if (waterCurrInput) waterCurrInput.value = '';
  if (elecCurrInput) elecCurrInput.value = '';

  calculateWaterEst();
  calculateElecEst();
}

function updateCycleLabels() {
  const elecDayStr = `${elecCycleStartDay}${elecCycleStartDay === 1 ? 'st' : elecCycleStartDay === 2 ? 'nd' : elecCycleStartDay === 3 ? 'rd' : 'th'}`;
  const waterDayStr = `${waterCycleStartDay}${waterCycleStartDay === 1 ? 'st' : waterCycleStartDay === 2 ? 'nd' : waterCycleStartDay === 3 ? 'rd' : 'th'}`;
  
  const elecLabel = document.getElementById('elecCycleStartDayLabel');
  const waterLabel = document.getElementById('waterCycleStartDayLabel');
  if (elecLabel) elecLabel.innerText = elecDayStr;
  if (waterLabel) waterLabel.innerText = waterDayStr;
  
  const waterInput = document.getElementById('waterCycleStartInput');
  const elecInput = document.getElementById('elecCycleStartInput');
  if (waterInput && !waterInput.value) waterInput.value = getDefaultCycleStartDate('WATER');
  if (elecInput && !elecInput.value) elecInput.value = getDefaultCycleStartDate('ELECTRICITY');
}

function updateRateLabels() {
  const waterP = getActiveProvider('WATER');
  const elecP = getActiveProvider('ELECTRICITY');
  const waterLbl = document.getElementById('activeWaterProviderLabel');
  const elecLbl = document.getElementById('activeElecProviderLabel');
  const elecTariffLbl = document.getElementById('elecTariffLabel');

  if (waterLbl) waterLbl.innerText = `${waterP.name} (${(waterP.model === 'SG_TIERED' || waterP.model === 'TIERED') ? 'Tiered' : 'Flat'})`;
  if (elecLbl) elecLbl.innerText = `${elecP.name} (Flat)`;
  if (elecTariffLbl) elecTariffLbl.innerText = `$${(elecP.tariff || 0).toFixed(4)} / kWh`;
}

function renderProviderActionControls(p) {
  return `
    <div style="display:flex; gap:6px; align-items:center;">
      <button type="button" data-action="edit-provider" data-id="${p.id}" class="btn-icon-action" title="Edit Provider">
        <span class="material-icons-round" style="pointer-events:none; font-size:20px;">edit</span>
      </button>
      <button type="button" data-action="delete-provider" data-id="${p.id}" class="btn-icon-action text-danger" title="Delete Provider">
        <span class="material-icons-round" style="pointer-events:none; font-size:20px;">delete</span>
      </button>
    </div>
  `;
}

async function saveProvidersState() {
  normalizeProviderOrders();
  await syncProvidersToFirebase();
  renderProviders();
  updateRateLabels();
  calculateWaterEst();
  calculateElecEst();
}

// Providers Renderer
function renderProviders() {
  const refuseList = document.getElementById('refuseProvidersList');
  const elecList = document.getElementById('elecProvidersList');
  const waterList = document.getElementById('waterProvidersList');

  if (!refuseList || !elecList || !waterList) return;

  normalizeProviderOrders();

  const refuseItems = providersList.filter(p => p.type === 'REFUSE').sort((a, b) => (a.order || 0) - (b.order || 0));
  const elecItems = providersList.filter(p => p.type === 'ELECTRICITY').sort((a, b) => (a.order || 0) - (b.order || 0));
  const waterItems = providersList.filter(p => p.type === 'WATER').sort((a, b) => (a.order || 0) - (b.order || 0));

  refuseList.innerHTML = refuseItems.length === 0 
    ? `<p style="font-size:0.75rem; color:var(--text-muted); font-style:italic; padding:4px 0;">No refuse providers added.</p>`
    : refuseItems.map(p => `
    <div class="provider-card-ui">
      <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:8px;">
        <div style="display:flex; flex-direction:column; gap:2px;">
          <strong style="font-size:0.78rem; font-weight:700; color:#0f172a; line-height:1.2;">${p.name}</strong>
          ${p.isDefault ? '<div style="margin-top:2px;"><span class="badge-default">★ Default</span></div>' : ''}
        </div>
        ${renderProviderActionControls(p)}
      </div>
      <div style="background:#f8fafc; padding:8px 10px; border-radius:10px; font-size:0.76rem;">
        <div class="card-row-item"><span>Usage Fee</span><strong>S$${(p.fee || 0).toFixed(4)} / month</strong></div>
        <div class="card-row-item"><span>GST</span><strong>${(p.gst || 0).toFixed(1)}%</strong></div>
      </div>
    </div>
  `).join('');

  elecList.innerHTML = elecItems.length === 0 
    ? `<p style="font-size:0.75rem; color:var(--text-muted); font-style:italic; padding:4px 0;">No electricity providers added.</p>`
    : elecItems.map(p => `
    <div class="provider-card-ui">
      <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:8px;">
        <div style="display:flex; flex-direction:column; gap:2px;">
          <strong style="font-size:0.78rem; font-weight:700; color:#0f172a; line-height:1.2;">${p.name}</strong>
          ${p.isDefault ? '<div style="margin-top:2px;"><span class="badge-default">★ Default</span></div>' : ''}
        </div>
        ${renderProviderActionControls(p)}
      </div>
      <div style="background:#f8fafc; padding:8px 10px; border-radius:10px; font-size:0.76rem;">
        <div class="card-row-item"><span>Usage Fee</span><strong>S$${(p.tariff || 0).toFixed(4)} / kWh</strong></div>
        <div class="card-row-item"><span>GST</span><strong>${(p.gst || 0).toFixed(1)}%</strong></div>
      </div>
    </div>
  `).join('');

  waterList.innerHTML = waterItems.length === 0 
    ? `<p style="font-size:0.75rem; color:var(--text-muted); font-style:italic; padding:4px 0;">No water providers added.</p>`
    : waterItems.map(p => {
    if (p.model === 'FLAT') {
      return `
        <div class="provider-card-ui">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:8px;">
            <div style="display:flex; flex-direction:column; gap:2px;">
              <strong style="font-size:0.78rem; font-weight:700; color:#0f172a; line-height:1.2;">${p.name}</strong>
              ${p.isDefault ? '<div style="margin-top:2px;"><span class="badge-default">★ Default</span></div>' : ''}
            </div>
            ${renderProviderActionControls(p)}
          </div>
          <div style="background:#f8fafc; padding:8px 10px; border-radius:10px; font-size:0.76rem;">
            <div class="card-row-item"><span>Rate Model</span><strong>Flat Rate</strong></div>
            <div class="card-row-item"><span>Usage Fee</span><strong>S$${(p.flatRate || 0).toFixed(4)} / m³</strong></div>
            <div class="card-row-item"><span>GST</span><strong>${(p.gst || 0).toFixed(1)}%</strong></div>
          </div>
        </div>
      `;
    }
    const t1Total = (p.t1Tariff || 0) + (p.t1Wct || 0) + (p.t1Wbf || 0);
    const t2Total = (p.t2Tariff || 0) + (p.t2Wct || 0) + (p.t2Wbf || 0);
    return `
      <div class="provider-card-ui">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:8px;">
          <div style="display:flex; flex-direction:column; gap:2px;">
            <strong style="font-size:0.78rem; font-weight:700; color:#0f172a; line-height:1.2;">${p.name}</strong>
            ${p.isDefault ? '<div style="margin-top:2px;"><span class="badge-default">★ Default</span></div>' : ''}
          </div>
          ${renderProviderActionControls(p)}
        </div>
        <div style="background:#f8fafc; padding:8px 10px; border-radius:10px; font-size:0.76rem;">
          <div class="card-row-item"><span>Rate Model</span><strong>Standard Tiered</strong></div>
          <div style="margin-top:4px;">
            <div class="card-row-item">
              <span>• Tier 1 (Up to 40 m³)</span>
              <strong>S$${t1Total.toFixed(4)} / m³</strong>
            </div>
            <div class="card-row-item" style="padding-left:12px; color:#64748b;">
              <span>└ Waterborne Tax (WBF)</span><span>S$${(p.t1Wbf || 0).toFixed(4)} / m³</span>
            </div>
            <div class="card-row-item" style="padding-left:12px; color:#64748b;">
              <span>└ Water Conservation Tax (WCT)</span><span>S$${(p.t1Wct || 0).toFixed(4)} / m³</span>
            </div>
          </div>
          <div style="margin-top:4px;">
            <div class="card-row-item">
              <span>• Tier 2 (Above 40 m³)</span>
              <strong>S$${t2Total.toFixed(4)} / m³</strong>
            </div>
            <div class="card-row-item" style="padding-left:12px; color:#64748b;">
              <span>└ Waterborne Tax (WBF)</span><span>S$${(p.t2Wbf || 0).toFixed(4)} / m³</span>
            </div>
            <div class="card-row-item" style="padding-left:12px; color:#64748b;">
              <span>└ Water Conservation Tax (WCT)</span><span>S$${(p.t2Wct || 0).toFixed(4)} / m³</span>
            </div>
          </div>
          <div class="card-row-item" style="margin-top:4px;"><span>GST</span><strong>${(p.gst || 0).toFixed(1)}%</strong></div>
        </div>
      </div>
    `;
  }).join('');
}

// Modal State & Controls
let editingProviderId = null;
let selectedModalType = 'ELECTRICITY';
let selectedModalWaterModel = 'FLAT';

function updateModalTypeUI() {
  const chipElec = document.getElementById('chipElec');
  const chipWater = document.getElementById('chipWater');
  const chipRefuse = document.getElementById('chipRefuse');

  if (chipElec) chipElec.className = 'type-chip' + (selectedModalType === 'ELECTRICITY' ? ' active-elec' : '');
  if (chipWater) chipWater.className = 'type-chip' + (selectedModalType === 'WATER' ? ' active-water' : '');
  if (chipRefuse) chipRefuse.className = 'type-chip' + (selectedModalType === 'REFUSE' ? ' active-refuse' : '');

  const fElec = document.getElementById('formElecGroup');
  const fWater = document.getElementById('formWaterGroup');
  const fRefuse = document.getElementById('formRefuseGroup');
  if (fElec) fElec.classList.toggle('hidden', selectedModalType !== 'ELECTRICITY');
  if (fWater) fWater.classList.toggle('hidden', selectedModalType !== 'WATER');
  if (fRefuse) fRefuse.classList.toggle('hidden', selectedModalType !== 'REFUSE');
}

function updateModalWaterModelUI() {
  const btnFlat = document.getElementById('btnWaterModelFlat');
  const btnTiered = document.getElementById('btnWaterModelTiered');
  if (btnFlat) btnFlat.className = 'model-btn' + (selectedModalWaterModel === 'FLAT' ? ' active' : '');
  if (btnTiered) btnTiered.className = 'model-btn' + (selectedModalWaterModel === 'TIERED' ? ' active' : '');

  const mWaterFlat = document.getElementById('modalWaterFlatFields');
  const mWaterTiered = document.getElementById('modalWaterTieredFields');
  if (mWaterFlat) mWaterFlat.classList.toggle('hidden', selectedModalWaterModel !== 'FLAT');
  if (mWaterTiered) mWaterTiered.classList.toggle('hidden', selectedModalWaterModel !== 'TIERED');
}

function updateTierCalculatedTotals() {
  const t1T = parseFloat(document.getElementById('modalWaterT1Tariff').value) || 0;
  const t1Wct = parseFloat(document.getElementById('modalWaterT1Wct').value) || 0;
  const t1Wbf = parseFloat(document.getElementById('modalWaterT1Wbf').value) || 0;
  const t1Total = t1T + t1Wct + t1Wbf;

  const t2T = parseFloat(document.getElementById('modalWaterT2Tariff').value) || 0;
  const t2Wct = parseFloat(document.getElementById('modalWaterT2Wct').value) || 0;
  const t2Wbf = parseFloat(document.getElementById('modalWaterT2Wbf').value) || 0;
  const t2Total = t2T + t2Wct + t2Wbf;

  const t1Lbl = document.getElementById('modalT1CalculatedLabel');
  const t2Lbl = document.getElementById('modalT2CalculatedLabel');
  if (t1Lbl) t1Lbl.innerText = `S$${t1Total.toFixed(4)} / m³`;
  if (t2Lbl) t2Lbl.innerText = `S$${t2Total.toFixed(4)} / m³`;
}

function openModalForProvider(p = null) {
  editingProviderId = p ? p.id : null;
  const modalTitle = document.getElementById('modalTitle');
  if (modalTitle) modalTitle.innerText = p ? 'Edit Provider' : 'Configure New Provider';
  const modalName = document.getElementById('modalProviderName');
  if (modalName) modalName.value = p ? p.name : '';
  const modalDefault = document.getElementById('modalIsDefault');
  if (modalDefault) modalDefault.checked = p ? !!p.isDefault : true;

  selectedModalType = p ? p.type : 'ELECTRICITY';
  updateModalTypeUI();

  if (selectedModalType === 'ELECTRICITY') {
    const eRate = document.getElementById('modalElecRate');
    const eGst = document.getElementById('modalElecGst');
    if (eRate) eRate.value = p ? p.tariff : 0.2324;
    if (eGst) eGst.value = p ? p.gst : 9.0;
  } else if (selectedModalType === 'WATER') {
    selectedModalWaterModel = (p && (p.model === 'SG_TIERED' || p.model === 'TIERED')) ? 'TIERED' : 'FLAT';
    updateModalWaterModelUI();
    if (selectedModalWaterModel === 'FLAT') {
      const wRate = document.getElementById('modalWaterFlatRate');
      const wGst = document.getElementById('modalWaterFlatGst');
      if (wRate) wRate.value = p ? (p.flatRate || 1.20) : 1.20;
      if (wGst) wGst.value = p ? (p.gst || 9.0) : 9.0;
    } else {
      const t1T = document.getElementById('modalWaterT1Tariff');
      const t1Wct = document.getElementById('modalWaterT1Wct');
      const t1Wbf = document.getElementById('modalWaterT1Wbf');
      const t2T = document.getElementById('modalWaterT2Tariff');
      const t2Wct = document.getElementById('modalWaterT2Wct');
      const t2Wbf = document.getElementById('modalWaterT2Wbf');
      const wTierGst = document.getElementById('modalWaterTieredGst');

      if (t1T) t1T.value = p ? (p.t1Tariff || 1.210) : 1.210;
      if (t1Wct) t1Wct.value = p ? (p.t1Wct || 0.720) : 0.720;
      if (t1Wbf) t1Wbf.value = p ? (p.t1Wbf || 1.090) : 1.090;
      if (t2T) t2T.value = p ? (p.t2Tariff || 1.810) : 1.810;
      if (t2Wct) t2Wct.value = p ? (p.t2Wct || 1.180) : 1.180;
      if (t2Wbf) t2Wbf.value = p ? (p.t2Wbf || 1.400) : 1.400;
      if (wTierGst) wTierGst.value = p ? (p.gst || 9.0) : 9.0;
      updateTierCalculatedTotals();
    }
  } else if (selectedModalType === 'REFUSE') {
    const rFee = document.getElementById('modalRefuseFee');
    const rGst = document.getElementById('modalRefuseGst');
    if (rFee) rFee.value = p ? p.fee : 9.76;
    if (rGst) rGst.value = p ? p.gst : 9.0;
  }

  const pModal = document.getElementById('providerModal');
  if (pModal) pModal.classList.remove('hidden');
}

// Modal Listeners
const btnOpenAdd = document.getElementById('btnOpenAddProvider');
if (btnOpenAdd) btnOpenAdd.addEventListener('click', () => openModalForProvider(null));

const modalCancel = document.getElementById('modalBtnCancel');
if (modalCancel) modalCancel.addEventListener('click', () => {
  const pModal = document.getElementById('providerModal');
  if (pModal) pModal.classList.add('hidden');
});

const chipE = document.getElementById('chipElec');
if (chipE) chipE.addEventListener('click', () => { selectedModalType = 'ELECTRICITY'; updateModalTypeUI(); });
const chipW = document.getElementById('chipWater');
if (chipW) chipW.addEventListener('click', () => { selectedModalType = 'WATER'; updateModalTypeUI(); });
const chipR = document.getElementById('chipRefuse');
if (chipR) chipR.addEventListener('click', () => { selectedModalType = 'REFUSE'; updateModalTypeUI(); });

const btnWFlat = document.getElementById('btnWaterModelFlat');
if (btnWFlat) btnWFlat.addEventListener('click', () => { selectedModalWaterModel = 'FLAT'; updateModalWaterModelUI(); });
const btnWTiered = document.getElementById('btnWaterModelTiered');
if (btnWTiered) btnWTiered.addEventListener('click', () => {
  selectedModalWaterModel = 'TIERED';
  updateModalWaterModelUI();
  updateTierCalculatedTotals();
});

['modalWaterT1Tariff', 'modalWaterT1Wct', 'modalWaterT1Wbf', 'modalWaterT2Tariff', 'modalWaterT2Wct', 'modalWaterT2Wbf'].forEach(id => {
  const el = document.getElementById(id);
  if (el) el.addEventListener('input', updateTierCalculatedTotals);
});

const modalSave = document.getElementById('modalBtnSave');
if (modalSave) modalSave.addEventListener('click', async () => {
  const nameEl = document.getElementById('modalProviderName');
  const name = (nameEl ? nameEl.value.trim() : '') || 'Provider Name';
  const defEl = document.getElementById('modalIsDefault');
  const isDefault = defEl ? defEl.checked : true;

  let providerObj = {
    id: editingProviderId || 'p_' + Date.now(),
    type: selectedModalType,
    name: name,
    isDefault: isDefault
  };

  if (selectedModalType === 'ELECTRICITY') {
    const eRate = document.getElementById('modalElecRate');
    const eGst = document.getElementById('modalElecGst');
    providerObj.tariff = parseFloat(eRate ? eRate.value : 0.2324) || 0.2324;
    providerObj.gst = parseFloat(eGst ? eGst.value : 9.0) || 9.0;
  } else if (selectedModalType === 'WATER') {
    providerObj.model = selectedModalWaterModel;
    if (selectedModalWaterModel === 'FLAT') {
      const wRate = document.getElementById('modalWaterFlatRate');
      const wGst = document.getElementById('modalWaterFlatGst');
      providerObj.flatRate = parseFloat(wRate ? wRate.value : 1.20) || 1.20;
      providerObj.gst = parseFloat(wGst ? wGst.value : 9.0) || 9.0;
    } else {
      const t1T = document.getElementById('modalWaterT1Tariff');
      const t1Wct = document.getElementById('modalWaterT1Wct');
      const t1Wbf = document.getElementById('modalWaterT1Wbf');
      const t2T = document.getElementById('modalWaterT2Tariff');
      const t2Wct = document.getElementById('modalWaterT2Wct');
      const t2Wbf = document.getElementById('modalWaterT2Wbf');
      const wTierGst = document.getElementById('modalWaterTieredGst');

      providerObj.t1Tariff = parseFloat(t1T ? t1T.value : 1.210) || 1.210;
      providerObj.t1Wct = parseFloat(t1Wct ? t1Wct.value : 0.720) || 0.720;
      providerObj.t1Wbf = parseFloat(t1Wbf ? t1Wbf.value : 1.090) || 1.090;
      providerObj.t2Tariff = parseFloat(t2T ? t2T.value : 1.810) || 1.810;
      providerObj.t2Wct = parseFloat(t2Wct ? t2Wct.value : 1.180) || 1.180;
      providerObj.t2Wbf = parseFloat(t2Wbf ? t2Wbf.value : 1.400) || 1.400;
      providerObj.gst = parseFloat(wTierGst ? wTierGst.value : 9.0) || 9.0;
    }
  } else if (selectedModalType === 'REFUSE') {
    const rFee = document.getElementById('modalRefuseFee');
    const rGst = document.getElementById('modalRefuseGst');
    providerObj.fee = parseFloat(rFee ? rFee.value : 9.76) || 9.76;
    providerObj.gst = parseFloat(rGst ? rGst.value : 9.0) || 9.0;
  }

  if (isDefault) {
    providersList.forEach(p => {
      if (p.type === selectedModalType) p.isDefault = false;
    });
  }

  if (editingProviderId) {
    const idx = providersList.findIndex(p => p.id === editingProviderId);
    if (idx !== -1) providersList[idx] = providerObj;
  } else {
    providersList.push(providerObj);
  }

  const pModal = document.getElementById('providerModal');
  if (pModal) pModal.classList.add('hidden');
  await saveProvidersState();
});

// Cycle Day Steppers
const btnElecMinus = document.getElementById('btnElecCycleMinus');
if (btnElecMinus) btnElecMinus.addEventListener('click', () => {
  elecCycleStartDay = elecCycleStartDay <= 1 ? 31 : elecCycleStartDay - 1;
  updateCycleLabels();
  syncCycleToFirebase();
  renderHistory();
});

const btnElecPlus = document.getElementById('btnElecCyclePlus');
if (btnElecPlus) btnElecPlus.addEventListener('click', () => {
  elecCycleStartDay = elecCycleStartDay >= 31 ? 1 : elecCycleStartDay + 1;
  updateCycleLabels();
  syncCycleToFirebase();
  renderHistory();
});

const btnWaterMinus = document.getElementById('btnWaterCycleMinus');
if (btnWaterMinus) btnWaterMinus.addEventListener('click', () => {
  waterCycleStartDay = waterCycleStartDay <= 1 ? 31 : waterCycleStartDay - 1;
  updateCycleLabels();
  syncCycleToFirebase();
  renderHistory();
});

const btnWaterPlus = document.getElementById('btnWaterCyclePlus');
if (btnWaterPlus) btnWaterPlus.addEventListener('click', () => {
  waterCycleStartDay = waterCycleStartDay >= 31 ? 1 : waterCycleStartDay + 1;
  updateCycleLabels();
  syncCycleToFirebase();
  renderHistory();
});

// Tab Navigation
document.querySelectorAll('.tab-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    const type = btn.getAttribute('data-type');
    document.querySelectorAll('.tab-section').forEach(sec => sec.classList.add('hidden'));
    if (type === 'ELECTRICITY') document.getElementById('sectionElectricity').classList.remove('hidden');
    if (type === 'WATER') document.getElementById('sectionWater').classList.remove('hidden');
    if (type === 'RATES') document.getElementById('sectionRates').classList.remove('hidden');
    if (type === 'HISTORY') {
      document.getElementById('sectionHistory').classList.remove('hidden');
      renderHistory();
    }
  });
});

// Firebase Cloud Sync Helpers
async function syncReadingsToFirebase() {
  if (db && currentUser) {
    try {
      const { ref, set } = window.FirebaseSDK;
      await set(ref(db, `users/${currentUser.uid}/readings`), userReadings);
    } catch(e) { console.error('Failed syncing readings to cloud:', e); }
  }
}

async function syncProvidersToFirebase() {
  if (db && currentUser) {
    try {
      const { ref, set } = window.FirebaseSDK;
      await set(ref(db, `users/${currentUser.uid}/providers`), providersList);
    } catch(e) { console.error('Failed syncing providers to cloud:', e); }
  }
}

async function syncCycleToFirebase() {
  if (db && currentUser) {
    try {
      const { ref, set } = window.FirebaseSDK;
      await set(ref(db, `users/${currentUser.uid}/cycles`), {
        elecCycleStartDay,
        waterCycleStartDay
      });
    } catch(e) { console.error('Failed syncing cycles to cloud:', e); }
  }
}

// Save Readings
const btnSaveW = document.getElementById('btnSaveWater');
if (btnSaveW) btnSaveW.addEventListener('click', async () => {
  const waterPrevEl = document.getElementById('waterPrevInput');
  const waterCurrEl = document.getElementById('waterCurrInput');

  const est = calculateWaterEst();
  const prev = parseFloat(waterPrevEl ? waterPrevEl.value : 0) || 0;
  const curr = parseFloat(waterCurrEl ? waterCurrEl.value : 0) || 0;
  if (curr <= 0) { alert('Please enter a valid current reading.'); return; }

  const waterCycleInp = document.getElementById('waterCycleStartInput');
  const cycleDate = (waterCycleInp ? waterCycleInp.value : '') || getDefaultCycleStartDate('WATER');
  const activeWaterP = getActiveProvider('WATER');

  const item = {
    id: 'rd_' + Date.now(),
    type: 'WATER',
    providerName: activeWaterP.name,
    previousReading: parseFloat(prev.toFixed(3)),
    currentReading: parseFloat(curr.toFixed(3)),
    reading: parseFloat(curr.toFixed(3)),
    usage: parseFloat(est.usage.toFixed(3)),
    totalAmount: est.total,
    readingDate: Date.now(),
    timestamp: Date.now(),
    date: new Date().toISOString(),
    cycleStartDate: cycleDate,
    isCycleEnd: false
  };

  await saveAndSyncReading(item);
  if (waterPrevEl) waterPrevEl.value = curr.toFixed(3);
  if (waterCurrEl) waterCurrEl.value = '';
  alert('Water reading saved to cloud!');
});

const btnSaveE = document.getElementById('btnSaveElectricity');
if (btnSaveE) btnSaveE.addEventListener('click', async () => {
  const elecPrevEl = document.getElementById('elecPrevInput');
  const elecCurrEl = document.getElementById('elecCurrInput');

  const est = calculateElecEst();
  const prev = Math.round(parseFloat(elecPrevEl ? elecPrevEl.value : 0) || 0);
  const curr = Math.round(parseFloat(elecCurrEl ? elecCurrEl.value : 0) || 0);
  if (curr <= 0) { alert('Please enter a valid current reading.'); return; }

  const elecCycleInp = document.getElementById('elecCycleStartInput');
  const cycleDate = (elecCycleInp ? elecCycleInp.value : '') || getDefaultCycleStartDate('ELECTRICITY');
  const activeElecP = getActiveProvider('ELECTRICITY');

  const item = {
    id: 'rd_' + Date.now(),
    type: 'ELECTRICITY',
    providerName: activeElecP.name,
    previousReading: prev,
    currentReading: curr,
    reading: curr,
    usage: Math.round(est.usage),
    totalAmount: est.total,
    readingDate: Date.now(),
    timestamp: Date.now(),
    date: new Date().toISOString(),
    cycleStartDate: cycleDate,
    isCycleEnd: false
  };

  await saveAndSyncReading(item);
  if (elecPrevEl) elecPrevEl.value = curr.toString();
  if (elecCurrEl) elecCurrEl.value = '';
  alert('Electricity reading saved to cloud!');
});

async function saveAndSyncReading(item) {
  userReadings.push(item);
  rechainAndRecalculateReadings(item.type);
  await syncReadingsToFirebase();
  autofillLatestReadings();
  renderHistory();
}

// Modal State & Handlers for Detailed Breakdown
let activeBreakdownGroupKey = null;

function renderHistory() {
  const currentMonitorCard = document.getElementById('currentCycleMonitorCard');
  const historyList = document.getElementById('historyList');
  if (!currentMonitorCard || !historyList) return;

  const refuseP = getActiveProvider('REFUSE');
  const refuseFee = (refuseP.fee || 0) * (1 + ((refuseP.gst || 0) / 100));

  const cycleRanges = computeCycleAssignments(userReadings, elecCycleStartDay, waterCycleStartDay);
  const cycleGroups = {};

  userReadings.forEach(item => {
    const key = item._cycleKey || getCycleKey(item._cycleYear, item._cycleMonth);
    const range = (cycleRanges[item.type] && cycleRanges[item.type][key]) || '';

    if (!cycleGroups[key]) {
      cycleGroups[key] = {
        key: key,
        rangeStr: range,
        year: item._cycleYear,
        month: item._cycleMonth,
        elec: [],
        water: []
      };
    }

    if (item.type === 'ELECTRICITY') {
      cycleGroups[key].elec.push(item);
    } else if (item.type === 'WATER') {
      cycleGroups[key].water.push(item);
    }
  });

  // Intelligent Active Cycle Key Resolution
  let latestReadingCycleIdx = null;
  userReadings.forEach(item => {
    if (item._cycleYear !== undefined && item._cycleMonth !== undefined) {
      const idx = item._cycleYear * 12 + item._cycleMonth;
      if (latestReadingCycleIdx === null || idx > latestReadingCycleIdx) {
        latestReadingCycleIdx = idx;
      }
    }
  });

  const nowTime = Date.now();
  const nowDt = new Date();
  const cycleDay = waterCycleStartDay;
  let curY = nowDt.getFullYear();
  let curM = nowDt.getMonth();
  if (nowDt.getDate() >= cycleDay) {
    curM += 1;
    if (curM > 11) { curM = 0; curY += 1; }
  }
  let calendarCycleIdx = curY * 12 + curM;

  // If previous cycle closed early, advance calendar cycle
  const hasClosedEarly = userReadings.some(item => {
    if (!item.isCycleEnd) return false;
    const itemTime = item.readingDate || item.timestamp || 0;
    return item._cycleYear === curY && item._cycleMonth === curM && nowTime > itemTime;
  });

  if (hasClosedEarly) {
    calendarCycleIdx += 1;
  }

  // Active cycle being monitored is the latest ongoing cycle
  const activeIdx = latestReadingCycleIdx !== null 
    ? Math.max(latestReadingCycleIdx, calendarCycleIdx) 
    : calendarCycleIdx;

  const activeYear = Math.floor(activeIdx / 12);
  const activeMonth = activeIdx % 12;
  const currentMonthKey = getCycleKey(activeYear, activeMonth);

  if (!cycleGroups[currentMonthKey]) {
    cycleGroups[currentMonthKey] = {
      key: currentMonthKey,
      rangeStr: cycleRanges.WATER[currentMonthKey] || cycleRanges.ELECTRICITY[currentMonthKey] || '',
      year: activeYear,
      month: activeMonth,
      elec: [],
      water: []
    };
  }

  const currGroup = cycleGroups[currentMonthKey];
  const currElecTotal = currGroup.elec.reduce((s, x) => s + (x.totalAmount || 0), 0);
  const currWaterTotal = currGroup.water.reduce((s, x) => s + (x.totalAmount || 0), 0);
  const currCycleGrandTotal = currElecTotal + currWaterTotal + refuseFee;

  currentMonitorCard.innerHTML = `
    <div class="current-cycle-card" style="margin-bottom: 0;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
        <span style="font-weight:800; font-size:0.92rem; color:#0f172a;">Current Cycle Monitor</span>
        <span style="font-weight:700; font-size:0.78rem; color:#64748b;">${currentMonthKey}</span>
      </div>

      <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:8px; margin-bottom:14px; text-align:center;">
        <div class="cycle-metric-box">
          <div style="color:#d97706; font-size:0.75rem; font-weight:700;">⚡ Electricity</div>
          <div style="font-size:0.95rem; font-weight:800; color:#d97706; margin-top:2px;">S$${currElecTotal.toFixed(2)}</div>
        </div>
        <div class="cycle-metric-box">
          <div style="color:#0284c7; font-size:0.75rem; font-weight:700;">💧 Water</div>
          <div style="font-size:0.95rem; font-weight:800; color:#0284c7; margin-top:2px;">S$${currWaterTotal.toFixed(2)}</div>
        </div>
        <div class="cycle-metric-box">
          <div style="color:#475569; font-size:0.75rem; font-weight:700;">🗑️ Refuse</div>
          <div style="font-size:0.95rem; font-weight:800; color:#475569; margin-top:2px;">S$${refuseFee.toFixed(2)}</div>
        </div>
      </div>

      <div style="display:flex; justify-content:space-between; align-items:center; border-top:1px dashed #cbd5e1; padding-top:10px;">
        <span style="font-weight:700; font-size:0.85rem; color:#0f172a;">Estimated Cycle Total</span>
        <span style="font-weight:800; font-size:1.18rem; color:#0f172a;">S$${currCycleGrandTotal.toFixed(2)}</span>
      </div>
    </div>
  `;

  const sortedKeys = Object.keys(cycleGroups).sort((a, b) => {
    return (cycleGroups[b].year * 12 + cycleGroups[b].month) - (cycleGroups[a].year * 12 + cycleGroups[a].month);
  });

  const yearKeys = sortedKeys.slice(0, 12);

  let html = `
    <div style="display:flex; justify-content:space-between; align-items:center; margin:12px 0 10px 0;">
      <h3 style="font-size:0.92rem; font-weight:800; color:#0f172a;">Past Calculations History (1 Year)</h3>
      <span class="badge-cycle-info">Grouped: Cycle (⚡ ${elecCycleStartDay}th | 💧 ${waterCycleStartDay}th)</span>
    </div>
  `;

  if (yearKeys.length === 0) {
    html += `<p style="text-align:center; color:var(--text-muted); padding:16px; font-size:0.8rem;">No saved calculation logs found.</p>`;
  } else {
    html += yearKeys.map(key => {
      const g = cycleGroups[key];
      const elecTotal = g.elec.reduce((s, x) => s + (x.totalAmount || 0), 0);
      const elecUsage = g.elec.reduce((s, x) => s + (x.usage || 0), 0);
      
      const waterTotal = g.water.reduce((s, x) => s + (x.totalAmount || 0), 0);
      const waterUsage = g.water.reduce((s, x) => s + (x.usage || 0), 0);
      
      const periodGrandTotal = elecTotal + waterTotal + refuseFee;

      return `
        <div class="history-period-card">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:12px;">
            <div style="display:flex; align-items:center; gap:8px;">
              <span class="material-icons-round" style="color:#0f172a; font-size:22px;">format_list_bulleted</span>
              <div>
                <strong style="font-size:0.98rem; font-weight:800; color:#0f172a; display:block; line-height:1.2;">${g.key}</strong>
                <span style="font-size:0.7rem; color:#64748b; font-weight:600;">Billing Cycle Period</span>
              </div>
            </div>
            <div style="text-align:right;">
              <span style="font-size:0.68rem; color:#64748b; font-weight:700; display:block;">Total Period Bill</span>
              <strong style="font-size:1.05rem; font-weight:800; color:#0f172a;">S$${periodGrandTotal.toFixed(2)}</strong>
            </div>
          </div>

          <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-bottom:12px;">
            <div class="history-subcard-elec">
              <div style="font-weight:700; font-size:0.76rem; color:#d97706; display:flex; align-items:center; gap:4px;">⚡ Electricity</div>
              <div style="font-weight:800; font-size:0.92rem; color:#d97706; margin:4px 0 2px 0;">S$${elecTotal.toFixed(4)}</div>
              <div style="font-size:0.72rem; color:#0f172a; font-weight:700;">${Math.round(elecUsage)} kWh</div>
              <div style="font-size:0.68rem; color:#94a3b8; margin-top:2px;">${g.elec.length} entries</div>
            </div>

            <div class="history-subcard-water">
              <div style="font-weight:700; font-size:0.76rem; color:#0284c7; display:flex; align-items:center; gap:4px;">💧 Water</div>
              <div style="font-weight:800; font-size:0.92rem; color:#0284c7; margin:4px 0 2px 0;">S$${waterTotal.toFixed(4)}</div>
              <div style="font-size:0.72rem; color:#0f172a; font-weight:700;">${waterUsage.toFixed(3)} m³</div>
              <div style="font-size:0.68rem; color:#94a3b8; margin-top:2px;">${g.water.length} entries</div>
            </div>
          </div>

          <div style="display:flex; justify-content:space-between; align-items:center; padding:8px 0; border-top:1px solid #f1f5f9; margin-bottom:8px;">
            <span style="font-size:0.76rem; font-weight:700; color:#475569; display:flex; align-items:center; gap:6px;">
              🗑️ Refuse Collection Fee
            </span>
            <strong style="font-size:0.82rem; font-weight:800; color:#475569;">S$${refuseFee.toFixed(2)}</strong>
          </div>

          <button type="button" class="btn-see-history" onclick="window.openBreakdownModal('${g.key}')">
            ➔ See History
          </button>
        </div>
      `;
    }).join('');
  }

  historyList.innerHTML = html;
  autofillLatestReadings();
}

window.openBreakdownModal = function(groupKey) {
  activeBreakdownGroupKey = groupKey;
  renderBreakdownModalContent();
  const modal = document.getElementById('breakdownModal');
  if (modal) modal.classList.remove('hidden');
};

function renderBreakdownModalContent() {
  if (!activeBreakdownGroupKey) return;

  const refuseP = getActiveProvider('REFUSE');
  const refuseFee = (refuseP.fee || 0) * (1 + ((refuseP.gst || 0) / 100));

  const cycleRanges = computeCycleAssignments(userReadings, elecCycleStartDay, waterCycleStartDay);

  const items = userReadings.filter(item => {
    const key = item._cycleKey || getCycleKey(item._cycleYear, item._cycleMonth);
    return key === activeBreakdownGroupKey;
  });

  const elecItems = items
    .filter(x => x.type === 'ELECTRICITY')
    .sort((a, b) => (b.readingDate || b.timestamp || 0) - (a.readingDate || a.timestamp || 0));

  const waterItems = items
    .filter(x => x.type === 'WATER')
    .sort((a, b) => (b.readingDate || b.timestamp || 0) - (a.readingDate || a.timestamp || 0));

  const elecTotal = elecItems.reduce((s, x) => s + (x.totalAmount || 0), 0);
  const elecUsage = elecItems.reduce((s, x) => s + (x.usage || 0), 0);
  const waterTotal = waterItems.reduce((s, x) => s + (x.totalAmount || 0), 0);
  const waterUsage = waterItems.reduce((s, x) => s + (x.usage || 0), 0);

  const grandTotal = elecTotal + waterTotal + refuseFee;

  const elecRangeStr = (cycleRanges.ELECTRICITY && cycleRanges.ELECTRICITY[activeBreakdownGroupKey]) || '';
  const waterRangeStr = (cycleRanges.WATER && cycleRanges.WATER[activeBreakdownGroupKey]) || '';

  const titleEl = document.getElementById('breakdownTitle');
  if (titleEl) titleEl.innerText = activeBreakdownGroupKey.toUpperCase();

  const container = document.getElementById('breakdownContent');
  if (!container) return;

  const activeElecP = getActiveProvider('ELECTRICITY');
  const activeWaterP = getActiveProvider('WATER');

  container.innerHTML = `
    <!-- Combined Grand Total Banner -->
    <div style="background:#ffffff; border-radius:16px; padding:14px 16px; margin-bottom:14px; display:flex; justify-content:space-between; align-items:center; border:1px solid #e2e8f0; box-shadow:0 2px 8px rgba(0,0,0,0.04);">
      <div>
        <span style="font-size:0.72rem; color:#64748b; font-weight:700; display:block;">Combined Grand Total</span>
        <strong style="font-size:1.35rem; font-weight:800; color:#0f172a;">S$${grandTotal.toFixed(2)}</strong>
      </div>
      <span class="material-icons-round" style="color:#10b981; font-size:32px;">check_circle</span>
    </div>

    <!-- Electricity Details Card -->
    <div style="margin-bottom:14px;">
      <div style="font-size:0.82rem; font-weight:800; color:#d97706; margin-bottom:6px; display:flex; align-items:center; gap:4px;">
        ⚡ Electricity Details
      </div>
      <div style="background:#ffffff; border-radius:16px; padding:12px 14px; border:1px solid #e2e8f0; box-shadow:0 2px 8px rgba(0,0,0,0.04);">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
          <div style="display:flex; align-items:center; gap:8px;">
            <div style="background:#fef2f2; color:#d97706; width:32px; height:32px; border-radius:10px; display:flex; align-items:center; justify-content:center; font-weight:800;">⚡</div>
            <div>
              <strong style="font-size:0.82rem; font-weight:800; color:#d97706; display:block;">Electricity Compiled</strong>
              <span style="font-size:0.68rem; color:#64748b; font-weight:600;">${elecRangeStr}</span>
            </div>
          </div>
          <span style="background:#fef2f2; color:#d97706; font-size:0.68rem; font-weight:800; padding:3px 8px; border-radius:10px;">${elecItems.length} entries</span>
        </div>

        <div style="padding:8px 0; border-top:1px solid #f1f5f9; font-size:0.75rem;">
          <div style="margin-bottom:4px; color:#64748b; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">
            Providers: <strong style="color:#0f172a;">${elecItems[0]?.providerName || activeElecP.name}</strong>
          </div>
          <div style="display:flex; justify-content:space-between; align-items:center; color:#64748b;">
            <span>Total Usage: <strong style="color:#0f172a;">${Math.round(elecUsage)} kWh</strong></span>
            <span>Est. Bill: <strong style="color:#d97706;">S$${elecTotal.toFixed(4)}</strong></span>
          </div>
        </div>

        <div style="font-size:0.68rem; color:#94a3b8; font-style:italic; margin:4px 0 2px 0;">
          💡 Double-tap any entry to edit date, readings, or set Cycle End.
        </div>

        <div style="margin-top:6px; border-top:1px dashed #e2e8f0; padding-top:4px;">
          ${elecItems.length === 0 ? '<p style="font-size:0.72rem; color:#94a3b8; font-style:italic;">No electricity entries.</p>' : elecItems.map(item => `
            <div class="log-row-item" 
                 data-item-id="${item.id}"
                 onclick="window.handleRowTap('${item.id}')" 
                 ondblclick="window.openEditReadingModal('${item.id}')"
                 title="Double tap to edit">
              <div style="display:flex; align-items:center;">
                <span style="color:#0f172a; font-weight:700;">${formatDateDMY(item.readingDate || item.timestamp)}</span>
                <span style="color:#64748b; margin-left:6px;">(${Math.round(item.previousReading)} ➔ ${Math.round(item.currentReading)})</span>
                ${item.isCycleEnd ? '<span style="background:#fef3c7; color:#b45309; font-size:0.65rem; font-weight:800; padding:2px 6px; border-radius:6px; margin-left:6px;">🏁 Cycle End</span>' : ''}
              </div>
              <div style="display:flex; align-items:center; gap:8px;">
                <strong style="color:#d97706;">S$${(item.totalAmount || 0).toFixed(2)}</strong>
                <button type="button" onclick="event.stopPropagation(); window.deleteReadingItem('${item.id}')" style="background:none; border:none; color:#ef4444; cursor:pointer; padding:2px;">
                  <span class="material-icons-round" style="pointer-events:none; font-size:18px;">delete</span>
                </button>
              </div>
            </div>
          `).join('')}
        </div>
      </div>
    </div>

    <!-- Water Details Card -->
    <div style="margin-bottom:14px;">
      <div style="font-size:0.82rem; font-weight:800; color:#0284c7; margin-bottom:6px; display:flex; align-items:center; gap:4px;">
        💧 Water Details
      </div>
      <div style="background:#ffffff; border-radius:16px; padding:12px 14px; border:1px solid #e2e8f0; box-shadow:0 2px 8px rgba(0,0,0,0.04);">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
          <div style="display:flex; align-items:center; gap:8px;">
            <div style="background:#f0f9ff; color:#0284c7; width:32px; height:32px; border-radius:10px; display:flex; align-items:center; justify-content:center; font-weight:800;">💧</div>
            <div>
              <strong style="font-size:0.82rem; font-weight:800; color:#0284c7; display:block;">Water Compiled</strong>
              <span style="font-size:0.68rem; color:#64748b; font-weight:600;">${waterRangeStr}</span>
            </div>
          </div>
          <span style="background:#f0f9ff; color:#0284c7; font-size:0.68rem; font-weight:800; padding:3px 8px; border-radius:10px;">${waterItems.length} entries</span>
        </div>

        <div style="padding:8px 0; border-top:1px solid #f1f5f9; font-size:0.75rem;">
          <div style="margin-bottom:4px; color:#64748b; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">
            Providers: <strong style="color:#0f172a;">${waterItems[0]?.providerName || activeWaterP.name}</strong>
          </div>
          <div style="display:flex; justify-content:space-between; align-items:center; color:#64748b;">
            <span>Total Usage: <strong style="color:#0f172a;">${waterUsage.toFixed(3)} m³</strong></span>
            <span>Est. Bill: <strong style="color:#0284c7;">S$${waterTotal.toFixed(4)}</strong></span>
          </div>
        </div>

        <div style="font-size:0.68rem; color:#94a3b8; font-style:italic; margin:4px 0 2px 0;">
          💡 Double-tap any entry to edit date, readings, or set Cycle End.
        </div>

        <div style="margin-top:6px; border-top:1px dashed #e2e8f0; padding-top:4px;">
          ${waterItems.length === 0 ? '<p style="font-size:0.72rem; color:#94a3b8; font-style:italic;">No water entries.</p>' : waterItems.map(item => `
            <div class="log-row-item" 
                 data-item-id="${item.id}"
                 onclick="window.handleRowTap('${item.id}')" 
                 ondblclick="window.openEditReadingModal('${item.id}')"
                 title="Double tap to edit">
              <div style="display:flex; align-items:center;">
                <span style="color:#0f172a; font-weight:700;">${formatDateDMY(item.readingDate || item.timestamp)}</span>
                <span style="color:#64748b; margin-left:6px;">(${parseFloat(item.previousReading || 0).toFixed(3)} ➔ ${parseFloat(item.currentReading || 0).toFixed(3)})</span>
                ${item.isCycleEnd ? '<span style="background:#e0f2fe; color:#0284c7; font-size:0.65rem; font-weight:800; padding:2px 6px; border-radius:6px; margin-left:6px;">🏁 Cycle End</span>' : ''}
              </div>
              <div style="display:flex; align-items:center; gap:8px;">
                <strong style="color:#0284c7;">S$${(item.totalAmount || 0).toFixed(2)}</strong>
                <button type="button" onclick="event.stopPropagation(); window.deleteReadingItem('${item.id}')" style="background:none; border:none; color:#ef4444; cursor:pointer; padding:2px;">
                  <span class="material-icons-round" style="pointer-events:none; font-size:18px;">delete</span>
                </button>
              </div>
            </div>
          `).join('')}
        </div>
      </div>
    </div>

    <!-- Refuse Details Card -->
    <div style="margin-bottom:14px;">
      <div style="font-size:0.82rem; font-weight:800; color:#475569; margin-bottom:6px; display:flex; align-items:center; gap:4px;">
        🗑️ Refuse Collection Details
      </div>
      <div style="background:#ffffff; border-radius:16px; padding:12px 14px; border:1px solid #e2e8f0; box-shadow:0 2px 8px rgba(0,0,0,0.04); display:flex; justify-content:space-between; align-items:center;">
        <div>
          <strong style="font-size:0.82rem; font-weight:800; color:#0f172a; display:block;">Monthly Flat Charge</strong>
          <span style="font-size:0.68rem; color:#64748b;">Calculated based on active refuse provider rates</span>
        </div>
        <strong style="font-size:0.95rem; font-weight:800; color:#0f172a;">S$${refuseFee.toFixed(2)}</strong>
      </div>
    </div>
  `;
}

// Mobile Double-Tap Handler
let lastTapTimestamp = 0;
let lastTappedId = null;
window.handleRowTap = function(id) {
  const now = Date.now();
  if (lastTappedId === id && (now - lastTapTimestamp) < 400) {
    window.openEditReadingModal(id);
    lastTapTimestamp = 0;
    lastTappedId = null;
  } else {
    lastTapTimestamp = now;
    lastTappedId = id;
  }
};

// Double-Tap Edit Reading Dialog State & Dynamic Formatting
let editingReadingRecordId = null;
let currentEditingItemType = null;

const editCurrInput = document.getElementById('editReadingCurr');
if (editCurrInput) {
  editCurrInput.addEventListener('input', (e) => {
    if (currentEditingItemType === 'WATER') {
      handleWaterInput(e, editCurrInput);
    } else if (currentEditingItemType === 'ELECTRICITY') {
      let raw = editCurrInput.value.replace(/\D/g, '');
      if (raw.length > 8) raw = raw.slice(0, 8);
      editCurrInput.value = raw ? parseInt(raw, 10).toString() : '';
    }
  });
}

window.openEditReadingModal = function(id) {
  const item = userReadings.find(x => x.id === id);
  if (!item) return;

  editingReadingRecordId = id;
  currentEditingItemType = item.type;

  const dateInput = document.getElementById('editReadingDate');
  const prevInput = document.getElementById('editReadingPrev');
  const currInput = document.getElementById('editReadingCurr');
  const prevLabel = document.getElementById('editReadingPrevLabel');
  const currLabel = document.getElementById('editReadingCurrLabel');
  const isCycleEndCheck = document.getElementById('editReadingIsCycleEnd');

  const unit = item.type === 'ELECTRICITY' ? 'kWh' : 'm³';
  if (prevLabel) prevLabel.innerText = `Previous Reading (${unit})`;
  if (currLabel) currLabel.innerText = `Current Reading (${unit})`;

  if (currInput) {
    currInput.placeholder = item.type === 'ELECTRICITY' ? 'e.g. 1423' : 'e.g. 1234.567';
  }

  if (dateInput) {
    dateInput.value = formatDateYMD(item.readingDate || item.timestamp);
  }

  if (prevInput) {
    prevInput.value = item.type === 'ELECTRICITY' 
      ? Math.round(item.previousReading || 0).toString() 
      : parseFloat(item.previousReading || 0).toFixed(3);
  }

  if (currInput) {
    currInput.value = item.type === 'ELECTRICITY' 
      ? Math.round(item.currentReading || 0).toString() 
      : parseFloat(item.currentReading || 0).toFixed(3);
  }

  if (isCycleEndCheck) {
    isCycleEndCheck.checked = !!item.isCycleEnd;
  }

  const modal = document.getElementById('editReadingModal');
  if (modal) modal.classList.remove('hidden');
};

window.closeEditReadingModal = function() {
  editingReadingRecordId = null;
  currentEditingItemType = null;
  const modal = document.getElementById('editReadingModal');
  if (modal) modal.classList.add('hidden');
};

const btnSaveEdited = document.getElementById('btnSaveEditedReading');
if (btnSaveEdited) {
  btnSaveEdited.addEventListener('click', async () => {
    if (!editingReadingRecordId) return;

    const item = userReadings.find(x => x.id === editingReadingRecordId);
    if (!item) return;

    const dateInput = document.getElementById('editReadingDate');
    const currInput = document.getElementById('editReadingCurr');
    const isCycleEndCheck = document.getElementById('editReadingIsCycleEnd');

    const newDateStr = dateInput ? dateInput.value : '';
    const newCurrVal = parseFloat(currInput ? currInput.value : 0) || 0;

    if (newCurrVal <= 0) {
      alert('Please enter a valid current reading.');
      return;
    }

    if (newDateStr) {
      const parts = newDateStr.split('-');
      const parsedDate = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10), 12, 0, 0);
      item.readingDate = parsedDate.getTime();
      item.timestamp = parsedDate.getTime();
      item.date = parsedDate.toISOString();
    }

    if (item.type === 'ELECTRICITY') {
      item.currentReading = Math.round(newCurrVal);
      item.reading = Math.round(newCurrVal);
    } else {
      item.currentReading = parseFloat(newCurrVal.toFixed(3));
      item.reading = parseFloat(newCurrVal.toFixed(3));
    }

    // Save cycle end checkbox state
    item.isCycleEnd = isCycleEndCheck ? isCycleEndCheck.checked : false;

    rechainAndRecalculateReadings(item.type);
    await syncReadingsToFirebase();
    window.closeEditReadingModal();
    renderHistory();
    renderBreakdownModalContent();
    autofillLatestReadings();
  });
}

// Delete Reading Log with Automatic Recalculation & Rechaining
window.deleteReadingItem = async function(id) {
  if (!confirm('Delete this reading entry?')) return;
  const itemToDelete = userReadings.find(x => x.id === id);
  const type = itemToDelete ? itemToDelete.type : null;

  userReadings = userReadings.filter(x => x.id !== id);

  if (type) {
    rechainAndRecalculateReadings(type);
  }

  await syncReadingsToFirebase();
  renderHistory();
  renderBreakdownModalContent();
  autofillLatestReadings();
};

window.closeBreakdownModal = function() {
  const modal = document.getElementById('breakdownModal');
  if (modal) modal.classList.add('hidden');
};

// Delegated Provider Action Handlers
document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  
  const action = btn.getAttribute('data-action');
  const id = btn.getAttribute('data-id');

  if (action === 'edit-provider') {
    e.preventDefault();
    const p = providersList.find(x => x.id === id);
    if (p) openModalForProvider(p);
  } else if (action === 'delete-provider') {
    e.preventDefault();
    if (confirm('Are you sure you want to delete this provider?')) {
      providersList = providersList.filter(x => x.id !== id);
      saveProvidersState();
    }
  }
});

// Default Firebase Config
const defaultFirebaseConfig = {
  apiKey: "AIzaSyD7ILTXVKJ2Cd1KYALBHhllipzXNJqmG0c",
  authDomain: "utility-reading.firebaseapp.com",
  databaseURL: "https://utility-reading-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "utility-reading",
  storageBucket: "utility-reading.firebasestorage.app",
  messagingSenderId: "361617071162",
  appId: "1:361617071162:web:9619065ad4e76407efa903"
};

let readingsUnsub = null;
let providersUnsub = null;
let cycleUnsub = null;

initFirebase(defaultFirebaseConfig);

function initFirebase(cfg) {
  try {
    if (!window.FirebaseSDK) return false;
    const { initializeApp, getAuth, getDatabase, onAuthStateChanged, getRedirectResult, ref, onValue } = window.FirebaseSDK;
    const app = initializeApp(cfg);
    auth = getAuth(app);
    db = getDatabase(app);

    if (getRedirectResult) {
      getRedirectResult(auth).catch(err => console.warn('Redirect auth result:', err));
    }

    onAuthStateChanged(auth, (user) => {
      currentUser = user;
      const mainHeader = document.getElementById('mainHeader');
      const authLanding = document.getElementById('authLandingScreen');
      const mainContainer = document.getElementById('mainContainer');

      if (user) {
        if (mainHeader) mainHeader.classList.remove('hidden');
        if (authLanding) authLanding.classList.add('hidden');
        if (mainContainer) mainContainer.classList.remove('hidden');

        const userAvatar = document.getElementById('userAvatar');
        if (userAvatar) userAvatar.src = user.photoURL || 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="100" fill="%23f1f5f9"/><path d="M220 120 C220 120 130 240 130 310 A90 90 0 0 0 310 310 C310 240 220 120 220 120 Z" fill="%230284c7"/><path d="M310 110 L215 250 L270 250 L190 400 L310 230 L255 230 Z" fill="%23f59e0b"/></svg>';
        
        const syncStatusBanner = document.getElementById('syncStatusBanner');
        if (syncStatusBanner) {
          syncStatusBanner.innerHTML = `<span style="color:#10b981; font-weight:700; display:flex; align-items:center; gap:6px;"><span class="material-icons-round" style="font-size:16px;">cloud_done</span> Cloud Database Active (${user.email || user.displayName || 'Google Account'})</span>`;
        }

        // Live Cloud Listener for Readings
        const userReadingsRef = ref(db, `users/${user.uid}/readings`);
        if (readingsUnsub) readingsUnsub();
        readingsUnsub = onValue(userReadingsRef, (snapshot) => {
          if (snapshot.exists()) {
            const data = snapshot.val();
            userReadings = Array.isArray(data) ? data : Object.entries(data).map(([id, val]) => ({ id, ...val }));
          } else {
            userReadings = [];
          }
          renderHistory();
          autofillLatestReadings();
        });

        // Live Cloud Listener for Providers & Rates
        const userProvidersRef = ref(db, `users/${user.uid}/providers`);
        if (providersUnsub) providersUnsub();
        providersUnsub = onValue(userProvidersRef, (snapshot) => {
          if (snapshot.exists()) {
            const data = snapshot.val();
            providersList = Array.isArray(data) ? data : Object.values(data);
          } else {
            providersList = [];
          }
          renderProviders();
          updateRateLabels();
          calculateWaterEst();
          calculateElecEst();
        });

        // Live Cloud Listener for Billing Cycles
        const userCycleRef = ref(db, `users/${user.uid}/cycles`);
        if (cycleUnsub) cycleUnsub();
        cycleUnsub = onValue(userCycleRef, (snapshot) => {
          if (snapshot.exists()) {
            const cyclesData = snapshot.val();
            if (cyclesData) {
              if (cyclesData.elecCycleStartDay) elecCycleStartDay = cyclesData.elecCycleStartDay;
              if (cyclesData.waterCycleStartDay) waterCycleStartDay = cyclesData.waterCycleStartDay;
              updateCycleLabels();
            }
          } else {
            syncCycleToFirebase();
          }
        });

      } else {
        if (mainHeader) mainHeader.classList.add('hidden');
        if (authLanding) authLanding.classList.remove('hidden');
        if (mainContainer) mainContainer.classList.add('hidden');

        userReadings = [];
        providersList = [];
        renderHistory();
        autofillLatestReadings();
        renderProviders();
        updateRateLabels();
      }
    });
    return true;
  } catch (err) {
    console.error('Firebase init error:', err);
    return false;
  }
}

const performGoogleLogin = async () => {
  if (!window.FirebaseSDK) return alert("Firebase SDK loading...");
  try {
    const { GoogleAuthProvider, signInWithPopup } = window.FirebaseSDK;
    const provider = new GoogleAuthProvider();
    await signInWithPopup(auth, provider);
  } catch (e) {
    alert('Sign in note: ' + (e.message || 'Authentication error.'));
  }
};

const btnMainLogin = document.getElementById('btnMainLogin');
if (btnMainLogin) btnMainLogin.addEventListener('click', performGoogleLogin);

window.handleLogout = async function() {
  if (readingsUnsub) { try { readingsUnsub(); } catch(e){} readingsUnsub = null; }
  if (providersUnsub) { try { providersUnsub(); } catch(e){} providersUnsub = null; }
  if (cycleUnsub) { try { cycleUnsub(); } catch(e){} cycleUnsub = null; }

  if (window.FirebaseSDK) {
    try {
      if (!auth) auth = window.FirebaseSDK.getAuth();
      if (auth) await window.FirebaseSDK.signOut(auth);
    } catch(e) { console.error('Logout error:', e); }
  }

  currentUser = null;
  const mainHeader = document.getElementById('mainHeader');
  const authLanding = document.getElementById('authLandingScreen');
  const mainContainer = document.getElementById('mainContainer');
  if (mainHeader) mainHeader.classList.add('hidden');
  if (authLanding) authLanding.classList.remove('hidden');
  if (mainContainer) mainContainer.classList.add('hidden');

  userReadings = [];
  providersList = [];
  renderHistory();
  autofillLatestReadings();
  renderProviders();
  updateRateLabels();
};

const btnLogout = document.getElementById('btnLogout');
if (btnLogout) {
  btnLogout.addEventListener('click', (e) => {
    e.preventDefault();
    window.handleLogout();
  });
}
