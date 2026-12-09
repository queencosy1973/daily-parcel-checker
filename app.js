/**
 * QueenCosy Daily Outgoing Parcel Checking System - Core Application
 * Translates and enhances Google Sheet logic:
 * - Tab 1: สรุปรายวัน (9 KPIs & Real-time Delivery Progress)
 * - Tab 2: รายการที่ต้องส่ง (Outgoing Orders with Auto-matching)
 * - Tab 3: รายการสแกน (Barcode Gun & Mobile Camera Scanner with Real-time Sync)
 */

(function () {
  'use strict';

  // Application State
  const state = {
    activeTab: 'tab-summary',
    viewMode: 'day', // 'day', 'week', or 'month'
    activeDate: getTodayString(),
    activeWeekStart: getWeekStartString(getTodayString()), // Monday YYYY-MM-DD
    activeMonth: getTodayString().substring(0, 7), // 'YYYY-MM'
    orders: [],
    scans: [],
    masterPool: [], // Master Pre-order & Backlog lookup pool (from hidden Excel rows)
    pairings: [],
    adminPin: '1973',
    adminUnlocked: false,
    weeklyOrders: [],
    weeklyScans: [],
    weeklySummary: null,
    monthlyOrders: [], // consolidated deduplicated monthly orders with dispatch info
    monthlyScans: [],  // all monthly scans
    scannerName: 'เจ้าหน้าที่คลัง',
    currentFilter: 'all', // 'all', 'missing', 'scanned', 'extra', 'issues'
    orderTypeFilter: 'all', // 'all' | 'ready' (ไม่พรีออเดอร์) | 'preorder'
    searchQuery: '',
    carrierFilter: 'all',
    mobileScannerActive: false,
    scanMode: 'DISPATCH' // 'DISPATCH' (ยิงขึ้นรถปกติ) | 'PULLBACK' (ยิงดึงของลง/ยกเลิกกลางทาง)
  };

  function getTodayString() {
    const d = new Date();
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  function getThisMonthString() {
    return getTodayString().substring(0, 7);
  }

  function addDaysToDateString(isoStr, days) {
    const parts = (isoStr || getTodayString()).split('-').map(Number);
    const d = new Date(parts[0], (parts[1] || 1) - 1, (parts[2] || 1) + days);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function getWeekStartString(isoStr) {
    const parts = (isoStr || getTodayString()).split('-').map(Number);
    const d = new Date(parts[0], (parts[1] || 1) - 1, parts[2] || 1);
    const day = d.getDay(); // 0=Sun, 1=Mon..6=Sat
    const diff = day === 0 ? -6 : (1 - day); // Snap to Monday
    d.setDate(d.getDate() + diff);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function formatThaiWeekRange(mondayIso) {
    const start = mondayIso || getWeekStartString(getTodayString());
    const end = addDaysToDateString(start, 6);
    const sp = start.split('-').map(Number);
    const ep = end.split('-').map(Number);
    const sTxt = `${sp[2]} ${THAI_MONTHS_SHORT[sp[1] - 1] || ''}`;
    const eTxt = `${ep[2]} ${THAI_MONTHS_SHORT[ep[1] - 1] || ''} ${ep[0] + 543}`;
    return `จ. ${sTxt} – อา. ${eTxt}`;
  }

  function formatThaiMonth(ym) {
    if (!ym) return '';
    const parts = ym.split('-');
    if (parts.length < 2) return ym;
    const y = parseInt(parts[0], 10);
    const m = parseInt(parts[1], 10);
    const thaiMonths = [
      'มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน',
      'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม'
    ];
    return `${thaiMonths[m - 1] || ''} ${y + 543}`;
  }

  function adjustMonth(currentYm, offset) {
    if (!currentYm) return getThisMonthString();
    const [year, month] = currentYm.split('-').map(Number);
    const d = new Date(year, month - 1 + offset, 1);
    const ny = d.getFullYear();
    const nm = String(d.getMonth() + 1).padStart(2, '0');
    return `${ny}-${nm}`;
  }

  function normalizeTracking(str) {
    if (!str) return '';
    // Strip all spaces, non-breaking spaces (char 160), control chars, and uppercase
    return String(str)
      .replace(/[\s\u00A0\u200B-\u200D\uFEFF]/g, '')
      .toUpperCase();
  }

  function extractTrackings(raw) {
    if (!raw) return [];
    // 1. Try splitting by any whitespace (spaces, tabs, newlines), commas, or semicolons
    let tokens = String(raw)
      .split(/[\s,;\t\r\n\u00A0\u200B-\u200D\uFEFF]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    if (tokens.length > 1) return tokens;

    // 2. Fallback: If single string but contains multiple concatenated barcodes (e.g. 24+ chars)
    const singleStr = tokens[0] || String(raw).trim();
    if (singleStr.length >= 24) {
      const matched = singleStr.match(/(?:66\d{12}|TH[A-Z0-9]{10,14}|[A-Z0-9]{14,18})/gi);
      if (matched && matched.length > 1) return matched;
      if (/^\d+$/.test(singleStr) && singleStr.length % 14 === 0) {
        const chunks = [];
        for (let i = 0; i < singleStr.length; i += 14) {
          chunks.push(singleStr.substring(i, i + 14));
        }
        return chunks;
      }
    }
    return tokens;
  }

  // DOM Elements Helper
  const $ = (id) => document.getElementById(id);

  // Initialize Application
  window.addEventListener('DOMContentLoaded', () => {
    initApp();
  });

  function initApp() {
    // 1. Load saved data from localStorage (with auto-deduplication)
    const rawLocalOrders = SyncService.getLocalOrders();
    state.orders = typeof SyncService.deduplicateOrderArray === 'function' ? SyncService.deduplicateOrderArray(rawLocalOrders) : rawLocalOrders;
    state.scans = SyncService.getLocalScans();
    if (typeof SyncService.getLocalPairings === 'function') {
      const lp = SyncService.getLocalPairings();
      state.pairings = lp.pairings || [];
      state.adminPin = lp.adminPin || '1973';
    }

    // Resiliently hydrate from IndexedDB ONLY if localStorage was completely empty
    if (typeof SyncService.idbGet === 'function') {
      if (!state.orders || state.orders.length === 0) {
        SyncService.idbGet('orders').then((idbOrders) => {
          if ((!state.orders || state.orders.length === 0) && Array.isArray(idbOrders) && idbOrders.length > 0) {
            state.orders = typeof SyncService.deduplicateOrderArray === 'function' ? SyncService.deduplicateOrderArray(idbOrders) : idbOrders;
            reconcileScansAndOrders();
            renderAll();
          }
        }).catch(() => {});
      }

      if (!state.scans || state.scans.length === 0) {
        SyncService.idbGet('scans').then((idbScans) => {
          if ((!state.scans || state.scans.length === 0) && Array.isArray(idbScans) && idbScans.length > 0) {
            state.scans = idbScans;
            reconcileScansAndOrders();
            renderAll();
          }
        }).catch(() => {});
      }
    }

    // Auto-repair any bundled/multi-line scans from past paste/batch inputs
    repairBundledScans();

    // Auto-heal orders that were erroneously assigned 2026-09-18 from TikTok RTS Time
    let ordersRepaired = 0;
    state.orders.forEach((o) => {
      if (o.shipDate === '2026-09-18' && (o.carrier === 'BEST Express' || (o.cleanTracking && o.cleanTracking.startsWith('6677')))) {
        o.shipDate = '2026-09-25';
        ordersRepaired++;
      }
    });
    if (ordersRepaired > 0) {
      SyncService.saveLocalOrders(state.orders);
    }

    const cfg = SyncService.getConfig();
    if (cfg.scannerName) {
      state.scannerName = cfg.scannerName;
      if ($('input-scanner-name')) $('input-scanner-name').value = state.scannerName;
      if ($('input-mobile-scanner-name')) $('input-mobile-scanner-name').value = state.scannerName;
    }

    // Set default date input
    if ($('selected-date')) {
      $('selected-date').value = state.activeDate;
    }

    // 2. Initialize Realtime Sync Callbacks
    SyncService.init({
      onRemoteScan: (remoteScan) => {
        handleRemoteScan(remoteScan);
      },
      onRemoteScans: (remoteScans) => {
        handleRemoteScansBatch(remoteScans);
      },
      onRemoteOrders: (remoteOrders) => {
        handleRemoteOrdersBatch(remoteOrders);
      },
      onRemotePairings: (remotePairings) => {
        if (Array.isArray(remotePairings)) {
          state.pairings = remotePairings;
          if (typeof SyncService.saveLocalPairings === 'function') {
            SyncService.saveLocalPairings(state.pairings, state.adminPin);
          }
          reconcileScansAndOrders();
          renderAll();
        }
      },
      onSyncStatus: (status) => {
        updateCloudSyncStatusUi(status);
      }
    });

    // Run Initial Reconciliation in case orders or scans were imported previously
    reconcileScansAndOrders();

    // 3. Setup Event Listeners
    setupTabs();
    setupDateControls();
    setupMonthControls();
    setupBarcodeGunInput();
    setupCameraButtons();
    setupImportModal();
    setupExportButton();
    setupSampleDataButton();
    setupClearButton();
    setupQrConnectModal();
    setupFilters();
    setupReMatchButton();
    setupOrderActionModal();
    setupCloudSyncControls();
    setupDailyReportControls();
    setupDesktopPairModal();

    // 4. Check if Mobile View requested via URL hash
    if (window.location.hash === '#scanner' || window.innerWidth < 768) {
      switchTab('tab-scan');
    }

    // 5. Initial Render
    renderAll();
    lucide.createIcons();

    // 6. Initial Cloud Sync & Automatic Periodic Cloud Polling (Every 25s)
    syncWithCloud(false);
    setInterval(() => {
      syncWithCloud(false);
    }, 25000);
  }

  // =========================================================================
  // TAB NAVIGATION & UI SWITCHING
  // =========================================================================
  function setupTabs() {
    const tabs = document.querySelectorAll('.tab-button');
    tabs.forEach((tab) => {
      tab.addEventListener('click', (e) => {
        const target = tab.dataset.tab;
        switchTab(target);
      });
    });
  }

  function switchTab(tabId) {
    state.activeTab = tabId;

    // Update Tab Buttons
    document.querySelectorAll('.tab-button').forEach((btn) => {
      if (btn.dataset.tab === tabId) {
        btn.classList.add('active');
      } else {
        btn.classList.remove('active');
      }
    });

    // Show/Hide Sections
    ['tab-summary', 'tab-orders', 'tab-scan'].forEach((id) => {
      const el = $(id);
      if (el) {
        if (id === tabId) {
          el.classList.remove('hidden');
        } else {
          el.classList.add('hidden');
        }
      }
    });

    // Ensure correct summary sub-view (daily vs weekly vs monthly) is shown when on tab-summary
    if (tabId === 'tab-summary') {
      const summaryDaily = $('summary-daily-view');
      const summaryWeekly = $('summary-weekly-view');
      const summaryMonthly = $('summary-monthly-view');
      if (summaryDaily) summaryDaily.classList.toggle('hidden', state.viewMode !== 'day');
      if (summaryWeekly) summaryWeekly.classList.toggle('hidden', state.viewMode !== 'week');
      if (summaryMonthly) summaryMonthly.classList.toggle('hidden', state.viewMode !== 'month');
    }

    // Focus Gun Input if on scan tab
    if (tabId === 'tab-scan') {
      const gunInput = $('input-barcode-gun');
      if (gunInput) {
        setTimeout(() => gunInput.focus(), 150);
      }
    } else {
      // If leaving scan tab, stop camera
      if (CameraScanner.isRunning()) {
        CameraScanner.stop();
        updateCameraButtons(false);
      }
    }

    lucide.createIcons();
  }

  function setupDateControls() {
    const dateInput = $('selected-date');
    if (dateInput) {
      dateInput.addEventListener('change', (e) => {
        state.activeDate = e.target.value || getTodayString();
        renderAll();
        syncWithCloud(false);
      });
    }

    const btnPrev = $('btn-prev-date');
    const btnNext = $('btn-next-date');
    const btnToday = $('btn-today-date');

    if (btnPrev) {
      btnPrev.addEventListener('click', () => {
        const d = new Date(state.activeDate);
        d.setDate(d.getDate() - 1);
        state.activeDate = formatDate(d);
        if (dateInput) dateInput.value = state.activeDate;
        renderAll();
        syncWithCloud(false);
      });
    }

    if (btnNext) {
      btnNext.addEventListener('click', () => {
        const d = new Date(state.activeDate);
        d.setDate(d.getDate() + 1);
        state.activeDate = formatDate(d);
        if (dateInput) dateInput.value = state.activeDate;
        renderAll();
        syncWithCloud(false);
      });
    }

    if (btnToday) {
      btnToday.addEventListener('click', () => {
        state.activeDate = getTodayString();
        if (dateInput) dateInput.value = state.activeDate;
        renderAll();
        syncWithCloud(false);
      });
    }
  }

  function formatDate(d) {
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  function setupMonthControls() {
    const monthInput = $('selected-month');
    if (monthInput) {
      monthInput.value = state.activeMonth;
      monthInput.addEventListener('change', (e) => {
        state.activeMonth = e.target.value || getThisMonthString();
        loadAndRenderMonthlyData();
      });
    }

    const btnPrev = $('btn-prev-month');
    const btnNext = $('btn-next-month');
    const btnThisMonth = $('btn-this-month');

    if (btnPrev) {
      btnPrev.addEventListener('click', () => {
        state.activeMonth = adjustMonth(state.activeMonth, -1);
        if (monthInput) monthInput.value = state.activeMonth;
        loadAndRenderMonthlyData();
      });
    }

    if (btnNext) {
      btnNext.addEventListener('click', () => {
        state.activeMonth = adjustMonth(state.activeMonth, 1);
        if (monthInput) monthInput.value = state.activeMonth;
        loadAndRenderMonthlyData();
      });
    }

    if (btnThisMonth) {
      btnThisMonth.addEventListener('click', () => {
        state.activeMonth = getThisMonthString();
        if (monthInput) monthInput.value = state.activeMonth;
        loadAndRenderMonthlyData();
      });
    }

    const btnModeDay = $('btn-mode-day');
    const btnModeWeek = $('btn-mode-week');
    const btnModeMonth = $('btn-mode-month');

    if (btnModeDay) {
      btnModeDay.addEventListener('click', () => switchViewMode('day'));
    }
    if (btnModeWeek) {
      btnModeWeek.addEventListener('click', () => switchViewMode('week'));
    }
    if (btnModeMonth) {
      btnModeMonth.addEventListener('click', () => switchViewMode('month'));
    }

    setupWeekControls();
  }

  function updateWeekBadge() {
    if ($('selected-week-start')) $('selected-week-start').value = state.activeWeekStart;
    if ($('selected-week-label')) $('selected-week-label').textContent = formatThaiWeekRange(state.activeWeekStart);
  }

  function setupWeekControls() {
    updateWeekBadge();
    const weekInput = $('selected-week-start');
    if (weekInput) {
      weekInput.addEventListener('change', (e) => {
        state.activeWeekStart = getWeekStartString(e.target.value || getTodayString());
        updateWeekBadge();
        loadAndRenderWeeklyData();
      });
    }
    $('btn-prev-week')?.addEventListener('click', () => {
      state.activeWeekStart = addDaysToDateString(state.activeWeekStart, -7);
      updateWeekBadge();
      loadAndRenderWeeklyData();
    });
    $('btn-next-week')?.addEventListener('click', () => {
      state.activeWeekStart = addDaysToDateString(state.activeWeekStart, 7);
      updateWeekBadge();
      loadAndRenderWeeklyData();
    });
    $('btn-this-week')?.addEventListener('click', () => {
      state.activeWeekStart = getWeekStartString(getTodayString());
      updateWeekBadge();
      loadAndRenderWeeklyData();
    });
    $('btn-weekly-export-quick')?.addEventListener('click', () => exportWeeklyToExcel());
    $('card-weekly-planned')?.addEventListener('click', () => jumpToDailyOrdersFilter('all'));
    $('card-weekly-matched')?.addEventListener('click', () => jumpToDailyOrdersFilter('scanned'));
    $('card-weekly-backlog')?.addEventListener('click', () => jumpToDailyOrdersFilter('missing'));
  }

  function switchViewMode(mode) {
    if (state.viewMode === mode) return;
    state.viewMode = mode;

    const btnDay = $('btn-mode-day');
    const btnWeek = $('btn-mode-week');
    const btnMonth = $('btn-mode-month');
    const containerDaily = $('container-date-daily');
    const containerWeekly = $('container-date-weekly');
    const containerMonthly = $('container-date-monthly');
    const summaryDaily = $('summary-daily-view');
    const summaryWeekly = $('summary-weekly-view');
    const summaryMonthly = $('summary-monthly-view');
    const thOrderDate = $('th-order-date');
    const thScanDate = $('th-scan-date');
    const btnExport = $('btn-export-excel');

    const inactiveCls = 'px-2.5 py-1 rounded-lg text-slate-600 hover:text-slate-900 transition flex items-center gap-1.5 cursor-pointer';
    if (btnDay) btnDay.className = mode === 'day' ? 'px-2.5 py-1 rounded-lg bg-white text-emerald-800 shadow-2xs transition flex items-center gap-1.5 cursor-pointer' : inactiveCls;
    if (btnWeek) btnWeek.className = mode === 'week' ? 'px-2.5 py-1 rounded-lg bg-white text-teal-800 shadow-2xs transition flex items-center gap-1.5 cursor-pointer' : inactiveCls;
    if (btnMonth) btnMonth.className = mode === 'month' ? 'px-2.5 py-1 rounded-lg bg-white text-indigo-800 shadow-2xs transition flex items-center gap-1.5 cursor-pointer' : inactiveCls;

    if (containerDaily) containerDaily.classList.toggle('hidden', mode !== 'day');
    if (containerWeekly) containerWeekly.classList.toggle('hidden', mode !== 'week');
    if (containerMonthly) containerMonthly.classList.toggle('hidden', mode !== 'month');
    if (summaryDaily) summaryDaily.classList.toggle('hidden', mode !== 'day');
    if (summaryWeekly) summaryWeekly.classList.toggle('hidden', mode !== 'week');
    if (summaryMonthly) summaryMonthly.classList.toggle('hidden', mode !== 'month');

    const showDateCols = mode === 'week' || mode === 'month';
    if (thOrderDate) thOrderDate.classList.toggle('hidden', !showDateCols);
    if (thScanDate) thScanDate.classList.toggle('hidden', !showDateCols);

    const tabSummary = document.querySelector('.tab-button[data-tab="tab-summary"]');
    const tabOrders = document.querySelector('.tab-button[data-tab="tab-orders"]');

    if (mode === 'day') {
      if (btnExport) btnExport.innerHTML = '<i data-lucide="download" class="w-3.5 h-3.5"></i> ส่งออก Excel';
      if (tabSummary) tabSummary.innerHTML = '<i data-lucide="layout-dashboard" class="w-4 h-4 text-emerald-600"></i> แท็บ 1: สรุปรายวัน (KPIs)';
      if (tabOrders) tabOrders.innerHTML = '<i data-lucide="package" class="w-4 h-4 text-blue-600"></i> แท็บ 2: รายการที่ต้องส่ง (คำสั่งซื้อ)';
      renderAll();
      syncWithCloud(false);
    } else if (mode === 'week') {
      if (btnExport) btnExport.innerHTML = '<i data-lucide="download" class="w-3.5 h-3.5"></i> ส่งออก Excel รายสัปดาห์';
      if (tabSummary) tabSummary.innerHTML = '<i data-lucide="layout-dashboard" class="w-4 h-4 text-teal-600"></i> แท็บ 1: สรุปรายสัปดาห์ (Weekly Audit)';
      if (tabOrders) tabOrders.innerHTML = '<i data-lucide="package" class="w-4 h-4 text-teal-600"></i> แท็บ 2: ออเดอร์ทั้งสัปดาห์ & ค้างส่ง';
      updateWeekBadge();
      loadAndRenderWeeklyData();
    } else {
      if (btnExport) btnExport.innerHTML = '<i data-lucide="download" class="w-3.5 h-3.5"></i> ส่งออก Excel รายเดือน';
      if (tabSummary) tabSummary.innerHTML = '<i data-lucide="layout-dashboard" class="w-4 h-4 text-indigo-600"></i> แท็บ 1: สรุปรายเดือน (Monthly KPIs)';
      if (tabOrders) tabOrders.innerHTML = '<i data-lucide="package" class="w-4 h-4 text-indigo-600"></i> แท็บ 2: ออเดอร์ทั้งเดือน & Backlog';
      loadAndRenderMonthlyData();
    }

    lucide.createIcons();
  }

  function isPreOrderOrder(o) {
    if (!o) return false;
    const ot = String(o.orderType || '').trim().toLowerCase();
    const notes = String(o.notes || '').trim().toLowerCase();
    if (ot.includes('pre') || ot.includes('พรี') || notes.includes('pre-order') || notes.includes('พรีออเดอร์')) {
      return true;
    }
    if (ot === 'normal' || ot.includes('ปกติ') || ot.includes('ทั่วไป') || ot.includes('พร้อมส่ง')) {
      return false;
    }
    // Fallback heuristic for older synced dates without orderType column
    const sku = String(o.sku || '').toLowerCase();
    if (/(cs2|cs3|bs2|bs3|\bcu\b|หมอน|ผ้าคลุม|ปลอก|สตูล|อะไหล่|ขาโซฟา)/.test(sku)) {
      return false;
    }
    if (/(rcs|rss|rch|rcn|rcw|ln3|lu3|mnh|mnn|โซฟาเบด|ตัวแอล)/.test(sku)) {
      return true;
    }
    return false;
  }

  function matchesOrderTypeFilter(o) {
    if (state.orderTypeFilter === 'ready') return !isPreOrderOrder(o);
    if (state.orderTypeFilter === 'preorder') return isPreOrderOrder(o);
    return true;
  }

  function getOrderTypeFilterLabel() {
    if (state.orderTypeFilter === 'ready') return 'งานพร้อมส่ง (CS/BS/อื่นๆ)';
    if (state.orderTypeFilter === 'preorder') return 'พรีฯ ครบกำหนดส่งวันนี้';
    return 'Deadline ต้องส่งวันนี้ทั้งหมด';
  }

  function setOrderTypeFilter(type) {
    state.orderTypeFilter = (type === 'ready' || type === 'preorder') ? type : 'all';
    const sel = $('filter-order-type');
    if (sel) sel.value = state.orderTypeFilter;

    document.querySelectorAll('.order-type-pill').forEach((btn) => {
      const t = btn.dataset.orderType;
      if (t === state.orderTypeFilter) {
        if (t === 'ready') {
          btn.className = 'order-type-pill px-3 py-1.5 rounded-xl text-xs font-bold bg-emerald-600 text-white shadow-sm ring-2 ring-emerald-300 transition cursor-pointer flex items-center gap-1.5';
        } else if (t === 'preorder') {
          btn.className = 'order-type-pill px-3 py-1.5 rounded-xl text-xs font-bold bg-amber-500 text-white shadow-sm ring-2 ring-amber-300 transition cursor-pointer flex items-center gap-1.5';
        } else {
          btn.className = 'order-type-pill px-3 py-1.5 rounded-xl text-xs font-bold bg-slate-900 text-white shadow-sm transition cursor-pointer flex items-center gap-1.5';
        }
      } else {
        if (t === 'ready') {
          btn.className = 'order-type-pill px-3 py-1.5 rounded-xl text-xs font-bold bg-emerald-50 text-emerald-800 border border-emerald-300 hover:bg-emerald-100 transition cursor-pointer flex items-center gap-1.5';
        } else if (t === 'preorder') {
          btn.className = 'order-type-pill px-3 py-1.5 rounded-xl text-xs font-bold bg-amber-50 text-amber-800 border border-amber-300 hover:bg-amber-100 transition cursor-pointer flex items-center gap-1.5';
        } else {
          btn.className = 'order-type-pill px-3 py-1.5 rounded-xl text-xs font-bold bg-slate-100 text-slate-700 border border-slate-200 hover:bg-slate-200 transition cursor-pointer flex items-center gap-1.5';
        }
      }
    });

    if (state.viewMode === 'day') {
      renderKPIs();
      renderOrdersTable();
    } else {
      renderOrdersTable();
    }
  }

  // =========================================================================
  // CORE CALCULATION ENGINE (GOOGLE SHEET FORMULAS IMPLEMENTATION)
  // =========================================================================
  function calculateKPIs() {
    const targetDate = state.activeDate;

    // Filter Outgoing Orders for Target Date (+ Active Order Type Filter)
    const rawDayOrders = state.orders.filter((o) => o.shipDate === targetDate);
    const activeNonCancelledRaw = rawDayOrders.filter((o) => !o.isCancelled && !(o.orderStatus && (o.orderStatus.includes('ยกเลิก') || o.orderStatus.toLowerCase().includes('cancel'))));
    const countUniqueBoxes = (arr) => new Set(arr.map((o) => o.cleanTracking).filter(Boolean)).size;
    const typeCounts = {
      all: countUniqueBoxes(activeNonCancelledRaw),
      ready: countUniqueBoxes(activeNonCancelledRaw.filter((o) => !isPreOrderOrder(o))),
      preorder: countUniqueBoxes(activeNonCancelledRaw.filter((o) => isPreOrderOrder(o)))
    };

    const allTodayOrders = rawDayOrders.filter((o) => matchesOrderTypeFilter(o));
    const cancelledOrders = allTodayOrders.filter((o) => o.isCancelled || (o.orderStatus && (o.orderStatus.includes('ยกเลิก') || o.orderStatus.toLowerCase().includes('cancel'))));
    
    // Active orders to be shipped (excluding cancelled orders)
    const todayOrders = allTodayOrders.filter((o) => !o.isCancelled && !(o.orderStatus && (o.orderStatus.includes('ยกเลิก') || o.orderStatus.toLowerCase().includes('cancel'))));
    const untrackedOrders = todayOrders.filter((o) => !o.cleanTracking);

    // Map of clean tracking -> count in today's active orders
    const orderTrackingCounts = {};
    todayOrders.forEach((o) => {
      const trk = o.cleanTracking;
      if (trk) {
        orderTrackingCounts[trk] = (orderTrackingCounts[trk] || 0) + 1;
      }
    });

    // 1. พัสดุต้องส่ง (Tracking ไม่ซ้ำ) - SUMIFS(M, N, Date)
    const uniqueOrdersCount = Object.keys(orderTrackingCounts).length;

    // Filter Scans for Target Date (exclude pulled-back / cancelled mid-dispatch scans from active dispatch counts)
    const allTodayScans = state.scans.filter((s) => s.scanDate === targetDate);
    const pulledBackScansCount = allTodayScans.filter((s) => s.isPulledBack).length;
    const todayScans = allTodayScans.filter((s) => !s.isBlocked && !s.isPulledBack);

    // Map of clean tracking -> count of scans today, plus set of all scanned trackings across any day
    const scanTrackingCounts = {};
    todayScans.forEach((s) => {
      const trk = s.cleanTracking;
      if (trk) {
        scanTrackingCounts[trk] = (scanTrackingCounts[trk] || 0) + 1;
      }
    });

    const allScannedTrackings = new Set();
    const orderTrkSet = new Set(state.orders.map((o) => o && o.cleanTracking).filter(Boolean));
    const pairingLookup = (typeof SplitPairingService !== 'undefined' && SplitPairingService.buildPairingLookup)
      ? SplitPairingService.buildPairingLookup(state.pairings || [])
      : { childToPairing: new Map(), parentToPairing: new Map() };

    const resolveParentForScan = (rawTrk, cleanTrk) => {
      const c = cleanTrk || normalizeTracking(rawTrk);
      if (!c) return '';
      const paired = pairingLookup.childToPairing.get(c);
      if (paired) return paired.parentTracking;
      if (typeof SplitPairingService !== 'undefined' && SplitPairingService.resolveFlashSubBoxCandidate) {
        const flash = SplitPairingService.resolveFlashSubBoxCandidate(rawTrk || c, (cand) => orderTrkSet.has(cand));
        if (flash) return flash.parentTracking;
      }
      return '';
    };

    const pairedScannedByParent = new Map();
    state.scans.forEach((s) => {
      if (s.cleanTracking && !s.isBlocked && !s.isPulledBack) {
        allScannedTrackings.add(s.cleanTracking);
        const parent = resolveParentForScan(s.trackingId, s.cleanTracking);
        if (parent) {
          if (!pairedScannedByParent.has(parent)) pairedScannedByParent.set(parent, new Set());
          pairedScannedByParent.get(parent).add(s.cleanTracking);
          const pInfo = pairingLookup.parentToPairing.get(parent);
          if (!pInfo) {
            // Flash Express sub-box: any scanned child marks parent dispatched
            allScannedTrackings.add(parent);
          } else {
            // Admin-paired BEST split: mark parent fully scanned when ALL paired child boxes are scanned
            const scannedSet = pairedScannedByParent.get(parent);
            if (pInfo.childTrackings.every((ch) => scannedSet.has(ch))) {
              allScannedTrackings.add(parent);
            }
          }
        }
      }
    });
    todayOrders.forEach((o) => {
      if (o.isDispatched && o.cleanTracking) allScannedTrackings.add(o.cleanTracking);
    });

    // 4. สแกนทั้งหมด (ครั้ง) - COUNTIFS(K, Date, E, "<>")
    const totalScansCount = todayScans.filter((s) => Boolean(s.cleanTracking)).length;

    // 5. สแกนเลขไม่ซ้ำ (พัสดุ) - SUMIFS(J, K, Date)
    const uniqueScansCount = Object.keys(scanTrackingCounts).length;

    // 2. พบสแกนแล้ว (พัสดุ) - Outgoing orders scanned today or dispatched on next morning's truck load
    let scannedOrdersCount = 0;
    Object.keys(orderTrackingCounts).forEach((trk) => {
      if ((scanTrackingCounts[trk] && scanTrackingCounts[trk] > 0) || allScannedTrackings.has(trk)) {
        scannedOrdersCount++;
      }
    });

    // 3. ยังไม่สแกน / ตกหล่น (พัสดุ) = uniqueOrdersCount - scannedOrdersCount
    const notScannedOrdersCount = Math.max(0, uniqueOrdersCount - scannedOrdersCount);

    // 6. สแกนเกินรายการส่ง (พัสดุ) - Unique scans not present in today's orders (excluding valid sub-box/paired child scans!)
    const otherDayOrderTrks = new Set();
    state.orders.forEach((o) => {
      if (o.shipDate !== targetDate && o.cleanTracking) {
        otherDayOrderTrks.add(o.cleanTracking);
      }
    });
    let extraScansCount = 0;
    let crossDayExtraScansCount = 0;
    let unmatchedExtraScansCount = 0;
    Object.keys(scanTrackingCounts).forEach((trk) => {
      const sampleScan = todayScans.find((s) => s.cleanTracking === trk);
      const resolvedParent = resolveParentForScan(sampleScan ? sampleScan.trackingId : trk, trk);
      if (!orderTrackingCounts[trk] && !(resolvedParent && orderTrackingCounts[resolvedParent])) {
        extraScansCount++;
        if (otherDayOrderTrks.has(trk) || (resolvedParent && otherDayOrderTrks.has(resolvedParent))) {
          crossDayExtraScansCount++;
        } else {
          unmatchedExtraScansCount++;
        }
      }
    });

    // 7. สแกนซ้ำในวันเดียวกัน (ครั้งเกิน) = totalScansCount - uniqueScansCount
    const duplicateScansCount = Math.max(0, totalScansCount - uniqueScansCount);

    // 8. แถวรายการส่งที่ Tracking ซ้ำ = COUNTIFS(N, Date, K, "Tracking ซ้ำ")
    let duplicateOrdersCount = 0;
    todayOrders.forEach((o) => {
      if (o.cleanTracking && orderTrackingCounts[o.cleanTracking] > 1) {
        duplicateOrdersCount++;
      }
    });

    // 9. ข้อมูลไม่ครบ / จำนวนผิด (เฉพาะของวันที่เลือก)
    let invalidDataCount = 0;
    todayOrders.forEach((o) => {
      const status = getOrderStatus(o);
      if (status === 'ข้อมูลไม่ครบ/รูปแบบผิด' || status === 'ตรวจจำนวนสินค้า') {
        invalidDataCount++;
      }
    });

    // Total Items Quantity & Total Rows (from active orders)
    const totalItemsQty = todayOrders.reduce((sum, o) => sum + (parseInt(o.qty, 10) || 1), 0);
    const totalRowsCount = todayOrders.length;

    // Completion Rate %
    const completionRate = uniqueOrdersCount > 0 ? ((scannedOrdersCount / uniqueOrdersCount) * 100).toFixed(1) : 0;

    return {
      totalItemsQty,
      totalRowsCount,
      uniqueOrdersCount,
      scannedOrdersCount,
      notScannedOrdersCount,
      totalScansCount,
      uniqueScansCount,
      extraScansCount,
      crossDayExtraScansCount,
      unmatchedExtraScansCount,
      duplicateScansCount,
      duplicateOrdersCount,
      invalidDataCount,
      untrackedOrdersCount: untrackedOrders.length,
      cancelledOrdersCount: cancelledOrders.length,
      pulledBackScansCount,
      typeCounts,
      completionRate
    };
  }

  // Get verification status for an order row (Matching Google Sheet Col L formula)
  function getOrderStatus(order) {
    if (order.isCancelled || (order.orderStatus && (order.orderStatus.includes('ยกเลิก') || order.orderStatus.toLowerCase().includes('cancel')))) {
      return 'ลูกค้ายกเลิกคำสั่งซื้อ';
    }
    if (!order.cleanTracking) {
      return 'ไม่มีเลข Tracking (เช็คยกเลิก)';
    }
    if (!order.shipDate || !order.orderId || !order.sku || order.qty === undefined || order.qty === null || order.qty === '') {
      return 'ข้อมูลไม่ครบ/รูปแบบผิด';
    }
    const numQty = Number(order.qty);
    if (isNaN(numQty) || numQty <= 0 || !Number.isInteger(numQty)) {
      return 'ตรวจจำนวนสินค้า';
    }

    // Check duplicate in same date's orders (Only flag if different Order IDs share the same tracking)
    const sameDateOrders = state.orders.filter((o) => o.shipDate === order.shipDate && o.cleanTracking === order.cleanTracking && !o.isCancelled);
    if (sameDateOrders.length > 1) {
      const diffOrderIds = sameDateOrders.filter((o) => o.orderId !== order.orderId);
      if (diffOrderIds.length > 0) {
        return 'ตรวจ Tracking ซ้ำ';
      }
    }

    // Check Admin Split-Parcel Pairing first (e.g. BEST 330...001 + 330...002 -> 6685...)
    const pairingLookup = (typeof SplitPairingService !== 'undefined' && SplitPairingService.buildPairingLookup)
      ? SplitPairingService.buildPairingLookup(state.pairings || [])
      : { childToPairing: new Map(), parentToPairing: new Map() };
    const splitPairing = pairingLookup.parentToPairing.get(order.cleanTracking);
    if (splitPairing && Array.isArray(splitPairing.childTrackings) && splitPairing.childTrackings.length > 0) {
      const scannedChildSet = new Set(
        state.scans
          .filter((s) => !s.isBlocked && !s.isPulledBack && splitPairing.childTrackings.includes(s.cleanTracking))
          .map((s) => s.cleanTracking)
      );
      const scannedBoxes = scannedChildSet.size;
      const totalBoxes = splitPairing.childTrackings.length;
      if (scannedBoxes === 0) return 'ยังไม่สแกน / ตกหล่น';
      if (scannedBoxes < totalBoxes) return `สแกนไม่ครบ (${scannedBoxes}/${totalBoxes} กล่อง)`;
      return 'สแกนแล้ว';
    }

    // Check Flash Express sub-box scans (e.g. tH63039CEPV61d-1 / -2 -> TH63039CEPV61D)
    const isSubBoxOfThisOrder = (s) => {
      if (!s || s.isBlocked || s.isPulledBack) return false;
      if (s.cleanTracking === order.cleanTracking) return true;
      if (s.parentTracking && normalizeTracking(s.parentTracking) === order.cleanTracking) return true;
      if (typeof SplitPairingService !== 'undefined' && SplitPairingService.resolveFlashSubBoxCandidate) {
        const fl = SplitPairingService.resolveFlashSubBoxCandidate(s.trackingId || s.cleanTracking, (cand) => cand === order.cleanTracking);
        if (fl && fl.parentTracking === order.cleanTracking) return true;
      }
      return false;
    };

    // Count active scans (excluding pulled-back mid-dispatch cancellations)
    const scanCountSameDay = state.scans.filter((s) => s.scanDate === order.shipDate && isSubBoxOfThisOrder(s)).length;
    const scanCountAnyDay = state.scans.filter((s) => isSubBoxOfThisOrder(s)).length;
    const scanCount = scanCountSameDay > 0 ? scanCountSameDay : (scanCountAnyDay > 0 ? 1 : (order.isDispatched ? 1 : 0));

    if (scanCount === 0) {
      return 'ยังไม่สแกน / ตกหล่น';
    } else if (scanCount > 1 && state.scans.filter((s) => s.scanDate === order.shipDate && s.cleanTracking === order.cleanTracking && !s.isBlocked && !s.isPulledBack).length > 1) {
      return 'สแกนซ้ำ';
    } else {
      return 'สแกนแล้ว';
    }
  }

  // =========================================================================
  // DYNAMIC RECONCILIATION & RESOLUTION ENGINE (TWO-WAY RETROACTIVE MATCHING)
  // =========================================================================
  function resolveScanMatch(scan) {
    const targetDate = scan.scanDate || state.activeDate;
    const clean = scan.cleanTracking || normalizeTracking(scan.trackingId);
    const raw = String(scan.trackingId || '').trim();
    if (!clean && !raw) return { result: 'ข้อมูลไม่ครบ/รูปแบบผิด', order: null, statusType: 'invalid' };

    // 1. Try matching by tracking number on targetDate first
    let matchedOrders = clean ? state.orders.filter((o) => o.shipDate === targetDate && o.cleanTracking === clean) : [];

    // 1a. Check Admin Split-Parcel Pairing (BEST 330...001/002 -> Parent 6685...) & Flash Express sub-box (TH...-1/-2 -> TH...)
    let resolvedParentTrk = '';
    if (matchedOrders.length === 0 && clean && typeof SplitPairingService !== 'undefined') {
      const pairingLookup = SplitPairingService.buildPairingLookup(state.pairings || []);
      const pairedChild = pairingLookup.childToPairing.get(clean);
      if (pairedChild) {
        resolvedParentTrk = pairedChild.parentTracking;
        scan.parentTracking = resolvedParentTrk;
        scan.subBoxLabel = `กล่อง ${pairedChild.boxIndex}/${pairedChild.totalBoxes} (แอดมินจับคู่แล้ว)`;
      } else {
        const orderTrkSet = new Set(state.orders.map((o) => o && o.cleanTracking).filter(Boolean));
        const flashSub = SplitPairingService.resolveFlashSubBoxCandidate(raw || clean, (cand) => orderTrkSet.has(cand));
        if (flashSub) {
          resolvedParentTrk = flashSub.parentTracking;
          scan.parentTracking = resolvedParentTrk;
          scan.subBoxLabel = `กล่อง ${flashSub.boxIndex}`;
        }
      }
      if (resolvedParentTrk) {
        matchedOrders = state.orders.filter((o) => o.shipDate === targetDate && o.cleanTracking === resolvedParentTrk);
        if (matchedOrders.length === 0) {
          const allParentMatch = state.orders.filter((o) => o.cleanTracking === resolvedParentTrk);
          if (allParentMatch.length > 0) {
            matchedOrders = allParentMatch;
            allParentMatch.forEach((o) => {
              o.isDispatched = true;
              o.actualScanDate = targetDate;
              o.actualScanTime = scan.scanTime || '';
            });
          }
        }
      }
    }

    // 1b. Fallback: Search across ALL orders on any date if not found on targetDate, WITHOUT changing o.shipDate!
    if (matchedOrders.length === 0 && clean) {
      const allMatching = state.orders.filter((o) => o.cleanTracking === clean);
      if (allMatching.length > 0) {
        matchedOrders = allMatching;
        allMatching.forEach((o) => {
          o.isDispatched = true;
          o.actualScanDate = targetDate;
          o.actualScanTime = scan.scanTime || '';
        });
      }
    }

    if (matchedOrders.length >= 1) {
      const uniqueOrderIds = new Set(matchedOrders.map((o) => o.orderId));
      if (uniqueOrderIds.size === 1) {
        const order = matchedOrders[0];
        if (order.isCancelled || (order.orderStatus && (order.orderStatus.includes('ยกเลิก') || order.orderStatus.toLowerCase().includes('cancel')))) {
          return {
            result: 'ลูกค้ายกเลิกคำสั่งซื้อ',
            order: order,
            statusType: 'cancelled'
          };
        }
        return {
          result: 'พบในรายการส่ง',
          order: order,
          statusType: 'matched'
        };
      } else {
        return {
          result: 'รายการส่งซ้ำ',
          order: matchedOrders[0],
          statusType: 'dup_order'
        };
      }
    }

    // 2. Try matching by Order ID (in case warehouse scans Order ID barcode or pick slip)
    let matchedByOrderId = state.orders.filter((o) => 
      o.shipDate === targetDate && (
        o.orderId === raw || 
        (clean && normalizeTracking(o.orderId) === clean) ||
        (raw.length >= 12 && o.orderId.includes(raw))
      )
    );

    // 2b. Fallback Order ID across ALL dates WITHOUT changing o.shipDate!
    if (matchedByOrderId.length === 0) {
      const allMatchingOrderId = state.orders.filter((o) => 
        o.orderId === raw || 
        (clean && normalizeTracking(o.orderId) === clean) ||
        (raw.length >= 12 && o.orderId.includes(raw))
      );
      if (allMatchingOrderId.length > 0) {
        matchedByOrderId = allMatchingOrderId;
        allMatchingOrderId.forEach((o) => {
          o.isDispatched = true;
          o.actualScanDate = targetDate;
          o.actualScanTime = scan.scanTime || '';
        });
      }
    }

    if (matchedByOrderId.length >= 1) {
      const order = matchedByOrderId[0];
      if (order.isCancelled || (order.orderStatus && (order.orderStatus.includes('ยกเลิก') || order.orderStatus.toLowerCase().includes('cancel')))) {
        return {
          result: 'ลูกค้ายกเลิกคำสั่งซื้อ',
          order: order,
          statusType: 'cancelled'
        };
      }
      if (!order.cleanTracking) {
        return {
          result: 'ไม่มีเลขพัสดุ (เช็คยกเลิก)',
          order: order,
          statusType: 'untracked'
        };
      }
      return {
        result: 'พบในรายการส่ง',
        order: order,
        statusType: 'matched'
      };
    }

    // 3. Fallback: Check Master Pre-order & Backlog Pool (ahead-of-schedule stock dispatch)
    if (clean && Array.isArray(state.masterPool) && state.masterPool.length > 0) {
      const poolHit = state.masterPool.find((p) =>
        p && (p.cleanTracking === clean || (p.orderId && (p.orderId === raw || normalizeTracking(p.orderId) === clean)))
      );
      if (poolHit) {
        if (poolHit.isCancelled || (poolHit.orderStatus && (poolHit.orderStatus.includes('ยกเลิก') || poolHit.orderStatus.toLowerCase().includes('cancel')))) {
          return {
            result: 'ลูกค้ายกเลิกคำสั่งซื้อ',
            order: poolHit,
            statusType: 'cancelled'
          };
        }
        return {
          result: 'พบในคลัง Pre-order (ส่งล่วงหน้า)',
          order: poolHit,
          statusType: 'matched'
        };
      }
    }

    // 4. Fallback: pending orders
    return {
      result: 'รอนำเข้าออเดอร์',
      order: null,
      statusType: 'pending_orders'
    };
  }

  function repairBundledScans() {
    let hasRepaired = false;
    const repaired = [];

    state.scans.forEach((scan) => {
      let tokens = extractTrackings(scan.trackingId);
      if (tokens.length <= 1 && scan.cleanTracking && scan.cleanTracking.length >= 24) {
        tokens = extractTrackings(scan.cleanTracking);
      }

      if (tokens.length > 1) {
        hasRepaired = true;
        tokens.forEach((lineTrk, i) => {
          const clean = normalizeTracking(lineTrk);
          const singleScan = {
            id: (scan.id || 'SCAN-' + Date.now()) + '-rep-' + i,
            scanDate: scan.scanDate || state.activeDate,
            scanTime: scan.scanTime || '19:22:00',
            trackingId: lineTrk,
            cleanTracking: clean,
            scanner: scan.scanner || 'สแกนเนอร์',
            source: scan.source || 'ปืนสแกน',
            isDuplicateScan: false
          };
          const resolution = resolveScanMatch(singleScan);
          singleScan.matchResult = resolution.result;
          singleScan.matchedOrderId = resolution.order ? resolution.order.orderId : '';
          singleScan.matchedSku = resolution.order ? resolution.order.sku : '';
          singleScan.matchedQty = resolution.order ? resolution.order.qty : '';
          singleScan.matchedCarrier = resolution.order ? resolution.order.carrier : '';
          repaired.push(singleScan);
        });
      } else {
        repaired.push(scan);
      }
    });

    if (hasRepaired) {
      state.scans = repaired;
      SyncService.saveLocalScans(state.scans);
      console.log('repairBundledScans: Repaired and unbundled ' + (repaired.length) + ' scans into individual records');
    }
    return hasRepaired;
  }

  function reconcileScansAndOrders() {
    repairBundledScans();
    let reMatchedCount = 0;
    let updatedCount = 0;
    state.scans.forEach((scan) => {
      const resolution = resolveScanMatch(scan);
      if (resolution.order) {
        if (!scan.matchedOrderId || scan.matchedOrderId !== resolution.order.orderId || scan.matchResult !== resolution.result) {
          scan.matchedOrderId = resolution.order.orderId;
          scan.matchedSku = resolution.order.sku;
          scan.matchedQty = resolution.order.qty;
          scan.matchedCarrier = resolution.order.carrier;
          scan.matchResult = resolution.result;
          reMatchedCount++;
          updatedCount++;
        }
      } else {
        if (scan.matchResult !== resolution.result) {
          scan.matchResult = resolution.result;
          scan.matchedOrderId = '';
          scan.matchedSku = '';
          scan.matchedQty = '';
          scan.matchedCarrier = '';
          updatedCount++;
        }
      }
    });

    if (updatedCount > 0) {
      SyncService.saveLocalScans(state.scans);
    }
    return reMatchedCount;
  }

  // =========================================================================
  // BARCODE SCANNING & AUTO-MATCHING ENGINE (WITH SCAN-LOCK DUPLICATE BLOCKING)
  // =========================================================================
  async function processScannedBarcode(rawBarcode, source = 'ปืนสแกน') {
    AudioFeedback.init(); // Ensure Web Audio context is alive

    // Check if input contains multiple barcodes (pasted text with spaces/newlines/commas or batch scanner dump)
    const rawLines = extractTrackings(rawBarcode);

    if (rawLines.length > 1) {
      let successCount = 0;
      for (const line of rawLines) {
        const added = await processSingleScannedBarcode(line, source, false);
        if (added) successCount++;
      }
      renderAll();
      triggerCloudPushDebounced(state.activeDate);
      SyncService.broadcastScans(state.scans);
      const toast = $('desktop-remote-toast');
      if (toast) {
        toast.innerText = `📦 นำเข้าข้อมูลสแกนเป็นชุดสำเร็จ ${successCount} รายการ`;
        toast.classList.remove('hidden');
        setTimeout(() => toast.classList.add('hidden'), 3500);
      }
      return;
    }

    if (rawLines.length === 1) {
      await processSingleScannedBarcode(rawLines[0], source, true);
    }
  }

  async function processSingleScannedBarcode(rawBarcode, source = 'ปืนสแกน', triggerFeedback = true) {
    const clean = normalizeTracking(rawBarcode);
    const raw = String(rawBarcode || '').trim();
    if (!clean && !raw) return false;

    const targetDate = state.activeDate;
    const scannerName = (source.includes('มือถือ') ? ($('input-mobile-scanner-name')?.value || state.scannerName) : ($('input-scanner-name')?.value || state.scannerName)).trim() || 'พนักงานคลัง';

    state.scannerName = scannerName;
    SyncService.saveConfig({ ...SyncService.getConfig(), scannerName });

    // Dynamically resolve match against orders (checks Tracking ID, then Order ID, across dates)
    const dummyScan = { scanDate: targetDate, cleanTracking: clean, trackingId: raw };
    const resolution = resolveScanMatch(dummyScan);
    const matchedOrder = resolution.order;
    const matchResult = resolution.result;

    // Use clean tracking from scan OR from matched order if scanned by Order ID
    const effectiveClean = clean || (matchedOrder ? matchedOrder.cleanTracking : '');

    // -------------------------------------------------------------------------
    // PULL-BACK MODE (โหมดดึงของลงจากรถ / ลูกค้ายกเลิกกลางทางก่อนรถขนส่งออก)
    // -------------------------------------------------------------------------
    if (state.scanMode === 'PULLBACK') {
      const targetScan = effectiveClean
        ? state.scans.find((s) => s.cleanTracking === effectiveClean && !s.isBlocked && !s.isPulledBack && s.scanDate === targetDate)
          || state.scans.find((s) => s.cleanTracking === effectiveClean && !s.isBlocked && !s.isPulledBack)
        : null;

      if (!targetScan) {
        if (triggerFeedback) {
          AudioFeedback.error();
          showPullBackFeedback(raw, null, false);
        }
        return false;
      }

      const now = new Date();
      const timeStr = now.toTimeString().split(' ')[0];
      targetScan.isPulledBack = true;
      targetScan.pulledBackAt = timeStr;
      targetScan.pulledBackDate = targetDate;
      targetScan.pulledBackBy = scannerName;
      targetScan.pulledBackReason = 'ลูกค้ายกเลิกกลางทาง (ดึงของลงก่อนรถออก)';

      SyncService.saveLocalScans(state.scans);
      SyncService.broadcastScans(state.scans);
      triggerCloudPushDebounced(targetScan.scanDate || targetDate);

      if (triggerFeedback) {
        AudioFeedback.success();
        showPullBackFeedback(raw, targetScan, true);
        renderAll();
      }
      return true;
    }

    // ANTI-FRAUD GUARD: Block scanning an OLD superseded parent label if Admin already split-paired it!
    if (effectiveClean && typeof SplitPairingService !== 'undefined') {
      const pairingLookup = SplitPairingService.buildPairingLookup(state.pairings || []);
      const superseded = pairingLookup.parentToPairing.get(effectiveClean);
      if (superseded) {
        if (triggerFeedback) {
          AudioFeedback.blocked();
          alert(`🔒 บล็อกห้ามยิงใบเดิมขึ้นรถ!\n\nออเดอร์ ${effectiveClean} ถูกแอดมินจับคู่แยกเป็นใบใหม่ ${superseded.childTrackings.length} กล่องแล้ว:\n${superseded.childTrackings.map((c, i) => `• กล่อง ${i + 1}: ${c}`).join('\n')}\n\nกรุณายิงบาร์โค้ดใบแยกชิ้นใหม่แทน ห้ามใช้ใบเดิมเด็ดขาด!`);
        }
        return false;
      }
    }

    // CHECK IF ALREADY SCANNED TODAY -> HARD BLOCK DUPLICATES! (ignore previously pulled-back records)
    const existingScansToday = effectiveClean ? state.scans.filter((s) => s.scanDate === targetDate && s.cleanTracking === effectiveClean && !s.isBlocked && !s.isPulledBack) : [];
    const isDuplicate = existingScansToday.length > 0;

    if (isDuplicate) {
      if (triggerFeedback) {
        // 🚫 HARD BLOCK DUPLICATE SCAN!
        const prevScan = existingScansToday[0];
        AudioFeedback.blocked();
        CameraScanner.flashBox('blocked');

        // Visual feedback on HUD and Modal
        showDuplicateBlockedFeedback(raw, prevScan, matchedOrder);

        // Reset and refocus gun input field immediately so next box can be scanned without mouse
        const gunInput = $('input-barcode-gun');
        if (gunInput) {
          gunInput.value = '';
          gunInput.classList.add('ring-4', 'ring-rose-500', 'border-rose-600', 'bg-rose-50');
          setTimeout(() => {
            gunInput.classList.remove('ring-4', 'ring-rose-500', 'border-rose-600', 'bg-rose-50');
            gunInput.focus();
          }, 1200);
        }
      }
      return false; // DO NOT add to state.scans! Prevent duplicate parcels from being dispatched!
    }

    const now = new Date();
    const timeStr = now.toTimeString().split(' ')[0];

    const newScanRecord = {
      id: 'SCAN-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6),
      scanDate: targetDate,
      scanTime: timeStr,
      trackingId: raw,
      cleanTracking: effectiveClean,
      scanner: scannerName,
      source: source,
      matchResult: matchResult,
      isDuplicateScan: false,
      matchedOrderId: matchedOrder ? matchedOrder.orderId : '',
      matchedSku: matchedOrder ? matchedOrder.sku : '',
      matchedQty: matchedOrder ? matchedOrder.qty : '',
      matchedCarrier: matchedOrder ? matchedOrder.carrier : ''
    };

    // Save and broadcast to all devices
    SyncService.addLocalScan(newScanRecord);
    state.scans.unshift(newScanRecord);
    triggerCloudPushDebounced(targetDate);

    if (triggerFeedback) {
      // Trigger Audio & Visual HUD Feedback
      const matchedCount = effectiveClean ? state.orders.filter((o) => o.shipDate === targetDate && o.cleanTracking === effectiveClean).length : 0;
      showScanFeedback(newScanRecord, false, matchedCount);
      renderAll();
    }
    return true;
  }

  function showPullBackFeedback(trackingId, scanRecord, found) {
    const hud = $('scan-hud-banner');
    const hudMobile = $('scan-hud-mobile');
    [hud, hudMobile].forEach((el) => {
      if (!el) return;
      if (found && scanRecord) {
        el.className = 'p-3.5 rounded-xl border-2 border-amber-500 bg-amber-50 text-amber-950 shadow-sm flex items-start gap-3';
        el.innerHTML = `
          <div class="shrink-0 mt-0.5 text-amber-600"><i data-lucide="undo-2" class="w-6 h-6"></i></div>
          <div class="flex-1 min-w-0">
            <div class="font-bold text-sm sm:text-base text-amber-900">↩️ ดึงพัสดุลงจากรถสำเร็จ (คืนสต็อกโรงงานแล้ว)</div>
            <div class="text-xs text-amber-800 font-mono mt-0.5">Tracking: ${escapeHtml(scanRecord.trackingId || trackingId)} | Order: ${escapeHtml(scanRecord.matchedOrderId || '-')}</div>
            <div class="text-[11px] text-amber-700 mt-0.5">ยิงขึ้นเมื่อ ${escapeHtml(scanRecord.scanTime || '-')} → ดึงลงเมื่อ <strong>${escapeHtml(scanRecord.pulledBackAt || '-')} น.</strong> โดย <strong>${escapeHtml(scanRecord.pulledBackBy || '-')}</strong> (เก็บประวัติไว้ให้ Audit ตรวจสอบครบถ้วน)</div>
          </div>
        `;
      } else {
        el.className = 'p-3.5 rounded-xl border-2 border-slate-300 bg-slate-100 text-slate-800 shadow-sm flex items-start gap-3';
        el.innerHTML = `
          <div class="shrink-0 mt-0.5 text-slate-500"><i data-lucide="info" class="w-6 h-6"></i></div>
          <div class="flex-1 min-w-0">
            <div class="font-bold text-sm text-slate-800">ไม่พบประวัติยิงขึ้นรถของเลข ${escapeHtml(trackingId)}</div>
            <div class="text-xs text-slate-600 mt-0.5">เลขพัสดุนี้ยังไม่ได้ถูกยิงขึ้นรถ (หรือถูกดึงลงไปแล้วก่อนหน้านี้)</div>
          </div>
        `;
      }
    });
    lucide.createIcons();
  }

  function togglePullBackScan(scanId, shouldPullBack) {
    const scan = state.scans.find((s) => s.id === scanId);
    if (!scan) return;
    const scannerName = ($('input-scanner-name')?.value || state.scannerName || 'เจ้าหน้าที่คลัง').trim();
    const now = new Date();
    const timeStr = now.toTimeString().split(' ')[0];

    if (shouldPullBack) {
      scan.isPulledBack = true;
      scan.pulledBackAt = timeStr;
      scan.pulledBackDate = state.activeDate;
      scan.pulledBackBy = scannerName;
      scan.pulledBackReason = 'ลูกค้ายกเลิกกลางทาง (ดึงของลงก่อนรถออก)';
      showPullBackFeedback(scan.trackingId, scan, true);
    } else {
      scan.isPulledBack = false;
      scan.pulledBackAt = '';
      scan.pulledBackBy = '';
      scan.pulledBackReason = '';
    }

    SyncService.saveLocalScans(state.scans);
    SyncService.broadcastScans(state.scans);
    triggerCloudPushDebounced(scan.scanDate || state.activeDate);
    renderAll();
  }

  function showDuplicateBlockedFeedback(trackingId, prevScan, matchedOrder) {
    const hud = $('scan-hud-banner');
    const hudMobile = $('scan-hud-mobile');

    const orderId = prevScan.matchedOrderId || (matchedOrder ? matchedOrder.orderId : '-');
    const sku = prevScan.matchedSku || (matchedOrder ? `${matchedOrder.sku} (${matchedOrder.qty} ชิ้น)` : '-');
    const carrier = prevScan.matchedCarrier || (matchedOrder ? matchedOrder.carrier : '-');

    [hud, hudMobile].forEach((el) => {
      if (!el) return;
      el.className = 'p-3.5 rounded-xl border-2 border-rose-600 bg-rose-100 text-rose-950 shadow-lg flex items-start gap-3 animate-pulse';
      el.innerHTML = `
        <div class="shrink-0 mt-0.5 text-rose-600">
          <i data-lucide="shield-alert" class="w-6 h-6"></i>
        </div>
        <div class="flex-1 min-w-0">
          <div class="font-bold text-sm sm:text-base text-rose-900 leading-snug">🚫 บล็อกการสแกนซ้ำ! พัสดุนี้ถูกสแกนขึ้นรถไปแล้ว</div>
          <div class="text-xs sm:text-sm text-rose-800 font-mono mt-0.5">Tracking: ${escapeHtml(trackingId)} | Order: ${escapeHtml(orderId)}</div>
          <div class="text-[11px] sm:text-xs text-rose-700 mt-0.5">สแกนไปแล้วเมื่อ: <strong>${escapeHtml(prevScan.scanTime || '')} น.</strong> โดย <strong>${escapeHtml(prevScan.scanner || '-')}</strong></div>
          <div class="text-[11px] text-rose-900 font-bold mt-1">⚠️ ระบบบล็อกการยิงซ้ำอัตโนมัติ ห้ามนำสินค้ากล่องนี้ขึ้นรถเด็ดขาด!</div>
        </div>
      `;
    });

    // Also show modal popup alert
    const modal = $('modal-duplicate-blocked');
    if (modal) {
      if ($('blocked-tracking-id')) $('blocked-tracking-id').innerText = trackingId;
      if ($('blocked-order-id')) $('blocked-order-id').innerText = orderId;
      if ($('blocked-sku')) $('blocked-sku').innerText = sku;
      if ($('blocked-carrier')) $('blocked-carrier').innerText = carrier;
      if ($('blocked-scan-time')) $('blocked-scan-time').innerText = (prevScan.scanTime || '') + ' น.';
      if ($('blocked-scanner')) $('blocked-scanner').innerText = prevScan.scanner || '-';
      modal.classList.remove('hidden');

      // Auto dismiss on keypress or after 3.5s so operator can scan next parcel
      const closeTimer = setTimeout(() => {
        modal.classList.add('hidden');
      }, 3500);

      const dismissHandler = () => {
        clearTimeout(closeTimer);
        modal.classList.add('hidden');
        window.removeEventListener('keydown', dismissHandler);
      };
      window.addEventListener('keydown', dismissHandler, { once: true });
    }

    lucide.createIcons();
  }

  function showScanFeedback(scanRecord, isDuplicate, matchCount) {
    const hud = $('scan-hud-banner');
    const hudMobile = $('scan-hud-mobile');

    let bgClass = '';
    let iconName = '';
    let title = '';
    let subtitle = '';

    if (scanRecord.matchResult === 'ลูกค้ายกเลิกคำสั่งซื้อ') {
      // CANCELLED ORDER ALERT! 🚫
      AudioFeedback.error();
      CameraScanner.flashBox('error');
      bgClass = 'bg-rose-100 border-rose-600 text-rose-950 animate-pulse';
      iconName = 'x-octagon';
      title = `🚫 หยุดส่ง! ลูกค้ายกเลิกคำสั่งซื้อ: ${scanRecord.matchedOrderId || scanRecord.trackingId}`;
      subtitle = `สินค้า: ${scanRecord.matchedSku || '-'} (${scanRecord.matchedQty || 1} ชิ้น) | คำสั่งซื้อถูกยกเลิกบนแพลตฟอร์ม ห้ามนำสินค้าขึ้นรถเด็ดขาด!`;
    } else if (scanRecord.matchResult === 'ไม่มีเลขพัสดุ (เช็คยกเลิก)') {
      // UNTRACKED / SUSPECTED CANCELLED ALERT! ⚠️
      AudioFeedback.error();
      CameraScanner.flashBox('error');
      bgClass = 'bg-amber-100 border-amber-600 text-amber-950 animate-pulse';
      iconName = 'alert-triangle';
      title = `⚠️ ระวัง! ออเดอร์นี้ไม่มีเลข Tracking (เช็คยกเลิก): ${scanRecord.matchedOrderId || scanRecord.trackingId}`;
      subtitle = `สินค้า: ${scanRecord.matchedSku || '-'} (${scanRecord.matchedQty || 1} ชิ้น) | ยังไม่มีเลขพัสดุในระบบ (อาจถูกลูกค้ายกเลิกแล้ว) กรุณาเช็คแพลตฟอร์มก่อนส่ง!`;
    } else if (scanRecord.matchResult === 'พบในรายการส่ง') {
      // SUCCESS ✅
      AudioFeedback.success();
      CameraScanner.flashBox('success');
      bgClass = 'bg-emerald-50 border-emerald-500 text-emerald-900';
      iconName = 'check-circle-2';
      title = `สแกนสำเร็จ: ${scanRecord.trackingId}`;
      subtitle = `คำสั่งซื้อ: ${scanRecord.matchedOrderId || '-'} | ขนส่ง: ${scanRecord.matchedCarrier || '-'} | สินค้า: ${scanRecord.matchedSku || '-'} (${scanRecord.matchedQty || 1} ชิ้น)`;
    } else if (scanRecord.matchResult === 'รอนำเข้าคำสั่งซื้อ' || scanRecord.matchResult === 'รอนำเข้าออเดอร์') {
      // PENDING ORDERS IMPORT ⏳ (Scan before order manifest is keyed)
      AudioFeedback.pending();
      CameraScanner.flashBox('pending');
      bgClass = 'bg-sky-50 border-sky-500 text-sky-900';
      iconName = 'clock';
      title = `📦 บันทึกแล้ว (รอนำเข้าออเดอร์): ${scanRecord.trackingId}`;
      subtitle = `บันทึกเวลาเรียบร้อย (ระบบจะจับคู่ย้อนหลังให้อัตโนมัติเมื่อนำเข้าข้อมูลคำสั่งซื้อ)`;
    } else if (scanRecord.matchResult === 'ไม่พบในรายการส่งของวันนี้') {
      // NOT FOUND 🚨 (fallback if any)
      AudioFeedback.error();
      CameraScanner.flashBox('error');
      bgClass = 'bg-rose-50 border-rose-500 text-rose-900';
      iconName = 'x-circle';
      title = `🚨 ไม่พบในรายการส่งวันนี้: ${scanRecord.trackingId}`;
      subtitle = `ไม่อยู่ในรายการส่งของวันที่ ${state.activeDate} (หากยังไม่ได้คีย์เข้าระบบ เมื่อคีย์เข้าแล้วระบบจะจับคู่ย้อนหลังให้อัตโนมัติ)`;
    } else {
      // DUPLICATE IN ORDER LIST ⚠️
      AudioFeedback.warning();
      CameraScanner.flashBox('duplicate');
      bgClass = 'bg-purple-50 border-purple-500 text-purple-900';
      iconName = 'help-circle';
      title = `⚠️ คำสั่งซื้อซ้ำ: ${scanRecord.trackingId}`;
      subtitle = `พบเลขพัสดุนี้ซ้ำในรายการส่ง ${matchCount} รายการ! กรุณาตรวจสอบแท็บคำสั่งซื้อ`;
    }

    [hud, hudMobile].forEach((el) => {
      if (!el) return;
      el.className = `p-3.5 rounded-xl border-2 flex items-start gap-3 shadow-md transition-all ${bgClass}`;
      el.innerHTML = `
        <div class="shrink-0 mt-0.5"><i data-lucide="${iconName}" class="w-6 h-6"></i></div>
        <div class="flex-1 min-w-0">
          <div class="font-bold text-sm sm:text-base tracking-tight leading-snug">${escapeHtml(title)}</div>
          <div class="text-xs sm:text-sm mt-0.5 opacity-90 leading-tight truncate">${escapeHtml(subtitle)}</div>
        </div>
      `;
    });

    lucide.createIcons();
  }

  function handleRemoteScan(remoteScan) {
    if (!remoteScan) return;
    const raw = String(remoteScan.trackingId || '');
    let lines = extractTrackings(raw);
    if (lines.length <= 1 && remoteScan.cleanTracking && remoteScan.cleanTracking.length >= 24) {
      lines = extractTrackings(remoteScan.cleanTracking);
    }

    if (lines.length > 1) {
      lines.forEach((lineTrk, i) => {
        const subScan = {
          ...remoteScan,
          id: remoteScan.id + '-rem-' + i,
          trackingId: lineTrk,
          cleanTracking: normalizeTracking(lineTrk)
        };
        const resolution = resolveScanMatch(subScan);
        if (resolution.order) {
          subScan.matchedOrderId = resolution.order.orderId;
          subScan.matchedSku = resolution.order.sku;
          subScan.matchedQty = resolution.order.qty;
          subScan.matchedCarrier = resolution.order.carrier;
          subScan.matchResult = resolution.result;
        } else {
          subScan.matchResult = resolution.result;
        }

        const existsIdx = state.scans.findIndex((s) => s.id === subScan.id);
        if (existsIdx !== -1) {
          state.scans[existsIdx] = subScan;
        } else {
          state.scans.unshift(subScan);
        }
      });
      SyncService.saveLocalScans(state.scans);
      renderAll();

      const toast = $('desktop-remote-toast');
      if (toast) {
        toast.innerText = `📱 มือถือ (${remoteScan.scanner}) ส่งข้อมูลเป็นชุด ${lines.length} รายการ`;
        toast.classList.remove('hidden');
        setTimeout(() => toast.classList.add('hidden'), 3500);
      }
      return;
    }

    // Re-resolve match dynamically using desktop's state.orders
    const resolution = resolveScanMatch(remoteScan);
    if (resolution.order) {
      remoteScan.matchedOrderId = resolution.order.orderId;
      remoteScan.matchedSku = resolution.order.sku;
      remoteScan.matchedQty = resolution.order.qty;
      remoteScan.matchedCarrier = resolution.order.carrier;
      remoteScan.matchResult = resolution.result;
    } else if (!remoteScan.matchResult) {
      remoteScan.matchResult = resolution.result;
    }

    const existsIdx = state.scans.findIndex((s) => s.id === remoteScan.id);
    if (existsIdx !== -1) {
      state.scans[existsIdx] = remoteScan;
    } else {
      state.scans.unshift(remoteScan);
    }
    SyncService.saveLocalScans(state.scans);
    renderAll();

    // Show brief notification on desktop
    const toast = $('desktop-remote-toast');
    if (toast) {
      toast.innerText = `📱 มือถือ (${remoteScan.scanner}) สแกน: ${remoteScan.trackingId} [${remoteScan.matchResult}]`;
      toast.classList.remove('hidden');
      setTimeout(() => toast.classList.add('hidden'), 3500);
    }
  }

  // =========================================================================
  // SUPABASE CLOUD PERSISTENCE & CROSS-DEVICE DATA SYNCHRONIZATION
  // =========================================================================
  function handleRemoteScansBatch(remoteScans) {
    if (!Array.isArray(remoteScans) || remoteScans.length === 0) return;
    let added = 0;
    const existingIds = new Set(state.scans.map((s) => s.id));
    const existingCleanDate = new Set(state.scans.map((s) => `${s.scanDate}|${s.cleanTracking}`));

    remoteScans.forEach((rs) => {
      const clean = rs.cleanTracking || normalizeTracking(rs.trackingId);
      const cleanKey = `${rs.scanDate || state.activeDate}|${clean}`;
      if (!existingIds.has(rs.id) && !existingCleanDate.has(cleanKey)) {
        existingIds.add(rs.id);
        existingCleanDate.add(cleanKey);

        const resolution = resolveScanMatch(rs);
        if (resolution.order) {
          rs.matchedOrderId = resolution.order.orderId;
          rs.matchedSku = resolution.order.sku;
          rs.matchedQty = resolution.order.qty;
          rs.matchedCarrier = resolution.order.carrier;
          rs.matchResult = resolution.result;
        } else if (!rs.matchResult) {
          rs.matchResult = resolution.result;
        }

        state.scans.unshift(rs);
        added++;
      }
    });

    if (added > 0) {
      SyncService.saveLocalScans(state.scans);
      reconcileScansAndOrders();
      renderAll();
      const toast = $('desktop-remote-toast');
      if (toast) {
        toast.innerText = `☁️ ซิงค์ข้อมูลสแกนจากเครื่องอื่นเพิ่ม ${added} รายการ`;
        toast.classList.remove('hidden');
        setTimeout(() => toast.classList.add('hidden'), 3500);
      }
    }
  }

  // =========================================================================
  // UNIVERSAL DEDUPLICATION & ORDER IMPORT ENGINE
  // =========================================================================
  function processAndDeduplicateOrders(incomingOrders, targetDate) {
    if (!Array.isArray(incomingOrders) || incomingOrders.length === 0) {
      return { added: 0, updatedTracking: 0, newOrdersList: [] };
    }

    const effectiveTargetDate = targetDate || state.activeDate;

    // Index existing state orders FOR THIS TARGET DATE ONLY into quick lookup maps
    const trackingSkuMap = new Map();
    const trackingOnlyMap = new Map();
    const orderSkuMap = new Map();
    const orderOnlyMap = new Map();

    state.orders.forEach((o) => {
      if (o.shipDate !== effectiveTargetDate) return;
      const cleanTrk = o.cleanTracking ? String(o.cleanTracking).trim() : '';
      const orderId = o.orderId ? String(o.orderId).trim() : '';
      const sku = o.sku ? String(o.sku).trim() : '';

      if (cleanTrk) {
        const trkKey = `TRK:${cleanTrk}|${sku}`;
        trackingSkuMap.set(trkKey, o);
        if (!trackingOnlyMap.has(cleanTrk)) {
          trackingOnlyMap.set(cleanTrk, o);
        }
      }
      if (orderId) {
        const ordKey = `ORD:${orderId}|${sku}`;
        orderSkuMap.set(ordKey, o);
        if (!orderOnlyMap.has(orderId)) {
          orderOnlyMap.set(orderId, []);
        }
        orderOnlyMap.get(orderId).push(o);
      }
    });

    const filteredNewOrders = [];
    let updatedTrackingCount = 0;

    incomingOrders.forEach((no) => {
      no.shipDate = effectiveTargetDate;
      const cleanTrk = no.cleanTracking ? String(no.cleanTracking).trim() : (no.trackingId ? normalizeTracking(no.trackingId) : '');
      const orderId = no.orderId ? String(no.orderId).trim() : '';
      const sku = no.sku ? String(no.sku).trim() : '';

      no.cleanTracking = cleanTrk;
      const trkKey = cleanTrk ? `TRK:${cleanTrk}|${sku}` : null;
      const ordKey = orderId ? `ORD:${orderId}|${sku}` : null;

      // 1. Exact match by Tracking + SKU
      if (trkKey && trackingSkuMap.has(trkKey)) {
        const existing = trackingSkuMap.get(trkKey);
        existing.shipDate = effectiveTargetDate;
        if (no.carrier && !existing.carrier) existing.carrier = no.carrier;
        if (no.orderStatus) existing.orderStatus = no.orderStatus;
        if (no.isCancelled !== undefined) existing.isCancelled = no.isCancelled;
        return; // Exists, deduplicated
      }

      // 2. Match by Tracking number alone (single-item parcel)
      if (cleanTrk && trackingOnlyMap.has(cleanTrk)) {
        const existing = trackingOnlyMap.get(cleanTrk);
        if (existing.sku === no.sku || !existing.sku || !no.sku) {
          existing.shipDate = effectiveTargetDate;
          if (no.carrier && !existing.carrier) existing.carrier = no.carrier;
          if (no.orderStatus) existing.orderStatus = no.orderStatus;
          if (no.isCancelled !== undefined) existing.isCancelled = no.isCancelled;
          return; // Exists, deduplicated
        }
      }

      // 3. Match by Order ID + SKU (untracked order receiving tracking)
      if (ordKey && orderSkuMap.has(ordKey)) {
        const existing = orderSkuMap.get(ordKey);
        if (!existing.cleanTracking && cleanTrk) {
          existing.cleanTracking = cleanTrk;
          existing.trackingId = no.trackingId || cleanTrk;
          existing.shipDate = effectiveTargetDate;
          if (no.carrier) existing.carrier = no.carrier;
          if (no.orderStatus) existing.orderStatus = no.orderStatus;
          if (no.isCancelled !== undefined) existing.isCancelled = no.isCancelled;
          trackingSkuMap.set(trkKey, existing);
          trackingOnlyMap.set(cleanTrk, existing);
          updatedTrackingCount++;
          return;
        } else {
          existing.shipDate = effectiveTargetDate;
          if (no.carrier && !existing.carrier) existing.carrier = no.carrier;
          if (no.orderStatus) existing.orderStatus = no.orderStatus;
          return; // Already exists
        }
      }

      // 4. Match by Order ID alone when order had no tracking
      if (orderId && orderOnlyMap.has(orderId)) {
        const existingList = orderOnlyMap.get(orderId);
        const untracked = existingList.find((x) => !x.cleanTracking);
        if (untracked && cleanTrk && (existingList.length === 1 || untracked.sku === no.sku)) {
          untracked.cleanTracking = cleanTrk;
          untracked.trackingId = no.trackingId || cleanTrk;
          untracked.shipDate = effectiveTargetDate;
          if (no.carrier) untracked.carrier = no.carrier;
          if (no.orderStatus) untracked.orderStatus = no.orderStatus;
          if (no.isCancelled !== undefined) untracked.isCancelled = no.isCancelled;
          if (trkKey) trackingSkuMap.set(trkKey, untracked);
          trackingOnlyMap.set(cleanTrk, untracked);
          updatedTrackingCount++;
          return;
        }
      }

      // 5. Genuine new order
      filteredNewOrders.push(no);
      if (trkKey) trackingSkuMap.set(trkKey, no);
      if (cleanTrk) trackingOnlyMap.set(cleanTrk, no);
      if (ordKey) orderSkuMap.set(ordKey, no);
      if (orderId) {
        if (!orderOnlyMap.has(orderId)) orderOnlyMap.set(orderId, []);
        orderOnlyMap.get(orderId).push(no);
      }
    });

    if (filteredNewOrders.length > 0) {
      state.orders = state.orders.concat(filteredNewOrders);
    }

    return {
      added: filteredNewOrders.length,
      updatedTracking: updatedTrackingCount,
      newOrdersList: filteredNewOrders
    };
  }

  function handleRemoteOrdersBatch(remoteOrders) {
    if (!Array.isArray(remoteOrders) || remoteOrders.length === 0) return;
    const res = processAndDeduplicateOrders(remoteOrders, state.activeDate);
    if (res.added > 0 || res.updatedTracking > 0) {
      SyncService.saveLocalOrders(state.orders);
    }
    const count = reconcileScansAndOrders();
    renderAll();
    if (res.added > 0 || count > 0) {
      const toast = $('desktop-remote-toast');
      if (toast) {
        toast.innerText = `✨ ได้รับคำสั่งซื้อใหม่ ${res.added} รายการ และจับคู่สำเร็จ ${count} รายการ`;
        toast.classList.remove('hidden');
        setTimeout(() => toast.classList.add('hidden'), 4000);
      }
    }
  }

  let cloudPushDebounceTimer = null;
  function triggerCloudPushDebounced(date) {
    if (cloudPushDebounceTimer) clearTimeout(cloudPushDebounceTimer);
    cloudPushDebounceTimer = setTimeout(async () => {
      const targetDate = date || state.activeDate;
      const ok = await SyncService.pushCloudData(targetDate, state.orders, state.scans, state.scannerName);
      if (ok) {
        updateCloudSyncStatusUi('synced');
      }
    }, 1200);
  }

  let isSyncingCloud = false;
  let pendingSyncManual = null;
  async function syncWithCloud(isManual = false) {
    if (isSyncingCloud) {
      pendingSyncManual = Boolean(pendingSyncManual || isManual);
      return;
    }
    isSyncingCloud = true;
    const syncedDate = state.activeDate;
    updateCloudSyncStatusUi('syncing');

    try {
      const targetDate = syncedDate;
      const nextDateObj = new Date(targetDate);
      nextDateObj.setDate(nextDateObj.getDate() + 1);
      const nextDate = formatDate(nextDateObj);

      const [cloudData, nextDayData, cloudPairings, cloudMasterPool] = await Promise.all([
        SyncService.fetchCloudData(targetDate),
        SyncService.fetchCloudData(nextDate).catch(() => null),
        typeof SyncService.fetchSplitPairings === 'function' ? SyncService.fetchSplitPairings().catch(() => null) : Promise.resolve(null),
        typeof SyncService.fetchMasterPool === 'function' ? SyncService.fetchMasterPool().catch(() => []) : Promise.resolve([])
      ]);

      if (cloudPairings && Array.isArray(cloudPairings.pairings)) {
        state.pairings = cloudPairings.pairings;
        if (cloudPairings.adminPin) state.adminPin = cloudPairings.adminPin;
      }
      if (Array.isArray(cloudMasterPool) && cloudMasterPool.length > 0) {
        state.masterPool = cloudMasterPool;
      }

      const mergeCloudScans = (scansList, fallbackDate) => {
        if (!Array.isArray(scansList) || scansList.length === 0) return;
        const localById = new Map(state.scans.map((s) => [s.id, s]));
        const localByCleanDate = new Map(state.scans.map((s) => [`${s.scanDate}|${s.cleanTracking}`, s]));

        scansList.forEach((cs) => {
          const clean = cs.cleanTracking || normalizeTracking(cs.trackingId);
          const cleanKey = `${cs.scanDate || fallbackDate}|${clean}`;
          const existingLocal = localById.get(cs.id) || localByCleanDate.get(cleanKey);
          if (existingLocal) {
            // Propagate pulled-back status from cloud if marked on another device
            if (cs.isPulledBack && !existingLocal.isPulledBack) {
              existingLocal.isPulledBack = true;
              existingLocal.pulledBackAt = cs.pulledBackAt || '';
              existingLocal.pulledBackDate = cs.pulledBackDate || '';
              existingLocal.pulledBackBy = cs.pulledBackBy || '';
              existingLocal.pulledBackReason = cs.pulledBackReason || '';
            }
            return;
          }
          localById.set(cs.id, cs);
          localByCleanDate.set(cleanKey, cs);

          const resolution = resolveScanMatch(cs);
          if (resolution.order) {
            cs.matchedOrderId = resolution.order.orderId;
            cs.matchedSku = resolution.order.sku;
            cs.matchedQty = resolution.order.qty;
            cs.matchedCarrier = resolution.order.carrier;
            cs.matchResult = resolution.result;
          } else if (!cs.matchResult) {
            cs.matchResult = resolution.result;
          }

          state.scans.unshift(cs);
        });
      };

      if (cloudData) {
        // 1. Sync Orders from Cloud first (Cloud is authoritative when populated, replacing stale/bloated local cache)
        if (Array.isArray(cloudData.orders) && cloudData.orders.length > 0) {
          state.orders = state.orders.filter((o) => o.shipDate !== targetDate);
          processAndDeduplicateOrders(cloudData.orders, targetDate);
        }

        // 2. Merge Scans from Cloud for targetDate
        mergeCloudScans(cloudData.scans, targetDate);
      }

      // 2b. Also merge next day's morning truck-loading scans so orders scanned next morning show as Scanned automatically
      if (nextDayData && Array.isArray(nextDayData.scans)) {
        mergeCloudScans(nextDayData.scans, nextDate);
      }

      // 3. Push to Cloud only if local has new scans, or if Cloud has NO orders yet for this date
      const currentScansForDate = state.scans.filter((s) => s.scanDate === targetDate);
      const currentOrdersForDate = state.orders.filter((o) => o.shipDate === targetDate);
      const cloudScanCount = cloudData && Array.isArray(cloudData.scans) ? cloudData.scans.length : 0;
      const cloudOrderCount = cloudData && Array.isArray(cloudData.orders) ? cloudData.orders.length : 0;

      if (currentScansForDate.length > cloudScanCount || (cloudOrderCount === 0 && currentOrdersForDate.length > 0)) {
        await SyncService.pushCloudData(targetDate, state.orders, state.scans, state.scannerName);
        SyncService.broadcastScans(state.scans);
        SyncService.broadcastOrders(state.orders);
      }

      SyncService.saveLocalScans(state.scans);
      SyncService.saveLocalOrders(state.orders);
      reconcileScansAndOrders();
      renderAll();

      updateCloudSyncStatusUi('synced');

      if (isManual) {
        const toast = $('desktop-remote-toast');
        const count = state.scans.filter((s) => s.scanDate === targetDate).length;
        const ordCount = state.orders.filter((o) => o.shipDate === targetDate).length;
        if (toast) {
          toast.innerText = `☁️ ซิงค์คลาวด์สำเร็จ! ยอดวันที่ ${targetDate}: สแกน ${count} ชิ้น, คำสั่งซื้อ ${ordCount} รายการ`;
          toast.classList.remove('hidden');
          setTimeout(() => toast.classList.add('hidden'), 4000);
        }
      }
    } catch (err) {
      console.error('syncWithCloud error:', err);
      updateCloudSyncStatusUi('offline');
    } finally {
      isSyncingCloud = false;
      if (pendingSyncManual !== null || state.activeDate !== syncedDate) {
        const nextManual = Boolean(pendingSyncManual);
        pendingSyncManual = null;
        syncWithCloud(nextManual);
      }
    }
  }

  function updateCloudSyncStatusUi(status) {
    const badge = $('cloud-sync-badge');
    if (!badge) return;

    if (status === 'syncing') {
      badge.className = 'px-2 py-0.5 text-[10px] font-bold rounded-full bg-sky-50 text-sky-700 border border-sky-200 flex items-center gap-1 shadow-2xs';
      badge.innerHTML = `<span class="w-1.5 h-1.5 rounded-full bg-sky-500 animate-spin"></span><span id="cloud-sync-text">กำลังซิงค์...</span>`;
    } else if (status === 'synced' || status === 'online') {
      const now = new Date();
      const timeStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
      badge.className = 'px-2 py-0.5 text-[10px] font-bold rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 flex items-center gap-1 shadow-2xs';
      badge.innerHTML = `<span class="w-1.5 h-1.5 rounded-full bg-emerald-500"></span><span id="cloud-sync-text">คลาวด์ซิงค์ ${timeStr}</span>`;
    } else if (status === 'connecting') {
      badge.className = 'px-2 py-0.5 text-[10px] font-bold rounded-full bg-amber-50 text-amber-700 border border-amber-200 flex items-center gap-1 shadow-2xs';
      badge.innerHTML = `<span class="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse"></span><span id="cloud-sync-text">กำลังเชื่อมต่อ</span>`;
    } else if (status === 'offline') {
      badge.className = 'px-2 py-0.5 text-[10px] font-bold rounded-full bg-slate-100 text-slate-600 border border-slate-200 flex items-center gap-1 shadow-2xs';
      badge.innerHTML = `<span class="w-1.5 h-1.5 rounded-full bg-slate-400"></span><span id="cloud-sync-text">ออฟไลน์ (ในเครื่อง)</span>`;
    }
  }

  function setupCloudSyncControls() {
    const btnSync = $('btn-sync-cloud');
    if (btnSync) {
      btnSync.addEventListener('click', async () => {
        btnSync.classList.add('opacity-75', 'cursor-wait');
        await syncWithCloud(true);
        btnSync.classList.remove('opacity-75', 'cursor-wait');
      });
    }
  }

  // =========================================================================
  // BARCODE GUN & CAMERA CONTROLS
  // =========================================================================
  function setupBarcodeGunInput() {
    const input = $('input-barcode-gun');
    if (input) {
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          const val = input.value.trim();
          if (val) {
            processScannedBarcode(val, 'ปืนสแกน');
            input.value = '';
          }
        }
      });

      // Handle paste event for pasting multiple barcodes at once
      input.addEventListener('paste', () => {
        setTimeout(() => {
          const val = input.value.trim();
          if (val && (val.includes('\n') || val.includes('\r') || val.includes(','))) {
            processScannedBarcode(val, 'วางข้อมูลเป็นชุด');
            input.value = '';
          }
        }, 60);
      });
    }

    // Auto-focus button
    const btnFocus = $('btn-refocus-gun');
    if (btnFocus && input) {
      btnFocus.addEventListener('click', () => {
        input.focus();
      });
    }

    // Scan Mode Switcher (DISPATCH vs PULLBACK)
    const setScanMode = (mode) => {
      state.scanMode = mode === 'PULLBACK' ? 'PULLBACK' : 'DISPATCH';
      const btnDisp = $('btn-scan-mode-dispatch');
      const btnPull = $('btn-scan-mode-pullback');
      const lblText = $('label-barcode-gun-text');
      const lblWrap = $('label-barcode-gun');
      const hint = $('scan-mode-hint');

      if (state.scanMode === 'PULLBACK') {
        if (btnDisp) btnDisp.className = 'py-2 px-2.5 rounded-xl text-[11px] font-bold border-2 border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100 transition flex items-center justify-center gap-1.5 cursor-pointer';
        if (btnPull) btnPull.className = 'py-2 px-2.5 rounded-xl text-[11px] font-bold border-2 border-amber-600 bg-amber-500 text-white shadow-sm transition flex items-center justify-center gap-1.5 cursor-pointer';
        if (lblText) lblText.textContent = '↩️ ยิงบาร์โค้ดเพื่อดึงพัสดุลงจากรถ (ยกเลิกกลางทาง)';
        if (lblWrap) lblWrap.className = 'block text-[11px] font-bold text-amber-700 uppercase mb-1 flex items-center justify-between';
        if (input) {
          input.placeholder = '↩️ ส่องปืนยิงบาร์โค้ดพัสดุที่ลูกค้ายกเลิกเพื่อดึงออก...';
          input.className = 'w-full pl-3 pr-10 py-3 text-sm font-mono font-bold tracking-wider rounded-xl border-2 border-amber-500 focus:outline-none focus:ring-4 focus:ring-amber-100 bg-amber-50/40 text-amber-950 placeholder:text-amber-600/70';
          input.focus();
        }
        if (hint) hint.innerHTML = '<strong class="text-amber-800">⚠️ กำลังอยู่ในโหมดดึงของลงจากรถ:</strong> ยิงบาร์โค้ดเดิมเพื่อบันทึกว่าดึงของคืนสต็อกแล้ว (ไม่ลบประวัติเดิม)';
      } else {
        if (btnDisp) btnDisp.className = 'py-2 px-2.5 rounded-xl text-[11px] font-bold border-2 border-emerald-600 bg-emerald-600 text-white shadow-xs transition flex items-center justify-center gap-1.5 cursor-pointer';
        if (btnPull) btnPull.className = 'py-2 px-2.5 rounded-xl text-[11px] font-bold border-2 border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100 transition flex items-center justify-center gap-1.5 cursor-pointer';
        if (lblText) lblText.textContent = 'ช่องรับข้อมูลปืนสแกน (Barcode Gun)';
        if (lblWrap) lblWrap.className = 'block text-[11px] font-bold text-emerald-700 uppercase mb-1 flex items-center justify-between';
        if (input) {
          input.placeholder = 'ส่องปืนยิงบาร์โค้ดที่นี่...';
          input.className = 'w-full pl-3 pr-10 py-3 text-sm font-mono font-bold tracking-wider rounded-xl border-2 border-emerald-500 focus:outline-none focus:ring-4 focus:ring-emerald-100 bg-emerald-50/20 text-slate-900 placeholder:text-slate-400';
          input.focus();
        }
        if (hint) hint.textContent = 'โหมดปกติ: ยิงพัสดุขึ้นรถขนส่ง • หากลูกค้ายกเลิกกลางทางก่อนรถออก ให้สลับเป็น "↩️ ดึงของลง" แล้วยิงซ้ำเพื่อบันทึกคืนสต็อก';
      }
    };

    $('btn-scan-mode-dispatch')?.addEventListener('click', () => setScanMode('DISPATCH'));
    $('btn-scan-mode-pullback')?.addEventListener('click', () => setScanMode('PULLBACK'));
  }

  function setupCameraButtons() {
    // Desktop Camera Toggle
    const btnCam = $('btn-toggle-camera');
    if (btnCam) {
      btnCam.addEventListener('click', async () => {
        if (CameraScanner.isRunning()) {
          await CameraScanner.stop();
          updateCameraButtons(false);
        } else {
          const ok = await CameraScanner.start('reader', 'camera-box', (decodedText) => {
            processScannedBarcode(decodedText, 'กล้องเว็บแคม');
          });
          updateCameraButtons(ok);
        }
      });
    }

    // Mobile Camera Toggle
    const btnMobileCam = $('btn-toggle-mobile-camera');
    if (btnMobileCam) {
      btnMobileCam.addEventListener('click', async () => {
        if (CameraScanner.isRunning()) {
          await CameraScanner.stop();
          updateCameraButtons(false);
        } else {
          const ok = await CameraScanner.start('reader-mobile', 'camera-box-mobile', (decodedText) => {
            processScannedBarcode(decodedText, 'กล้องมือถือ');
          });
          updateCameraButtons(ok);
        }
      });
    }
  }

  function updateCameraButtons(running) {
    const btnCam = $('btn-toggle-camera');
    const btnMobileCam = $('btn-toggle-mobile-camera');

    if (btnCam) {
      btnCam.innerHTML = running
        ? '<i data-lucide="camera-off" class="w-4 h-4"></i> ปิดกล้องสแกน'
        : '<i data-lucide="camera" class="w-4 h-4"></i> เปิดกล้องสแกนเนอร์';
    }
    if (btnMobileCam) {
      btnMobileCam.innerHTML = running
        ? '<i data-lucide="camera-off" class="w-4 h-4"></i> ปิดกล้อง'
        : '<i data-lucide="camera" class="w-4 h-4"></i> เปิดกล้องสแกนเนอร์';
    }
    lucide.createIcons();
  }

  const THAI_MONTHS_SHORT = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
  function formatThaiDateBadge(isoStr) {
    if (!isoStr) return '';
    const parts = isoStr.split('-');
    if (parts.length < 3) return isoStr;
    const y = parseInt(parts[0], 10) + 543;
    const m = parseInt(parts[1], 10) - 1;
    const d = parseInt(parts[2], 10);
    return `${d} ${THAI_MONTHS_SHORT[m] || ''} ${y}`;
  }

  function updateDateBadge() {
    const lbl = $('selected-date-label');
    if (lbl && state.activeDate) {
      lbl.textContent = formatThaiDateBadge(state.activeDate);
    }
  }

  function renderAll() {
    updateDateBadge();
    if (state.viewMode === 'month') {
      loadAndRenderMonthlyData();
    } else if (state.viewMode === 'week') {
      loadAndRenderWeeklyData();
    } else {
      renderKPIs();
      renderOrdersTable();
      renderScansTable();
      updateCarrierDropdown();
    }
  }

  function renderKPIs() {
    const kpis = calculateKPIs();

    // 1. Unique Orders (พัสดุต้องส่ง)
    if ($('kpi-unique-orders')) $('kpi-unique-orders').innerText = kpis.uniqueOrdersCount.toLocaleString();
    if ($('kpi-unique-orders-sub')) $('kpi-unique-orders-sub').innerText = `เป้าหมายส่งวันนี้ (รวม ${kpis.totalItemsQty} ชิ้น)`;

    // 2. Scanned Today (พบสแกนตรงวันแล้ว)
    if ($('kpi-scanned-orders')) $('kpi-scanned-orders').innerText = kpis.scannedOrdersCount.toLocaleString();

    // 3. Not Scanned / Missing (ยังไม่สแกน / ตกหล่น) - Alert highlight!
    const elMissing = $('kpi-missing-orders');
    if (elMissing) {
      elMissing.innerText = kpis.notScannedOrdersCount.toLocaleString();
      if (kpis.notScannedOrdersCount > 0) {
        elMissing.parentElement.classList.add('border-rose-400', 'bg-rose-50/40');
      } else {
        elMissing.parentElement.classList.remove('border-rose-400', 'bg-rose-50/40');
      }
    }

    // 4. Total Scans (สแกนทั้งหมด ครั้ง)
    if ($('kpi-total-scans')) $('kpi-total-scans').innerText = kpis.totalScansCount.toLocaleString();

    // 5. Unique Scans (สแกนเลขไม่ซ้ำ พัสดุ)
    if ($('kpi-unique-scans')) $('kpi-unique-scans').innerText = kpis.uniqueScansCount.toLocaleString();

    // 6. Extra Scans (สแกนเกินรายการส่ง พัสดุ)
    if ($('kpi-extra-scans')) $('kpi-extra-scans').innerText = kpis.extraScansCount.toLocaleString();
    if ($('kpi-extra-scans-sub')) {
      if (kpis.crossDayExtraScansCount > 0) {
        $('kpi-extra-scans-sub').innerText = `สแกนย้อนหลังวันอื่น ${kpis.crossDayExtraScansCount} • ยังไม่พบออเดอร์ ${kpis.unmatchedExtraScansCount}`;
      } else {
        $('kpi-extra-scans-sub').innerText = 'ยิงสแกนรอบวันอื่น หรือยังไม่อัปโหลดไฟล์';
      }
    }

    // Daily Report Header Date Badge & Order Type Filter Counts
    const thaiDateText = formatThaiDateBadge(state.activeDate);
    if ($('daily-report-date-badge')) $('daily-report-date-badge').innerText = `${thaiDateText} (${state.activeDate})`;
    if ($('daily-carrier-date-label')) $('daily-carrier-date-label').innerText = `${thaiDateText} • ${getOrderTypeFilterLabel()}`;
    if (kpis.typeCounts) {
      if ($('daily-type-count-all')) $('daily-type-count-all').innerText = `${kpis.typeCounts.all} กล่อง`;
      if ($('daily-type-count-ready')) $('daily-type-count-ready').innerText = `${kpis.typeCounts.ready} กล่อง`;
      if ($('daily-type-count-preorder')) $('daily-type-count-preorder').innerText = `${kpis.typeCounts.preorder} กล่อง`;
    }

    // 7. Duplicate Scans (สแกนซ้ำในวันเดียวกัน ครั้งเกิน)
    if ($('kpi-duplicate-scans')) $('kpi-duplicate-scans').innerText = kpis.duplicateScansCount.toLocaleString();

    // 8. Duplicate in Orders (Tracking ซ้ำในรายการส่ง)
    if ($('kpi-duplicate-orders')) $('kpi-duplicate-orders').innerText = kpis.duplicateOrdersCount.toLocaleString();

    // 9. Invalid Data (ข้อมูลไม่ครบ / จำนวนผิด)
    if ($('kpi-invalid-data')) $('kpi-invalid-data').innerText = kpis.invalidDataCount.toLocaleString();

    // Progress Bar & Percentage
    const progressBar = $('progress-bar-fill');
    const progressText = $('progress-bar-text');
    const progressDetail = $('progress-bar-detail');

    if (progressBar) {
      progressBar.style.width = `${kpis.completionRate}%`;
    }
    if (progressText) {
      progressText.innerText = `${kpis.completionRate}%`;
    }
    if (progressDetail) {
      const modeTag = state.orderTypeFilter === 'all' ? '' : `[${getOrderTypeFilterLabel()}] `;
      progressDetail.innerText = `${modeTag}ส่งมอบแล้ว ${kpis.scannedOrdersCount} จาก ${kpis.uniqueOrdersCount} กล่อง`;
    }

    // Update Quick Filter Badges
    if ($('badge-count-all')) $('badge-count-all').innerText = kpis.uniqueOrdersCount;
    if ($('badge-count-qty')) $('badge-count-qty').innerText = kpis.totalItemsQty;
    if ($('badge-count-missing')) $('badge-count-missing').innerText = kpis.notScannedOrdersCount;
    if ($('badge-count-scanned')) $('badge-count-scanned').innerText = kpis.scannedOrdersCount;
    if ($('badge-count-extra')) $('badge-count-extra').innerText = kpis.extraScansCount;
    if ($('badge-count-untracked')) $('badge-count-untracked').innerText = (kpis.untrackedOrdersCount + kpis.cancelledOrdersCount);

    renderUntrackedAlerts(kpis);
    renderDailyCarrierBreakdown();
    renderDailyMissingPreview();
  }

  function jumpToDailyOrdersFilter(filterType) {
    switchTab('tab-orders');
    state.currentFilter = filterType;
    document.querySelectorAll('.filter-pill').forEach((b) => {
      if (b.dataset.filter === filterType) {
        b.classList.add('active', 'bg-emerald-600', 'text-white');
        b.classList.remove('bg-slate-100', 'text-slate-700');
      } else {
        b.classList.remove('active', 'bg-emerald-600', 'text-white');
        if (!b.classList.contains('bg-amber-50')) {
          b.classList.add('bg-slate-100', 'text-slate-700');
        }
      }
    });
    renderOrdersTable();
  }

  function setupDailyReportControls() {
    $('card-kpi-orders')?.addEventListener('click', () => jumpToDailyOrdersFilter('all'));
    $('card-kpi-scanned')?.addEventListener('click', () => jumpToDailyOrdersFilter('scanned'));
    $('card-kpi-missing')?.addEventListener('click', () => jumpToDailyOrdersFilter('missing'));
    $('card-kpi-scans')?.addEventListener('click', () => switchTab('tab-scan'));
    $('btn-daily-jump-missing')?.addEventListener('click', () => jumpToDailyOrdersFilter('missing'));
    $('btn-daily-missing-see-all')?.addEventListener('click', () => jumpToDailyOrdersFilter('missing'));
    $('btn-daily-export-quick')?.addEventListener('click', () => exportToExcel());
    document.querySelectorAll('.order-type-pill').forEach((btn) => {
      btn.addEventListener('click', () => setOrderTypeFilter(btn.dataset.orderType));
    });
    $('filter-order-type')?.addEventListener('change', (e) => setOrderTypeFilter(e.target.value));
  }

  function renderDailyCarrierBreakdown() {
    const tbody = $('daily-carrier-breakdown-body');
    if (!tbody) return;

    const targetDate = state.activeDate;
    const activeOrders = state.orders.filter((o) =>
      o.shipDate === targetDate &&
      matchesOrderTypeFilter(o) &&
      !o.isCancelled &&
      !(o.orderStatus && (o.orderStatus.includes('ยกเลิก') || o.orderStatus.toLowerCase().includes('cancel'))) &&
      Boolean(o.cleanTracking)
    );

    if (activeOrders.length === 0) {
      tbody.innerHTML = `<tr><td colspan="5" class="py-6 text-center text-slate-400">ไม่มีรายการคำสั่งซื้อของวันที่ ${escapeHtml(formatThaiDateBadge(targetDate))}</td></tr>`;
      return;
    }

    const byCarrier = {};
    const seenTrkByCarrier = {};
    activeOrders.forEach((o) => {
      const c = o.carrier || 'ทั่วไป';
      if (!byCarrier[c]) {
        byCarrier[c] = { total: 0, scanned: 0, missing: 0 };
        seenTrkByCarrier[c] = new Set();
      }
      if (seenTrkByCarrier[c].has(o.cleanTracking)) return;
      seenTrkByCarrier[c].add(o.cleanTracking);

      byCarrier[c].total++;
      const st = getOrderStatus(o);
      if (st === 'สแกนแล้ว' || st === 'สแกนซ้ำ') {
        byCarrier[c].scanned++;
      } else if (st === 'ยังไม่สแกน / ตกหล่น') {
        byCarrier[c].missing++;
      }
    });

    const rowsHtml = Object.entries(byCarrier)
      .sort((a, b) => b[1].total - a[1].total)
      .map(([carrier, stats]) => {
        const pct = stats.total > 0 ? Math.round((stats.scanned / stats.total) * 100) : 0;
        return `
          <tr class="hover:bg-slate-50 transition">
            <td class="py-2.5 px-3.5 font-semibold text-slate-800">${escapeHtml(carrier)}</td>
            <td class="py-2.5 px-2.5 text-center font-mono font-bold text-slate-800">${stats.total}</td>
            <td class="py-2.5 px-2.5 text-center font-mono font-bold text-emerald-600">${stats.scanned}</td>
            <td class="py-2.5 px-2.5 text-center font-mono font-bold ${stats.missing > 0 ? 'text-rose-600' : 'text-slate-400'}">${stats.missing}</td>
            <td class="py-2.5 px-3 text-right">
              <div class="inline-flex items-center gap-2">
                <div class="w-16 bg-slate-100 rounded-full h-1.5 overflow-hidden">
                  <div class="bg-emerald-500 h-1.5" style="width: ${pct}%"></div>
                </div>
                <span class="font-mono font-bold text-[11px] ${pct === 100 ? 'text-emerald-600' : 'text-slate-600'}">${pct}%</span>
              </div>
            </td>
          </tr>
        `;
      }).join('');

    tbody.innerHTML = rowsHtml;
  }

  function renderDailyMissingPreview() {
    const tbody = $('daily-missing-preview-body');
    const countEl = $('daily-missing-preview-count');
    if (!tbody) return;

    const targetDate = state.activeDate;
    const missingOrders = state.orders.filter((o) =>
      o.shipDate === targetDate && matchesOrderTypeFilter(o) && getOrderStatus(o) === 'ยังไม่สแกน / ตกหล่น'
    );

    if (countEl) countEl.innerText = missingOrders.length.toLocaleString();

    if (missingOrders.length === 0) {
      const hasAnyOrders = state.orders.some((o) => o.shipDate === targetDate);
      tbody.innerHTML = hasAnyOrders
        ? `<tr><td colspan="4" class="py-6 text-center text-emerald-600 font-bold">✅ ยอดเยี่ยม! สแกนครบทุกกล่องของวันที่ ${escapeHtml(formatThaiDateBadge(targetDate))} แล้ว</td></tr>`
        : `<tr><td colspan="4" class="py-6 text-center text-slate-400">ยังไม่มีรายการคำสั่งซื้อของวันนี้</td></tr>`;
      return;
    }

    const previewList = missingOrders.slice(0, 20);
    let html = previewList.map((o, idx) => `
      <tr class="hover:bg-rose-50/40 transition">
        <td class="py-2 px-3 text-center font-mono text-slate-400">${idx + 1}</td>
        <td class="py-2 px-3 font-mono font-bold text-slate-900 whitespace-nowrap">${escapeHtml(o.trackingId || '-')}</td>
        <td class="py-2 px-3 text-slate-700 max-w-[180px] truncate" title="${escapeHtml(o.sku || '')}">${escapeHtml(o.sku || '-')}</td>
        <td class="py-2 px-3"><span class="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-100 text-slate-700 border border-slate-200">${escapeHtml(o.carrier || '-')}</span></td>
      </tr>
    `).join('');

    if (missingOrders.length > 20) {
      html += `<tr><td colspan="4" class="py-2 px-3 text-center text-[11px] font-semibold text-rose-700 bg-rose-50/60">และอีก ${missingOrders.length - 20} รายการ — กด "ดูทั้งหมดในแท็บ 2" ด้านบนครับ</td></tr>`;
    }

    tbody.innerHTML = html;
  }

  function renderUntrackedAlerts(kpis) {
    const dashAlert = $('dashboard-untracked-alert');
    const ordersAlert = $('orders-untracked-alert');

    const targetDate = state.activeDate;
    const allToday = state.orders.filter((o) => o.shipDate === targetDate && matchesOrderTypeFilter(o));
    const problemOrders = allToday.filter((o) => !o.cleanTracking || o.isCancelled || (o.orderStatus && (o.orderStatus.includes('ยกเลิก') || o.orderStatus.toLowerCase().includes('cancel'))));

    if (problemOrders.length === 0) {
      if (dashAlert) {
        dashAlert.classList.add('hidden');
        dashAlert.innerHTML = '';
      }
      if (ordersAlert) {
        ordersAlert.classList.add('hidden');
        ordersAlert.innerHTML = '';
      }
      return;
    }

    const displayOrders = problemOrders.slice(0, 5);
    const itemsHtml = displayOrders.map((o) => {
      const isCanc = o.isCancelled || (o.orderStatus && (o.orderStatus.includes('ยกเลิก') || o.orderStatus.toLowerCase().includes('cancel')));
      const statusText = isCanc ? 'ลูกค้ายกเลิก' : 'ยังไม่มีเลข Tracking';
      const badgeClass = isCanc ? 'bg-rose-100 text-rose-800 border-rose-300' : 'bg-amber-100 text-amber-900 border-amber-300';
      return `
        <div class="flex flex-wrap items-center justify-between gap-2 py-2 px-3 rounded-lg bg-white/90 border border-amber-200">
          <div class="flex items-center gap-2 min-w-0">
            <span class="px-2 py-0.5 rounded text-[10px] font-bold border shrink-0 ${badgeClass}">${statusText}</span>
            <span class="font-mono font-bold text-slate-800 text-xs shrink-0">${escapeHtml(o.orderId)}</span>
            <span class="text-xs text-slate-600 truncate max-w-[200px] sm:max-w-[320px]">${escapeHtml(o.sku)} (${o.qty || 1} ชิ้น)</span>
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            <button class="btn-quick-manage px-2.5 py-1 text-xs font-semibold rounded-md bg-amber-100 hover:bg-amber-200 text-amber-900 border border-amber-300 transition cursor-pointer" data-id="${o.id}">
              ตรวจสอบ / จัดการ
            </button>
            <button class="btn-quick-delete p-1 text-slate-400 hover:text-rose-600 rounded transition cursor-pointer" data-id="${o.id}" title="ลบรายการนี้">
              <i data-lucide="trash-2" class="w-4 h-4"></i>
            </button>
          </div>
        </div>
      `;
    }).join('');

    const moreHtml = problemOrders.length > 5 ? `
      <div class="pt-1.5 flex items-center justify-between text-xs text-amber-900 bg-amber-100/70 px-3 py-2 rounded-lg border border-amber-300">
        <span>และมีอีก <b>${problemOrders.length - 5}</b> คำสั่งซื้อที่ยังไม่มีเลข Tracking หรือลูกค้ายกเลิก</span>
        <button class="btn-jump-untracked font-bold text-amber-900 hover:text-amber-950 underline cursor-pointer">
          คลิกเพื่อกรองดูทั้งหมด ${problemOrders.length} รายการในตาราง →
        </button>
      </div>
    ` : '';

    const bannerHtml = `
      <div class="p-4 bg-amber-50 border-2 border-amber-400 rounded-2xl shadow-xs space-y-2.5">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-center gap-2 font-bold text-amber-900 text-sm sm:text-base">
            <i data-lucide="shield-alert" class="w-5 h-5 text-amber-600 shrink-0"></i>
            <span>⚠️ ตรวจพบ ${problemOrders.length} คำสั่งซื้อที่ไม่มีเลขพัสดุ / ลูกค้ายกเลิก</span>
          </div>
          <button class="btn-jump-untracked text-xs font-bold text-amber-800 hover:text-amber-950 underline cursor-pointer">
            กรองดูเฉพาะรายการนี้ในตาราง →
          </button>
        </div>
        <p class="text-xs text-amber-800 leading-relaxed">
          ระบบตรวจพบคำสั่งซื้อที่ <b>ไม่มีเลข Tracking หรือมีสถานะยกเลิก</b> ในไฟล์นำเข้า (เช่น ลูกค้ากดยกเลิกใน TikTok/Shopee ก่อนจัดส่ง) 
          กรุณาตรวจสอบในระบบร้านค้าก่อนแพ็คสินค้าขึ้นรถ เพื่อป้องกันการส่งของผิดพลาด
        </p>
        <div class="space-y-1.5 pt-1">
          ${itemsHtml}
        </div>
        ${moreHtml}
      </div>
    `;

    [dashAlert, ordersAlert].forEach((container) => {
      if (!container) return;
      container.classList.remove('hidden');
      container.innerHTML = bannerHtml;
    });

    document.querySelectorAll('.btn-jump-untracked').forEach((btn) => {
      btn.addEventListener('click', () => {
        switchTab('tab-orders');
        document.querySelectorAll('.filter-pill').forEach((b) => b.classList.remove('active', 'bg-emerald-600', 'text-white'));
        const untrackedPill = document.querySelector('.filter-pill[data-filter="untracked"]');
        if (untrackedPill) {
          untrackedPill.classList.add('active', 'bg-emerald-600', 'text-white');
        }
        state.currentFilter = 'untracked';
        renderOrdersTable();
      });
    });

    document.querySelectorAll('.btn-quick-manage').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.id;
        openOrderActionModal(id);
      });
    });

    document.querySelectorAll('.btn-quick-delete').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.id;
        deleteOrder(id);
      });
    });

    lucide.createIcons();
  }

  // =========================================================================
  // WEEKLY AUDIT ENGINE (ACTUAL SHIPPED vs WEEKLY PLAN + CROSS-WEEK ±14d + MASTER POOL)
  // =========================================================================
  let isFetchingWeeklyData = false;

  async function loadAndRenderWeeklyData() {
    if (isFetchingWeeklyData) return;
    isFetchingWeeklyData = true;

    const weekStart = state.activeWeekStart || getWeekStartString(getTodayString());
    const weekEnd = addDaysToDateString(weekStart, 6);
    const weekDays = [];
    for (let i = 0; i < 7; i++) weekDays.push(addDaysToDateString(weekStart, i));
    const weekDaySet = new Set(weekDays);

    // Fetch ±14 days around the week so cross-week shipments (early/late) are always resolved accurately!
    const fetchStart = addDaysToDateString(weekStart, -14);
    const fetchEnd = addDaysToDateString(weekEnd, 14);

    const tbody = $('weekly-daily-breakdown-body');
    if (tbody) {
      tbody.innerHTML = `
        <tr>
          <td colspan="8" class="py-10 text-center text-slate-400">
            <div class="inline-flex items-center gap-2">
              <i data-lucide="loader-2" class="w-5 h-5 text-teal-600 animate-spin"></i>
              <span>กำลังรวบรวมข้อมูลรายสัปดาห์ (${formatThaiWeekRange(weekStart)}) + คลัง Pre-order และออเดอร์ข้ามสัปดาห์...</span>
            </div>
          </td>
        </tr>
      `;
      lucide.createIcons();
    }

    try {
      const [windowBatches, cloudMasterPool, cloudPairings] = await Promise.all([
        typeof SyncService.fetchDateRangeCloudData === 'function'
          ? SyncService.fetchDateRangeCloudData(fetchStart, fetchEnd).catch(() => [])
          : Promise.resolve([]),
        typeof SyncService.fetchMasterPool === 'function'
          ? SyncService.fetchMasterPool().catch(() => [])
          : Promise.resolve([]),
        typeof SyncService.fetchSplitPairings === 'function'
          ? SyncService.fetchSplitPairings().catch(() => ({ pairings: [] }))
          : Promise.resolve({ pairings: [] })
      ]);

      if (Array.isArray(cloudMasterPool) && cloudMasterPool.length > 0) {
        state.masterPool = cloudMasterPool;
      }
      if (cloudPairings && Array.isArray(cloudPairings.pairings)) {
        state.pairings = cloudPairings.pairings;
      }

      const pairingLookup = (typeof SplitPairingService !== 'undefined' && SplitPairingService.buildPairingLookup)
        ? SplitPairingService.buildPairingLookup(state.pairings || [])
        : { childToPairing: new Map(), parentToPairing: new Map() };

      // 1. Build Master Pool lookup map
      const masterPoolMap = new Map();
      (state.masterPool || []).forEach((p) => {
        if (!p) return;
        const clean = p.cleanTracking || normalizeTracking(p.trackingId);
        if (clean && !masterPoolMap.has(clean)) masterPoolMap.set(clean, p);
      });

      // 2. Index ALL scans across ±14 days window (for checking if weekly orders were shipped early/late)
      const allWindowScanMap = new Map(); // cleanTracking -> { scanDate, scanTime, scanner, source }
      const pairedScannedByParent = new Map();
      const weekScansByDate = new Map(); // date -> unique active scans Map(cleanTrk -> scan)
      weekDays.forEach((d) => weekScansByDate.set(d, new Map()));

      const registerWindowScan = (s, fallbackDate) => {
        if (!s || s.isPulledBack || s.isBlocked) return;
        const clean = s.cleanTracking || normalizeTracking(s.trackingId);
        if (!clean) return;
        const sDate = s.scanDate || fallbackDate;
        const info = {
          scanDate: sDate,
          scanTime: s.scanTime || '',
          scanner: s.scanner || 'เจ้าหน้าที่คลัง',
          source: s.source || '',
          trackingId: s.trackingId || clean,
          cleanTracking: clean,
          matchedOrderId: s.matchedOrderId || '',
          matchedSku: s.matchedSku || '',
          matchedCarrier: s.matchedCarrier || ''
        };
        if (!allWindowScanMap.has(clean)) {
          allWindowScanMap.set(clean, info);
        }
        // Admin split pairing support
        const paired = pairingLookup.childToPairing.get(clean);
        if (paired) {
          if (!pairedScannedByParent.has(paired.parentTracking)) pairedScannedByParent.set(paired.parentTracking, new Set());
          pairedScannedByParent.get(paired.parentTracking).add(clean);
          const pInfo = pairingLookup.parentToPairing.get(paired.parentTracking);
          if (pInfo && pInfo.childTrackings.every((ch) => pairedScannedByParent.get(paired.parentTracking).has(ch))) {
            if (!allWindowScanMap.has(paired.parentTracking)) allWindowScanMap.set(paired.parentTracking, info);
          }
        }
        // Flash sub-box support
        if (typeof SplitPairingService !== 'undefined' && SplitPairingService.resolveFlashSubBoxCandidate) {
          const fl = SplitPairingService.resolveFlashSubBoxCandidate(String(s.trackingId || ''), null);
          if (fl && fl.parentTracking && !allWindowScanMap.has(fl.parentTracking)) {
            allWindowScanMap.set(fl.parentTracking, info);
          }
        }
        if (weekDaySet.has(sDate)) {
          const dayMap = weekScansByDate.get(sDate);
          if (!dayMap.has(clean)) dayMap.set(clean, info);
        }
      };

      windowBatches.forEach((b) => {
        (b.scans || []).forEach((s) => registerWindowScan(s, b.date));
      });
      // Merge local scans in case not pushed yet
      (state.scans || []).forEach((s) => {
        if (s && s.scanDate && s.scanDate >= fetchStart && s.scanDate <= fetchEnd) {
          registerWindowScan(s, s.scanDate);
        }
      });

      // 3. Separate Planned Orders: IN-WEEK vs CROSS-WEEK (±14 days outside this week)
      const weekOrderMap = new Map();      // cleanTracking || orderId -> consolidated order in this week
      const crossWeekOrderMap = new Map(); // cleanTracking -> order from other weeks
      const plannedByDay = new Map();
      weekDays.forEach((d) => plannedByDay.set(d, []));

      windowBatches.forEach((b) => {
        const isInWeek = weekDaySet.has(b.date);
        (b.orders || []).forEach((o) => {
          const clean = o.cleanTracking || normalizeTracking(o.trackingId);
          const ordObj = {
            ...o,
            orderDate: o.originalShipDate || o.shipDate || b.date,
            shipDate: o.shipDate || b.date,
            cleanTracking: clean
          };
          if (isInWeek) {
            const key = clean || o.orderId || o.id;
            if (key && !weekOrderMap.has(key)) {
              weekOrderMap.set(key, ordObj);
              plannedByDay.get(b.date).push(ordObj);
            }
          } else if (clean && !crossWeekOrderMap.has(clean)) {
            crossWeekOrderMap.set(clean, ordObj);
          }
        });
      });

      // 4. Evaluate Weekly Planned Orders against ±14-day scans
      const consolidatedWeekOrders = Array.from(weekOrderMap.values());
      let matchedInWeekCount = 0;
      let matchedCrossWeekCount = 0;
      let backlogCount = 0;
      let cancelledCount = 0;
      let totalPlannedQty = 0;

      consolidatedWeekOrders.forEach((o) => {
        totalPlannedQty += (parseInt(o.qty, 10) || 1);
        const clean = o.cleanTracking;
        const scanInfo = clean ? allWindowScanMap.get(clean) : null;
        if (scanInfo) {
          o.isDispatched = true;
          o.actualScanDate = scanInfo.scanDate;
          o.actualScanTime = scanInfo.scanTime;
          o.dispatchedBy = scanInfo.scanner;
          if (weekDaySet.has(scanInfo.scanDate)) {
            matchedInWeekCount++;
          } else {
            matchedCrossWeekCount++;
          }
        } else if (o.isDispatched && o.actualScanDate) {
          if (weekDaySet.has(o.actualScanDate)) matchedInWeekCount++;
          else matchedCrossWeekCount++;
        } else {
          o.isDispatched = false;
          o.actualScanDate = null;
          o.actualScanTime = null;
          if (o.isCancelled || (o.orderStatus && (o.orderStatus.includes('ยกเลิก') || o.orderStatus.toLowerCase().includes('cancel')))) {
            cancelledCount++;
          } else {
            backlogCount++;
          }
        }
      });

      const totalMatchedPlanned = matchedInWeekCount + matchedCrossWeekCount;
      const totalPlannedActive = Math.max(0, consolidatedWeekOrders.length - cancelledCount);
      const completionRate = totalPlannedActive > 0 ? Math.round((totalMatchedPlanned / totalPlannedActive) * 100) : 0;

      // 5. Evaluate ACTUAL SCANS done during the 7 days of this week (Categorize every single scanned box!)
      const weekActualScansList = [];
      const seenWeekScanTrks = new Set();
      let actualMatchedWeekPlan = 0;
      let actualFromMasterPool = 0;
      let actualFromCrossWeek = 0;
      let actualUnlisted = 0;
      const aheadItemsForSkuChart = [];

      const dailyRows = weekDays.map((dateStr) => {
        const dayPlanned = plannedByDay.get(dateStr) || [];
        const dayPlannedActive = dayPlanned.filter((o) => !o.isCancelled && !(o.orderStatus && (o.orderStatus.includes('ยกเลิก') || o.orderStatus.toLowerCase().includes('cancel'))));
        const dayPlannedQty = dayPlannedActive.reduce((s, o) => s + (parseInt(o.qty, 10) || 1), 0);
        const dayBacklog = dayPlannedActive.filter((o) => !o.isDispatched).length;

        const dayScanMap = weekScansByDate.get(dateStr) || new Map();
        let dayDirectPlan = 0;
        let dayAheadOrCross = 0;
        let dayUnlisted = 0;

        dayScanMap.forEach((scan, clean) => {
          const isDupInWeek = seenWeekScanTrks.has(clean);
          seenWeekScanTrks.add(clean);

          const paired = pairingLookup.childToPairing.get(clean);
          const lookupKey = paired ? paired.parentTracking : clean;

          let category = 'UNLISTED';
          let resolvedOrder = null;

          if (weekOrderMap.has(lookupKey)) {
            category = 'WEEK_PLAN';
            resolvedOrder = weekOrderMap.get(lookupKey);
            dayDirectPlan++;
            if (!isDupInWeek) actualMatchedWeekPlan++;
          } else if (crossWeekOrderMap.has(lookupKey)) {
            category = 'CROSS_WEEK';
            resolvedOrder = crossWeekOrderMap.get(lookupKey);
            dayAheadOrCross++;
            if (!isDupInWeek) {
              actualFromCrossWeek++;
              aheadItemsForSkuChart.push({ sku: resolvedOrder.sku || 'ไม่ระบุ SKU', qty: resolvedOrder.qty || 1, type: 'ข้ามสัปดาห์', orderDate: resolvedOrder.orderDate });
            }
          } else if (masterPoolMap.has(lookupKey)) {
            category = 'MASTER_POOL';
            resolvedOrder = masterPoolMap.get(lookupKey);
            dayAheadOrCross++;
            if (!isDupInWeek) {
              actualFromMasterPool++;
              aheadItemsForSkuChart.push({ sku: resolvedOrder.sku || 'ไม่ระบุ SKU', qty: resolvedOrder.qty || 1, type: 'พรีออเดอร์ส่งล่วงหน้า', orderDate: resolvedOrder.sourceDate || '' });
            }
          } else {
            dayUnlisted++;
            if (!isDupInWeek) actualUnlisted++;
          }

          weekActualScansList.push({
            ...scan,
            category,
            resolvedOrderId: resolvedOrder ? (resolvedOrder.orderId || '') : (scan.matchedOrderId || ''),
            resolvedSku: resolvedOrder ? (resolvedOrder.sku || '') : (scan.matchedSku || ''),
            resolvedQty: resolvedOrder ? (resolvedOrder.qty || 1) : 1,
            resolvedCarrier: resolvedOrder ? (resolvedOrder.carrier || '') : (scan.matchedCarrier || detectCarrier(clean, '')),
            resolvedOrderDate: resolvedOrder ? (resolvedOrder.orderDate || resolvedOrder.sourceDate || '') : ''
          });
        });

        return {
          date: dateStr,
          plannedCount: dayPlannedActive.length,
          plannedQty: dayPlannedQty,
          actualScanned: dayScanMap.size,
          dayDirectPlan,
          dayAheadOrCross,
          dayUnlisted,
          dayBacklog
        };
      });

      const totalActualBoxes = seenWeekScanTrks.size;
      const totalAheadAndCross = actualFromMasterPool + actualFromCrossWeek + actualUnlisted;

      state.weeklyOrders = consolidatedWeekOrders;
      state.weeklyScans = weekActualScansList;
      state.weeklySummary = {
        weekStart,
        weekEnd,
        totalActualBoxes,
        totalPlannedActive,
        totalPlannedQty,
        totalMatchedPlanned,
        matchedInWeekCount,
        matchedCrossWeekCount,
        backlogCount,
        cancelledCount,
        completionRate,
        actualMatchedWeekPlan,
        actualFromMasterPool,
        actualFromCrossWeek,
        actualUnlisted,
        totalAheadAndCross,
        dailyRows
      };

      // 6. Render Weekly KPIs
      if ($('weekly-badge-label')) $('weekly-badge-label').innerText = `${formatThaiWeekRange(weekStart)} (${weekStart} ถึง ${weekEnd})`;
      if ($('weekly-kpi-rate')) $('weekly-kpi-rate').innerText = `${completionRate}%`;

      if ($('weekly-kpi-actual')) $('weekly-kpi-actual').innerText = totalActualBoxes.toLocaleString();
      if ($('weekly-kpi-actual-sub')) $('weekly-kpi-actual-sub').innerText = `ตรงแผน ${actualMatchedWeekPlan} + ส่งก่อน/ข้ามสัปดาห์ ${actualFromMasterPool + actualFromCrossWeek} + นอกไฟล์ ${actualUnlisted}`;

      if ($('weekly-kpi-planned')) $('weekly-kpi-planned').innerText = totalPlannedActive.toLocaleString();
      if ($('weekly-kpi-planned-sub')) $('weekly-kpi-planned-sub').innerText = `รวมสินค้า ${totalPlannedQty.toLocaleString()} ชิ้น (7 วัน)`;

      if ($('weekly-kpi-matched')) $('weekly-kpi-matched').innerText = totalMatchedPlanned.toLocaleString();
      if ($('weekly-kpi-matched-sub')) $('weekly-kpi-matched-sub').innerText = matchedCrossWeekCount > 0
        ? `ส่งในสัปดาห์ ${matchedInWeekCount} • ส่งข้ามสัปดาห์ ${matchedCrossWeekCount}`
        : `คิดเป็น ${completionRate}% ของแผนทั้งสัปดาห์`;

      if ($('weekly-kpi-backlog')) $('weekly-kpi-backlog').innerText = backlogCount.toLocaleString();
      if ($('weekly-kpi-backlog-sub')) $('weekly-kpi-backlog-sub').innerText = backlogCount > 0 ? 'คลิกเพื่อดูรายการที่ยังไม่ยิงขึ้นรถ →' : 'ยอดเยี่ยม! ส่งครบตามแผนทั้งสัปดาห์';

      if ($('weekly-kpi-ahead')) $('weekly-kpi-ahead').innerText = totalAheadAndCross.toLocaleString();
      if ($('weekly-kpi-ahead-sub')) $('weekly-kpi-ahead-sub').innerText = `คลังพรี ${actualFromMasterPool} • ข้ามสัปดาห์ ${actualFromCrossWeek} • ยังไม่พบไฟล์ ${actualUnlisted}`;

      if ($('weekly-master-pool-badge')) {
        $('weekly-master-pool-badge').innerText = `🧠 คลัง Pre-order พร้อมจับคู่: ${(state.masterPool || []).length.toLocaleString()} เลขพัสดุ`;
      }

      // 7. Render Tables & SKU Charts
      renderWeeklyDailyBreakdown(dailyRows);
      renderWeeklyAheadSkus(aheadItemsForSkuChart);
      renderWeeklyBacklogSkus(consolidatedWeekOrders);

      // 8. Sync Tab 2 Badges for Weekly Mode
      if ($('badge-count-all')) $('badge-count-all').innerText = consolidatedWeekOrders.length.toLocaleString();
      if ($('badge-count-qty')) $('badge-count-qty').innerText = totalPlannedQty.toLocaleString();
      if ($('badge-count-missing')) $('badge-count-missing').innerText = backlogCount.toLocaleString();
      if ($('badge-count-scanned')) $('badge-count-scanned').innerText = totalMatchedPlanned.toLocaleString();
      const untrackedCount = consolidatedWeekOrders.filter((o) => !o.cleanTracking || o.isCancelled).length;
      if ($('badge-count-untracked')) $('badge-count-untracked').innerText = untrackedCount.toLocaleString();

      renderOrdersTable();
      updateCarrierDropdown();
    } finally {
      isFetchingWeeklyData = false;
      lucide.createIcons();
    }
  }

  function renderWeeklyDailyBreakdown(dailyRows) {
    const tbody = $('weekly-daily-breakdown-body');
    if (!tbody) return;

    const dayNames = ['จ.', 'อ.', 'พ.', 'พฤ.', 'ศ.', 'ส.', 'อา.'];
    let totPlan = 0, totPlanQty = 0, totAct = 0, totDir = 0, totAhead = 0, totUnl = 0, totBack = 0;

    let html = dailyRows.map((row, idx) => {
      totPlan += row.plannedCount;
      totPlanQty += row.plannedQty;
      totAct += row.actualScanned;
      totDir += row.dayDirectPlan;
      totAhead += row.dayAheadOrCross;
      totUnl += row.dayUnlisted;
      totBack += row.dayBacklog;

      const isToday = row.date === getTodayString();
      return `
        <tr class="${isToday ? 'bg-teal-50/40' : 'hover:bg-slate-50'} transition border-b border-slate-100">
          <td class="py-3 px-4 font-bold text-slate-800 whitespace-nowrap">
            <span class="inline-block w-6 text-teal-700">${dayNames[idx] || ''}</span>
            <span>${escapeHtml(formatThaiDateBadge(row.date))}</span>
            ${isToday ? '<span class="ml-1 px-1.5 py-0.2 rounded text-[9px] font-bold bg-teal-600 text-white">วันนี้</span>' : ''}
          </td>
          <td class="py-3 px-3 text-center font-mono">
            <span class="font-bold text-slate-800">${row.plannedCount}</span>
            <span class="text-[10px] text-slate-400 ml-0.5">(${row.plannedQty} ชิ้น)</span>
          </td>
          <td class="py-3 px-3 text-center">
            <span class="font-black font-mono text-sm px-2.5 py-0.5 rounded-md ${row.actualScanned > 0 ? 'bg-teal-50 text-teal-800 border border-teal-200' : 'text-slate-400'}">${row.actualScanned} กล่อง</span>
          </td>
          <td class="py-3 px-3 text-center font-mono font-bold text-emerald-700">${row.dayDirectPlan}</td>
          <td class="py-3 px-3 text-center font-mono font-bold ${row.dayAheadOrCross > 0 ? 'text-sky-700' : 'text-slate-400'}">${row.dayAheadOrCross}</td>
          <td class="py-3 px-3 text-center font-mono font-bold ${row.dayUnlisted > 0 ? 'text-amber-700' : 'text-slate-400'}">${row.dayUnlisted}</td>
          <td class="py-3 px-3 text-center font-mono font-bold ${row.dayBacklog > 0 ? 'text-rose-600' : 'text-emerald-600'}">${row.dayBacklog}</td>
          <td class="py-3 px-3 text-center">
            <button class="btn-week-jump-date px-2 py-1 text-[11px] font-semibold rounded bg-teal-50 hover:bg-teal-100 text-teal-800 border border-teal-200 transition cursor-pointer" data-date="${row.date}">
              ดูวันนั้น →
            </button>
          </td>
        </tr>
      `;
    }).join('');

    html += `
      <tr class="bg-slate-900 text-white font-bold">
        <td class="py-3 px-4">รวมทั้งสัปดาห์ (7 วัน)</td>
        <td class="py-3 px-3 text-center font-mono">${totPlan} <span class="text-[10px] text-slate-300 font-normal">(${totPlanQty} ชิ้น)</span></td>
        <td class="py-3 px-3 text-center font-mono text-emerald-300 text-sm">${totAct} กล่อง</td>
        <td class="py-3 px-3 text-center font-mono text-emerald-300">${totDir}</td>
        <td class="py-3 px-3 text-center font-mono text-sky-300">${totAhead}</td>
        <td class="py-3 px-3 text-center font-mono text-amber-300">${totUnl}</td>
        <td class="py-3 px-3 text-center font-mono text-rose-300">${totBack}</td>
        <td class="py-3 px-3 text-center text-[10px] text-slate-400">-</td>
      </tr>
    `;

    tbody.innerHTML = html;

    tbody.querySelectorAll('.btn-week-jump-date').forEach((btn) => {
      btn.addEventListener('click', () => {
        const targetDate = btn.dataset.date;
        state.activeDate = targetDate;
        if ($('selected-date')) $('selected-date').value = targetDate;
        switchViewMode('day');
        switchTab('tab-summary');
      });
    });
  }

  function renderWeeklyAheadSkus(aheadItems) {
    const container = $('weekly-ahead-skus');
    if (!container) return;

    if (!aheadItems || aheadItems.length === 0) {
      container.innerHTML = '<div class="text-xs text-slate-400 py-4 text-center">ไม่มีรายการหยิบส่งล่วงหน้า / ข้ามสัปดาห์ในรอบนี้</div>';
      return;
    }

    const skuMap = {};
    aheadItems.forEach((it) => {
      const k = it.sku || 'ไม่ระบุ SKU';
      if (!skuMap[k]) skuMap[k] = { boxes: 0, qty: 0 };
      skuMap[k].boxes++;
      skuMap[k].qty += (parseInt(it.qty, 10) || 1);
    });

    const top = Object.entries(skuMap).sort((a, b) => b[1].boxes - a[1].boxes).slice(0, 8);
    container.innerHTML = top.map(([sku, stats], idx) => `
      <div class="flex items-center justify-between gap-2 p-2 rounded-lg bg-sky-50/60 border border-sky-200">
        <div class="flex items-center gap-2 min-w-0">
          <span class="w-5 h-5 rounded-full bg-sky-200 text-sky-900 font-bold text-[10px] flex items-center justify-center shrink-0">${idx + 1}</span>
          <span class="text-xs font-semibold text-slate-800 truncate" title="${escapeHtml(sku)}">${escapeHtml(sku)}</span>
        </div>
        <div class="text-right shrink-0">
          <span class="text-xs font-bold text-sky-800 font-mono">${stats.boxes} กล่อง</span>
          <span class="text-[10px] text-sky-700 ml-1">(${stats.qty} ชิ้น)</span>
        </div>
      </div>
    `).join('');
  }

  function renderWeeklyBacklogSkus(consolidatedWeekOrders) {
    const container = $('weekly-backlog-skus');
    if (!container) return;

    const pending = (consolidatedWeekOrders || []).filter((o) => !o.isDispatched && !o.isCancelled && !(o.orderStatus && (o.orderStatus.includes('ยกเลิก') || o.orderStatus.toLowerCase().includes('cancel'))));
    if (pending.length === 0) {
      container.innerHTML = `
        <div class="text-xs text-emerald-600 py-4 text-center flex items-center justify-center gap-1.5 font-bold">
          <i data-lucide="check-circle-2" class="w-4 h-4 text-emerald-500"></i>
          ยอดเยี่ยม! ไม่มีออเดอร์ค้างส่งในสัปดาห์นี้
        </div>
      `;
      return;
    }

    const skuMap = {};
    pending.forEach((o) => {
      const k = o.sku || 'ไม่ระบุ SKU';
      if (!skuMap[k]) skuMap[k] = { boxes: 0, qty: 0 };
      skuMap[k].boxes++;
      skuMap[k].qty += (parseInt(o.qty, 10) || 1);
    });

    const top = Object.entries(skuMap).sort((a, b) => b[1].boxes - a[1].boxes).slice(0, 8);
    container.innerHTML = top.map(([sku, stats], idx) => `
      <div class="flex items-center justify-between gap-2 p-2 rounded-lg bg-rose-50/50 border border-rose-200">
        <div class="flex items-center gap-2 min-w-0">
          <span class="w-5 h-5 rounded-full bg-rose-200 text-rose-900 font-bold text-[10px] flex items-center justify-center shrink-0">${idx + 1}</span>
          <span class="text-xs font-semibold text-slate-800 truncate" title="${escapeHtml(sku)}">${escapeHtml(sku)}</span>
        </div>
        <div class="text-right shrink-0">
          <span class="text-xs font-bold text-rose-800 font-mono">${stats.boxes} กล่อง</span>
          <span class="text-[10px] text-rose-700 ml-1">(${stats.qty} ชิ้น)</span>
        </div>
      </div>
    `).join('');
  }

  // =========================================================================
  // MONTHLY OVERVIEW & AUDIT RECONCILIATION
  // =========================================================================
  let isFetchingMonthlyData = false;

  async function loadAndRenderMonthlyData() {
    if (isFetchingMonthlyData) return;
    isFetchingMonthlyData = true;

    const ym = state.activeMonth;
    const breakdownBody = $('monthly-daily-breakdown-body');
    if (breakdownBody) {
      breakdownBody.innerHTML = `
        <tr>
          <td colspan="6" class="py-10 text-center text-slate-400">
            <div class="inline-flex items-center gap-2">
              <i data-lucide="loader-2" class="w-5 h-5 text-indigo-600 animate-spin"></i>
              <span>กำลังรวบรวมข้อมูลคำสั่งซื้อและประวัติการสแกนประจำเดือน ${formatThaiMonth(ym)}...</span>
            </div>
          </td>
        </tr>
      `;
      lucide.createIcons();
    }

    try {
      // 1. Fetch monthly batches from cloud Supabase
      let cloudBatches = [];
      try {
        cloudBatches = await SyncService.fetchMonthlyCloudData(ym);
      } catch (err) {
        console.warn('Error fetching monthly cloud data:', err);
      }

      // 2. Also incorporate local orders and scans for this month
      const localMonthOrders = state.orders.filter((o) => {
        const d = o.originalShipDate || o.shipDate;
        return d && d.startsWith(ym);
      });
      const localMonthScans = state.scans.filter((s) => s.scanDate && s.scanDate.startsWith(ym));

      // 3. Consolidate all scans across the month
      const allScans = [];
      const scanTrackingMap = new Map(); // cleanTracking -> { firstScanDate, firstScanTime, scanner, count }
      const dailyScansMap = new Map(); // date -> array of scans

      cloudBatches.forEach((b) => {
        if (Array.isArray(b.scans)) {
          b.scans.forEach((s) => {
            allScans.push(s);
            const sDate = s.scanDate || b.date;
            if (!dailyScansMap.has(sDate)) dailyScansMap.set(sDate, []);
            dailyScansMap.get(sDate).push(s);

            const clean = s.cleanTracking || normalizeTracking(s.trackingId);
            if (clean) {
              if (!scanTrackingMap.has(clean)) {
                scanTrackingMap.set(clean, {
                  firstScanDate: sDate,
                  firstScanTime: s.scanTime || '',
                  scanner: s.scanner || 'เจ้าหน้าที่คลัง',
                  source: s.source || '',
                  count: 1
                });
              } else {
                scanTrackingMap.get(clean).count++;
              }
            }
          });
        }
      });

      // Add any local scans not in cloud
      localMonthScans.forEach((s) => {
        const clean = s.cleanTracking || normalizeTracking(s.trackingId);
        const sDate = s.scanDate;
        if (!dailyScansMap.has(sDate)) dailyScansMap.set(sDate, []);

        const exists = allScans.some((x) => x.id === s.id || (x.scanDate === s.scanDate && x.scanTime === s.scanTime && (x.cleanTracking || normalizeTracking(x.trackingId)) === clean));
        if (!exists) {
          allScans.push(s);
          dailyScansMap.get(sDate).push(s);
        }

        if (clean) {
          if (!scanTrackingMap.has(clean)) {
            scanTrackingMap.set(clean, {
              firstScanDate: sDate,
              firstScanTime: s.scanTime || '',
              scanner: s.scanner || 'เจ้าหน้าที่คลัง',
              source: s.source || '',
              count: 1
            });
          } else {
            scanTrackingMap.get(clean).count++;
          }
        }
      });

      // 4. Consolidate all orders across the month
      const orderMap = new Map(); // cleanTracking || orderId -> order
      const registerOrder = (o, defaultDate) => {
        const clean = o.cleanTracking || normalizeTracking(o.trackingId);
        const key = clean || o.orderId || o.id;
        if (!key) return;

        if (!orderMap.has(key)) {
          orderMap.set(key, {
            ...o,
            orderDate: o.originalShipDate || o.shipDate || defaultDate,
            cleanTracking: clean
          });
        } else {
          const existing = orderMap.get(key);
          if (o.originalShipDate && !existing.originalShipDate) {
            existing.originalShipDate = o.originalShipDate;
            existing.orderDate = o.originalShipDate;
          }
          if (!existing.trackingId && o.trackingId) {
            existing.trackingId = o.trackingId;
            existing.cleanTracking = clean;
          }
          if (o.carrier && (!existing.carrier || existing.carrier === 'ทั่วไป')) {
            existing.carrier = o.carrier;
          }
        }
      };

      cloudBatches.forEach((b) => {
        if (Array.isArray(b.orders)) {
          b.orders.forEach((o) => registerOrder(o, b.date));
        }
      });
      localMonthOrders.forEach((o) => registerOrder(o, o.shipDate));

      // 5. Cross-match orders with scans
      const consolidatedOrders = Array.from(orderMap.values());
      let dispatchedCount = 0;
      let backlogCount = 0;
      let cancelledCount = 0;
      let totalItemsQty = 0;

      consolidatedOrders.forEach((o) => {
        totalItemsQty += (parseInt(o.qty, 10) || 1);
        const clean = o.cleanTracking || normalizeTracking(o.trackingId);
        const scanInfo = clean ? scanTrackingMap.get(clean) : null;
        if (scanInfo) {
          o.isDispatched = true;
          o.actualScanDate = scanInfo.firstScanDate;
          o.actualScanTime = scanInfo.firstScanTime;
          o.dispatchedBy = scanInfo.scanner;
          dispatchedCount++;
        } else {
          o.isDispatched = false;
          o.actualScanDate = null;
          o.actualScanTime = null;
          o.dispatchedBy = null;
          if (o.isCancelled || (o.orderStatus && (o.orderStatus.includes('ยกเลิก') || o.orderStatus.toLowerCase().includes('cancel')))) {
            cancelledCount++;
          } else {
            backlogCount++;
          }
        }
      });

      // Save to state
      state.monthlyOrders = consolidatedOrders;
      state.monthlyScans = allScans;

      // Completion Rate
      const totalOrders = consolidatedOrders.length;
      const completionRate = totalOrders > 0 ? Math.round((dispatchedCount / totalOrders) * 100) : 0;

      // 6. Render Monthly KPIs
      if ($('monthly-badge-label')) $('monthly-badge-label').innerText = `${ym} (${formatThaiMonth(ym)})`;
      if ($('monthly-kpi-rate')) $('monthly-kpi-rate').innerText = `${completionRate}%`;

      if ($('monthly-kpi-orders')) $('monthly-kpi-orders').innerText = totalOrders.toLocaleString();
      if ($('monthly-kpi-orders-sub')) $('monthly-kpi-orders-sub').innerText = `รวมสินค้าทั้งสิ้น ${totalItemsQty.toLocaleString()} ชิ้น (${formatThaiMonth(ym)})`;

      if ($('monthly-kpi-scanned')) $('monthly-kpi-scanned').innerText = dispatchedCount.toLocaleString();
      if ($('monthly-kpi-scanned-sub')) $('monthly-kpi-scanned-sub').innerText = `คิดเป็น ${completionRate}% ของคำสั่งซื้อทั้งหมด`;

      if ($('monthly-kpi-pending')) $('monthly-kpi-pending').innerText = backlogCount.toLocaleString();
      if ($('monthly-kpi-pending-sub')) $('monthly-kpi-pending-sub').innerText = `ยังไม่สแกนขึ้นรถ (รอผลิต / จัดส่งรอบถัดไป)`;

      if ($('monthly-kpi-total-scans')) $('monthly-kpi-total-scans').innerText = allScans.length.toLocaleString();
      if ($('monthly-kpi-total-scans-sub')) $('monthly-kpi-total-scans-sub').innerText = `ยิงพัสดุเฉลี่ยวันละ ${Math.round(allScans.length / Math.max(1, dailyScansMap.size))} ครั้ง`;

      if ($('monthly-table-total-boxes')) $('monthly-table-total-boxes').innerText = dispatchedCount.toLocaleString();

      // 7. Render Sub-Components
      renderMonthlyDailyBreakdown(dailyScansMap, consolidatedOrders);
      renderMonthlyCarrierStats(consolidatedOrders);
      renderMonthlyTopBacklogSkus(consolidatedOrders);

      // 8. Update Tab 2 Badges
      if ($('badge-count-all')) $('badge-count-all').innerText = totalOrders.toLocaleString();
      if ($('badge-count-qty')) $('badge-count-qty').innerText = totalItemsQty.toLocaleString();
      if ($('badge-count-missing')) $('badge-count-missing').innerText = backlogCount.toLocaleString();
      if ($('badge-count-scanned')) $('badge-count-scanned').innerText = dispatchedCount.toLocaleString();
      const untrackedCount = consolidatedOrders.filter((o) => !o.cleanTracking || o.isCancelled).length;
      if ($('badge-count-untracked')) $('badge-count-untracked').innerText = untrackedCount.toLocaleString();

      renderOrdersTable();
      updateCarrierDropdown();
    } finally {
      isFetchingMonthlyData = false;
      lucide.createIcons();
    }
  }

  function renderMonthlyDailyBreakdown(dailyScansMap, consolidatedOrders) {
    const tbody = $('monthly-daily-breakdown-body');
    if (!tbody) return;

    const dates = Array.from(dailyScansMap.keys()).sort();
    if (dates.length === 0) {
      tbody.innerHTML = `
        <tr>
          <td colspan="6" class="py-8 text-center text-slate-400">
            <i data-lucide="calendar-x" class="w-8 h-8 mx-auto mb-2 text-slate-300"></i>
            <div>ไม่พบข้อมูลการสแกนขึ้นรถในเดือนนี้</div>
          </td>
        </tr>
      `;
      lucide.createIcons();
      return;
    }

    const trackingCarrierMap = new Map();
    consolidatedOrders.forEach((o) => {
      if (o.cleanTracking) {
        trackingCarrierMap.set(o.cleanTracking, o.carrier || 'ทั่วไป');
      }
    });

    let html = '';
    dates.forEach((dateStr, idx) => {
      const scans = dailyScansMap.get(dateStr) || [];
      const uniqueBoxes = new Set();
      const carrierCounts = {};

      scans.forEach((s) => {
        const clean = s.cleanTracking || normalizeTracking(s.trackingId);
        if (clean) {
          uniqueBoxes.add(clean);
          const carrier = trackingCarrierMap.get(clean) || s.matchedCarrier || detectCarrier(clean, '') || 'ทั่วไป';
          carrierCounts[carrier] = (carrierCounts[carrier] || 0) + 1;
        }
      });

      const carrierBadges = Object.entries(carrierCounts).map(([c, cnt]) => {
        let color = 'bg-slate-100 text-slate-700 border-slate-200';
        if (c.includes('BEST')) color = 'bg-sky-50 text-sky-800 border-sky-300';
        else if (c.includes('Flash')) color = 'bg-amber-50 text-amber-800 border-amber-300';
        else if (c.includes('Shopee') || c.includes('SPX')) color = 'bg-orange-50 text-orange-800 border-orange-300';
        else if (c.includes('Kerry')) color = 'bg-yellow-50 text-yellow-800 border-yellow-300';
        return `<span class="px-2 py-0.5 rounded text-[10px] font-semibold border ${color}">${escapeHtml(c)}: ${cnt}</span>`;
      }).join(' ');

      const dParts = dateStr.split('-');
      const dThai = `${parseInt(dParts[2], 10)}/${parseInt(dParts[1], 10)}/${parseInt(dParts[0], 10) + 543}`;

      html += `
        <tr class="hover:bg-slate-50 transition border-b border-slate-100">
          <td class="py-3 px-4 text-center font-mono text-slate-400">${idx + 1}</td>
          <td class="py-3 px-4 font-bold text-slate-800 flex items-center gap-2">
            <i data-lucide="calendar" class="w-3.5 h-3.5 text-indigo-500"></i>
            <span>${dThai}</span>
            <span class="text-[10px] text-slate-400 font-mono">(${dateStr})</span>
          </td>
          <td class="py-3 px-4 text-center">
            <span class="font-bold text-emerald-700 font-mono text-sm bg-emerald-50 px-2.5 py-1 rounded-md border border-emerald-200">${uniqueBoxes.size.toLocaleString()} กล่อง</span>
            <span class="text-[10px] text-slate-400 ml-1">(${scans.length} สแกน)</span>
          </td>
          <td class="py-3 px-4">
            <div class="flex flex-wrap items-center gap-1.5">
              ${carrierBadges || '<span class="text-slate-400">-</span>'}
            </div>
          </td>
          <td class="py-3 px-4">
            <span class="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700">
              <i data-lucide="check-circle" class="w-3.5 h-3.5 text-emerald-500"></i>
              ตัดรอบส่งมอบแล้ว
            </span>
          </td>
          <td class="py-3 px-4 text-center">
            <button class="btn-jump-to-date px-2 py-1 text-[11px] font-semibold rounded bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 transition cursor-pointer" data-date="${dateStr}">
              ดูวันนั้น →
            </button>
          </td>
        </tr>
      `;
    });

    tbody.innerHTML = html;
    lucide.createIcons();

    tbody.querySelectorAll('.btn-jump-to-date').forEach((btn) => {
      btn.addEventListener('click', () => {
        const targetDate = btn.dataset.date;
        state.activeDate = targetDate;
        if ($('selected-date')) $('selected-date').value = targetDate;
        switchViewMode('day');
        switchTab('tab-summary');
      });
    });
  }

  function renderMonthlyCarrierStats(consolidatedOrders) {
    const container = $('monthly-carrier-stats');
    if (!container) return;

    if (consolidatedOrders.length === 0) {
      container.innerHTML = '<div class="text-xs text-slate-400 py-3 text-center">ไม่มีข้อมูลออเดอร์</div>';
      return;
    }

    const carrierCounts = {};
    const carrierDispatched = {};

    consolidatedOrders.forEach((o) => {
      const c = o.carrier || 'ทั่วไป';
      carrierCounts[c] = (carrierCounts[c] || 0) + 1;
      if (o.isDispatched) {
        carrierDispatched[c] = (carrierDispatched[c] || 0) + 1;
      }
    });

    const entries = Object.entries(carrierCounts).sort((a, b) => b[1] - a[1]);
    const total = consolidatedOrders.length;

    let html = '';
    entries.forEach(([carrier, count]) => {
      const disp = carrierDispatched[carrier] || 0;
      const pct = Math.round((count / total) * 100);
      const dispPct = count > 0 ? Math.round((disp / count) * 100) : 0;

      html += `
        <div class="space-y-1">
          <div class="flex items-center justify-between text-xs font-semibold">
            <span class="text-slate-800">${escapeHtml(carrier)}</span>
            <span class="text-slate-600 font-mono">${count.toLocaleString()} กล่อง (${pct}%) <span class="text-emerald-600 font-bold ml-1">ขึ้นรถแล้ว ${disp} (${dispPct}%)</span></span>
          </div>
          <div class="w-full bg-slate-100 rounded-full h-2 overflow-hidden flex">
            <div class="bg-emerald-500 h-2 transition-all duration-500" style="width: ${dispPct}%"></div>
            <div class="bg-amber-400 h-2 transition-all duration-500" style="width: ${100 - dispPct}%"></div>
          </div>
        </div>
      `;
    });

    container.innerHTML = html;
  }

  function renderMonthlyTopBacklogSkus(consolidatedOrders) {
    const container = $('monthly-top-backlog-skus');
    if (!container) return;

    const pendingOrders = consolidatedOrders.filter((o) => !o.isDispatched && !o.isCancelled);
    if (pendingOrders.length === 0) {
      container.innerHTML = `
        <div class="text-xs text-emerald-600 py-3 text-center flex items-center justify-center gap-1.5 font-bold">
          <i data-lucide="check-circle-2" class="w-4 h-4 text-emerald-500"></i>
          ยอดเยี่ยม! ไม่มีออเดอร์ค้างส่งในเดือนนี้
        </div>
      `;
      lucide.createIcons();
      return;
    }

    const skuCounts = {};
    const skuQty = {};

    pendingOrders.forEach((o) => {
      const s = o.sku || 'ไม่ระบุ SKU';
      skuCounts[s] = (skuCounts[s] || 0) + 1;
      skuQty[s] = (skuQty[s] || 0) + (parseInt(o.qty, 10) || 1);
    });

    const topSkus = Object.entries(skuCounts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6);

    let html = '';
    topSkus.forEach(([sku, count], idx) => {
      const totalPcs = skuQty[sku] || count;
      html += `
        <div class="flex items-center justify-between gap-2 p-2 rounded-lg bg-amber-50/50 border border-amber-200">
          <div class="flex items-center gap-2 min-w-0">
            <span class="w-5 h-5 rounded-full bg-amber-200 text-amber-900 font-bold text-[10px] flex items-center justify-center shrink-0">${idx + 1}</span>
            <span class="text-xs font-semibold text-slate-800 truncate" title="${escapeHtml(sku)}">${escapeHtml(sku)}</span>
          </div>
          <div class="text-right shrink-0">
            <span class="text-xs font-bold text-amber-800 font-mono">${count} กล่อง</span>
            <span class="text-[10px] text-amber-700 ml-1">(${totalPcs} ชิ้น)</span>
          </div>
        </div>
      `;
    });

    container.innerHTML = html;
  }

  function renderOrdersTable() {
    const tbody = $('orders-table-body');
    if (!tbody) return;

    const isMonth = state.viewMode === 'month' || state.viewMode === 'week';
    const targetDate = state.activeDate;
    let list = state.viewMode === 'month'
      ? [...state.monthlyOrders]
      : (state.viewMode === 'week' ? [...state.weeklyOrders] : state.orders.filter((o) => o.shipDate === targetDate));

    // Apply Filter
    if (state.currentFilter === 'missing') {
      if (isMonth) {
        list = list.filter((o) => !o.isDispatched && !o.isCancelled && !(o.orderStatus && (o.orderStatus.includes('ยกเลิก') || o.orderStatus.toLowerCase().includes('cancel'))));
      } else {
        list = list.filter((o) => getOrderStatus(o) === 'ยังไม่สแกน / ตกหล่น');
      }
    } else if (state.currentFilter === 'scanned') {
      if (isMonth) {
        list = list.filter((o) => o.isDispatched);
      } else {
        list = list.filter((o) => getOrderStatus(o) === 'สแกนแล้ว' || getOrderStatus(o) === 'สแกนซ้ำ');
      }
    } else if (state.currentFilter === 'untracked') {
      list = list.filter((o) => !o.cleanTracking || o.isCancelled || (o.orderStatus && (o.orderStatus.includes('ยกเลิก') || o.orderStatus.toLowerCase().includes('cancel'))));
    } else if (state.currentFilter === 'issues') {
      if (isMonth) {
        list = list.filter((o) => !o.cleanTracking || o.isCancelled || (o.orderStatus && (o.orderStatus.includes('ยกเลิก') || o.orderStatus.toLowerCase().includes('cancel'))));
      } else {
        list = list.filter((o) => {
          const s = getOrderStatus(o);
          return s === 'ตรวจ Tracking ซ้ำ' || s === 'ข้อมูลไม่ครบ/รูปแบบผิด' || s === 'ตรวจจำนวนสินค้า' || s === 'ไม่มีเลข Tracking (เช็คยกเลิก)' || s === 'ลูกค้ายกเลิกคำสั่งซื้อ';
        });
      }
    }

    // Apply Order Type Filter (Ready-to-ship vs Pre-order)
    if (state.orderTypeFilter && state.orderTypeFilter !== 'all') {
      list = list.filter((o) => matchesOrderTypeFilter(o));
    }

    // Apply Carrier Filter
    if (state.carrierFilter !== 'all') {
      list = list.filter((o) => o.carrier === state.carrierFilter);
    }

    // Apply Search Query
    if (state.searchQuery) {
      const q = state.searchQuery.toLowerCase();
      list = list.filter((o) =>
        (o.orderId && o.orderId.toLowerCase().includes(q)) ||
        (o.trackingId && o.trackingId.toLowerCase().includes(q)) ||
        (o.sku && o.sku.toLowerCase().includes(q)) ||
        (o.carrier && o.carrier.toLowerCase().includes(q)) ||
        (o.packer && o.packer.toLowerCase().includes(q))
      );
    }

    if (list.length === 0) {
      const msg = state.viewMode === 'month'
        ? `ไม่พบรายการคำสั่งซื้อของเดือน ${formatThaiMonth(state.activeMonth)}`
        : (state.viewMode === 'week'
          ? `ไม่พบรายการคำสั่งซื้อของสัปดาห์ ${formatThaiWeekRange(state.activeWeekStart)}`
          : `ไม่พบรายการคำสั่งซื้อของวันที่ ${state.activeDate}`);
      tbody.innerHTML = `
        <tr>
          <td colspan="${isMonth ? 11 : 9}" class="py-12 text-center text-slate-400">
            <i data-lucide="package-search" class="w-10 h-10 mx-auto mb-2 text-slate-300"></i>
            <div>${msg}</div>
            <div class="text-xs text-slate-400 mt-1">กดปุ่ม "วางรายการจาก Excel" หรือ "โหลดข้อมูลตัวอย่าง" เพื่อเริ่มต้น</div>
          </td>
        </tr>
      `;
      lucide.createIcons();
      return;
    }

    let html = '';
    list.forEach((order, idx) => {
      let status = '';
      let badge = '';
      let rowClass = 'hover:bg-slate-50 transition-colors';

      if (isMonth) {
        if (order.isCancelled || (order.orderStatus && (order.orderStatus.includes('ยกเลิก') || order.orderStatus.toLowerCase().includes('cancel')))) {
          status = 'ลูกค้ายกเลิกคำสั่งซื้อ';
          badge = '<span class="badge-status bg-rose-100 text-rose-800 border-rose-300 font-bold line-through"><i data-lucide="x-circle" class="w-3.5 h-3.5 text-rose-600"></i> ลูกค้ายกเลิก</span>';
          rowClass += ' bg-rose-50/60 opacity-75';
        } else if (!order.cleanTracking) {
          status = 'ไม่มีเลข Tracking';
          badge = '<span class="badge-status bg-amber-100 text-amber-900 border-amber-300 font-bold"><i data-lucide="alert-triangle" class="w-3.5 h-3.5 text-amber-600"></i> ไม่มี Tracking</span>';
          rowClass += ' bg-amber-50/70';
        } else if (order.isDispatched) {
          status = 'สแกนขึ้นรถแล้ว';
          badge = '<span class="badge-status bg-emerald-50 text-emerald-700 border-emerald-300 font-bold"><i data-lucide="check-circle" class="w-3.5 h-3.5 text-emerald-600"></i> สแกนขึ้นรถแล้ว</span>';
          rowClass += ' row-scanned';
        } else {
          status = 'ค้างส่ง / รอผลิต';
          badge = '<span class="badge-status bg-amber-50 text-amber-800 border-amber-300 font-bold"><i data-lucide="clock" class="w-3.5 h-3.5 text-amber-600"></i> ค้างส่ง / รอผลิต</span>';
          rowClass += ' row-missing';
        }
      } else {
        status = getOrderStatus(order);
        badge = getStatusBadge(status);
        if (status === 'สแกนแล้ว') {
          rowClass += ' row-scanned';
        } else if (status === 'ยังไม่สแกน / ตกหล่น') {
          rowClass += ' row-missing';
        } else if (status === 'ลูกค้ายกเลิกคำสั่งซื้อ') {
          rowClass += ' bg-rose-50/60 opacity-75';
        } else if (status === 'ไม่มีเลข Tracking (เช็คยกเลิก)') {
          rowClass += ' bg-amber-50/70';
        }
      }

      const orderDateCol = isMonth
        ? `<td class="py-3 px-3.5 text-xs font-mono font-medium text-indigo-700">${escapeHtml(order.originalShipDate || order.orderDate || order.shipDate || '-')}</td>`
        : '';
      const scanDateCol = isMonth
        ? `<td class="py-3 px-3.5 text-xs font-mono">
            ${order.isDispatched && order.actualScanDate
              ? `<span class="font-bold text-emerald-700">${escapeHtml(order.actualScanDate)}</span> <span class="text-[10px] text-slate-400 font-normal">${escapeHtml(order.actualScanTime || '')}</span>`
              : `<span class="px-2 py-0.5 rounded text-[10px] font-semibold bg-amber-50 text-amber-800 border border-amber-200">รอผลิต / ค้างส่ง</span>`}
           </td>`
        : '';

      html += `
        <tr class="${rowClass} border-b border-slate-100">
          <td class="py-3 px-3.5 text-xs text-slate-400 font-mono text-center">${idx + 1}</td>
          <td class="py-3 px-3.5 text-xs font-semibold text-slate-800 font-mono">${escapeHtml(order.orderId || '-')}</td>
          <td class="py-3 px-3.5 text-xs font-bold text-slate-900 font-mono tracking-wide">
            ${escapeHtml(order.trackingId || '-')}
          </td>
          <td class="py-3 px-3.5 text-xs text-slate-700 max-w-[230px]" title="${escapeHtml(order.sku || '')}">
            <div class="truncate">${escapeHtml(order.sku || '-')}</div>
            <div class="mt-0.5">${isPreOrderOrder(order)
              ? '<span class="inline-block px-1.5 py-0.2 rounded text-[9px] font-bold bg-amber-100 text-amber-800 border border-amber-200">🕒 พรีฯ ครบกำหนดส่งวันนี้</span>'
              : '<span class="inline-block px-1.5 py-0.2 rounded text-[9px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">⚡ พร้อมส่ง</span>'
            }</div>
          </td>
          <td class="py-3 px-3.5 text-xs text-center font-bold text-slate-800">${escapeHtml(String(order.qty || 1))}</td>
          <td class="py-3 px-3.5 text-xs">
            <span class="px-2 py-0.5 rounded text-[11px] font-semibold bg-slate-100 text-slate-700 border border-slate-200">${escapeHtml(order.carrier || 'ทั่วไป')}</span>
          </td>
          ${orderDateCol}
          ${scanDateCol}
          <td class="py-3 px-3.5 text-xs text-slate-600">${escapeHtml(order.packer || '-')}</td>
          <td class="py-3 px-3.5 text-center">${badge}</td>
          <td class="py-3 px-3.5 text-center text-xs whitespace-nowrap">
            <div class="flex items-center justify-center gap-1">
              <button class="btn-manage-order p-1 text-slate-400 hover:text-amber-600 rounded transition" data-id="${order.id}" title="จัดการคำสั่งซื้อ/ใส่เลขพัสดุ/เช็คยกเลิก">
                <i data-lucide="edit-3" class="w-4 h-4"></i>
              </button>
              <button class="btn-delete-order p-1 hover:text-rose-600 rounded text-slate-400 transition" data-id="${order.id}" title="ลบรายการนี้">
                <i data-lucide="trash-2" class="w-4 h-4"></i>
              </button>
            </div>
          </td>
        </tr>
      `;
    });

    tbody.innerHTML = html;
    lucide.createIcons();

    // Setup Manage Buttons
    tbody.querySelectorAll('.btn-manage-order').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        const id = btn.dataset.id;
        openOrderActionModal(id);
      });
    });

    // Setup Delete Buttons
    tbody.querySelectorAll('.btn-delete-order').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        const id = btn.dataset.id;
        deleteOrder(id);
      });
    });
  }

  function renderScansTable() {
    const tbody = $('scans-table-body');
    if (!tbody) return;

    const targetDate = state.activeDate;
    const todayScans = state.scans.filter((s) => s.scanDate === targetDate);

    if (todayScans.length === 0) {
      tbody.innerHTML = `
        <tr>
          <td colspan="8" class="py-10 text-center text-slate-400">
            <i data-lucide="scan-barcode" class="w-8 h-8 mx-auto mb-2 text-slate-300"></i>
            <div>ยังไม่มีการสแกนพัสดุในวันที่ ${state.activeDate}</div>
            <div class="text-xs text-slate-400 mt-0.5">ใช้ปืนสแกนเนอร์หรือเปิดกล้องเพื่อเริ่มยิงพัสดุ</div>
          </td>
        </tr>
      `;
      lucide.createIcons();
      return;
    }

    let html = '';
    todayScans.forEach((scan, idx) => {
      const match = resolveScanMatch(scan);
      const isPulled = Boolean(scan.isPulledBack);
      const matchBadge = isPulled
        ? `<span class="badge-status bg-amber-100 text-amber-900 border-amber-400 font-bold" title="ดึงของลงเวลา ${escapeHtml(scan.pulledBackAt || '-')} โดย ${escapeHtml(scan.pulledBackBy || '-')}"><i data-lucide="undo-2" class="w-3.5 h-3.5 text-amber-700"></i> ดึงของลงแล้ว (${escapeHtml(scan.pulledBackAt || '')})</span>`
        : getScanMatchBadge(match.result, scan.isDuplicateScan);
      const displayOrderId = match.order ? match.order.orderId : (scan.matchedOrderId || '-');
      const displaySku = match.order 
        ? `${match.order.sku} (${match.order.qty} ชิ้น)` 
        : (scan.matchedSku ? `${scan.matchedSku} (${scan.matchedQty} ชิ้น)` : '-');
      const displayCarrier = match.order ? match.order.carrier : (scan.matchedCarrier || '');

      const actionBtn = isPulled
        ? `<button type="button" data-restore-scan="${escapeHtml(scan.id)}" class="btn-restore-scan px-2 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-bold transition cursor-pointer" title="กู้คืนกลับเป็นสถานะขึ้นรถ">กู้คืน</button>`
        : `<button type="button" data-pullback-scan="${escapeHtml(scan.id)}" class="btn-pullback-scan px-2 py-1 rounded-lg bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-300 text-[11px] font-bold transition cursor-pointer" title="ลูกค้ายกเลิกกลางทาง — ดึงของลงจากรถคืนสต็อก">↩️ ดึงลง</button>`;

      html += `
        <tr class="${isPulled ? 'bg-amber-50/45 hover:bg-amber-50/75' : 'hover:bg-slate-50'} transition-colors border-b border-slate-100">
          <td class="py-2.5 px-3.5 text-xs text-slate-400 font-mono text-center">${todayScans.length - idx}</td>
          <td class="py-2.5 px-3.5 text-xs font-mono font-medium text-slate-600">${escapeHtml(scan.scanTime || '')}</td>
          <td class="py-2.5 px-3.5 text-xs font-bold ${isPulled ? 'text-slate-400 line-through' : 'text-slate-900'} font-mono tracking-wider">${escapeHtml(scan.trackingId)}</td>
          <td class="py-2.5 px-3.5 text-xs font-mono font-semibold text-slate-800">${escapeHtml(displayOrderId)}</td>
          <td class="py-2.5 px-3.5 text-xs text-slate-600">
            ${escapeHtml(displaySku)}
            ${displayCarrier ? `<span class="ml-1 text-[10px] px-1.5 py-0.2 rounded bg-slate-100 text-slate-600 font-medium">${escapeHtml(displayCarrier)}</span>` : ''}
          </td>
          <td class="py-2.5 px-3.5 text-xs text-slate-600">
            <span class="inline-flex items-center gap-1">
              <i data-lucide="${scan.source.includes('มือถือ') ? 'smartphone' : 'barcode'}" class="w-3.5 h-3.5 text-slate-400"></i>
              ${escapeHtml(scan.scanner || '-')}
            </span>
          </td>
          <td class="py-2.5 px-3.5 text-center">${matchBadge}</td>
          <td class="py-2.5 px-3 text-center">${actionBtn}</td>
        </tr>
      `;
    });

    tbody.innerHTML = html;
    lucide.createIcons();

    tbody.querySelectorAll('.btn-pullback-scan').forEach((btn) => {
      btn.addEventListener('click', () => {
        const sid = btn.dataset.pullbackScan;
        if (sid) togglePullBackScan(sid, true);
      });
    });
    tbody.querySelectorAll('.btn-restore-scan').forEach((btn) => {
      btn.addEventListener('click', () => {
        const sid = btn.dataset.restoreScan;
        if (sid) togglePullBackScan(sid, false);
      });
    });
  }

  function getStatusBadge(status) {
    if (status === 'สแกนแล้ว') {
      return '<span class="badge-status bg-emerald-50 text-emerald-700 border-emerald-300"><i data-lucide="check" class="w-3.5 h-3.5"></i> สแกนแล้ว</span>';
    } else if (status === 'ยังไม่สแกน / ตกหล่น') {
      return '<span class="badge-status bg-rose-50 text-rose-700 border-rose-300 font-bold"><i data-lucide="alert-circle" class="w-3.5 h-3.5"></i> ตกหล่น / ยังไม่สแกน</span>';
    } else if (status === 'สแกนซ้ำ') {
      return '<span class="badge-status bg-purple-50 text-purple-700 border-purple-300"><i data-lucide="repeat" class="w-3.5 h-3.5"></i> สแกนซ้ำ</span>';
    } else if (status === 'ตรวจ Tracking ซ้ำ') {
      return '<span class="badge-status bg-rose-100 text-rose-800 border-rose-400 font-bold"><i data-lucide="copy" class="w-3.5 h-3.5"></i> ตรวจ Tracking ซ้ำ</span>';
    } else if (status === 'ลูกค้ายกเลิกคำสั่งซื้อ') {
      return '<span class="badge-status bg-rose-100 text-rose-800 border-rose-300 font-bold line-through"><i data-lucide="x-circle" class="w-3.5 h-3.5 text-rose-600"></i> ลูกค้ายกเลิก</span>';
    } else if (status === 'ไม่มีเลข Tracking (เช็คยกเลิก)') {
      return '<span class="badge-status bg-amber-100 text-amber-900 border-amber-300 font-bold"><i data-lucide="alert-triangle" class="w-3.5 h-3.5 text-amber-600"></i> ไม่มี Tracking (เช็คยกเลิก)</span>';
    } else {
      return `<span class="badge-status bg-amber-50 text-amber-700 border-amber-300">${escapeHtml(status)}</span>`;
    }
  }

  function getScanMatchBadge(matchResult, isDuplicate) {
    if (matchResult === 'ลูกค้ายกเลิกคำสั่งซื้อ') {
      return '<span class="badge-status bg-rose-100 text-rose-800 border-rose-400 font-bold"><i data-lucide="x-octagon" class="w-3.5 h-3.5 text-rose-600"></i> ลูกค้ายกเลิก</span>';
    } else if (matchResult === 'ไม่มีเลขพัสดุ (เช็คยกเลิก)') {
      return '<span class="badge-status bg-amber-100 text-amber-900 border-amber-400 font-bold"><i data-lucide="alert-triangle" class="w-3.5 h-3.5 text-amber-600"></i> ไม่มี Tracking (เช็คยกเลิก)</span>';
    } else if (matchResult === 'พบในรายการส่ง') {
      if (!isDuplicate) {
        return '<span class="badge-status bg-emerald-50 text-emerald-700 border-emerald-300 font-bold"><i data-lucide="check-circle-2" class="w-3.5 h-3.5"></i> พบในรายการส่ง</span>';
      } else {
        return '<span class="badge-status bg-amber-50 text-amber-800 border-amber-300"><i data-lucide="repeat" class="w-3.5 h-3.5"></i> สแกนซ้ำตรงวัน</span>';
      }
    } else if (matchResult === 'รอนำเข้าคำสั่งซื้อ' || matchResult === 'รอนำเข้าออเดอร์') {
      if (!isDuplicate) {
        return '<span class="badge-status bg-sky-50 text-sky-700 border-sky-300 font-semibold"><i data-lucide="clock" class="w-3.5 h-3.5"></i> รอนำเข้าออเดอร์</span>';
      } else {
        return '<span class="badge-status bg-amber-50 text-amber-800 border-amber-300"><i data-lucide="repeat" class="w-3.5 h-3.5"></i> รอนำเข้า (สแกนซ้ำ)</span>';
      }
    } else if (matchResult === 'ไม่พบในรายการส่งของวันนี้') {
      return '<span class="badge-status bg-rose-50 text-rose-700 border-rose-300 font-bold"><i data-lucide="alert-triangle" class="w-3.5 h-3.5"></i> ไม่พบในรายการส่ง</span>';
    } else {
      return `<span class="badge-status bg-purple-50 text-purple-700 border-purple-300">${escapeHtml(matchResult)}</span>`;
    }
  }

  function updateCarrierDropdown() {
    const sel = $('filter-carrier');
    if (!sel) return;

    const current = sel.value;
    const carriers = new Set();
    const sourceList = state.viewMode === 'month'
      ? (state.monthlyOrders || [])
      : (state.viewMode === 'week' ? (state.weeklyOrders || []) : state.orders.filter((o) => o.shipDate === state.activeDate));
    sourceList.forEach((o) => {
      if (o.carrier) carriers.add(o.carrier.trim());
    });

    let opts = '<option value="all">ขนส่งทั้งหมด</option>';
    carriers.forEach((c) => {
      opts += `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`;
    });
    sel.innerHTML = opts;
    sel.value = carriers.has(current) ? current : 'all';
  }

  // =========================================================================
  // DATA IMPORT & EXPORT (WITH SMART AUTO-DATE & DEDUPLICATION)
  // =========================================================================
  function extractDateFromFilename(filename) {
    if (!filename) return null;
    const name = String(filename).trim();

    // Pattern 1: D.M.YYYY or DD.MM.YYYY (e.g. 9.10.2569, 30.9.2569, 2.10.202569, 18.6.69)
    const m1 = name.match(/(\d{1,2})[\.\-](\d{1,2})[\.\-](\d{2,6})/);
    if (m1) {
      let d = parseInt(m1[1], 10);
      let m = parseInt(m1[2], 10);
      let rawY = parseInt(m1[3], 10);
      let y = rawY;
      if (y > 200000) y = parseInt(String(rawY).slice(-4), 10); // fix typo like 202569 -> 2569
      if (y > 2500) y -= 543;
      else if (rawY === 69 || rawY === 26) y = 2026;
      else if (rawY < 100) y += 2000;
      if (d >= 1 && d <= 31 && m >= 1 && m <= 12) {
        return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      }
    }

    // Pattern 2: YYYY-MM-DD
    const m2 = name.match(/(\d{4})[\-_](\d{2})[\-_](\d{2})/);
    if (m2) {
      let y = parseInt(m2[1], 10);
      if (y > 2500) y -= 543;
      return `${y}-${m2[2]}-${m2[3]}`;
    }

    return null;
  }

  function setupImportModal() {
    const btnOpen = $('btn-open-import');
    const modal = $('modal-import');
    const btnClose = $('btn-close-import');
    const btnApply = $('btn-apply-import');
    const textarea = $('textarea-import-data');
    const fileInput = $('file-import-excel');

    if (btnOpen && modal) {
      btnOpen.addEventListener('click', () => {
        modal.classList.remove('hidden');
        if (textarea) textarea.focus();
      });
    }

    if (btnClose && modal) {
      btnClose.addEventListener('click', () => {
        modal.classList.add('hidden');
      });
    }

    // Apply Imported Data (Paste)
    if (btnApply && textarea) {
      btnApply.addEventListener('click', async () => {
        const text = textarea.value.trim();
        if (!text) {
          alert('กรุณาวางข้อมูลก่อนกดยืนยัน');
          return;
        }

        const newOrders = parsePastedOrders(text);
        if (newOrders.length === 0) {
          alert('ไม่พบแถวข้อมูลที่ถูกต้อง กรุณาคัดลอกข้อมูลจาก Shopee, TikTok, หรือ Excel อีกครั้ง');
          return;
        }

        const targetDate = state.activeDate;
        const result = processAndDeduplicateOrders(newOrders, targetDate);

        textarea.value = '';
        if (modal) modal.classList.add('hidden');

        if (result.added > 0 || result.updatedTracking > 0) {
          const reMatched = reconcileScansAndOrders();
          SyncService.saveLocalOrders(state.orders);
          renderAll();

          // Instantly sync with Supabase Cloud
          updateCloudSyncStatusUi('syncing');
          await SyncService.pushCloudData(targetDate, state.orders, state.scans, state.scannerName);
          SyncService.broadcastOrders(state.orders);
          updateCloudSyncStatusUi('synced');

          let msg = '';
          if (result.added > 0 && result.updatedTracking > 0) {
            msg = `นำเข้ารายการคำสั่งซื้อสำเร็จ!\n- รายการใหม่: ${result.added} รายการ\n- อัปเดตเลข Tracking เพิ่มเติม: ${result.updatedTracking} รายการ`;
          } else if (result.added > 0) {
            msg = `นำเข้ารายการคำสั่งซื้อสำเร็จ ${result.added} รายการ!`;
          } else {
            msg = `🔄 อัปเดตเลข Tracking ให้กับคำสั่งซื้อเดิมสำเร็จ ${result.updatedTracking} รายการ!`;
          }

          if (reMatched > 0) {
            msg += `\n\n✨ ระบบได้จับคู่ย้อนหลังกับพัสดุที่สแกนไว้ก่อนหน้านี้สำเร็จ ${reMatched} รายการเรียบร้อยแล้วครับ!`;
          }
          alert(msg);
        } else {
          alert(`📋 ข้อมูลที่วางทั้งหมด (${newOrders.length} รายการ) มีอยู่ในระบบเรียบร้อยแล้วครับ!\n\n(ระบบไม่พบรายการใหม่ที่ต้องเพิ่ม จึงไม่มีการบันทึกรายการซ้ำซ้อน)`);
        }
      });
    }

    // File Upload Handler (.xlsx, .xls, .csv) with Smart Auto-Date Detection & Multi-File + Hidden Filter Support
    if (fileInput) {
      fileInput.addEventListener('change', async (e) => {
        const files = Array.from(e.target.files || []);
        if (files.length === 0) return;

        // Detect target date from the first file with a recognizable date, or fallback to state.activeDate
        let detectedDate = null;
        for (const f of files) {
          const d = extractDateFromFilename(f.name);
          if (d) {
            detectedDate = d;
            break;
          }
        }
        const targetImportDate = detectedDate || state.activeDate;

        try {
          let switchedDate = false;
          if (detectedDate && detectedDate !== state.activeDate) {
            state.activeDate = detectedDate;
            switchedDate = true;
            if ($('selected-date')) $('selected-date').value = detectedDate;
            updateDateBadge();
            switchViewMode('day');
          }

          // Pre-fetch latest cloud orders for targetImportDate to ensure 100% up-to-date state
          if (typeof SyncService !== 'undefined' && SyncService.fetchCloudData) {
            try {
              const cloudBatch = await SyncService.fetchCloudData(targetImportDate);
              if (cloudBatch && Array.isArray(cloudBatch.orders) && cloudBatch.orders.length > 0) {
                processAndDeduplicateOrders(cloudBatch.orders, targetImportDate);
              }
            } catch (e) {
              console.warn('Auto-fetch cloud batch error:', e);
            }
          }

          let totalParsed = 0;
          let totalAdded = 0;
          let totalUpdatedTracking = 0;
          let totalHiddenSkipped = 0;
          const fileSummaries = [];

          for (const file of files) {
            const arrayBuffer = await file.arrayBuffer();
            const data = new Uint8Array(arrayBuffer);
            // Pass cellStyles: true so worksheet['!rows'] contains .hidden flags from Excel AutoFilter
            const workbook = XLSX.read(data, { type: 'array', cellStyles: true });

            if (!workbook || !workbook.SheetNames || workbook.SheetNames.length === 0) {
              continue;
            }

            let sheetName = workbook.SheetNames.find((s) =>
              typeof s === 'string' && (
                s.includes('รายการที่ต้องส่ง') ||
                s.toLowerCase().includes('order') ||
                s.includes('คำสั่งซื้อ')
              )
            ) || workbook.SheetNames[0];

            const worksheet = workbook.Sheets[sheetName];
            if (!worksheet) continue;

            const allRows = XLSX.utils.sheet_to_json(worksheet, { header: 1, defval: '' });
            const rowProps = worksheet['!rows'] || [];
            // Skip rows hidden by Excel Filter
            const rows = allRows.filter((_, idx) => !(rowProps[idx] && rowProps[idx].hidden));
            const hiddenCount = allRows.length - rows.length;
            totalHiddenSkipped += hiddenCount;

            const fileDate = extractDateFromFilename(file.name) || targetImportDate;
            const newOrders = parseExcelRows(rows, fileDate);
            if (newOrders.length > 0) {
              totalParsed += newOrders.length;
              const result = processAndDeduplicateOrders(newOrders, targetImportDate);
              totalAdded += result.added;
              totalUpdatedTracking += result.updatedTracking;
              fileSummaries.push(`• ${file.name}: ${newOrders.length} รายการ${hiddenCount > 0 ? ` (ข้ามแถวที่ซ่อนใน Filter ${hiddenCount} แถว)` : ''}`);
            }
          }

          fileInput.value = ''; // Reset input to allow re-upload
          if (modal) modal.classList.add('hidden');

          if (totalParsed > 0) {
            if (totalAdded > 0 || totalUpdatedTracking > 0) {
              const reMatched = reconcileScansAndOrders();
              SyncService.saveLocalOrders(state.orders);
              renderAll();

              // Instantly push to Supabase Cloud before showing alert
              updateCloudSyncStatusUi('syncing');
              await SyncService.pushCloudData(targetImportDate, state.orders, state.scans, state.scannerName);
              SyncService.broadcastOrders(state.orders);
              updateCloudSyncStatusUi('synced');

              let msg = '';
              if (switchedDate) {
                msg += `📅 ตรวจพบวันที่จากชื่อไฟล์: ระบบได้สลับหน้าจอไปที่ "${formatThaiDateBadge(detectedDate)}" ให้อัตโนมัติเรียบร้อยครับ!\n\n`;
              }
              msg += `✅ นำเข้าข้อมูลสำเร็จ (${files.length} ไฟล์):\n${fileSummaries.join('\n')}\n\n`;
              msg += `📊 สรุปการบันทึก:\n- เพิ่มรายการใหม่: ${totalAdded} รายการ\n- อัปเดตเลข Tracking เพิ่มเติม: ${totalUpdatedTracking} รายการ`;

              if (reMatched > 0) {
                msg += `\n\n✨ ระบบได้จับคู่ย้อนหลังกับพัสดุที่สแกนไว้ก่อนหน้านี้สำเร็จ ${reMatched} รายการเรียบร้อยแล้วครับ!`;
              }
              alert(msg);
            } else {
              let msg = '';
              if (switchedDate) {
                msg += `📅 ตรวจพบวันที่จากชื่อไฟล์: ระบบได้สลับหน้าจอไปที่ "${formatThaiDateBadge(detectedDate)}" ให้อัตโนมัติเรียบร้อยครับ!\n\n`;
              }
              msg += `📋 ข้อมูลในไฟล์ที่เลือกทั้งหมด (${totalParsed} รายการ) มีอยู่ในระบบเรียบร้อยแล้วครับ!\n${fileSummaries.join('\n')}\n\n(ระบบไม่พบรายการใหม่ที่ต้องเพิ่ม จึงไม่มีการบันทึกรายการซ้ำซ้อน)`;
              alert(msg);
            }
          } else {
            alert('ไม่พบข้อมูลรายการที่ตรงตามโครงสร้าง');
          }
        } catch (err) {
          alert('เกิดข้อผิดพลาดในการอ่านไฟล์ Excel: ' + err.message);
        }
      });
    }
  }

  function setupReMatchButton() {
    const btn = $('btn-re-match');
    if (!btn) return;

    btn.addEventListener('click', () => {
      const repaired = repairBundledScans();
      const reMatched = reconcileScansAndOrders();
      renderAll();
      alert(`🔄 ตรวจสอบและประมวลผลการจับคู่ข้อมูลเรียบร้อย!\n- แยกรายการที่ซ้อนกัน: ${repaired ? 'สำเร็จ (แตกรายการเดี่ยวเรียบร้อย)' : 'ไม่มีรายการซ้อน'}\n- พัสดุที่ตรงกับคำสั่งซื้อ: ${reMatched} รายการ`);
    });
  }

  // =========================================================================
  // UNIFIED SMART IMPORT ENGINE (SHOPEE, TIKTOK SHOP, LAZADA, EXCEL)
  // =========================================================================

  function detectCarrier(rawTracking, explicitCarrier) {
    if (explicitCarrier) {
      const exp = String(explicitCarrier).trim();
      if (exp && !/^\d+$/.test(exp) && !exp.startsWith('Qs-') && exp !== '1') {
        return exp;
      }
    }
    const clean = normalizeTracking(rawTracking);
    if (!clean) return 'Flash Express';
    if (/^(THT|TH\d{10,}|TH[A-Z0-9]{8,})/i.test(clean)) return 'Flash Express';
    if (/^SPXTH/i.test(clean)) return 'Shopee Xpress';
    if (/^\d{14}$/.test(clean)) return 'BEST Express';
    if (/^(KER|KEX)/i.test(clean)) return 'KEX Express';
    if (/^(JNT|J&T|TIK)/i.test(clean)) return 'J&T Express';
    return 'Flash Express';
  }

  function parseDateCell(cellVal) {
    if (!cellVal) return '';
    if (typeof cellVal === 'number') {
      try {
        const d = XLSX.SSF.parse_date_code(cellVal);
        if (d && d.y) {
          return `${d.y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}`;
        }
      } catch (e) {}
    }
    const str = String(cellVal).trim();
    if (!str) return '';

    // Match YYYY-MM-DD or YYYY/MM/DD (with optional timestamp)
    const ym = str.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
    if (ym) {
      let y = parseInt(ym[1], 10);
      if (y > 2500) y -= 543;
      return `${y}-${String(ym[2]).padStart(2, '0')}-${String(ym[3]).padStart(2, '0')}`;
    }

    // Match DD/MM/YYYY or DD-MM-YYYY (with optional timestamp)
    const dm = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
    if (dm) {
      let y = parseInt(dm[3], 10);
      if (y > 2500) y -= 543; // Buddhist era conversion
      return `${y}-${String(dm[2]).padStart(2, '0')}-${String(dm[1]).padStart(2, '0')}`;
    }

    return '';
  }

  function resolveColumnIndices(headerRow) {
    if (!headerRow) return null;

    // Convert sparse array / array-like to dense array of clean strings safely
    const len = headerRow.length || 0;
    const headers = [];
    for (let i = 0; i < len; i++) {
      const val = headerRow[i];
      headers.push(String(val !== null && val !== undefined ? val : '').trim().toLowerCase().replace(/[\*\_\-]/g, ' '));
    }

    const findExactOrInc = (patterns, excludes = []) => {
      if (!Array.isArray(patterns)) return -1;
      const safeExcludes = Array.isArray(excludes) ? excludes.filter((ex) => typeof ex === 'string') : [];

      // 1. Exact match first
      for (const p of patterns) {
        if (typeof p !== 'string') continue;
        const idx = headers.findIndex((h) => {
          if (!h || typeof h !== 'string') return false;
          if (safeExcludes.some((ex) => ex && h.includes(ex))) return false;
          return h === p;
        });
        if (idx !== -1) return idx;
      }
      // 2. Includes match
      for (const p of patterns) {
        if (typeof p !== 'string') continue;
        const idx = headers.findIndex((h) => {
          if (!h || typeof h !== 'string') return false;
          if (safeExcludes.some((ex) => ex && h.includes(ex))) return false;
          return h.includes(p);
        });
        if (idx !== -1) return idx;
      }
      return -1;
    };

    // Tracking ID (High specificity, excludes date/time)
    const idxTrack = findExactOrInc(
      ['หมายเลขติดตามพัสดุ', 'tracking id', 'tracking number', 'tracking no', 'เลขติดตามพัสดุ', 'เลขพัสดุ', 'หมายเลขพัสดุ', 'tracking', 'waybill', 'airway bill'],
      ['วัน', 'date', 'เวลา', 'time']
    );

    // Order ID (High specificity, excludes date/time/tracking/status)
    const idxOrder = findExactOrInc(
      ['หมายเลขคำสั่งซื้อ', 'order id', 'รหัสคำสั่งซื้อ', 'order number', 'order no', 'คำสั่งซื้อ', 'เลขออเดอร์', 'หมายเลขออเดอร์', 'เลขที่คำสั่งซื้อ', 'order sn', 'order'],
      ['วัน', 'date', 'เวลา', 'time', 'สถานะ', 'status', 'tracking', 'พัสดุ']
    );

    // Ship Date (Prioritize 'วันที่คาดว่าจะทำการจัดส่งสินค้า' or 'วันที่ต้องส่ง')
    // Exclude 'created', 'paid', 'rts', 'time' to prevent pre-order timestamps from placing orders in past dates
    const idxDate = findExactOrInc(
      ['วันที่คาดว่าจะทำการจัดส่งสินค้า', 'วันที่ต้องส่ง', 'วันที่จัดส่ง', 'ship date', 'shipping date', 'estimated delivery date', 'วันที่นัดรับ', 'วันส่งของ', 'วันที่', 'date'],
      ['created', 'สร้าง', 'paid', 'ชำระ', 'rts', 'ready to ship', 'time', 'เวลา']
    );

    // SKU: Tier 1 (Merchant Seller SKU)
    let idxSku = findExactOrInc([
      'seller sku', 'เลขอ้างอิง sku (sku reference no.)', 'เลขอ้างอิง sku', 'sku reference no', 'seller_sku', 'รหัสสินค้าผู้ขาย', 'เลขอ้างอิง'
    ]);
    if (idxSku === -1) {
      idxSku = findExactOrInc(
        ['สินค้า (sku)', 'รหัสสินค้า', 'ชื่อสินค้า', 'product name', 'sku'],
        ['วัน', 'date', 'เวลา', 'time', 'quantity', 'จำนวน', 'sku id']
      );
    }
    if (idxSku === -1) {
      idxSku = findExactOrInc(['sku id', 'id สินค้า']);
    }

    // Variation
    const idxVariation = findExactOrInc(['ชื่อตัวเลือก', 'variation', 'ตัวเลือก', 'option', 'แบบ']);

    // Quantity (Exclude return / cancel)
    const idxQty = findExactOrInc(
      ['จำนวน', 'quantity', 'qty', 'จำนวนสินค้า', 'จำนวนชิ้น'],
      ['return', 'คืน', 'ยกเลิก', 'cancel']
    );

    // Carrier
    const idxCarrier = findExactOrInc(
      ['shipping provider name', 'shipping provider', 'ผู้ให้บริการจัดส่ง', 'บริษัทขนส่ง', 'ขนส่ง', 'carrier', 'courier', 'delivery option', 'การจัดส่ง'],
      ['วัน', 'date', 'เวลา', 'time']
    );

    // Packer
    const idxPacker = findExactOrInc(
      ['ผู้จัดสินค้า', 'ทีมแพ็ค', 'คนแพ็ค', 'ผู้แพ็ค', 'packer', 'packed by']
    );

    // Notes / Order Type
    const idxNotes = findExactOrInc(
      ['ประเภทคำสั่งซื้อ', 'normal or pre order', 'normal or pre-order', 'order type', 'หมายเหตุ', 'buyer message', 'seller note', 'บันทึก', 'note', 'notes']
    );

    // Order Status (High specificity, excludes date/time/tracking)
    const idxStatus = findExactOrInc(
      ['สถานะคำสั่งซื้อ', 'สถานะการสั่งซื้อ', 'order status', 'สถานะ', 'status'],
      ['วัน', 'date', 'เวลา', 'time', 'ขนส่ง', 'tracking', 'carrier', 'delivery']
    );

    return {
      idxOrder,
      idxTrack,
      idxDate,
      idxSku,
      idxVariation,
      idxQty,
      idxCarrier,
      idxPacker,
      idxNotes,
      idxStatus
    };
  }

  function inferColumnIndicesFromData(cols) {
    if (!cols) return { idxOrder: -1, idxTrack: -1, idxDate: -1, idxSku: -1, idxVariation: -1, idxQty: -1, idxCarrier: -1, idxPacker: -1, idxNotes: -1 };

    const len = cols.length || 0;
    const denseCols = [];
    for (let i = 0; i < len; i++) {
      const val = cols[i];
      denseCols.push(String(val !== null && val !== undefined ? val : '').trim());
    }

    let idxOrder = -1;
    let idxTrack = -1;
    let idxDate = -1;
    let idxSku = -1;
    let idxQty = -1;
    let idxCarrier = -1;
    let idxNotes = -1;

    for (let i = 0; i < denseCols.length; i++) {
      const val = denseCols[i];
      if (!val) continue;

      // Date check
      if (idxDate === -1 && parseDateCell(val)) {
        idxDate = i;
        continue;
      }

      // Tracking ID check: THT..., TIK..., SPXTH..., 14-digit number like 6677..., or TH+alphanumeric
      if (idxTrack === -1 && (
        /^(THT|TIK|SPXTH|KEX|KER|JNT)[0-9A-Z]+$/i.test(val) ||
        (/^TH[0-9A-Z]{8,}$/i.test(val) && !val.includes(' ') && val.length <= 22) ||
        (/^\d{13,15}$/.test(val) && val.startsWith('66'))
      )) {
        idxTrack = i;
        continue;
      }

      // Quantity check: 1 to 999
      if (idxQty === -1 && /^\d{1,3}$/.test(val) && parseInt(val, 10) > 0 && parseInt(val, 10) < 500) {
        idxQty = i;
        continue;
      }

      // Carrier check: known courier name
      if (idxCarrier === -1 && /^(Flash|BEST|Shopee|SPX|Kerry|KEX|J&T|EMS|ไปรษณีย์)/i.test(val)) {
        idxCarrier = i;
        continue;
      }

      // SKU check: starts with Qs- or model code or furniture keywords
      if (idxSku === -1 && (/^Qs[\-_]/i.test(val) || val.includes('โซฟา') || val.includes('สตูล') || val.includes('หมอน') || val.includes('เตียง'))) {
        idxSku = i;
        continue;
      }

      // Order ID: length 12-25 alphanumeric
      if (idxOrder === -1 && /^[0-9A-Za-z]{12,25}$/.test(val) && !parseDateCell(val)) {
        idxOrder = i;
        continue;
      }
    }

    let idxVariation = -1;
    if (idxSku !== -1 && idxSku + 1 < denseCols.length) {
      const nextIdx = idxSku + 1;
      if (nextIdx !== idxQty && nextIdx !== idxTrack && nextIdx !== idxOrder && nextIdx !== idxCarrier && nextIdx !== idxDate && denseCols[nextIdx]) {
        idxVariation = nextIdx;
      }
    }

    // If Order ID is col 0 and SKU is col 1 (TikTok pasted rows without headers), any timestamp column is Created Time, not Ship Date
    if (idxOrder === 0 && idxSku === 1) {
      idxDate = -1;
    }

    if (idxTrack === -1 && denseCols.length >= 3) {
      if (idxDate === 0 && idxOrder === 1) idxTrack = 2;
      else if (idxOrder === 0) idxTrack = 1;
    }

    return {
      idxOrder: idxOrder !== -1 ? idxOrder : 0,
      idxTrack: idxTrack !== -1 ? idxTrack : (denseCols.length >= 2 ? 1 : 0),
      idxDate,
      idxSku: idxSku !== -1 ? idxSku : (denseCols.length >= 4 ? 3 : -1),
      idxVariation,
      idxQty: idxQty !== -1 ? idxQty : (denseCols.length >= 5 ? 4 : -1),
      idxCarrier,
      idxPacker: -1,
      idxNotes,
      idxStatus: -1
    };
  }

  function textTo2DArray(text) {
    if (!text || !text.trim()) return [];
    const lines = text.trim().split(/\r?\n/);
    const rows = [];
    const hasTabs = lines.some((l) => l.includes('\t'));

    lines.forEach((line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (hasTabs) {
        rows.push(line.split('\t').map((c) => c.trim()));
      } else if (line.includes(',')) {
        // Parse CSV line with quotes support
        const cols = [];
        let inQuotes = false;
        let cur = '';
        for (let i = 0; i < line.length; i++) {
          const char = line[i];
          if (char === '"') {
            inQuotes = !inQuotes;
          } else if (char === ',' && !inQuotes) {
            cols.push(cur.trim());
            cur = '';
          } else {
            cur += char;
          }
        }
        cols.push(cur.trim());
        rows.push(cols);
      } else {
        rows.push(line.split(/\s{2,}/).map((c) => c.trim()));
      }
    });

    return rows;
  }

  function parseUnifiedRows(rows, targetDate) {
    if (!Array.isArray(rows) || rows.length === 0) return [];

    let headerRowIdx = -1;
    let colIndices = null;
    let maxMatchCount = 0;

    // Scan first 10 rows to detect header
    for (let r = 0; r < Math.min(10, rows.length); r++) {
      const candidateRow = rows[r];
      if (!candidateRow) continue;
      const candidateIndices = resolveColumnIndices(candidateRow);
      if (!candidateIndices) continue;

      let matchCount = 0;
      if (candidateIndices.idxOrder !== -1) matchCount++;
      if (candidateIndices.idxTrack !== -1) matchCount++;
      if (candidateIndices.idxSku !== -1) matchCount++;
      if (candidateIndices.idxQty !== -1) matchCount++;
      if (candidateIndices.idxCarrier !== -1) matchCount++;
      if (candidateIndices.idxDate !== -1) matchCount++;

      if (matchCount >= 2 && matchCount > maxMatchCount) {
        maxMatchCount = matchCount;
        headerRowIdx = r;
        colIndices = candidateIndices;
      }
    }

    let dataStartRow = 0;
    if (headerRowIdx !== -1 && colIndices) {
      dataStartRow = headerRowIdx + 1;
    } else {
      dataStartRow = 0;
      const firstRow = rows.find((r) => r && Array.from(r).some((c) => String(c || '').trim() !== ''));
      colIndices = inferColumnIndicesFromData(firstRow || rows[0]);
    }

    const result = [];
    const now = Date.now();

    for (let r = dataStartRow; r < rows.length; r++) {
      const row = rows[r];
      if (!row) continue;

      let rawOrder = colIndices.idxOrder !== -1 && row[colIndices.idxOrder] !== undefined ? String(row[colIndices.idxOrder] || '').trim() : '';
      let rawTrack = colIndices.idxTrack !== -1 && row[colIndices.idxTrack] !== undefined ? String(row[colIndices.idxTrack] || '').trim() : '';
      let rawDate = colIndices.idxDate !== -1 && row[colIndices.idxDate] !== undefined ? String(row[colIndices.idxDate] || '').trim() : '';
      let rawSku = colIndices.idxSku !== -1 && row[colIndices.idxSku] !== undefined ? String(row[colIndices.idxSku] || '').trim() : '';
      let rawVariation = colIndices.idxVariation !== -1 && row[colIndices.idxVariation] !== undefined ? String(row[colIndices.idxVariation] || '').trim() : '';
      let rawCarrier = colIndices.idxCarrier !== -1 && row[colIndices.idxCarrier] !== undefined ? String(row[colIndices.idxCarrier] || '').trim() : '';
      let rawPacker = colIndices.idxPacker !== -1 && row[colIndices.idxPacker] !== undefined ? String(row[colIndices.idxPacker] || '').trim() : '';
      let rawNotes = colIndices.idxNotes !== -1 && row[colIndices.idxNotes] !== undefined ? String(row[colIndices.idxNotes] || '').trim() : '';
      let rawStatus = colIndices.idxStatus !== -1 && row[colIndices.idxStatus] !== undefined ? String(row[colIndices.idxStatus] || '').trim() : '';

      // Skip completely empty rows
      if (!rawOrder && !rawTrack && !rawSku) continue;

      // Skip description / instructional rows (e.g. TikTok template Row 1 descriptions)
      const lowerOrder = rawOrder.toLowerCase();
      const lowerTrack = rawTrack.toLowerCase();
      const lowerSku = rawSku.toLowerCase();
      if (
        lowerOrder.includes('unique order id') ||
        lowerOrder.includes('platform unique') ||
        lowerOrder.includes('order id.') ||
        lowerTrack.includes("the order's tracking") ||
        lowerTrack.includes('tracking number.') ||
        lowerSku.includes('seller sku input') ||
        (lowerSku.includes('sku id') && lowerOrder.includes('order'))
      ) {
        continue;
      }

      // Failsafe 1: If rawOrder is a Tracking ID and rawTrack is not, swap them!
      const isTrackLike = (val) => Boolean(val && (/^(THT|TH\d|SPXTH|KEX|KER|JNT)/i.test(val) || (/^\d{13,15}$/.test(val) && val.startsWith('66'))));
      const isOrderLike = (val) => Boolean(val && /^[0-9A-Za-z]{12,25}$/.test(val) && !isTrackLike(val));

      if (isTrackLike(rawOrder) && (!rawTrack || isOrderLike(rawTrack) || parseDateCell(rawTrack))) {
        const temp = rawOrder;
        rawOrder = isOrderLike(rawTrack) ? rawTrack : '';
        rawTrack = temp;
      }

      // Failsafe 2: If rawTrack is a Date string, clear it (NEVER allow date as tracking)
      if (rawTrack && parseDateCell(rawTrack) && !/^\d{14}$/.test(rawTrack) && !isTrackLike(rawTrack)) {
        if (!rawDate) rawDate = rawTrack;
        rawTrack = '';
      }

      // Parse Ship Date (Priority to explicit targetDate of imported file / active date)
      let shipDate = targetDate || (rawDate ? parseDateCell(rawDate) : '') || state.activeDate;

      // Combine SKU and Variation
      let finalSku = rawSku;
      if (rawVariation && finalSku && typeof finalSku === 'string' && !finalSku.includes(rawVariation)) {
        finalSku = `${finalSku} [${rawVariation}]`;
      } else if (rawVariation && !finalSku) {
        finalSku = rawVariation;
      }
      if (!finalSku) {
        finalSku = 'โซฟา/เก้าอี้สตูล';
      }

      // Parse Quantity
      let qty = 1;
      if (colIndices.idxQty !== -1 && row[colIndices.idxQty] !== undefined && row[colIndices.idxQty] !== null && row[colIndices.idxQty] !== '') {
        const num = parseInt(String(row[colIndices.idxQty]).replace(/[^0-9]/g, ''), 10);
        if (!isNaN(num) && num > 0) {
          qty = num;
        }
      }

      // Auto-detect Carrier
      const carrier = detectCarrier(rawTrack, rawCarrier);

      // Clean Tracking
      const cleanTrk = normalizeTracking(rawTrack);

      // Check if status in source file is cancelled
      const isCancelled = Boolean(
        rawStatus && (
          rawStatus.includes('ยกเลิก') || 
          rawStatus.toLowerCase().includes('cancel') || 
          rawStatus.toLowerCase().includes('void')
        )
      );

      result.push({
        id: 'ORD-' + now + '-' + Math.random().toString(36).substring(2, 7) + '-' + r,
        shipDate: shipDate,
        orderId: rawOrder,
        trackingId: rawTrack,
        cleanTracking: cleanTrk,
        sku: finalSku,
        qty: qty,
        carrier: carrier,
        packer: rawPacker || 'ทีมแพ็ค',
        notes: rawNotes || '',
        orderStatus: rawStatus || '',
        isCancelled: isCancelled
      });
    }

    return result;
  }

  function parseExcelRows(rows, targetDate = null) {
    return parseUnifiedRows(rows, targetDate || state.activeDate);
  }

  function parsePastedOrders(text) {
    const rows = textTo2DArray(text);
    return parseUnifiedRows(rows, state.activeDate);
  }

  function deleteOrder(id) {
    if (!confirm('ยืนยันลบรายการคำสั่งซื้อนี้?')) return;
    state.orders = state.orders.filter((o) => o.id !== id);
    SyncService.saveLocalOrders(state.orders);
    renderAll();
  }

  let activeModalOrderId = null;

  function openOrderActionModal(id) {
    const order = state.orders.find((o) => o.id === id);
    if (!order) return;

    activeModalOrderId = id;
    const modal = $('modal-order-action');
    if (!modal) return;

    if ($('modal-action-order-id')) $('modal-action-order-id').innerText = order.orderId || '-';
    if ($('modal-action-sku')) $('modal-action-sku').innerText = `${order.sku || '-'} [${order.carrier || '-'}]`;
    if ($('modal-action-qty')) $('modal-action-qty').innerText = `${order.qty || 1} ชิ้น`;

    const status = getOrderStatus(order);
    if ($('modal-action-status')) $('modal-action-status').innerHTML = getStatusBadge(status);

    const inputTrack = $('input-modal-tracking');
    if (inputTrack) {
      inputTrack.value = order.trackingId || '';
      setTimeout(() => inputTrack.focus(), 100);
    }

    modal.classList.remove('hidden');
    lucide.createIcons();
  }

  function setupOrderActionModal() {
    const modal = $('modal-order-action');
    const btnClose = $('btn-close-order-action');
    const btnSaveTracking = $('btn-save-modal-tracking');
    const inputTracking = $('input-modal-tracking');
    const btnMarkCancelled = $('btn-mark-modal-cancelled');
    const btnDeleteModalOrder = $('btn-delete-modal-order');

    if (btnClose && modal) {
      btnClose.addEventListener('click', () => {
        modal.classList.add('hidden');
      });
    }

    if (btnSaveTracking && inputTracking) {
      btnSaveTracking.addEventListener('click', () => {
        if (!activeModalOrderId) return;
        const order = state.orders.find((o) => o.id === activeModalOrderId);
        if (!order) return;

        const val = inputTracking.value.trim();
        if (!val) {
          alert('กรุณาระบุเลขพัสดุ Tracking ID');
          return;
        }

        order.trackingId = val;
        order.cleanTracking = normalizeTracking(val);
        order.carrier = detectCarrier(val, order.carrier);
        order.isCancelled = false; // Reset cancelled flag if valid tracking is supplied

        reconcileScansAndOrders();
        SyncService.saveLocalOrders(state.orders);
        renderAll();

        if (modal) modal.classList.add('hidden');
        alert(`บันทึกเลขพัสดุ ${val} สำหรับคำสั่งซื้อ ${order.orderId} เรียบร้อยแล้วครับ!`);
      });

      inputTracking.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          btnSaveTracking.click();
        }
      });
    }

    if (btnMarkCancelled) {
      btnMarkCancelled.addEventListener('click', () => {
        if (!activeModalOrderId) return;
        const order = state.orders.find((o) => o.id === activeModalOrderId);
        if (!order) return;

        if (confirm(`ยืนยันทำเครื่องหมาย "ลูกค้ายกเลิกคำสั่งซื้อ" ${order.orderId} ใช่หรือไม่?\n\n(ระบบจะตัดรายการนี้ออกจากยอดพัสดุที่ต้องจัดส่งวันนี้)`)) {
          order.isCancelled = true;
          order.orderStatus = 'ลูกค้ายกเลิกคำสั่งซื้อ';
          reconcileScansAndOrders();
          SyncService.saveLocalOrders(state.orders);
          renderAll();

          if (modal) modal.classList.add('hidden');
          alert(`ทำเครื่องหมายยกเลิกคำสั่งซื้อ ${order.orderId} เรียบร้อยแล้ว`);
        }
      });
    }

    if (btnDeleteModalOrder) {
      btnDeleteModalOrder.addEventListener('click', () => {
        if (!activeModalOrderId) return;
        const id = activeModalOrderId;
        if (modal) modal.classList.add('hidden');
        deleteOrder(id);
      });
    }
  }

  // =========================================================================
  // EXCEL EXPORT (EXACT GOOGLE SHEET 3 TABS REPLICATION)
  // =========================================================================
  function setupExportButton() {
    const btn = $('btn-export-excel');
    if (!btn) return;

    btn.addEventListener('click', () => {
      if (state.viewMode === 'month') {
        exportMonthlyToExcel();
      } else if (state.viewMode === 'week') {
        exportWeeklyToExcel();
      } else {
        exportToExcel();
      }
    });
  }

  function exportWeeklyToExcel() {
    const sum = state.weeklySummary;
    if (!sum) {
      alert('กำลังโหลดข้อมูลรายสัปดาห์ กรุณารอสักครู่แล้วกดใหม่อีกครั้งครับ');
      return;
    }

    const wb = XLSX.utils.book_new();

    // Sheet 1: สรุปรายสัปดาห์
    const summaryData = [
      ['ระบบตรวจเช็คพัสดุส่งออก QueenCosy - รายงานตรวจสอบประจำสัปดาห์ (Weekly Audit)', '', '', ''],
      ['ช่วงสัปดาห์', `${sum.weekStart} ถึง ${sum.weekEnd}`, formatThaiWeekRange(sum.weekStart), 'ส่งออกเมื่อ: ' + new Date().toLocaleString('th-TH')],
      ['', '', '', ''],
      ['สรุปตัวชี้วัดประจำสัปดาห์', 'จำนวน', 'หน่วย', 'หมายเหตุ'],
      ['ยิงสแกนขึ้นรถจริงทั้งสัปดาห์ (Actual Shipped)', sum.totalActualBoxes, 'กล่อง', 'ยอดส่งออกจริงทั้งหมดจากหน้าลาน'],
      ['ออเดอร์ตามแผนโฟลเดอร์ทั้งสัปดาห์ (Planned)', sum.totalPlannedActive, 'กล่อง', `รวมสินค้า ${sum.totalPlannedQty} ชิ้น`],
      ['ส่งครบแล้วตามแผน (Matched)', sum.totalMatchedPlanned, 'กล่อง', `ส่งในสัปดาห์ ${sum.matchedInWeekCount} / ข้ามสัปดาห์ ${sum.matchedCrossWeekCount} (${sum.completionRate}%)`],
      ['ค้างส่งจริงประจำสัปดาห์ (True Backlog)', sum.backlogCount, 'กล่อง', 'ออเดอร์ตามแผนที่ยังไม่ถูกยิงขึ้นรถ'],
      ['ส่งล่วงหน้า / ข้ามสัปดาห์ (Ahead & Cross-Week)', sum.totalAheadAndCross, 'กล่อง', `คลัง Pre-order ${sum.actualFromMasterPool} / ข้ามสัปดาห์ ${sum.actualFromCrossWeek} / ยังไม่พบไฟล์ ${sum.actualUnlisted}`],
      ['', '', '', ''],
      ['ตารางเปรียบเทียบยอดรายวันในสัปดาห์ (7 วัน)', '', '', ''],
      ['วันที่', 'แผนโฟลเดอร์ (กล่อง)', 'ยิงขึ้นรถจริง (กล่อง)', 'ตรงแผนสัปดาห์นี้', 'คลังพรี/ข้ามสัปดาห์', 'ยังไม่พบไฟล์', 'ค้างส่งของวันนั้น']
    ];
    sum.dailyRows.forEach((r) => {
      summaryData.push([r.date, r.plannedCount, r.actualScanned, r.dayDirectPlan, r.dayAheadOrCross, r.dayUnlisted, r.dayBacklog]);
    });
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(summaryData), 'สรุปรายสัปดาห์');

    // Sheet 2: ค้างส่งจริงประจำสัปดาห์
    const backlogRows = [['ลำดับ', 'วันที่แผนส่ง', 'Order ID', 'Tracking ID', 'SKU สินค้า', 'จำนวนชิ้น', 'ขนส่ง']];
    (state.weeklyOrders || [])
      .filter((o) => !o.isDispatched && !o.isCancelled)
      .forEach((o, i) => backlogRows.push([i + 1, o.orderDate || o.shipDate, o.orderId, o.trackingId, o.sku, o.qty || 1, o.carrier]));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(backlogRows), 'ค้างส่งจริงประจำสัปดาห์');

    // Sheet 3: ออเดอร์ตามแผนทั้งสัปดาห์
    const planRows = [['วันที่แผนส่ง', 'Order ID', 'Tracking ID', 'SKU สินค้า', 'จำนวนชิ้น', 'ขนส่ง', 'สถานะ', 'วันที่สแกนขึ้นรถจริง', 'เวลาสแกน']];
    (state.weeklyOrders || []).forEach((o) => {
      const st = o.isCancelled ? 'ลูกค้ายกเลิก' : (o.isDispatched ? 'สแกนขึ้นรถแล้ว' : 'ค้างส่ง / ตกหล่น');
      planRows.push([o.orderDate || o.shipDate, o.orderId, o.trackingId, o.sku, o.qty || 1, o.carrier, st, o.actualScanDate || '', o.actualScanTime || '']);
    });
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(planRows), 'แผนออเดอร์ทั้งสัปดาห์');

    // Sheet 4: ยิงขึ้นรถจริงทั้งหมดในสัปดาห์ (แยกประเภทชัด)
    const scanRows = [['วันที่สแกน', 'เวลาสแกน', 'Tracking ID', 'ประเภทการจับคู่', 'วันที่ออเดอร์', 'Order ID', 'SKU สินค้า', 'จำนวนชิ้น', 'ขนส่ง', 'ผู้สแกน']];
    const catLabel = {
      WEEK_PLAN: 'ตรงแผนสัปดาห์นี้',
      CROSS_WEEK: 'ออเดอร์ข้ามสัปดาห์',
      MASTER_POOL: 'คลัง Pre-order (ส่งล่วงหน้า)',
      UNLISTED: 'ยังไม่พบไฟล์ออเดอร์'
    };
    (state.weeklyScans || []).forEach((s) => {
      scanRows.push([s.scanDate, s.scanTime, s.trackingId, catLabel[s.category] || s.category, s.resolvedOrderDate, s.resolvedOrderId, s.resolvedSku, s.resolvedQty, s.resolvedCarrier, s.scanner]);
    });
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(scanRows), 'ยิงขึ้นรถจริงทั้งสัปดาห์');

    XLSX.writeFile(wb, `QueenCosy_รายงานตรวจพัสดุรายสัปดาห์_${sum.weekStart}_ถึง_${sum.weekEnd}.xlsx`);
  }

  function exportToExcel() {
    const targetDate = state.activeDate;
    const kpis = calculateKPIs();
    const wb = XLSX.utils.book_new();

    const dailyOrders = state.orders.filter((o) => o.shipDate === targetDate && matchesOrderTypeFilter(o));
    const dailyScans = state.scans.filter((s) => s.scanDate === targetDate);

    // 1. Sheet 1: สรุปรายวัน
    const summaryData = [
      ['ตรวจเช็คพัสดุส่งออกรายวัน (QueenCosy Daily Report)', '', '', ''],
      ['ประเภทที่คัดกรอง', getOrderTypeFilterLabel(), '', ''],
      ['วันที่ตรวจสอบ', targetDate, formatThaiDateBadge(targetDate), 'ส่งออกเมื่อ: ' + new Date().toLocaleString('th-TH')],
      ['', '', '', ''],
      ['รายการตรวจ', 'จำนวน', 'หน่วย', 'หมายเหตุ'],
      ['พัสดุต้องส่งวันนี้ (Tracking ไม่ซ้ำ)', kpis.uniqueOrdersCount, 'กล่อง', `รวมสินค้าทั้งหมด ${kpis.totalItemsQty} ชิ้น`],
      ['พบสแกนแล้ว (ของวันนี้)', kpis.scannedOrdersCount, 'กล่อง', `อัตราสำเร็จ ${kpis.completionRate}%`],
      ['ยังไม่สแกน / ตกหล่นวันนี้', kpis.notScannedOrdersCount, 'กล่อง', 'ดูรายชื่อละเอียดที่แท็บ รายการตกหล่น'],
      ['ยิงสแกนทั้งหมดวันนี้ (ครั้ง)', kpis.totalScansCount, 'ครั้ง', 'จำนวนครั้งที่ยิงบาร์โค้ดในวันที่เลือก'],
      ['สแกนเลขไม่ซ้ำวันนี้', kpis.uniqueScansCount, 'กล่อง', 'นับเฉพาะเลขพัสดุที่ไม่ซ้ำกัน'],
      ['สแกนวันอื่น / รอนำเข้า', kpis.extraScansCount, 'กล่อง', `สแกนย้อนหลังวันอื่น ${kpis.crossDayExtraScansCount || 0} / ยังไม่พบออเดอร์ ${kpis.unmatchedExtraScansCount || 0}`],
      ['สแกนซ้ำในวันเดียวกัน', kpis.duplicateScansCount, 'ครั้งเกิน', ''],
      ['แถวรายการส่งที่ Tracking ซ้ำ', kpis.duplicateOrdersCount, 'แถว', ''],
      ['ข้อมูลไม่ครบ / จำนวนผิด', kpis.invalidDataCount, 'รายการ', '']
    ];
    const wsSummary = XLSX.utils.aoa_to_sheet(summaryData);
    XLSX.utils.book_append_sheet(wb, wsSummary, 'สรุปรายวัน');

    // 2. Sheet 2: รายการตกหล่น (ยังไม่สแกนของวันนี้)
    const missingOrders = dailyOrders.filter((o) => getOrderStatus(o) === 'ยังไม่สแกน / ตกหล่น');
    const missingHeader = ['ลำดับ', 'วันที่ต้องส่ง', 'Order ID', 'Tracking ID', 'SKU สินค้า', 'จำนวนชิ้น', 'ขนส่ง', 'ผู้จัดสินค้า', 'หมายเหตุ'];
    const missingRows = [missingHeader];
    missingOrders.forEach((o, idx) => {
      missingRows.push([idx + 1, o.shipDate, o.orderId, o.trackingId, o.sku, o.qty, o.carrier, o.packer, o.notes]);
    });
    const wsMissing = XLSX.utils.aoa_to_sheet(missingRows);
    XLSX.utils.book_append_sheet(wb, wsMissing, 'รายการตกหล่น (ยังไม่สแกน)');

    // 3. Sheet 3: รายการที่ต้องส่ง (เฉพาะวันที่เลือกเท่านั้น!)
    const ordersHeader = [
      'วันที่ต้องส่ง',
      'Order ID',
      'Tracking ID',
      'SKU สินค้า (รวมต่อกล่อง)',
      'จำนวนชิ้นรวม',
      'ขนส่ง',
      'ผู้จัดสินค้า',
      'หมายเหตุ / การแก้ไข',
      'Tracking สำหรับจับคู่',
      'วันที่สแกนขึ้นรถจริง',
      'Tracking ซ้ำในรายการส่ง',
      'ผลตรวจพัสดุ'
    ];

    const ordersRows = [ordersHeader];
    dailyOrders.forEach((o) => {
      const dupCount = dailyOrders.filter((x) => x.cleanTracking === o.cleanTracking).length;
      const status = getOrderStatus(o);
      const scanRec = state.scans.find((s) => s.cleanTracking === o.cleanTracking && !s.isBlocked && !s.isPulledBack);
      const actualScanStr = o.actualScanDate || (scanRec ? scanRec.scanDate : '');

      ordersRows.push([
        o.shipDate,
        o.orderId,
        o.trackingId,
        o.sku,
        o.qty,
        o.carrier,
        o.packer,
        o.notes,
        o.cleanTracking,
        actualScanStr,
        dupCount > 1 ? 'Tracking ซ้ำ' : '',
        status
      ]);
    });
    const wsOrders = XLSX.utils.aoa_to_sheet(ordersRows);
    XLSX.utils.book_append_sheet(wb, wsOrders, 'รายการที่ต้องส่งวันนี้');

    // 4. Sheet 4: รายการสแกน (เฉพาะวันที่เลือกเท่านั้น!)
    const scansHeader = [
      'วันที่สแกน',
      'เวลาสแกน',
      'Tracking ID',
      'Order ID ที่จับคู่ได้',
      'SKU สินค้า',
      'ขนส่ง',
      'ผู้สแกน',
      'ช่องทางสแกน',
      'ผลจับคู่'
    ];

    const scansRows = [scansHeader];
    dailyScans.forEach((s) => {
      const match = resolveScanMatch(s);
      scansRows.push([
        s.scanDate,
        s.scanTime || '',
        s.trackingId,
        match.order ? match.order.orderId : (s.matchedOrderId || ''),
        match.order ? match.order.sku : (s.matchedSku || ''),
        match.order ? match.order.carrier : (s.matchedCarrier || ''),
        s.scanner,
        s.source,
        s.isPulledBack ? 'ดึงของลงแล้ว' : (match.result || s.matchResult || '')
      ]);
    });
    const wsScans = XLSX.utils.aoa_to_sheet(scansRows);
    XLSX.utils.book_append_sheet(wb, wsScans, 'รายการสแกนวันนี้');

    // Save File
    const fileName = `ตรวจเช็คพัสดุส่งออก_รายวัน_${targetDate}.xlsx`;
    XLSX.writeFile(wb, fileName);
  }

  function exportMonthlyToExcel() {
    if (!state.monthlyOrders || state.monthlyOrders.length === 0) {
      alert('ไม่พบข้อมูลคำสั่งซื้อสำหรับเดือนนี้ หรือกำลังโหลดข้อมูล กรุณารอสักครู่แล้วลองกดใหม่อีกครั้งครับ');
      return;
    }

    const ym = state.activeMonth;
    const wb = XLSX.utils.book_new();

    // 1. Sheet 1: สรุปภาพรวมรายเดือน
    const totalOrders = state.monthlyOrders.length;
    let totalItemsQty = 0;
    let dispatchedCount = 0;
    let backlogCount = 0;
    let cancelledCount = 0;

    state.monthlyOrders.forEach((o) => {
      totalItemsQty += (parseInt(o.qty, 10) || 1);
      if (o.isDispatched) dispatchedCount++;
      else if (o.isCancelled || (o.orderStatus && (o.orderStatus.includes('ยกเลิก') || o.orderStatus.toLowerCase().includes('cancel')))) cancelledCount++;
      else backlogCount++;
    });

    const completionRate = totalOrders > 0 ? Math.round((dispatchedCount / totalOrders) * 100) : 0;
    const totalScans = state.monthlyScans.length;

    const summaryData = [
      ['ระบบตรวจเช็คพัสดุส่งออก QueenCosy - รายงานสรุปภาพรวมประจำเดือน', '', '', ''],
      ['ประจำเดือน', formatThaiMonth(ym), '', 'ส่งออกเมื่อ: ' + new Date().toLocaleString('th-TH')],
      ['', '', '', ''],
      ['ตัวชี้วัดสำคัญ (Key Performance Indicators)', 'จำนวน', 'หน่วย', 'คำอธิบาย'],
      ['คำสั่งซื้อทั้งหมดในเดือน (Orders)', totalOrders, 'คำสั่งซื้อ', 'ยอดออเดอร์สะสมทั้งหมดที่นำเข้าในเดือนนี้'],
      ['จำนวนชิ้นสินค้ารวม (Total Items)', totalItemsQty, 'ชิ้น', 'จำนวนโซฟา/เก้าอี้สตูลรวมทั้งหมด'],
      ['สแกนขึ้นรถแล้ว (Dispatched Boxes)', dispatchedCount, 'กล่อง', 'พัสดุที่ขึ้นรถขนส่งเรียบร้อยแล้ว'],
      ['พัสดุค้างส่ง / รอผลิต (Pending Backlog)', backlogCount, 'กล่อง', 'ออเดอร์ที่ยังไม่พบการสแกนขึ้นรถ'],
      ['คำสั่งซื้อที่ลูกค้ายกเลิก (Cancelled)', cancelledCount, 'คำสั่งซื้อ', 'ออเดอร์ที่ลูกค้ายกเลิกระหว่างทาง'],
      ['อัตราการส่งมอบสำเร็จ (Completion Rate)', completionRate + '%', '%', 'เปอร์เซ็นต์กล่องที่ส่งมอบสำเร็จเทียบกับออเดอร์ทั้งหมด'],
      ['จำนวนครั้งที่สแกนทั้งหมด (Total Scans)', totalScans, 'ครั้ง', 'จำนวนครั้งที่ยิงบาร์โค้ดทั้งหมดในเดือนนี้'],
      ['', '', '', ''],
      ['ตารางสรุปยอดสแกนขึ้นรถแยกรายวัน (Daily Dispatch Breakdown)', '', '', ''],
      ['ลำดับ', 'วันที่สแกนขึ้นรถ', 'จำนวนกล่องที่ขึ้นรถ (กล่อง)', 'จำนวนครั้งที่สแกน (ครั้ง)']
    ];

    // Calculate daily scans breakdown for sheet 1
    const dailyMap = {};
    state.monthlyScans.forEach((s) => {
      const d = s.scanDate;
      if (!d) return;
      if (!dailyMap[d]) dailyMap[d] = { count: 0, boxes: new Set() };
      dailyMap[d].count++;
      const clean = s.cleanTracking || normalizeTracking(s.trackingId);
      if (clean) dailyMap[d].boxes.add(clean);
    });

    const sortedDates = Object.keys(dailyMap).sort();
    sortedDates.forEach((d, idx) => {
      summaryData.push([
        idx + 1,
        d,
        dailyMap[d].boxes.size,
        dailyMap[d].count
      ]);
    });

    const wsSummary = XLSX.utils.aoa_to_sheet(summaryData);
    XLSX.utils.book_append_sheet(wb, wsSummary, 'สรุปภาพรวมรายเดือน');

    // 2. Sheet 2: คำสั่งซื้อทั้งหมด
    const allOrdersHeader = [
      'วันที่ออเดอร์เข้า',
      'Order ID',
      'Tracking ID',
      'SKU สินค้า (รวมต่อกล่อง)',
      'จำนวนชิ้น',
      'ขนส่ง',
      'สถานะการส่งมอบ',
      'วันที่สแกนขึ้นรถจริง',
      'เวลาสแกนขึ้นรถ',
      'ผู้สแกนขึ้นรถ',
      'ผู้จัดสินค้า',
      'หมายเหตุ'
    ];

    const allOrdersRows = [allOrdersHeader];
    state.monthlyOrders.forEach((o) => {
      let statusStr = 'ค้างส่ง / รอผลิต';
      if (o.isCancelled || (o.orderStatus && (o.orderStatus.includes('ยกเลิก') || o.orderStatus.toLowerCase().includes('cancel')))) {
        statusStr = 'ลูกค้ายกเลิก';
      } else if (o.isDispatched) {
        statusStr = 'สแกนขึ้นรถแล้ว';
      } else if (!o.cleanTracking) {
        statusStr = 'ไม่มี Tracking (เช็คยกเลิก)';
      }

      allOrdersRows.push([
        o.originalShipDate || o.orderDate || o.shipDate || '',
        o.orderId || '',
        o.trackingId || '',
        o.sku || '',
        o.qty || 1,
        o.carrier || '',
        statusStr,
        o.actualScanDate || '',
        o.actualScanTime || '',
        o.dispatchedBy || '',
        o.packer || '',
        o.notes || ''
      ]);
    });
    const wsAllOrders = XLSX.utils.aoa_to_sheet(allOrdersRows);
    XLSX.utils.book_append_sheet(wb, wsAllOrders, 'คำสั่งซื้อทั้งหมด');

    // 3. Sheet 3: พัสดุค้างส่ง-รอผลิต (Backlog)
    const backlogOrders = state.monthlyOrders.filter((o) => !o.isDispatched && !o.isCancelled && !(o.orderStatus && (o.orderStatus.includes('ยกเลิก') || o.orderStatus.toLowerCase().includes('cancel'))));
    const backlogHeader = [
      'ลำดับ',
      'วันที่ออเดอร์เข้า',
      'Order ID',
      'Tracking ID',
      'SKU สินค้าที่ต้องผลิต/จัดส่ง',
      'จำนวนชิ้น',
      'ขนส่ง',
      'ผู้จัดสินค้า',
      'หมายเหตุ'
    ];

    const backlogRows = [backlogHeader];
    backlogOrders.forEach((o, idx) => {
      backlogRows.push([
        idx + 1,
        o.originalShipDate || o.orderDate || o.shipDate || '',
        o.orderId || '',
        o.trackingId || '',
        o.sku || '',
        o.qty || 1,
        o.carrier || '',
        o.packer || '',
        o.notes || ''
      ]);
    });
    const wsBacklog = XLSX.utils.aoa_to_sheet(backlogRows);
    XLSX.utils.book_append_sheet(wb, wsBacklog, 'พัสดุค้างส่ง-รอผลิต (Backlog)');

    // 4. Sheet 4: ประวัติการสแกนทั้งหมด
    const scansHeader = [
      'ลำดับ',
      'วันที่สแกน',
      'เวลาสแกน',
      'Tracking ID',
      'Order ID ที่จับคู่ได้',
      'SKU สินค้า',
      'ขนส่ง',
      'ผู้สแกน',
      'อุปกรณ์ที่ใช้สแกน',
      'ผลตรวจการจับคู่'
    ];

    const scansRows = [scansHeader];
    state.monthlyScans.forEach((s, idx) => {
      scansRows.push([
        idx + 1,
        s.scanDate || '',
        s.scanTime || '',
        s.trackingId || '',
        s.matchedOrderId || '',
        s.matchedSku ? `${s.matchedSku} (${s.matchedQty || 1} ชิ้น)` : '',
        s.matchedCarrier || '',
        s.scanner || '',
        s.source || '',
        s.matchResult || ''
      ]);
    });
    const wsScans = XLSX.utils.aoa_to_sheet(scansRows);
    XLSX.utils.book_append_sheet(wb, wsScans, 'ประวัติการสแกนทั้งหมด');

    // Save Workbook
    const fileName = `QueenCosy_รายงานตรวจพัสดุรายเดือน_${ym}.xlsx`;
    XLSX.writeFile(wb, fileName);
  }

  // =========================================================================
  // SAMPLE DATA & RESET CONTROLS
  // =========================================================================
  function setupSampleDataButton() {
    const btn = $('btn-load-demo');
    if (!btn) return;

    btn.addEventListener('click', () => {
      loadDemoData();
    });
  }

  function loadDemoData() {
    const today = state.activeDate;
    const sampleOrders = [
      {
        id: 'ORD-DEMO-001',
        shipDate: today,
        orderId: '586178952893662219',
        trackingId: 'TH012489652174',
        cleanTracking: 'TH012489652174',
        sku: 'Qs-เก้าอี้สตูล-cu-เทา-PQ002C-46',
        qty: 2,
        carrier: 'Flash Express',
        packer: 'สมชาย',
        notes: ''
      },
      {
        id: 'ORD-DEMO-002',
        shipDate: today,
        orderId: '586178952893662220',
        trackingId: 'SPXTH0421896541',
        cleanTracking: 'SPXTH0421896541',
        sku: 'Qs-โซฟา3ที่นั่งเบาะกระดุมเล็ก-lz-สีเทาเข้ม',
        qty: 1,
        carrier: 'Shopee Xpress',
        packer: 'วิชัย',
        notes: ''
      },
      {
        id: 'ORD-DEMO-003',
        shipDate: today,
        orderId: '586178952893662221',
        trackingId: 'KERPU009845123',
        cleanTracking: 'KERPU009845123',
        sku: 'Qs-เก้าอี้สตูล-cu-น้ำตาล-PQ002C-12',
        qty: 1,
        carrier: 'Kerry Express',
        packer: 'สมชาย',
        notes: ''
      },
      {
        id: 'ORD-DEMO-004',
        shipDate: today,
        orderId: '586178952893662222',
        trackingId: 'JNTTH0998811223',
        cleanTracking: 'JNTTH0998811223',
        sku: 'Qs-โซฟาแอลเชพ-cu-ครีม-L90',
        qty: 1,
        carrier: 'J&T Express',
        packer: 'เอกชัย',
        notes: ''
      },
      {
        id: 'ORD-DEMO-005',
        shipDate: today,
        orderId: '586178952893662223',
        trackingId: 'TH019988776655',
        cleanTracking: 'TH019988776655',
        sku: 'Qs-เก้าอี้สตูล-cu-ดำ-PQ002C-17',
        qty: 3,
        carrier: 'Flash Express',
        packer: 'สมชาย',
        notes: ''
      },
      {
        id: 'ORD-DEMO-006',
        shipDate: today,
        orderId: '586178952893662224',
        trackingId: 'SPXTH0554433221',
        cleanTracking: 'SPXTH0554433221',
        sku: 'Qs-โซฟา2ที่นั่ง-ผ้าฮอลแลนด์-เขียวมรกต',
        qty: 1,
        carrier: 'Shopee Xpress',
        packer: 'วิชัย',
        notes: ''
      }
    ];

    state.orders = sampleOrders;
    SyncService.saveLocalOrders(state.orders);

    // Initial 2 Scans
    state.scans = [
      {
        id: 'SCAN-DEMO-001',
        scanDate: today,
        scanTime: '09:30:15',
        trackingId: 'TH012489652174',
        cleanTracking: 'TH012489652174',
        scanner: 'กล้องมือถือหน้ารถ',
        source: 'กล้องมือถือ',
        matchResult: 'พบในรายการส่ง',
        isDuplicateScan: false,
        matchedOrderId: '586178952893662219',
        matchedSku: 'Qs-เก้าอี้สตูล-cu-เทา-PQ002C-46',
        matchedQty: 2,
        matchedCarrier: 'Flash Express'
      },
      {
        id: 'SCAN-DEMO-002',
        scanDate: today,
        scanTime: '09:32:44',
        trackingId: 'SPXTH0421896541',
        cleanTracking: 'SPXTH0421896541',
        scanner: 'ปืนสแกนโต๊ะแพ็ค',
        source: 'ปืนสแกน',
        matchResult: 'พบในรายการส่ง',
        isDuplicateScan: false,
        matchedOrderId: '586178952893662220',
        matchedSku: 'Qs-โซฟา3ที่นั่งเบาะกระดุมเล็ก-lz-สีเทาเข้ม',
        matchedQty: 1,
        matchedCarrier: 'Shopee Xpress'
      }
    ];
    SyncService.saveLocalScans(state.scans);

    alert('โหลดข้อมูลตัวอย่างพร้อมส่ง 6 รายการ และสแกนแล้ว 2 รายการเรียบร้อยครับ!');
    renderAll();
  }

  function setupClearButton() {
    const btn = $('btn-clear-all');
    if (!btn) return;

    btn.addEventListener('click', () => {
      if (confirm('คุณต้องการล้างข้อมูลคำสั่งซื้อและประวัติการสแกนทั้งหมดหรือไม่?')) {
        state.orders = [];
        state.scans = [];
        SyncService.clearAllData();
        renderAll();
      }
    });
  }

  // =========================================================================
  // QR CODE MOBILE CONNECT MODAL
  // =========================================================================
  function setupQrConnectModal() {
    const btnOpen = $('btn-open-mobile-qr');
    const modal = $('modal-mobile-qr');
    const btnClose = $('btn-close-mobile-qr');

    if (btnOpen && modal) {
      btnOpen.addEventListener('click', () => {
        modal.classList.remove('hidden');
        renderConnectQr();
      });
    }

    if (btnClose && modal) {
      btnClose.addEventListener('click', () => {
        modal.classList.add('hidden');
      });
    }
  }

  function renderConnectQr() {
    const qrContainer = $('qr-code-display');
    const urlText = $('qr-url-text');
    if (!qrContainer) return;

    qrContainer.innerHTML = '';

    // Generate URL pointing directly to QueenCosy Fast Scan PWA
    const baseUrl = window.location.href.split('#')[0].split('?')[0].replace(/index\.html$/i, '');
    const normalizedBase = baseUrl.endsWith('/') ? baseUrl : baseUrl + '/';
    const url = normalizedBase + 'fast-scan.html';
    if (urlText) urlText.innerText = url;

    if (typeof window.QRCode !== 'undefined') {
      new window.QRCode(qrContainer, {
        text: url,
        width: 190,
        height: 190,
        colorDark: '#0f172a',
        colorLight: '#ffffff',
        correctLevel: window.QRCode.CorrectLevel.M
      });
    }
  }

  function setupFilters() {
    // Quick Filter Buttons
    document.querySelectorAll('.filter-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.filter-pill').forEach((b) => b.classList.remove('active', 'bg-emerald-600', 'text-white'));
        btn.classList.add('active', 'bg-emerald-600', 'text-white');
        state.currentFilter = btn.dataset.filter || 'all';
        renderOrdersTable();
      });
    });

    // Search Input
    const searchInput = $('input-search-orders');
    if (searchInput) {
      searchInput.addEventListener('input', (e) => {
        state.searchQuery = e.target.value.trim();
        renderOrdersTable();
      });
    }

    // Carrier Dropdown Filter
    const selCarrier = $('filter-carrier');
    if (selCarrier) {
      selCarrier.addEventListener('change', (e) => {
        state.carrierFilter = e.target.value;
        renderOrdersTable();
      });
    }
  }

  // =========================================================================
  // ADMIN PAIR-LOCK MODAL (DESKTOP ANTI-FRAUD SPLIT-PARCEL PAIRING)
  // =========================================================================
  function setupDesktopPairModal() {
    const modal = $('modal-desktop-pair');
    const btnOpen = $('btn-open-desktop-pair');
    const btnClose = $('btn-close-desktop-pair');
    const pinGate = $('desktop-pair-pin-gate');
    const workspace = $('desktop-pair-workspace');
    const inputPin = $('input-desktop-pair-pin');
    const btnUnlock = $('btn-unlock-desktop-pair');
    const pinErr = $('desktop-pair-pin-err');

    const inputParent = $('input-desktop-pair-parent');
    const parentInfo = $('desktop-pair-parent-info');
    const inputChild = $('input-desktop-pair-child');
    const btnAddChild = $('btn-desktop-pair-add-child');
    const childListEl = $('desktop-pair-children-list');
    const btnSave = $('btn-desktop-pair-save');
    const msgBox = $('desktop-pair-msg');
    const existingListEl = $('desktop-pair-existing-list');
    const countBadge = $('desktop-pair-count');

    let draftParent = '';
    let draftMatchingOrders = [];
    let draftChildren = [];
    let recentOrdersCache = [];

    function showMsg(text, isErr = false) {
      if (!msgBox) return;
      msgBox.classList.remove('hidden');
      msgBox.className = isErr
        ? 'p-2.5 rounded-xl bg-rose-50 border border-rose-300 text-rose-800 text-xs font-bold'
        : 'p-2.5 rounded-xl bg-emerald-50 border border-emerald-300 text-emerald-800 text-xs font-bold';
      msgBox.textContent = text;
    }

    function renderDraftChildren() {
      if (!childListEl) return;
      if (draftChildren.length === 0) {
        childListEl.innerHTML = '<div class="text-[11px] text-slate-400 text-center py-2">ยังไม่ได้สแกนใบแยกชิ้น (ยิงใบ 1/2 แล้วตามด้วย 2/2)</div>';
        return;
      }
      childListEl.innerHTML = draftChildren.map((c, idx) => `
        <div class="flex items-center justify-between bg-slate-50 px-3 py-1.5 rounded-lg border border-slate-200 font-mono text-xs">
          <span class="font-bold text-emerald-700">กล่อง ${idx + 1}: ${escapeHtml(c)}</span>
          <button data-desk-rm-child="${idx}" class="text-rose-600 hover:underline font-sans font-bold">ลบ</button>
        </div>
      `).join('');
      childListEl.querySelectorAll('[data-desk-rm-child]').forEach((b) => {
        b.addEventListener('click', () => {
          draftChildren.splice(parseInt(b.dataset.deskRmChild, 10), 1);
          renderDraftChildren();
        });
      });
    }

    function renderExistingPairings() {
      if (countBadge) countBadge.textContent = `${(state.pairings || []).length} ชุด`;
      if (!existingListEl) return;
      if (!state.pairings || state.pairings.length === 0) {
        existingListEl.innerHTML = '<div class="text-[11px] text-slate-400 text-center py-3">ยังไม่มีรายการจับคู่ใบแยกชิ้น</div>';
        return;
      }
      existingListEl.innerHTML = state.pairings.slice(0, 30).map((p) => `
        <div class="bg-slate-50 p-2.5 rounded-xl border border-slate-200 space-y-1 text-xs">
          <div class="flex items-center justify-between gap-2">
            <span class="font-mono font-bold text-amber-800">เดิม: ${escapeHtml(p.parentTracking)}</span>
            <button data-desk-del-pair="${escapeHtml(p.parentTracking)}" class="px-2 py-0.5 rounded bg-rose-100 text-rose-700 hover:bg-rose-200 font-bold text-[10px]">ยกเลิกการผูก</button>
          </div>
          <div class="text-[11px] text-slate-600 truncate">${escapeHtml(p.sku || '-')} (โดย ${escapeHtml(p.pairedBy || 'แอดมิน')})</div>
          <div class="flex flex-wrap gap-1">
            ${(p.childTrackings || []).map((c, i) => `<span class="font-mono text-[10px] px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 font-semibold">${i + 1}/${p.childTrackings.length}: ${escapeHtml(c)}</span>`).join('')}
          </div>
        </div>
      `).join('');

      existingListEl.querySelectorAll('[data-desk-del-pair]').forEach((b) => {
        b.addEventListener('click', async () => {
          const target = b.dataset.deskDelPair;
          if (!confirm(`ยืนยันยกเลิกการจับคู่ของ ${target}?`)) return;
          const remaining = state.pairings.filter((x) => normalizeTracking(x.parentTracking) !== normalizeTracking(target));
          const res = await SyncService.pushSplitPairings(remaining, { replace: true, updatedBy: state.scannerName, adminPin: state.adminPin });
          state.pairings = res.pairings || remaining;
          reconcileScansAndOrders();
          renderAll();
          renderExistingPairings();
          showMsg(`ยกเลิกการจับคู่ ${target} เรียบร้อยแล้ว`);
        });
      });
    }

    function verifyParent() {
      const clean = normalizeTracking(inputParent?.value || '');
      draftParent = '';
      draftMatchingOrders = [];
      if (!clean) {
        if (parentInfo) parentInfo.innerHTML = '';
        return;
      }
      const allCandidateOrders = [...state.orders, ...recentOrdersCache];
      const matchesAll = allCandidateOrders.filter((o) => o && normalizeTracking(o.cleanTracking || o.trackingId) === clean);
      const cancelledHit = matchesAll.find((o) => o.isCancelled || (o.orderStatus && (o.orderStatus.includes('ยกเลิก') || o.orderStatus.toLowerCase().includes('cancel'))));
      if (cancelledHit) {
        if (parentInfo) parentInfo.innerHTML = '<div class="text-xs text-rose-600 font-bold">🚫 ออเดอร์นี้ถูกยกเลิกแล้ว! ห้ามจับคู่เด็ดขาด</div>';
        return;
      }
      // Deduplicate by orderId + sku
      const uniqMap = new Map();
      matchesAll.forEach((o) => uniqMap.set(`${o.orderId}|${o.sku}`, o));
      const uniqueMatches = Array.from(uniqMap.values());
      if (uniqueMatches.length === 0) {
        if (parentInfo) parentInfo.innerHTML = '<div class="text-xs text-amber-700 font-bold">⚠️ ไม่พบเลขพัสดุเดิมนี้ในรายการคำสั่งซื้อ (7 วันล่าสุด)</div>';
        return;
      }
      draftParent = clean;
      draftMatchingOrders = uniqueMatches;
      const maxBoxes = SplitPairingService.computeMaxSplitBoxes(uniqueMatches);
      const ord = uniqueMatches[0];
      if (parentInfo) {
        parentInfo.innerHTML = `
          <div class="p-2.5 rounded-xl bg-emerald-50 border border-emerald-200 text-xs space-y-0.5">
            <div class="font-bold text-emerald-800">✅ พบออเดอร์จริง: ${escapeHtml(ord.orderId || clean)} (วันส่ง ${escapeHtml(ord.shipDate || '-')})</div>
            <div class="text-slate-800 font-semibold">${escapeHtml(ord.sku || '-')} (จำนวน ${ord.qty || 1} ชิ้น)</div>
            <div class="text-[11px] text-amber-800 font-bold">🔒 โควต้ากันโกง: ผูกใบแยกชิ้นได้สูงสุด ${maxBoxes} กล่อง</div>
          </div>
        `;
      }
      if (inputChild) inputChild.focus();
    }

    function addChild() {
      const clean = normalizeTracking(inputChild?.value || '');
      if (inputChild) inputChild.value = '';
      if (!clean || clean.length < 10) {
        showMsg('เลขใบแยกชิ้นสั้นเกินไป', true);
        return;
      }
      if (draftChildren.includes(clean)) {
        showMsg('เลขใบแยกชิ้นนี้ถูกเพิ่มไปแล้ว', true);
        return;
      }
      draftChildren.push(clean);
      renderDraftChildren();
      if (msgBox) msgBox.classList.add('hidden');
    }

    if (btnOpen && modal) {
      btnOpen.addEventListener('click', async () => {
        modal.classList.remove('hidden');
        if (typeof SyncService.fetchRecentCloudData === 'function') {
          SyncService.fetchRecentCloudData(7).then((days) => {
            recentOrdersCache = [];
            (days || []).forEach((d) => (d.orders || []).forEach((o) => recentOrdersCache.push(o)));
          }).catch(() => {});
        }
        if (state.adminUnlocked) {
          if (pinGate) pinGate.classList.add('hidden');
          if (workspace) workspace.classList.remove('hidden');
          renderDraftChildren();
          renderExistingPairings();
          setTimeout(() => inputParent?.focus(), 80);
        } else {
          if (pinGate) pinGate.classList.remove('hidden');
          if (workspace) workspace.classList.add('hidden');
          if (pinErr) pinErr.classList.add('hidden');
          if (inputPin) { inputPin.value = ''; setTimeout(() => inputPin.focus(), 80); }
        }
        lucide.createIcons();
      });
    }

    if (btnClose && modal) {
      btnClose.addEventListener('click', () => modal.classList.add('hidden'));
    }

    if (btnUnlock && inputPin) {
      const unlock = () => {
        if (inputPin.value.trim() === String(state.adminPin || '1973')) {
          state.adminUnlocked = true;
          if (pinGate) pinGate.classList.add('hidden');
          if (workspace) workspace.classList.remove('hidden');
          renderDraftChildren();
          renderExistingPairings();
          setTimeout(() => inputParent?.focus(), 80);
        } else if (pinErr) {
          pinErr.textContent = '❌ รหัส PIN แอดมินไม่ถูกต้อง';
          pinErr.classList.remove('hidden');
        }
      };
      btnUnlock.addEventListener('click', unlock);
      inputPin.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); unlock(); } });
    }

    if (inputParent) {
      inputParent.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); verifyParent(); } });
      inputParent.addEventListener('blur', verifyParent);
    }
    if (btnAddChild) btnAddChild.addEventListener('click', addChild);
    if (inputChild) {
      inputChild.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addChild(); } });
    }

    if (btnSave) {
      btnSave.addEventListener('click', async () => {
        verifyParent();
        const check = SplitPairingService.validatePairing({
          parentTracking: draftParent,
          childTrackings: draftChildren,
          matchingOrders: draftMatchingOrders,
          existingPairings: state.pairings,
          isParentCancelled: false
        });
        if (!check.ok) {
          AudioFeedback.error();
          showMsg(check.error, true);
          return;
        }
        const ord = draftMatchingOrders[0];
        const entry = {
          id: 'PAIR-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6),
          parentTracking: check.cleanParent,
          rawParentTracking: ord.trackingId || check.cleanParent,
          orderId: ord.orderId || '',
          sku: ord.sku || '',
          platform: ord.platform || 'Shopee',
          carrier: 'BEST Express',
          shipDate: ord.shipDate || state.activeDate,
          expectedQty: check.maxBoxes,
          childTrackings: check.cleanChildren,
          groupSignature: check.groupSignature || '',
          pairedBy: state.scannerName || 'แอดมิน',
          pairedAt: new Date().toISOString(),
          hasEvidencePhoto: false,
          evidenceImageId: ''
        };
        const res = await SyncService.pushSplitPairings([entry], { updatedBy: state.scannerName, adminPin: state.adminPin });
        state.pairings = res.pairings || SplitPairingService.mergePairings(state.pairings, [entry]);
        draftParent = '';
        draftMatchingOrders = [];
        draftChildren = [];
        if (inputParent) inputParent.value = '';
        if (parentInfo) parentInfo.innerHTML = '';
        renderDraftChildren();
        renderExistingPairings();
        reconcileScansAndOrders();
        renderAll();
        AudioFeedback.success();
        showMsg(`✅ จับคู่สำเร็จ! ${entry.parentTracking} → ${entry.childTrackings.length} กล่อง (ซิงค์ไปมือถือจุดโหลดทุกเครื่องแล้ว)`);
      });
    }
  }

  function escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }
})();
