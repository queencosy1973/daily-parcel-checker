/**
 * QueenCosy Fast Scan - Core Logic & Mobile PWA Controller
 * Features:
 * - Smart Tracking Filter (ignores postal codes & non-carrier short barcodes)
 * - Flash Express Sub-Box Parent Matcher (TH...1 / TH...2 -> TH..., shows "กล่อง 1/2")
 * - 4-Color Real-time Traffic Light Engine (GREEN Pass, RED Cancelled Blacklist, YELLOW 7-Day Duplicate, ORANGE Not Found)
 * - Dual Scanning Modes: Mobile Camera (BarcodeDetector + Html5Qrcode fallback + Torch + Auto-Photo) & HID Barcode Gun / Manual
 * - Offline Queue + LocalStorage/IndexedDB Cache + Safe Cloud Merge-Push to Supabase production_batches
 * - 1-Click TikTok/Shopee Order & Cancelled Blacklist Import
 */
(function (global) {
  'use strict';

  const STORAGE_KEYS = {
    SETTINGS: 'qc_fastscan_settings_v1',
    BLACKLIST: 'qc_fastscan_blacklist_v1',
    OFFLINE_QUEUE: 'qc_fastscan_offline_queue_v1',
    RECENT_7D_CACHE: 'qc_fastscan_recent7d_v1',
    BLOCKED_LOG: 'qc_fastscan_blocked_log_v1'
  };

  // =========================================================================
  // 1. PURE CORE ENGINE (EXPOSED AS window.FastScanCore FOR UNIT TESTING)
  // =========================================================================

  function normalizeTracking(str) {
    if (!str && str !== 0) return '';
    return String(str)
      .trim()
      .toUpperCase()
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/[\s\u00A0]/g, '')
      .replace(/[^A-Z0-9]/g, '');
  }

  function extractMultipleTrackings(raw) {
    if (!raw) return [];
    const tokens = String(raw)
      .split(/[\s,;\t\r\n\u00A0\u200B-\u200D\uFEFF]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (tokens.length > 1) return tokens;

    const single = tokens[0] || String(raw).trim();
    if (single.length >= 24) {
      const matched = single.match(/(?:66\d{12,14}|SPXTH[A-Z0-9]{8,14}|TH[A-Z0-9]{10,16}|[A-Z0-9]{14,18})/gi);
      if (matched && matched.length > 1) return matched;
    }
    return tokens;
  }

  function formatThaiDateShort(isoDate) {
    if (!isoDate) return '-';
    const parts = String(isoDate).slice(0, 10).split('-');
    if (parts.length < 3) return isoDate;
    const y = parseInt(parts[0], 10);
    const beShort = String(y < 2400 ? y + 543 : y).slice(-2);
    const m = parseInt(parts[1], 10) - 1;
    const d = parseInt(parts[2], 10);
    const months = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
    return `${d} ${months[m] || ''} ${beShort}`;
  }

  /**
   * Smart Tracking Filter:
   * Accepts genuine Thai carrier tracking patterns (BEST 6677/6685, Flash TH..., SPXTH..., J&T/KEX 12-18 digits, Thailand Post)
   * or any code >= 10 chars already present in Valid Orders / Cancelled Blacklist.
   * Rejects 5-digit postal codes (e.g. 10110), short sorting codes (e.g. BKK-01), URLs, or noise.
   */
  function isValidTrackingCode(rawCode, knownSet = null) {
    const raw = String(rawCode || '').trim();
    if (!raw) return { valid: false, reason: 'ว่างเปล่า' };
    if (/^https?:\/\/|^www\./i.test(raw)) return { valid: false, reason: 'URL ไม่ใช่เลขพัสดุ' };

    const clean = normalizeTracking(raw);
    if (clean.length < 10) {
      return { valid: false, reason: `สั้นเกินไป (${clean.length} หลัก — เช่น รหัสไปรษณีย์/รหัสคัดแยก)` };
    }
    if (clean.length > 28) {
      return { valid: false, reason: 'ยาวเกินรูปแบบเลขพัสดุ' };
    }

    // 1. Always accept if explicitly found in known Orders or Cancelled Blacklist
    if (knownSet && knownSet.has(clean)) {
      return { valid: true, carrierHint: 'KnownDB', clean };
    }

    // 2. BEST Express (6677..., 6685..., 14-16 digits starting with 66)
    if (/^66\d{12,14}$/.test(clean)) {
      return { valid: true, carrierHint: 'BEST Express', clean };
    }

    // 3. Shopee Xpress (SPXTH...)
    if (/^SPXTH[A-Z0-9]{8,16}$/.test(clean)) {
      return { valid: true, carrierHint: 'SPX Express', clean };
    }

    // 4. Flash Express (TH + 10-18 alphanumeric, including sub-box TH...1 / TH...2)
    if (/^TH[A-Z0-9]{10,18}$/.test(clean)) {
      return { valid: true, carrierHint: 'Flash Express', clean };
    }

    // 5. Thailand Post (EMS/Registered: 2 letters + 9 digits + TH)
    if (/^[A-Z]{2}\d{9}TH$/.test(clean)) {
      return { valid: true, carrierHint: 'ไปรษณีย์ไทย', clean };
    }

    // 6. KEX / Kerry / J&T / LEX / TikTok prefixed waybills
    if (/^(KEX|KER|JNT|TIK|SDOF|SHP|LEX|THMP|THT)[A-Z0-9]{7,18}$/.test(clean)) {
      return { valid: true, carrierHint: 'Express', clean };
    }

    // 7. Generic 12-18 digit numeric waybills (J&T 82/83/86/61/78..., KEX numeric, etc.)
    if (/^\d{12,18}$/.test(clean)) {
      return { valid: true, carrierHint: 'Numeric Express', clean };
    }

    // Reject pure 10-11 digit phone numbers (08x, 09x, 06x)
    if (/^0[689]\d{8}$/.test(clean)) {
      return { valid: false, reason: 'เบอร์โทรศัพท์ ไม่ใช่เลขพัสดุ' };
    }

    return { valid: false, reason: 'ไม่ตรงรูปแบบเลข Tracking ขนส่ง' };
  }

  /**
   * Flash Express Sub-Box Resolver:
   * Maps child box barcodes like "TH0123456789A1", "TH0123456789A2", "TH0123456789A-1", "TH0123456789A-2"
   * back to parent tracking "TH0123456789A" found in validOrderMap or blacklistMap.
   */
  function resolveFlashSubBox(rawCode, validOrderMap, blacklistMap, cancelledOrderMap) {
    const raw = String(rawCode || '').trim().toUpperCase();
    const clean = normalizeTracking(raw);

    const hasParentInAny = (candidate) =>
      Boolean(
        (blacklistMap && blacklistMap.has(candidate)) ||
        (cancelledOrderMap && cancelledOrderMap.has(candidate)) ||
        (validOrderMap && validOrderMap.has(candidate))
      );

    // If exact code already exists directly in any map, not a sub-box fallback
    if (hasParentInAny(clean)) {
      return { isSubBox: false, parentTracking: '', boxIndex: 0, clean };
    }

    // Pattern 1: Explicit delimiter suffix like TH0123456789A-1, TH0123456789A/2, TH0123456789A_01
    const delimMatch = raw.match(/^(TH[A-Z0-9]{10,16})[\-\/_](\d{1,2})$/);
    if (delimMatch) {
      const parent = normalizeTracking(delimMatch[1]);
      const boxIdx = parseInt(delimMatch[2], 10);
      if (boxIdx >= 1 && boxIdx <= 20 && hasParentInAny(parent)) {
        return { isSubBox: true, parentTracking: parent, boxIndex: boxIdx, clean };
      }
    }

    // Pattern 2: Concatenated suffix on Flash TH... (e.g. TH0123456789A1 / TH0123456789A2 or TH...01)
    if (clean.startsWith('TH') && clean.length >= 13) {
      // Try 1-digit suffix (1..9)
      const last1 = clean.slice(-1);
      const parent1 = clean.slice(0, -1);
      if (/^[1-9]$/.test(last1) && hasParentInAny(parent1)) {
        return { isSubBox: true, parentTracking: parent1, boxIndex: parseInt(last1, 10), clean };
      }
      // Try 2-digit suffix (01..19)
      if (clean.length >= 14) {
        const last2 = clean.slice(-2);
        const parent2 = clean.slice(0, -2);
        if (/^(0[1-9]|1\d)$/.test(last2) && hasParentInAny(parent2)) {
          return { isSubBox: true, parentTracking: parent2, boxIndex: parseInt(last2, 10), clean };
        }
      }
    }

    return { isSubBox: false, parentTracking: '', boxIndex: 0, clean };
  }

  /**
   * Build fast O(1) lookup indexes from orders (14 days), scans (14 days), cancelled blacklist, Admin split pairings, and Master Pre-order Pool.
   */
  function buildIndexes(orders7Days, scans7Days, blacklist, todayDate, pairings = [], masterPool = []) {
    const validOrderMap = new Map();       // cleanTracking -> order (prefer today's order)
    const validOrderByIdMap = new Map();   // cleanOrderId -> order
    const masterPoolMap = new Map();       // cleanTracking -> Master Pre-order / Backlog Pool item
    const masterPoolByIdMap = new Map();   // cleanOrderId -> Master Pool item
    const cancelledOrderMap = new Map();   // cleanTracking -> cancelled order
    const blacklistMap = new Map();        // cleanTracking -> blacklist item
    const blacklistByOrderId = new Map();  // cleanOrderId -> blacklist item
    const activeScansMap = new Map();      // cleanTracking -> earliest active scan across rolling window
    const subBoxCountByParent = new Map(); // parentTracking -> Set of scanned child cleanTrackings
    const knownSet = new Set();

    const pairingLookup = (typeof SplitPairingService !== 'undefined' && SplitPairingService.buildPairingLookup)
      ? SplitPairingService.buildPairingLookup(pairings || [])
      : { childToPairing: new Map(), parentToPairing: new Map() };

    pairingLookup.childToPairing.forEach((_, childTrk) => knownSet.add(childTrk));
    pairingLookup.parentToPairing.forEach((_, parentTrk) => knownSet.add(parentTrk));

    const isOrderCancelled = (o) => {
      if (!o) return false;
      if (o.isCancelled) return true;
      const st = String(o.orderStatus || '').toLowerCase();
      return st.includes('ยกเลิก') || st.includes('cancel') || st.includes('ยังไม่ชำระ') || st.includes('unpaid') || st.includes('void');
    };

    // 1. Index Blacklist
    (blacklist || []).forEach((b) => {
      if (!b) return;
      const trk = normalizeTracking(b.cleanTracking || b.trackingId);
      const ord = normalizeTracking(b.orderId);
      if (trk) {
        blacklistMap.set(trk, b);
        knownSet.add(trk);
      }
      if (ord) {
        blacklistByOrderId.set(ord, b);
        knownSet.add(ord);
      }
    });

    // 2. Index 7-Day Orders (sort so today's orders overwrite older ones in validOrderMap)
    const sortedOrders = [...(orders7Days || [])].sort((a, b) => {
      const aToday = a && a.shipDate === todayDate ? 1 : 0;
      const bToday = b && b.shipDate === todayDate ? 1 : 0;
      return aToday - bToday;
    });

    sortedOrders.forEach((o) => {
      if (!o) return;
      const trk = normalizeTracking(o.cleanTracking || o.trackingId);
      const ord = normalizeTracking(o.orderId);
      if (trk) knownSet.add(trk);
      if (ord) knownSet.add(ord);

      if (isOrderCancelled(o)) {
        if (trk) cancelledOrderMap.set(trk, o);
        if (ord) blacklistByOrderId.set(ord, o);
      } else {
        if (trk) validOrderMap.set(trk, o);
        if (ord) validOrderByIdMap.set(ord, o);
      }
    });

    // 2b. Index Master Pre-order & Backlog Pool (hidden Excel filter rows / ahead shipments)
    (masterPool || []).forEach((p) => {
      if (!p) return;
      const trk = normalizeTracking(p.cleanTracking || p.trackingId);
      const ord = normalizeTracking(p.orderId);
      if (trk) knownSet.add(trk);
      if (ord) knownSet.add(ord);
      if (isOrderCancelled(p)) {
        if (trk && !cancelledOrderMap.has(trk)) cancelledOrderMap.set(trk, p);
        if (ord && !blacklistByOrderId.has(ord)) blacklistByOrderId.set(ord, p);
      } else {
        if (trk && !masterPoolMap.has(trk)) masterPoolMap.set(trk, p);
        if (ord && !masterPoolByIdMap.has(ord)) masterPoolByIdMap.set(ord, p);
      }
    });

    // 3. Index Active Scans across rolling window (ignore pulled-back / blocked)
    (scans7Days || []).forEach((s) => {
      if (!s || s.isPulledBack || s.isBlocked) return;
      const trk = normalizeTracking(s.cleanTracking || s.trackingId);
      if (!trk) return;
      if (!activeScansMap.has(trk)) {
        activeScansMap.set(trk, s);
      }
      if (s.parentTracking) {
        const p = normalizeTracking(s.parentTracking);
        if (!subBoxCountByParent.has(p)) subBoxCountByParent.set(p, new Set());
        subBoxCountByParent.get(p).add(trk);
      }
    });

    return {
      validOrderMap,
      validOrderByIdMap,
      masterPoolMap,
      masterPoolByIdMap,
      cancelledOrderMap,
      blacklistMap,
      blacklistByOrderId,
      activeScansMap,
      subBoxCountByParent,
      pairingLookup,
      knownSet
    };
  }

  /**
   * 4-Color Real-Time Verification Engine (with Anti-Fraud Admin Split-Parcel Pair-Lock):
   * Priority:
   *   1. FILTER_REJECT (short/non-tracking barcode)
   *   2. RED   (CANCELLED — Blacklist or isCancelled order, including Admin-paired parent & Flash parent)
   *   3. RED   (SUPERSEDED_PARENT — Old original label scanned AFTER Admin split it into child labels!)
   *   4. YELLOW (DUPLICATE — already scanned today or in past 7 days)
   *   5. GREEN  (PASS — Admin-paired child box, direct valid order, or Flash sub-box TH...1 / TH...-1 -> TH...)
   *   6. ORANGE (NOT_FOUND — valid tracking format; unpaired BEST 330... shows anti-fraud admin-pair notice)
   */
  function evaluateScan(rawCode, indexes, todayDate) {
    const raw = String(rawCode || '').trim();
    const filter = isValidTrackingCode(raw, indexes.knownSet);
    if (!filter.valid) {
      return {
        status: 'IGNORED',
        reason: filter.reason,
        raw,
        clean: normalizeTracking(raw)
      };
    }

    const clean = filter.clean;
    const pairingLookup = indexes.pairingLookup || { childToPairing: new Map(), parentToPairing: new Map() };
    const pairedChildInfo = pairingLookup.childToPairing.get(clean) || null;
    const supersededPairing = pairingLookup.parentToPairing.get(clean) || null;

    const subBox = pairedChildInfo
      ? { isSubBox: true, parentTracking: pairedChildInfo.parentTracking, boxIndex: pairedChildInfo.boxIndex, clean }
      : resolveFlashSubBox(raw, indexes.validOrderMap, indexes.blacklistMap, indexes.cancelledOrderMap);
    const parentTrk = subBox.isSubBox ? subBox.parentTracking : '';

    // 1. 🔴 RED: CANCELLED BLACKLIST CHECK (Highest Priority! Includes Admin-paired parent & Flash parent)
    const cancelledHit =
      indexes.blacklistMap.get(clean) ||
      (parentTrk ? indexes.blacklistMap.get(parentTrk) : null) ||
      indexes.cancelledOrderMap.get(clean) ||
      (parentTrk ? indexes.cancelledOrderMap.get(parentTrk) : null) ||
      indexes.blacklistByOrderId.get(clean) ||
      null;

    if (cancelledHit) {
      return {
        status: 'CANCELLED',
        raw,
        clean,
        parentTracking: parentTrk,
        order: cancelledHit,
        carrier: cancelledHit.carrier || FastScanImport.detectCarrier(raw, ''),
        platform: cancelledHit.platform || FastScanImport.detectPlatform('', [], cancelledHit.orderId, cancelledHit.carrier),
        cancelReason: cancelledHit.cancelReason || cancelledHit.orderStatus || 'ออเดอร์ถูกยกเลิกในระบบ'
      };
    }

    // 2. 🔴 RED: SUPERSEDED ORIGINAL LABEL LOCK (Anti-Fraud: prevents using old label to sneak an extra sofa!)
    if (supersededPairing) {
      const parentOrder = indexes.validOrderMap.get(clean) || {
        orderId: supersededPairing.orderId || '',
        sku: supersededPairing.sku || '',
        qty: supersededPairing.expectedQty || supersededPairing.childTrackings.length
      };
      return {
        status: 'SUPERSEDED_PARENT',
        raw,
        clean,
        order: parentOrder,
        pairing: supersededPairing,
        carrier: supersededPairing.carrier || FastScanImport.detectCarrier(raw, ''),
        platform: supersededPairing.platform || 'Shopee',
        cancelReason: `ออเดอร์นี้ถูกแอดมินจับคู่แยกเป็นใบใหม่ ${supersededPairing.childTrackings.length} กล่องแล้ว (${supersededPairing.childTrackings.join(', ')}) — ห้ามยิงใบเดิมขึ้นรถ!`
      };
    }

    // 3. 🟡 YELLOW: DUPLICATE CHECK (Today + Past 7 Days)
    const prevScan = indexes.activeScansMap.get(clean);
    if (prevScan) {
      const isCrossDay = Boolean(prevScan.scanDate && prevScan.scanDate !== todayDate);
      const refOrder = indexes.validOrderMap.get(clean) || (parentTrk ? indexes.validOrderMap.get(parentTrk) : null);
      return {
        status: 'DUPLICATE',
        raw,
        clean,
        isCrossDay,
        prevScan,
        order: refOrder
      };
    }

    // 4. 🟢 GREEN: ADMIN-PAIRED CHILD LABEL MATCH (BEST 330...001 / 330...002 -> Parent 6685...)
    if (pairedChildInfo) {
      const pairing = pairedChildInfo.pairing;
      const matchedParentOrder = indexes.validOrderMap.get(pairedChildInfo.parentTracking) || {
        orderId: pairing.orderId || '',
        sku: pairing.sku || 'โซฟา QueenCosy',
        qty: pairing.expectedQty || pairedChildInfo.totalBoxes,
        carrier: pairing.carrier || 'BEST Express',
        platform: pairing.platform || 'Shopee'
      };
      return {
        status: 'PASS',
        raw,
        clean,
        order: matchedParentOrder,
        isSubBox: true,
        isAdminPaired: true,
        pairedBy: pairing.pairedBy || 'แอดมิน',
        parentTracking: pairedChildInfo.parentTracking,
        boxIndex: pairedChildInfo.boxIndex,
        subBoxLabel: `กล่อง ${pairedChildInfo.boxIndex}/${pairedChildInfo.totalBoxes} (แอดมินจับคู่แล้ว)`,
        carrier: matchedParentOrder.carrier || 'BEST Express',
        platform: matchedParentOrder.platform || pairing.platform || 'Shopee'
      };
    }

    // 5. 🟢 GREEN: DIRECT VALID ORDER MATCH OR FLASH SUB-BOX OR ORDER ID
    let matchedOrder = indexes.validOrderMap.get(clean) || null;
    let isSubBoxMatch = false;
    let subBoxLabel = '';

    if (!matchedOrder && subBox.isSubBox && parentTrk) {
      matchedOrder = indexes.validOrderMap.get(parentTrk) || null;
      if (matchedOrder) {
        isSubBoxMatch = true;
        const alreadyScannedSiblings = indexes.subBoxCountByParent.get(parentTrk)?.size || 0;
        const estimatedTotal = Math.max(2, parseInt(matchedOrder.qty, 10) || 2, subBox.boxIndex, alreadyScannedSiblings + 1);
        subBoxLabel = `กล่อง ${subBox.boxIndex}/${estimatedTotal}`;
      }
    }

    if (!matchedOrder) {
      matchedOrder = indexes.validOrderByIdMap.get(clean) || null;
    }

    if (matchedOrder) {
      return {
        status: 'PASS',
        raw,
        clean,
        order: matchedOrder,
        isSubBox: isSubBoxMatch,
        parentTracking: isSubBoxMatch ? parentTrk : '',
        boxIndex: isSubBoxMatch ? subBox.boxIndex : 0,
        subBoxLabel,
        carrier: matchedOrder.carrier || FastScanImport.detectCarrier(raw, ''),
        platform: matchedOrder.platform || FastScanImport.detectPlatform('', [], matchedOrder.orderId, matchedOrder.carrier)
      };
    }

    // 5b. 🟢 GREEN: MASTER PRE-ORDER / BACKLOG POOL MATCH (Ahead-of-schedule stock dispatch from hidden Excel rows)
    const poolMap = indexes.masterPoolMap || new Map();
    const poolByIdMap = indexes.masterPoolByIdMap || new Map();
    let poolMatch = poolMap.get(clean) || poolByIdMap.get(clean) || null;
    let poolSubBox = null;
    if (!poolMatch) {
      const flPool = resolveFlashSubBox(raw, poolMap, indexes.blacklistMap, indexes.cancelledOrderMap);
      if (flPool.isSubBox && flPool.parentTracking && poolMap.has(flPool.parentTracking)) {
        poolMatch = poolMap.get(flPool.parentTracking);
        poolSubBox = flPool;
      }
    }
    if (poolMatch) {
      const poolTypeLabel = poolMatch.orderType === 'Pre-order' ? 'พรีออเดอร์ส่งล่วงหน้า' : 'ออเดอร์คลังกลาง (ส่งข้ามวัน/สัปดาห์)';
      const finalSubLabel = poolSubBox
        ? `กล่อง ${poolSubBox.boxIndex} • ${poolTypeLabel}`
        : poolTypeLabel;
      return {
        status: 'PASS',
        raw,
        clean,
        order: poolMatch,
        isFromMasterPool: true,
        isSubBox: Boolean(poolSubBox),
        parentTracking: poolSubBox ? poolSubBox.parentTracking : '',
        boxIndex: poolSubBox ? poolSubBox.boxIndex : 0,
        subBoxLabel: finalSubLabel,
        carrier: poolMatch.carrier || FastScanImport.detectCarrier(raw, ''),
        platform: poolMatch.platform || FastScanImport.detectPlatform('', [], poolMatch.orderId, poolMatch.carrier)
      };
    }

    // 6. 🟠 ORANGE: NOT FOUND IN ORDER LIST (Flag unpaired BEST 330... split label for anti-fraud awareness)
    const isUnpairedBestSplit = Boolean(
      typeof SplitPairingService !== 'undefined' && SplitPairingService.parseBestSplitBarcode(raw)
    );
    return {
      status: 'NOT_FOUND',
      raw,
      clean,
      isUnpairedBestSplit,
      carrier: isUnpairedBestSplit ? 'BEST Express (ใบแยกชิ้น)' : FastScanImport.detectCarrier(raw, ''),
      platform: isUnpairedBestSplit ? 'รอแอดมินจับคู่' : 'นอกระบบ/รอนำเข้า'
    };
  }

  function buildScanRecord(evaluation, opts = {}) {
    const now = new Date();
    const todayDate = opts.todayDate || SyncService.getThailandTodayString();
    const timeStr = opts.timeStr || now.toTimeString().split(' ')[0];
    const order = evaluation.order || null;
    const isOffSystem = Boolean(opts.isOffSystem);

    return {
      id: opts.id || `SCAN-FS-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      scanDate: todayDate,
      scanTime: timeStr,
      trackingId: evaluation.raw,
      cleanTracking: evaluation.clean,
      parentTracking: evaluation.parentTracking || '',
      subBoxLabel: evaluation.subBoxLabel || '',
      scanner: opts.scannerName || 'จุดโหลด Fast Scan',
      source: opts.sourceLabel || 'Fast Scan (กล้อง)',
      matchResult: isOffSystem
        ? 'ส่งนอกระบบ (Fast Scan)'
        : (evaluation.isFromMasterPool ? 'พบในคลัง Pre-order (ส่งล่วงหน้า)' : 'พบในรายการส่ง'),
      isDuplicateScan: false,
      isOffSystem: isOffSystem,
      hasEvidencePhoto: Boolean(opts.hasEvidencePhoto),
      evidenceImageId: opts.hasEvidencePhoto ? (opts.id || '') : '',
      matchedOrderId: order ? (order.orderId || '') : '',
      matchedSku: order ? (order.sku || '') : (isOffSystem ? 'ส่งนอกระบบ / เคลม' : ''),
      matchedQty: order ? (order.qty || 1) : 1,
      matchedCarrier: evaluation.carrier || (order ? order.carrier : '') || '',
      matchedPlatform: evaluation.platform || (order ? order.platform : '') || ''
    };
  }

  global.FastScanCore = {
    normalizeTracking,
    extractMultipleTrackings,
    formatThaiDateShort,
    isValidTrackingCode,
    resolveFlashSubBox,
    buildIndexes,
    evaluateScan,
    buildScanRecord
  };

  // =========================================================================
  // 2. INTERACTIVE MOBILE PWA UI CONTROLLER (RUNS ONLY ON fast-scan.html)
  // =========================================================================
  if (typeof document === 'undefined') return;

  window.addEventListener('DOMContentLoaded', () => {
    if (!document.getElementById('fast-scan-app')) return;
    initFastScanApp();
  });

  function initFastScanApp() {
    const $ = (id) => document.getElementById(id);

    const state = {
      today: SyncService.getThailandTodayString(),
      mode: 'camera', // 'camera' | 'gun'
      scannerName: 'จุดโหลด 1',
      autoCapturePhoto: false,
      hideMobileKeyboard: true,
      orders7Days: [],
      scans7Days: [],
      masterPool: [],
      blacklist: [],
      pairings: [],
      adminPin: '1973',
      adminUnlocked: false,
      blockedAlertsToday: [],
      offlineQueue: [],
      indexes: null,
      isOnline: navigator.onLine !== false,
      isSyncing: false,
      pendingNotFoundEval: null,
      pendingNotFoundPhoto: '',
      overlayTimer: null,
      activeOverlayStatus: null,
      activeBottomTab: 'scans', // 'scans' | 'blacklist' | 'blocked'
      wakeLock: null
    };

    // HID fast-buffer listener (catches Bluetooth/USB-C OTG gun even if input lost focus)
    let hidBuffer = '';
    let hidLastKeyTs = 0;

    function escapeHtml(str) {
      if (!str && str !== 0) return '';
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
    }

    // -----------------------------------------------------------------------
    // PERSISTENCE & SETTINGS
    // -----------------------------------------------------------------------
    function loadSettings() {
      try {
        const raw = localStorage.getItem(STORAGE_KEYS.SETTINGS);
        if (raw) {
          const s = JSON.parse(raw);
          if (s.scannerName) state.scannerName = s.scannerName;
          if (typeof s.autoCapturePhoto === 'boolean') state.autoCapturePhoto = s.autoCapturePhoto;
          if (typeof s.hideMobileKeyboard === 'boolean') state.hideMobileKeyboard = s.hideMobileKeyboard;
          if (s.mode === 'gun' || s.mode === 'camera') state.mode = s.mode;
        }
      } catch (e) {}

      const syncCfg = SyncService.getConfig();
      if (syncCfg && syncCfg.scannerName && state.scannerName === 'จุดโหลด 1') {
        state.scannerName = syncCfg.scannerName;
      }
    }

    function saveSettings() {
      try {
        localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify({
          scannerName: state.scannerName,
          autoCapturePhoto: state.autoCapturePhoto,
          hideMobileKeyboard: state.hideMobileKeyboard,
          mode: state.mode
        }));
      } catch (e) {}
      const cfg = SyncService.getConfig();
      SyncService.saveConfig({ ...cfg, scannerName: state.scannerName });
    }

    function loadLocalCaches() {
      try {
        const rawBl = localStorage.getItem(STORAGE_KEYS.BLACKLIST);
        if (rawBl) state.blacklist = JSON.parse(rawBl);
      } catch (e) {}

      try {
        const rawQ = localStorage.getItem(STORAGE_KEYS.OFFLINE_QUEUE);
        if (rawQ) state.offlineQueue = JSON.parse(rawQ);
      } catch (e) {}

      try {
        const rawLog = localStorage.getItem(STORAGE_KEYS.BLOCKED_LOG);
        if (rawLog) {
          const parsed = JSON.parse(rawLog);
          state.blockedAlertsToday = (parsed || []).filter((x) => x.date === state.today);
        }
      } catch (e) {}

      // Hydrate orders & scans from localStorage immediately for instant offline readiness
      const localOrders = SyncService.getLocalOrders();
      const localScans = SyncService.getLocalScans();
      if (Array.isArray(localOrders) && localOrders.length > 0) state.orders7Days = localOrders;
      if (Array.isArray(localScans) && localScans.length > 0) state.scans7Days = localScans;

      // Hydrate Admin Split Pairings from localStorage
      if (typeof SyncService.getLocalPairings === 'function') {
        const localPairData = SyncService.getLocalPairings();
        state.pairings = localPairData.pairings || [];
        state.adminPin = localPairData.adminPin || '1973';
      }

      // Hydrate richer 7-day cache from IndexedDB if available
      SyncService.idbGet('fastscan_7d_cache').then((cached) => {
        if (cached) {
          if (Array.isArray(cached.orders7Days) && cached.orders7Days.length > state.orders7Days.length) {
            state.orders7Days = cached.orders7Days;
          }
          if (Array.isArray(cached.scans7Days) && cached.scans7Days.length > state.scans7Days.length) {
            state.scans7Days = cached.scans7Days;
          }
          if (Array.isArray(cached.blacklist) && cached.blacklist.length > state.blacklist.length) {
            state.blacklist = cached.blacklist;
          }
          if (Array.isArray(cached.masterPool) && cached.masterPool.length > state.masterPool.length) {
            state.masterPool = cached.masterPool;
          }
          rebuildAndRender();
        }
      }).catch(() => {});
    }

    function persistLocalCaches() {
      try {
        localStorage.setItem(STORAGE_KEYS.BLACKLIST, JSON.stringify(state.blacklist.slice(0, 3000)));
      } catch (e) {}
      try {
        localStorage.setItem(STORAGE_KEYS.OFFLINE_QUEUE, JSON.stringify(state.offlineQueue));
      } catch (e) {}
      try {
        localStorage.setItem(STORAGE_KEYS.BLOCKED_LOG, JSON.stringify(state.blockedAlertsToday.slice(0, 200)));
      } catch (e) {}
      SyncService.idbSet('fastscan_7d_cache', {
        orders7Days: state.orders7Days,
        scans7Days: state.scans7Days,
        masterPool: state.masterPool,
        blacklist: state.blacklist,
        savedAt: new Date().toISOString()
      });
    }

    function rebuildIndexes() {
      state.indexes = buildIndexes(state.orders7Days, state.scans7Days, state.blacklist, state.today, state.pairings, state.masterPool);
    }

    function rebuildAndRender() {
      rebuildIndexes();
      renderHeaderStats();
      renderBottomList();
      renderSyncBadge();
    }

    // -----------------------------------------------------------------------
    // SCREEN WAKE LOCK (KEEP PHONE SCREEN ON DURING TRUCK LOADING)
    // -----------------------------------------------------------------------
    async function requestWakeLock() {
      if (!('wakeLock' in navigator)) return;
      try {
        if (state.wakeLock) return;
        state.wakeLock = await navigator.wakeLock.request('screen');
        state.wakeLock.addEventListener('release', () => { state.wakeLock = null; });
      } catch (e) {}
    }

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        requestWakeLock();
      }
    });

    // -----------------------------------------------------------------------
    // CLOUD HYDRATION (7-DAY ROLLING CACHE + BLACKLIST) & OFFLINE QUEUE
    // -----------------------------------------------------------------------
    async function hydrateFromCloud(showToastMsg = false) {
      if (!navigator.onLine) {
        state.isOnline = false;
        renderSyncBadge();
        return;
      }
      state.isSyncing = true;
      renderSyncBadge();

      try {
        const [recentDays, cloudBlacklist, cloudPairings, cloudMasterPool] = await Promise.all([
          SyncService.fetchRecentCloudData(14, state.today),
          SyncService.fetchCancelBlacklist(),
          typeof SyncService.fetchSplitPairings === 'function' ? SyncService.fetchSplitPairings() : Promise.resolve({ pairings: [], adminPin: '1973' }),
          typeof SyncService.fetchMasterPool === 'function' ? SyncService.fetchMasterPool() : Promise.resolve([])
        ]);

        // Sync Master Pre-order Pool (for ahead-of-schedule stock & cross-week scans)
        if (Array.isArray(cloudMasterPool) && cloudMasterPool.length > 0) {
          state.masterPool = typeof SyncService.mergeMasterPoolArrays === 'function'
            ? SyncService.mergeMasterPoolArrays(cloudMasterPool, state.masterPool)
            : cloudMasterPool;
        }

        // Sync Admin Split Pairings
        if (cloudPairings && Array.isArray(cloudPairings.pairings)) {
          state.pairings = cloudPairings.pairings;
          if (cloudPairings.adminPin) state.adminPin = cloudPairings.adminPin;
        }

        // Merge Blacklist
        if (Array.isArray(cloudBlacklist) && cloudBlacklist.length > 0) {
          state.blacklist = SyncService.mergeBlacklistArrays(cloudBlacklist, state.blacklist);
        }
        const cancelledSet = new Set(state.blacklist.map((b) => normalizeTracking(b.cleanTracking || b.trackingId)).filter(Boolean));

        // Merge 7-day orders & scans safely without losing unsynced local scans
        if (Array.isArray(recentDays) && recentDays.length > 0) {
          const cloudOrdersAll = [];
          const cloudScansAll = [];
          recentDays.forEach((day) => {
            (day.orders || []).forEach((o) => cloudOrdersAll.push(o));
            (day.scans || []).forEach((s) => cloudScansAll.push(s));
          });

          // Merge per date for today + keep cloud history for past 6 days
          const todayLocalOrders = state.orders7Days.filter((o) => o && o.shipDate === state.today);
          const todayLocalScans = state.scans7Days.filter((s) => s && s.scanDate === state.today);
          const todayCloudOrders = cloudOrdersAll.filter((o) => o && o.shipDate === state.today);
          const todayCloudScans = cloudScansAll.filter((s) => s && s.scanDate === state.today);

          const mergedTodayOrders = SyncService.mergeOrdersForDate(todayCloudOrders, todayLocalOrders, cancelledSet);
          const mergedTodayScans = SyncService.mergeScansForDate(todayCloudScans, todayLocalScans);

          const pastOrders = cloudOrdersAll.filter((o) => o && o.shipDate !== state.today);
          const pastScans = cloudScansAll.filter((s) => s && s.scanDate !== state.today);

          state.orders7Days = [...mergedTodayOrders, ...pastOrders];
          state.scans7Days = [...mergedTodayScans, ...pastScans];

          // Also keep standard SyncService local cache synced for today
          SyncService.saveLocalOrders(mergedTodayOrders);
          SyncService.saveLocalScans(mergedTodayScans);
        }

        state.isOnline = true;
        persistLocalCaches();
        rebuildAndRender();

        if (state.offlineQueue.length > 0) {
          await flushOfflineQueue();
        }

        if (showToastMsg) {
          const todayValid = getTodayStats();
          showMiniToast(`☁️ ซิงค์สำเร็จ: ต้องส่ง ${todayValid.validCount} | สแกนแล้ว ${todayValid.scannedCount} | คลังพรี ${state.masterPool.length} | Blacklist ${state.blacklist.length}`);
        }
      } catch (err) {
        console.warn('hydrateFromCloud error:', err);
        state.isOnline = navigator.onLine;
      } finally {
        state.isSyncing = false;
        renderSyncBadge();
      }
    }

    function enqueueOfflineAction(action) {
      state.offlineQueue.push({
        ...action,
        queuedAt: Date.now()
      });
      persistLocalCaches();
      renderSyncBadge();
    }

    let flushDebounceTimer = null;
    function triggerFlushDebounced() {
      if (flushDebounceTimer) clearTimeout(flushDebounceTimer);
      flushDebounceTimer = setTimeout(() => {
        flushOfflineQueue();
      }, 650);
    }

    async function flushOfflineQueue() {
      if (state.isSyncing || state.offlineQueue.length === 0) return;
      if (!navigator.onLine) {
        state.isOnline = false;
        renderSyncBadge();
        return;
      }

      state.isSyncing = true;
      renderSyncBadge();

      try {
        const queueSnapshot = [...state.offlineQueue];
        const datesToPush = new Set();
        const imageTasks = [];
        let hasBlacklistPush = false;

        queueSnapshot.forEach((item) => {
          if (item.type === 'SCAN' || item.type === 'ORDERS') {
            datesToPush.add(item.date || state.today);
          } else if (item.type === 'BLACKLIST') {
            hasBlacklistPush = true;
          } else if (item.type === 'IMAGE') {
            imageTasks.push(item);
          }
        });

        const failedItems = [];
        const cancelledSet = new Set(state.blacklist.map((b) => normalizeTracking(b.cleanTracking || b.trackingId)).filter(Boolean));

        // 1. Safe Merge-Push each affected date's QC_PARCEL_DATA_YYYY-MM-DD
        for (const d of datesToPush) {
          const dateOrders = state.orders7Days.filter((o) => o && o.shipDate === d);
          const dateScans = state.scans7Days.filter((s) => s && s.scanDate === d);
          const res = await SyncService.safeMergePushCloudData(d, dateOrders, dateScans, state.scannerName, cancelledSet);
          if (!res.ok) {
            queueSnapshot.filter((q) => (q.type === 'SCAN' || q.type === 'ORDERS') && (q.date || state.today) === d)
              .forEach((q) => failedItems.push(q));
          } else {
            // Update local state with merged cloud truth
            const otherOrders = state.orders7Days.filter((o) => o && o.shipDate !== d);
            const otherScans = state.scans7Days.filter((s) => s && s.scanDate !== d);
            state.orders7Days = [...res.orders, ...otherOrders];
            state.scans7Days = [...res.scans, ...otherScans];
          }
        }

        // 2. Push Blacklist if queued
        if (hasBlacklistPush) {
          const blRes = await SyncService.pushCancelBlacklist(state.blacklist, state.scannerName);
          if (!blRes.ok) {
            queueSnapshot.filter((q) => q.type === 'BLACKLIST').forEach((q) => failedItems.push(q));
          } else if (Array.isArray(blRes.blacklist)) {
            state.blacklist = blRes.blacklist;
          }
        }

        // 3. Upload pending compressed label photos in background (isolated QC_LABEL_IMG_<scanId>)
        for (const imgTask of imageTasks) {
          const dataUrl = await SyncService.idbGet('img_' + imgTask.scanId);
          if (dataUrl) {
            const ok = await SyncService.saveEvidenceImage(imgTask.scanId, dataUrl, imgTask.meta || {});
            if (!ok) failedItems.push(imgTask);
          }
        }

        // Keep any newly added items during async run + failed items
        const newlyAdded = state.offlineQueue.slice(queueSnapshot.length);
        state.offlineQueue = [...failedItems, ...newlyAdded];
        state.isOnline = failedItems.length === 0 ? true : navigator.onLine;
        persistLocalCaches();
        rebuildAndRender();
      } catch (e) {
        console.warn('flushOfflineQueue error:', e);
        state.isOnline = navigator.onLine;
      } finally {
        state.isSyncing = false;
        renderSyncBadge();
      }
    }

    // -----------------------------------------------------------------------
    // SCAN HANDLING & 4-COLOR TRAFFIC LIGHT ENGINE
    // -----------------------------------------------------------------------
    function handleIncomingCode(rawInput, sourceType = 'camera') {
      // If RED alarm or ORANGE decision is currently locked on screen, ignore camera reads
      if (sourceType === 'camera' && (state.activeOverlayStatus === 'CANCELLED' || state.activeOverlayStatus === 'SUPERSEDED_PARENT' || state.activeOverlayStatus === 'NOT_FOUND')) {
        return false;
      }

      FastScanAudio.init();
      const tokens = extractMultipleTrackings(rawInput);
      if (tokens.length === 0) return false;

      // Batch paste support (multiple lines/trackings from manual/gun input)
      if (tokens.length > 1) {
        let passed = 0;
        let cancelled = 0;
        let dup = 0;
        let notFound = 0;
        tokens.forEach((tk) => {
          const ev = evaluateScan(tk, state.indexes, state.today);
          if (ev.status === 'CANCELLED') {
            cancelled++;
            recordBlockedAlert(ev);
          } else if (ev.status === 'DUPLICATE') {
            dup++;
          } else if (ev.status === 'PASS') {
            passed++;
            commitScanRecord(ev, sourceType, false, '');
          } else if (ev.status === 'NOT_FOUND') {
            notFound++;
          }
        });
        rebuildAndRender();
        if (cancelled > 0) {
          FastScanAudio.playCancelledAlarm();
          showMiniToast(`🚨 พบออเดอร์ยกเลิก ${cancelled} รายการในชุดที่วาง! (ผ่าน ${passed}, ซ้ำ ${dup}, ไม่พบ ${notFound})`, 'red');
        } else {
          FastScanAudio.playSoftConfirm();
          showMiniToast(`📦 นำเข้าชุดสแกน: ผ่าน ${passed} | ซ้ำ ${dup} | ไม่พบ ${notFound}`);
        }
        return true;
      }

      const singleCode = tokens[0];
      const evaluation = evaluateScan(singleCode, state.indexes, state.today);

      if (evaluation.status === 'IGNORED') {
        if (sourceType === 'camera') {
          showFilterSkipPill(`ข้าม: ${singleCode} (${evaluation.reason})`);
          return false; // Tell camera NOT to engage cooldown!
        } else {
          showMiniToast(`⚠️ ไม่ใช่เลขพัสดุขนส่ง: ${singleCode} (${evaluation.reason})`, 'amber');
          return false;
        }
      }

      // Capture photo frame immediately while sticker is in front of camera (if toggle ON)
      let capturedPhoto = '';
      if (sourceType === 'camera' && state.autoCapturePhoto && (evaluation.status === 'PASS' || evaluation.status === 'NOT_FOUND')) {
        capturedPhoto = FastScanCamera.captureCompressedFrame(960, 0.65);
      }

      if (evaluation.status === 'CANCELLED') {
        FastScanAudio.playCancelledAlarm();
        FastScanCamera.setPaused(true);
        recordBlockedAlert(evaluation);
        showTrafficOverlay('CANCELLED', evaluation);
        renderBottomList();
        return true;
      }

      if (evaluation.status === 'SUPERSEDED_PARENT') {
        FastScanAudio.playCancelledAlarm('หยุด! ออเดอร์นี้แยกใบใหม่แล้ว ห้ามยิงใบเดิมขึ้นรถ!');
        FastScanCamera.setPaused(true);
        recordBlockedAlert(evaluation);
        showTrafficOverlay('SUPERSEDED_PARENT', evaluation);
        renderBottomList();
        return true;
      }

      if (evaluation.status === 'DUPLICATE') {
        FastScanAudio.playDuplicate(evaluation.isCrossDay);
        showTrafficOverlay('DUPLICATE', evaluation);
        return true;
      }

      if (evaluation.status === 'PASS') {
        const scan = commitScanRecord(evaluation, sourceType, false, capturedPhoto);
        const voiceText = evaluation.subBoxLabel
          ? `ผ่าน ${evaluation.subBoxLabel.replace('/', ' ทับ ')}`
          : 'ผ่าน';
        FastScanAudio.playPass(voiceText);
        showTrafficOverlay('PASS', evaluation, scan);
        return true;
      }

      if (evaluation.status === 'NOT_FOUND') {
        FastScanAudio.playNotFound();
        FastScanCamera.setPaused(true);
        state.pendingNotFoundEval = evaluation;
        state.pendingNotFoundPhoto = capturedPhoto;
        showTrafficOverlay('NOT_FOUND', evaluation);
        return true;
      }

      return false;
    }

    function commitScanRecord(evaluation, sourceType, isOffSystem, photoDataUrl) {
      const scanId = `SCAN-FS-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
      const hasPhoto = Boolean(photoDataUrl);
      const sourceLabel =
        sourceType === 'camera' ? 'Fast Scan (กล้อง)' :
        sourceType === 'manual' ? 'Fast Scan (พิมพ์มือ)' :
        'Fast Scan (ปืนสแกน)';

      const scan = buildScanRecord(evaluation, {
        id: scanId,
        todayDate: state.today,
        scannerName: state.scannerName,
        sourceLabel,
        isOffSystem,
        hasEvidencePhoto: hasPhoto
      });

      state.scans7Days.unshift(scan);
      SyncService.addLocalScan(scan);

      if (hasPhoto) {
        SyncService.idbSet('img_' + scanId, photoDataUrl);
        enqueueOfflineAction({
          type: 'IMAGE',
          scanId,
          meta: {
            trackingId: scan.trackingId,
            orderId: scan.matchedOrderId,
            scanDate: scan.scanDate
          }
        });
      }

      enqueueOfflineAction({ type: 'SCAN', date: state.today, scanId });
      rebuildAndRender();
      triggerFlushDebounced();
      return scan;
    }

    function recordBlockedAlert(evaluation) {
      const nowStr = new Date().toTimeString().split(' ')[0];
      state.blockedAlertsToday.unshift({
        id: 'BLK-' + Date.now(),
        date: state.today,
        time: nowStr,
        trackingId: evaluation.raw,
        cleanTracking: evaluation.clean,
        orderId: evaluation.order?.orderId || '',
        sku: evaluation.order?.sku || '',
        platform: evaluation.platform || '',
        cancelReason: evaluation.cancelReason || 'ยกเลิกแล้ว'
      });
      persistLocalCaches();
    }

    // -----------------------------------------------------------------------
    // 4-COLOR FULL-SCREEN TRAFFIC LIGHT OVERLAY
    // -----------------------------------------------------------------------
    function clearOverlayTimer() {
      if (state.overlayTimer) {
        clearTimeout(state.overlayTimer);
        state.overlayTimer = null;
      }
    }

    function dismissTrafficOverlay() {
      clearOverlayTimer();
      FastScanAudio.stopSiren();
      const overlay = $('traffic-overlay');
      if (overlay) {
        overlay.classList.add('hidden');
        overlay.classList.remove('animate-red-alarm');
      }
      state.activeOverlayStatus = null;
      state.pendingNotFoundEval = null;
      state.pendingNotFoundPhoto = '';
      FastScanCamera.setPaused(false);
      refocusGunInputIfNeeded();
    }

    function showTrafficOverlay(status, evaluation, scanRecord = null) {
      clearOverlayTimer();
      state.activeOverlayStatus = status;

      const overlay = $('traffic-overlay');
      const card = $('traffic-card');
      if (!overlay || !card) return;

      overlay.classList.remove('hidden', 'bg-emerald-600/95', 'bg-red-700', 'bg-amber-500/95', 'bg-orange-600/95', 'animate-red-alarm');
      const stats = getTodayStats();

      if (status === 'PASS') {
        overlay.classList.add('bg-emerald-600/95');
        const ord = evaluation.order || {};
        const subBoxHtml = evaluation.subBoxLabel
          ? `<div class="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-full bg-white text-emerald-800 font-black text-lg shadow-lg animate-bounce">📦 ${escapeHtml(evaluation.subBoxLabel)}</div>`
          : '';
        const photoBadge = scanRecord?.hasEvidencePhoto
          ? `<span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-emerald-900/60 text-emerald-100 text-xs font-bold">📸 แคปรูปใบปะหน้าแล้ว</span>`
          : '';

        card.innerHTML = `
          <div class="text-center space-y-4 w-full">
            <div class="w-24 h-24 rounded-full bg-white/20 border-4 border-white mx-auto flex items-center justify-center shadow-2xl">
              <i data-lucide="check" class="w-14 h-14 text-white stroke-[3.5]"></i>
            </div>
            <div class="space-y-1">
              <div class="text-4xl sm:text-5xl font-black tracking-tight text-white drop-shadow">ติ๊ง! ผ่าน</div>
              <div class="flex items-center justify-center gap-2 flex-wrap pt-1">
                ${subBoxHtml}
                ${photoBadge}
              </div>
            </div>
            <div class="bg-black/25 backdrop-blur-xs rounded-2xl p-4 border border-white/25 text-left space-y-2">
              <div class="text-xs uppercase tracking-wider text-emerald-100 font-bold">Tracking ID</div>
              <div class="font-mono text-2xl sm:text-3xl font-black text-white break-all leading-tight">${escapeHtml(evaluation.raw)}</div>
              <div class="pt-2 border-t border-white/20">
                <div class="text-xs text-emerald-100 font-semibold">รุ่นโซฟา / SKU</div>
                <div class="text-xl sm:text-2xl font-black text-yellow-200 leading-snug">${escapeHtml(ord.sku || '-')} <span class="text-white text-base">(${ord.qty || 1} ชิ้น)</span></div>
              </div>
              <div class="flex items-center justify-between pt-1 text-sm font-bold text-emerald-50">
                <span>🛒 ${escapeHtml(evaluation.platform || '-')}</span>
                <span>🚚 ${escapeHtml(evaluation.carrier || '-')}</span>
              </div>
            </div>
            <div class="bg-white/20 rounded-xl py-2.5 px-4 flex items-center justify-between text-white font-black text-lg">
              <span>ยอดสแกนวันนี้</span>
              <span class="font-mono text-2xl">${stats.scannedCount} / ${stats.validCount || '-'}</span>
            </div>
            <div class="text-xs text-emerald-100/90 font-medium">แตะหน้าจอเพื่อสแกนกล่องถัดไปทันที</div>
          </div>
        `;
        overlay.onclick = () => dismissTrafficOverlay();
        state.overlayTimer = setTimeout(dismissTrafficOverlay, 2100);
      } else if (status === 'CANCELLED') {
        overlay.classList.add('bg-red-700', 'animate-red-alarm');
        const ord = evaluation.order || {};
        card.innerHTML = `
          <div class="text-center space-y-4 w-full">
            <div class="w-24 h-24 rounded-full bg-white text-red-700 mx-auto flex items-center justify-center shadow-2xl animate-pulse">
              <i data-lucide="octagon-x" class="w-16 h-16 stroke-[2.8]"></i>
            </div>
            <div class="space-y-1">
              <div class="inline-block px-3 py-1 rounded-full bg-yellow-300 text-red-950 font-black text-sm uppercase tracking-wider">🚨 อันตราย — ห้ามนำขึ้นรถ!</div>
              <div class="text-3xl sm:text-4xl font-black text-white leading-tight drop-shadow">หยุด! ออเดอร์ยกเลิกแล้ว<br>ห้ามขึ้นรถ!</div>
            </div>
            <div class="bg-black/40 rounded-2xl p-4 border-2 border-yellow-300/80 text-left space-y-2">
              <div class="font-mono text-2xl font-black text-yellow-200 break-all">${escapeHtml(evaluation.raw)}</div>
              ${evaluation.parentTracking ? `<div class="text-xs text-red-200 font-mono">อ้างอิงกล่องแม่: ${escapeHtml(evaluation.parentTracking)}</div>` : ''}
              <div class="text-base font-bold text-white">สินค้า: ${escapeHtml(ord.sku || '-')}</div>
              <div class="flex items-center justify-between text-xs font-bold text-red-100 pt-1 border-t border-white/20">
                <span>แพลตฟอร์ม: ${escapeHtml(evaluation.platform || '-')}</span>
                <span>สถานะ: ${escapeHtml(evaluation.cancelReason || 'ยกเลิกแล้ว')}</span>
              </div>
              <div class="text-xs text-yellow-200 font-bold pt-1">❌ ระบบไม่บันทึกเป็นส่งผ่าน — กรุณาดึงพัสดุออกจากกองทันที</div>
            </div>
            <button id="btn-ack-cancelled" class="w-full py-4 px-5 rounded-2xl bg-white text-red-800 font-black text-xl shadow-2xl active:scale-95 transition border-4 border-yellow-300">
              🛑 รับทราบ — ดึงของออกแล้ว
            </button>
          </div>
        `;
        overlay.onclick = null; // Must explicitly tap acknowledge button!
        const ackBtn = $('btn-ack-cancelled');
        if (ackBtn) {
          ackBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            dismissTrafficOverlay();
          });
        }
      } else if (status === 'SUPERSEDED_PARENT') {
        overlay.classList.add('bg-red-700', 'animate-red-alarm');
        const ord = evaluation.order || {};
        const children = evaluation.pairing?.childTrackings || [];
        card.innerHTML = `
          <div class="text-center space-y-4 w-full">
            <div class="w-24 h-24 rounded-full bg-white text-red-700 mx-auto flex items-center justify-center shadow-2xl animate-pulse">
              <i data-lucide="shield-ban" class="w-16 h-16 stroke-[2.8]"></i>
            </div>
            <div class="space-y-1">
              <div class="inline-block px-3 py-1 rounded-full bg-yellow-300 text-red-950 font-black text-sm uppercase tracking-wider">🔒 ล็อกป้องกันส่งซ้ำ!</div>
              <div class="text-3xl font-black text-white leading-tight drop-shadow">ห้ามยิงใบเดิมขึ้นรถ!<br>ออเดอร์นี้แยกใบใหม่แล้ว</div>
            </div>
            <div class="bg-black/40 rounded-2xl p-4 border-2 border-yellow-300/80 text-left space-y-2">
              <div class="text-xs text-red-200 font-bold">ใบเดิมที่ถูกล็อก</div>
              <div class="font-mono text-xl font-black text-yellow-200 break-all">${escapeHtml(evaluation.raw)}</div>
              <div class="text-sm font-bold text-white">สินค้า: ${escapeHtml(ord.sku || '-')}</div>
              <div class="pt-2 border-t border-white/20 space-y-1">
                <div class="text-xs font-bold text-emerald-300">✅ กรุณายิงใบแยกชิ้นที่แอดมินผูกไว้แทน:</div>
                ${children.map((c, i) => `<div class="font-mono text-xs font-bold text-white bg-white/10 px-2 py-1 rounded">กล่อง ${i + 1}/${children.length}: ${escapeHtml(c)}</div>`).join('')}
              </div>
            </div>
            <button id="btn-ack-superseded" class="w-full py-4 px-5 rounded-2xl bg-white text-red-800 font-black text-xl shadow-2xl active:scale-95 transition border-4 border-yellow-300">
              🛑 รับทราบ — ห้ามใช้ใบเดิม
            </button>
          </div>
        `;
        overlay.onclick = null;
        const ackBtn = $('btn-ack-superseded');
        if (ackBtn) {
          ackBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            dismissTrafficOverlay();
          });
        }
      } else if (status === 'DUPLICATE') {
        overlay.classList.add('bg-amber-500/95');
        const prev = evaluation.prevScan || {};
        const ord = evaluation.order || {};
        const dateLabel = evaluation.isCrossDay
          ? `${formatThaiDateShort(prev.scanDate)} (ข้ามวัน!)`
          : `วันนี้ (${formatThaiDateShort(prev.scanDate)})`;

        card.innerHTML = `
          <div class="text-center space-y-4 w-full text-slate-950">
            <div class="w-24 h-24 rounded-full bg-slate-950/15 border-4 border-slate-950 mx-auto flex items-center justify-center shadow-xl">
              <i data-lucide="copy-x" class="w-14 h-14 text-slate-950 stroke-[2.5]"></i>
            </div>
            <div>
              <div class="text-4xl font-black tracking-tight">${evaluation.isCrossDay ? 'ยิงซ้ำข้ามวัน!' : 'ยิงซ้ำ!'}</div>
              <div class="text-sm font-bold text-slate-900 mt-0.5">พัสดุนี้เคยถูกสแกนไปแล้ว (ระบบไม่บันทึกซ้ำ)</div>
            </div>
            <div class="bg-slate-950/90 text-white rounded-2xl p-4 text-left space-y-2 shadow-xl">
              <div class="font-mono text-xl sm:text-2xl font-black text-amber-300 break-all">${escapeHtml(evaluation.raw)}</div>
              <div class="text-sm font-bold text-slate-200">สินค้า: ${escapeHtml(prev.matchedSku || ord.sku || '-')}</div>
              <div class="pt-2 border-t border-slate-700 space-y-1 text-sm">
                <div class="flex justify-between"><span class="text-slate-400">เคยยิงเมื่อ:</span> <span class="font-black text-amber-300">${escapeHtml(dateLabel)}</span></div>
                <div class="flex justify-between"><span class="text-slate-400">เวลา:</span> <span class="font-mono font-black text-white">${escapeHtml(prev.scanTime || '-')} น.</span></div>
                <div class="flex justify-between"><span class="text-slate-400">ผู้สแกนเดิม:</span> <span class="font-bold text-slate-200">${escapeHtml(prev.scanner || '-')}</span></div>
              </div>
            </div>
            <button id="btn-ack-dup" class="w-full py-3.5 rounded-2xl bg-slate-950 text-amber-300 font-black text-lg shadow-xl active:scale-95 transition">
              รับทราบ (สแกนกล่องถัดไป)
            </button>
          </div>
        `;
        overlay.onclick = () => dismissTrafficOverlay();
        const dupBtn = $('btn-ack-dup');
        if (dupBtn) dupBtn.addEventListener('click', (e) => { e.stopPropagation(); dismissTrafficOverlay(); });
        state.overlayTimer = setTimeout(dismissTrafficOverlay, 3400);
      } else if (status === 'NOT_FOUND') {
        overlay.classList.add('bg-orange-600/95');
        const unpairedBestBanner = evaluation.isUnpairedBestSplit
          ? `<div class="bg-red-950/85 border-2 border-yellow-300 rounded-xl p-3 text-left text-xs text-yellow-100 font-bold leading-relaxed">
               🔒 <strong>ตรวจพบใบแยกชิ้น BEST Express (330...) ที่แอดมินยังไม่ได้จับคู่!</strong><br>
               เพื่อป้องกันการทุจริต กรุณาส่งให้แอดมินยิงจับคู่กับใบ Shopee เดิมในเมนู <strong>"จับคู่ใบแยกชิ้น (Admin)"</strong> ก่อนนำขึ้นรถ
             </div>`
          : '';
        card.innerHTML = `
          <div class="text-center space-y-4 w-full text-white">
            <div class="w-20 h-20 rounded-full bg-white/20 border-4 border-white mx-auto flex items-center justify-center shadow-xl">
              <i data-lucide="alert-triangle" class="w-12 h-12 text-white stroke-[2.5]"></i>
            </div>
            <div>
              <div class="text-3xl sm:text-4xl font-black tracking-tight">ไม่พบในรายการส่ง</div>
              <div class="text-sm font-semibold text-orange-100 mt-1">${evaluation.isUnpairedBestSplit ? 'ใบแยกชิ้นนี้ยังไม่ได้รับการยืนยันจับคู่จากแอดมิน' : 'ไม่อยู่ในไฟล์ออเดอร์วันนี้ (อาจเป็นงานร้านส่ง / เคลม / ยังไม่นำเข้าไฟล์)'}</div>
            </div>
            ${unpairedBestBanner}
            <div class="bg-black/30 rounded-2xl p-4 border border-white/25 text-left space-y-1.5">
              <div class="text-xs text-orange-200 font-bold">Tracking ID</div>
              <div class="font-mono text-2xl font-black text-white break-all">${escapeHtml(evaluation.raw)}</div>
              <div class="text-sm font-bold text-orange-100">ขนส่งที่ตรวจพบ: ${escapeHtml(evaluation.carrier || '-')}</div>
            </div>
            <div class="space-y-2.5 pt-1">
              ${evaluation.isUnpairedBestSplit ? '' : `
              <button id="btn-save-offsystem" class="w-full py-4 px-5 rounded-2xl bg-white text-orange-700 font-black text-lg shadow-2xl active:scale-95 transition flex items-center justify-center gap-2">
                <i data-lucide="package-plus" class="w-6 h-6"></i>
                บันทึกเป็นส่งนอกระบบ
              </button>
              `}
              <button id="btn-cancel-notfound" class="w-full py-3.5 px-5 rounded-2xl bg-black/40 border-2 border-white/50 text-white font-black text-base active:scale-95 transition flex items-center justify-center gap-2">
                <i data-lucide="x" class="w-5 h-5"></i>
                ${evaluation.isUnpairedBestSplit ? 'รับทราบ — ส่งให้แอดมินจับคู่ก่อน' : 'ยกเลิกไม่บันทึก'}
              </button>
            </div>
          </div>
        `;
        overlay.onclick = null;
        const btnSave = $('btn-save-offsystem');
        const btnCancel = $('btn-cancel-notfound');
        if (btnSave) {
          btnSave.addEventListener('click', (e) => {
            e.stopPropagation();
            if (state.pendingNotFoundEval) {
              commitScanRecord(state.pendingNotFoundEval, state.mode === 'camera' ? 'camera' : 'gun', true, state.pendingNotFoundPhoto);
              FastScanAudio.playSoftConfirm();
              showMiniToast(`📦 บันทึกส่งนอกระบบแล้ว: ${state.pendingNotFoundEval.raw}`, 'emerald');
            }
            dismissTrafficOverlay();
          });
        }
        if (btnCancel) {
          btnCancel.addEventListener('click', (e) => {
            e.stopPropagation();
            dismissTrafficOverlay();
          });
        }
      }

      if (typeof lucide !== 'undefined') lucide.createIcons();
    }

    // -----------------------------------------------------------------------
    // UI RENDERERS
    // -----------------------------------------------------------------------
    function getTodayStats() {
      const todayValidOrders = state.orders7Days.filter((o) => {
        if (!o || o.shipDate !== state.today) return false;
        if (o.isCancelled) return false;
        const st = String(o.orderStatus || '').toLowerCase();
        return !st.includes('ยกเลิก') && !st.includes('cancel') && !st.includes('ยังไม่ชำระ') && !st.includes('unpaid');
      });
      const uniqueValidTrackings = new Set(todayValidOrders.map((o) => normalizeTracking(o.cleanTracking || o.trackingId)).filter(Boolean));
      const todayActiveScans = state.scans7Days.filter((s) => s && s.scanDate === state.today && !s.isPulledBack && !s.isBlocked);
      const uniqueScanned = new Set(todayActiveScans.map((s) => normalizeTracking(s.cleanTracking || s.trackingId)).filter(Boolean));
      return {
        validCount: uniqueValidTrackings.size,
        scannedCount: uniqueScanned.size,
        totalScansCount: todayActiveScans.length
      };
    }

    function renderHeaderStats() {
      const stats = getTodayStats();
      if ($('fs-date-display')) $('fs-date-display').textContent = formatThaiDateShort(state.today);
      if ($('fs-stat-scanned')) $('fs-stat-scanned').textContent = stats.scannedCount;
      if ($('fs-stat-target')) $('fs-stat-target').textContent = stats.validCount > 0 ? `/ ${stats.validCount}` : '';
      if ($('fs-stat-blacklist')) $('fs-stat-blacklist').textContent = state.blacklist.length;
      if ($('fs-stat-blocked')) $('fs-stat-blocked').textContent = state.blockedAlertsToday.length;

      const pct = stats.validCount > 0 ? Math.min(100, Math.round((stats.scannedCount / stats.validCount) * 100)) : 0;
      if ($('fs-progress-bar')) $('fs-progress-bar').style.width = `${pct}%`;
      if ($('fs-progress-pct')) $('fs-progress-pct').textContent = stats.validCount > 0 ? `${pct}%` : 'พร้อมสแกน';
    }

    function renderSyncBadge() {
      const badge = $('fs-sync-badge');
      if (!badge) return;
      const qLen = state.offlineQueue.length;
      if (!state.isOnline || !navigator.onLine) {
        badge.className = 'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40';
        badge.innerHTML = `<span class="w-2 h-2 rounded-full bg-amber-400"></span> ออฟไลน์${qLen > 0 ? ` · รอซิงค์ ${qLen}` : ''}`;
      } else if (state.isSyncing) {
        badge.className = 'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold bg-sky-500/20 text-sky-300 border border-sky-500/40';
        badge.innerHTML = `<span class="w-2 h-2 rounded-full bg-sky-400 animate-ping"></span> กำลังซิงค์...`;
      } else if (qLen > 0) {
        badge.className = 'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40';
        badge.innerHTML = `<span class="w-2 h-2 rounded-full bg-amber-400 animate-pulse"></span> รอซิงค์ ${qLen}`;
      } else {
        badge.className = 'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40';
        badge.innerHTML = `<span class="w-2 h-2 rounded-full bg-emerald-400"></span> Cloud Online`;
      }
    }

    function renderBottomList() {
      const container = $('fs-bottom-list');
      if (!container) return;

      document.querySelectorAll('.fs-bottom-tab').forEach((btn) => {
        if (btn.dataset.tab === state.activeBottomTab) {
          btn.className = 'fs-bottom-tab flex-1 py-2 text-xs font-bold rounded-lg bg-slate-700 text-white shadow';
        } else {
          btn.className = 'fs-bottom-tab flex-1 py-2 text-xs font-bold rounded-lg text-slate-400 hover:text-white';
        }
      });

      if (state.activeBottomTab === 'scans') {
        const list = state.scans7Days.filter((s) => s && s.scanDate === state.today && !s.isPulledBack).slice(0, 30);
        if (list.length === 0) {
          container.innerHTML = '<div class="text-center py-6 text-slate-500 text-xs">ยังไม่มีรายการสแกนวันนี้ — เล็งกล้องหรือยิงปืนสแกนได้เลย</div>';
          return;
        }
        container.innerHTML = list.map((s) => {
          const isOff = s.isOffSystem || s.matchResult?.includes('นอกระบบ');
          const dot = isOff ? 'bg-orange-400' : 'bg-emerald-400';
          const badge = s.subBoxLabel
            ? `<span class="px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 text-[10px] font-bold">${escapeHtml(s.subBoxLabel)}</span>`
            : (isOff ? `<span class="px-1.5 py-0.5 rounded bg-orange-500/20 text-orange-300 text-[10px] font-bold">นอกระบบ</span>` : '');
          const photoBtn = s.hasEvidencePhoto
            ? `<button data-view-photo="${escapeHtml(s.evidenceImageId || s.id)}" class="p-1.5 rounded-lg bg-sky-500/20 text-sky-300 hover:bg-sky-500/30 shrink-0" title="ดูรูปใบปะหน้า">📸</button>`
            : '';

          return `
            <div class="bg-slate-900/90 p-2.5 rounded-xl border border-slate-800 flex items-center justify-between gap-2">
              <div class="flex items-center gap-2.5 min-w-0">
                <span class="w-2.5 h-2.5 rounded-full ${dot} shrink-0"></span>
                <div class="min-w-0">
                  <div class="flex items-center gap-1.5 flex-wrap">
                    <span class="font-mono font-bold text-white text-xs truncate">${escapeHtml(s.trackingId)}</span>
                    ${badge}
                  </div>
                  <div class="text-[11px] text-slate-400 truncate">${escapeHtml(s.matchedSku || '-')} · ${escapeHtml(s.matchedCarrier || '-')}</div>
                </div>
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                ${photoBtn}
                <span class="text-[11px] font-mono text-slate-400">${escapeHtml(s.scanTime || '')}</span>
              </div>
            </div>
          `;
        }).join('');

        container.querySelectorAll('[data-view-photo]').forEach((btn) => {
          btn.addEventListener('click', () => openPhotoViewer(btn.dataset.viewPhoto));
        });
      } else if (state.activeBottomTab === 'blacklist') {
        const list = state.blacklist.slice(0, 40);
        if (list.length === 0) {
          container.innerHTML = '<div class="text-center py-6 text-slate-500 text-xs">ยังไม่มีรายการ Blacklist ยกเลิก (กดปุ่ม "นำเข้าไฟล์" ด้านบนเพื่ออัปโหลดไฟล์ Shopee/TikTok)</div>';
          return;
        }
        container.innerHTML = list.map((b) => `
          <div class="bg-red-950/40 p-2.5 rounded-xl border border-red-900/60 flex items-center justify-between gap-2">
            <div class="min-w-0">
              <div class="font-mono font-bold text-red-200 text-xs truncate">${escapeHtml(b.trackingId || b.orderId)}</div>
              <div class="text-[11px] text-red-300/80 truncate">${escapeHtml(b.sku || '-')} · ${escapeHtml(b.platform || '-')}</div>
            </div>
            <span class="px-2 py-0.5 rounded-full bg-red-600/30 text-red-200 text-[10px] font-bold shrink-0">${escapeHtml(b.orderStatus || 'ยกเลิก')}</span>
          </div>
        `).join('');
      } else if (state.activeBottomTab === 'blocked') {
        if (state.blockedAlertsToday.length === 0) {
          container.innerHTML = '<div class="text-center py-6 text-slate-500 text-xs">วันนี้ยังไม่พบพัสดุยกเลิกที่หลุดมาสแกน 👍</div>';
          return;
        }
        container.innerHTML = state.blockedAlertsToday.map((a) => `
          <div class="bg-red-950/60 p-2.5 rounded-xl border border-red-700/70 flex items-center justify-between gap-2">
            <div class="min-w-0">
              <div class="font-mono font-bold text-yellow-200 text-xs truncate">🛑 ${escapeHtml(a.trackingId)}</div>
              <div class="text-[11px] text-red-200 truncate">${escapeHtml(a.sku || '-')} (${escapeHtml(a.cancelReason || 'ยกเลิก')})</div>
            </div>
            <span class="font-mono text-[11px] text-red-300 shrink-0">${escapeHtml(a.time)}</span>
          </div>
        `).join('');
      }
    }

    async function openPhotoViewer(scanId) {
      const modal = $('modal-photo-viewer');
      const imgEl = $('photo-viewer-img');
      const statusEl = $('photo-viewer-status');
      if (!modal || !imgEl) return;
      modal.classList.remove('hidden');
      imgEl.classList.add('hidden');
      if (statusEl) {
        statusEl.textContent = 'กำลังโหลดรูปหลักฐานใบปะหน้า...';
        statusEl.classList.remove('hidden');
      }
      const dataUrl = await SyncService.fetchEvidenceImage(scanId);
      if (dataUrl) {
        imgEl.src = dataUrl;
        imgEl.classList.remove('hidden');
        if (statusEl) statusEl.classList.add('hidden');
      } else if (statusEl) {
        statusEl.textContent = 'ไม่พบรูปหลักฐานในเครื่องหรือคลาวด์';
      }
    }

    let filterSkipTimer = null;
    function showFilterSkipPill(msg) {
      const el = $('fs-filter-skip-pill');
      if (!el) return;
      el.textContent = msg;
      el.classList.remove('hidden');
      if (filterSkipTimer) clearTimeout(filterSkipTimer);
      filterSkipTimer = setTimeout(() => el.classList.add('hidden'), 1800);
    }

    let miniToastTimer = null;
    function showMiniToast(msg, color = 'slate') {
      const el = $('fs-mini-toast');
      if (!el) return;
      const colorMap = {
        slate: 'bg-slate-800 border-slate-600 text-white',
        emerald: 'bg-emerald-900 border-emerald-500 text-emerald-100',
        amber: 'bg-amber-900 border-amber-500 text-amber-100',
        red: 'bg-red-900 border-red-500 text-red-100'
      };
      el.className = `fixed bottom-5 left-1/2 -translate-x-1/2 z-40 px-4 py-2.5 rounded-xl border text-xs font-bold shadow-2xl max-w-[92vw] text-center ${colorMap[color] || colorMap.slate}`;
      el.textContent = msg;
      el.classList.remove('hidden');
      if (miniToastTimer) clearTimeout(miniToastTimer);
      miniToastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
    }

    // -----------------------------------------------------------------------
    // MODE SWITCHING (CAMERA vs HID BARCODE GUN / MANUAL)
    // -----------------------------------------------------------------------
    function refocusGunInputIfNeeded() {
      if (state.mode !== 'gun') return;
      const gunInput = $('input-hid-gun');
      if (gunInput && document.activeElement !== gunInput) {
        setTimeout(() => {
          try { gunInput.focus({ preventScroll: true }); } catch (e) {}
        }, 80);
      }
    }

    async function switchMode(nextMode) {
      state.mode = nextMode;
      saveSettings();

      const btnCam = $('btn-mode-camera');
      const btnGun = $('btn-mode-gun');
      const panelCam = $('panel-camera-mode');
      const panelGun = $('panel-gun-mode');

      if (nextMode === 'camera') {
        if (btnCam) btnCam.className = 'flex-1 py-2.5 px-3 rounded-xl text-xs font-black bg-emerald-600 text-white shadow-lg flex items-center justify-center gap-1.5 transition';
        if (btnGun) btnGun.className = 'flex-1 py-2.5 px-3 rounded-xl text-xs font-bold text-slate-400 hover:text-white flex items-center justify-center gap-1.5 transition';
        if (panelCam) panelCam.classList.remove('hidden');
        if (panelGun) panelGun.classList.add('hidden');
        await startCameraUi();
      } else {
        if (btnGun) btnGun.className = 'flex-1 py-2.5 px-3 rounded-xl text-xs font-black bg-sky-600 text-white shadow-lg flex items-center justify-center gap-1.5 transition';
        if (btnCam) btnCam.className = 'flex-1 py-2.5 px-3 rounded-xl text-xs font-bold text-slate-400 hover:text-white flex items-center justify-center gap-1.5 transition';
        if (panelCam) panelCam.classList.add('hidden');
        if (panelGun) panelGun.classList.remove('hidden');
        await stopCameraUi();
        applyGunKeyboardMode();
        refocusGunInputIfNeeded();
      }
    }

    async function startCameraUi() {
      const btnToggle = $('btn-cam-power');
      const engineBadge = $('fs-cam-engine-badge');
      const torchBtn = $('btn-cam-torch');
      const placeholder = $('fs-cam-placeholder');

      if (placeholder) placeholder.classList.add('hidden');
      const res = await FastScanCamera.start('fs-camera-reader', {
        onCode: (code) => handleIncomingCode(code, 'camera'),
        onReady: ({ engine, torchSupported }) => {
          if (engineBadge) {
            engineBadge.textContent = engine === 'native' ? '⚡ Native Fast' : '📷 Safari/ZXing';
          }
          if (torchBtn) {
            torchBtn.disabled = !torchSupported;
            torchBtn.classList.toggle('opacity-40', !torchSupported);
          }
        }
      });

      if (res.ok) {
        if (btnToggle) {
          btnToggle.innerHTML = '<i data-lucide="camera-off" class="w-4 h-4"></i> พักกล้อง';
          btnToggle.className = 'px-3 py-2 rounded-xl text-xs font-bold bg-slate-800 text-slate-200 border border-slate-700 flex items-center gap-1.5';
        }
        requestWakeLock();
      } else {
        if (placeholder) {
          placeholder.classList.remove('hidden');
          placeholder.innerHTML = `
            <div class="text-center p-4 space-y-2">
              <div class="text-amber-400 font-bold text-xs">ไม่สามารถเปิดกล้องได้: ${escapeHtml(res.error || 'กรุณาอนุญาตสิทธิ์กล้อง')}</div>
              <div class="text-[11px] text-slate-400">คุณสามารถสลับไปใช้โหมด "ปืนสแกน / พิมพ์มือ" ได้ทันที</div>
            </div>
          `;
        }
        if (btnToggle) {
          btnToggle.innerHTML = '<i data-lucide="camera" class="w-4 h-4"></i> เปิดกล้องใหม่';
          btnToggle.className = 'px-3 py-2 rounded-xl text-xs font-bold bg-emerald-600 text-white flex items-center gap-1.5';
        }
      }
      if (typeof lucide !== 'undefined') lucide.createIcons();
    }

    async function stopCameraUi() {
      await FastScanCamera.stop();
      const btnToggle = $('btn-cam-power');
      const torchBtn = $('btn-cam-torch');
      const placeholder = $('fs-cam-placeholder');
      if (placeholder) placeholder.classList.remove('hidden');
      if (btnToggle) {
        btnToggle.innerHTML = '<i data-lucide="camera" class="w-4 h-4"></i> เปิดกล้อง';
        btnToggle.className = 'px-3 py-2 rounded-xl text-xs font-bold bg-emerald-600 text-white flex items-center gap-1.5';
      }
      if (torchBtn) {
        torchBtn.classList.remove('bg-amber-400', 'text-slate-950');
        torchBtn.classList.add('bg-black/60', 'text-white');
      }
      if (typeof lucide !== 'undefined') lucide.createIcons();
    }

    function applyGunKeyboardMode() {
      const gunInput = $('input-hid-gun');
      const btnKb = $('btn-toggle-softkb');
      if (!gunInput) return;
      if (state.hideMobileKeyboard) {
        gunInput.setAttribute('inputmode', 'none');
        if (btnKb) btnKb.innerHTML = '<i data-lucide="keyboard" class="w-4 h-4"></i> เปิดคีย์บอร์ดพิมพ์มือ';
      } else {
        gunInput.setAttribute('inputmode', 'text');
        if (btnKb) btnKb.innerHTML = '<i data-lucide="scan-barcode" class="w-4 h-4"></i> ซ่อนคีย์บอร์ด (โหมดปืน)';
      }
      if (typeof lucide !== 'undefined') lucide.createIcons();
    }

    // -----------------------------------------------------------------------
    // 1-CLICK ADMIN IMPORT MODAL (TIKTOK CSV/XLSX + SHOPEE XLSX)
    // -----------------------------------------------------------------------
    function setupImportModal() {
      const modal = $('modal-fast-import');
      const btnOpen = $('btn-open-import-modal');
      const btnClose = $('btn-close-import-modal');
      const fileInput = $('input-import-files');
      const statusBox = $('import-result-box');

      if (btnOpen && modal) {
        btnOpen.addEventListener('click', () => {
          FastScanCamera.setPaused(true);
          modal.classList.remove('hidden');
          if (statusBox) statusBox.classList.add('hidden');
        });
      }
      if (btnClose && modal) {
        btnClose.addEventListener('click', () => {
          modal.classList.add('hidden');
          FastScanCamera.setPaused(false);
        });
      }

      if (fileInput) {
        fileInput.addEventListener('change', async (e) => {
          const files = Array.from(e.target.files || []);
          if (files.length === 0) return;

          if (statusBox) {
            statusBox.classList.remove('hidden');
            statusBox.className = 'p-3.5 rounded-xl bg-sky-950/70 border border-sky-500/50 text-sky-200 text-xs font-medium';
            statusBox.textContent = `⏳ กำลังอ่านและแยกข้อมูลจาก ${files.length} ไฟล์ (SheetJS raw:true)...`;
          }

          try {
            let totalValid = 0;
            let totalCancelled = 0;
            const fileLines = [];
            const allNewValid = [];
            const allNewCancelled = [];
            const affectedDates = new Set([state.today]);

            for (const f of files) {
              const parsed = await FastScanImport.parseFile(f, state.today);
              totalValid += parsed.validOrders.length;
              totalCancelled += parsed.cancelledOrders.length;
              parsed.validOrders.forEach((o) => {
                o.shipDate = o.shipDate || state.today;
                affectedDates.add(o.shipDate);
                allNewValid.push(o);
              });
              parsed.cancelledOrders.forEach((c) => allNewCancelled.push(c));
              fileLines.push(`• ${f.name} (${parsed.platform}): ต้องส่ง ${parsed.validOrders.length} | ยกเลิก ${parsed.cancelledOrders.length}`);
            }

            // 1. Merge Cancelled Blacklist first
            state.blacklist = SyncService.mergeBlacklistArrays(state.blacklist, allNewCancelled);
            const cancelledSet = new Set(state.blacklist.map((b) => normalizeTracking(b.cleanTracking || b.trackingId)).filter(Boolean));

            // 2. Mark any existing valid orders that just got cancelled
            state.orders7Days.forEach((o) => {
              const trk = normalizeTracking(o.cleanTracking || o.trackingId);
              if (trk && cancelledSet.has(trk)) {
                o.isCancelled = true;
                o.orderStatus = 'ยกเลิกแล้ว';
              }
            });

            // 3. Merge new Valid Orders per shipDate
            for (const d of affectedDates) {
              const existingForDate = state.orders7Days.filter((o) => o && o.shipDate === d);
              const incomingForDate = allNewValid.filter((o) => o && o.shipDate === d);
              const merged = SyncService.mergeOrdersForDate(existingForDate, incomingForDate, cancelledSet);
              const others = state.orders7Days.filter((o) => o && o.shipDate !== d);
              state.orders7Days = [...merged, ...others];
              enqueueOfflineAction({ type: 'ORDERS', date: d });
            }

            if (allNewCancelled.length > 0) {
              enqueueOfflineAction({ type: 'BLACKLIST' });
            }

            // Update standard local cache for today immediately
            const todayOrders = state.orders7Days.filter((o) => o && o.shipDate === state.today);
            SyncService.saveLocalOrders(todayOrders);
            persistLocalCaches();
            rebuildAndRender();

            // Sync to Supabase immediately
            await flushOfflineQueue();

            if (statusBox) {
              statusBox.className = 'p-3.5 rounded-xl bg-emerald-950/80 border border-emerald-500/60 text-emerald-100 text-xs space-y-1.5';
              statusBox.innerHTML = `
                <div class="font-black text-sm text-emerald-300">✅ นำเข้าและแยกข้อมูลสำเร็จ!</div>
                <div class="grid grid-cols-2 gap-2 py-1">
                  <div class="bg-emerald-900/50 rounded-lg p-2 text-center">
                    <div class="text-lg font-black text-white">${totalValid}</div>
                    <div class="text-[10px] text-emerald-300">รายการต้องจัดส่ง</div>
                  </div>
                  <div class="bg-red-900/50 rounded-lg p-2 text-center border border-red-500/40">
                    <div class="text-lg font-black text-red-200">${totalCancelled}</div>
                    <div class="text-[10px] text-red-300">Blacklist ยกเลิก</div>
                  </div>
                </div>
                <div class="text-[11px] text-slate-300 space-y-0.5">${fileLines.map((l) => `<div>${escapeHtml(l)}</div>`).join('')}</div>
              `;
            }
            FastScanAudio.playSoftConfirm();
          } catch (err) {
            if (statusBox) {
              statusBox.className = 'p-3.5 rounded-xl bg-red-950/80 border border-red-500/60 text-red-200 text-xs';
              statusBox.textContent = `❌ อ่านไฟล์ไม่สำเร็จ: ${err.message || err}`;
            }
          } finally {
            fileInput.value = '';
          }
        });
      }
    }

    // -----------------------------------------------------------------------
    // EVENT BINDINGS & INIT
    // -----------------------------------------------------------------------
    loadSettings();
    loadLocalCaches();

    // Populate initial UI controls
    if ($('input-scanner-name')) {
      $('input-scanner-name').value = state.scannerName;
      $('input-scanner-name').addEventListener('change', (e) => {
        state.scannerName = (e.target.value || 'จุดโหลด 1').trim();
        saveSettings();
      });
    }

    const togglePhoto = $('toggle-auto-photo');
    if (togglePhoto) {
      togglePhoto.checked = state.autoCapturePhoto;
      togglePhoto.addEventListener('change', (e) => {
        state.autoCapturePhoto = e.target.checked;
        saveSettings();
        showMiniToast(state.autoCapturePhoto ? '📸 เปิดแคปรูปใบปะหน้าอัตโนมัติแล้ว' : 'ปิดแคปรูปอัตโนมัติแล้ว');
      });
    }

    const toggleVoice = $('toggle-thai-voice');
    if (toggleVoice) {
      toggleVoice.checked = FastScanAudio.isVoiceEnabled();
      toggleVoice.addEventListener('change', (e) => {
        FastScanAudio.setVoiceEnabled(e.target.checked);
        if (e.target.checked) FastScanAudio.speakThai('เปิดเสียงพูดภาษาไทยแล้ว');
      });
    }

    const toggleSound = $('toggle-beep-sound');
    if (toggleSound) {
      toggleSound.checked = FastScanAudio.isSoundEnabled();
      toggleSound.addEventListener('change', (e) => {
        FastScanAudio.setSoundEnabled(e.target.checked);
      });
    }

    // Mode switcher buttons
    if ($('btn-mode-camera')) $('btn-mode-camera').addEventListener('click', () => switchMode('camera'));
    if ($('btn-mode-gun')) $('btn-mode-gun').addEventListener('click', () => switchMode('gun'));

    // Camera controls
    if ($('btn-cam-power')) {
      $('btn-cam-power').addEventListener('click', async () => {
        if (FastScanCamera.isRunning()) await stopCameraUi();
        else await startCameraUi();
      });
    }

    if ($('btn-cam-torch')) {
      $('btn-cam-torch').addEventListener('click', async () => {
        const isOn = await FastScanCamera.toggleTorch();
        const btn = $('btn-cam-torch');
        if (btn) {
          btn.classList.toggle('bg-amber-400', isOn);
          btn.classList.toggle('text-slate-950', isOn);
          btn.classList.toggle('bg-black/60', !isOn);
          btn.classList.toggle('text-white', !isOn);
        }
      });
    }

    // HID Gun & Manual controls
    const gunInput = $('input-hid-gun');
    if (gunInput) {
      const submitGun = () => {
        const val = gunInput.value.trim();
        if (val) {
          gunInput.value = '';
          handleIncomingCode(val, state.hideMobileKeyboard ? 'gun' : 'manual');
        }
        refocusGunInputIfNeeded();
      };
      gunInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          submitGun();
        }
      });
      gunInput.addEventListener('paste', () => {
        setTimeout(() => {
          const val = gunInput.value.trim();
          if (val && (val.includes('\n') || val.includes('\r') || val.includes(','))) {
            submitGun();
          }
        }, 60);
      });
      if ($('btn-submit-gun')) $('btn-submit-gun').addEventListener('click', submitGun);
    }

    if ($('btn-toggle-softkb')) {
      $('btn-toggle-softkb').addEventListener('click', () => {
        state.hideMobileKeyboard = !state.hideMobileKeyboard;
        saveSettings();
        applyGunKeyboardMode();
        if (gunInput) {
          gunInput.blur();
          setTimeout(() => gunInput.focus(), 60);
        }
      });
    }

    // Global HID Keyboard Gun Listener (captures rapid hardware scanner keystrokes even outside input box)
    window.addEventListener('keydown', (e) => {
      const tag = (e.target && e.target.tagName) ? e.target.tagName.toUpperCase() : '';
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;

      // Allow Space/Enter to acknowledge RED alert or dismiss overlay
      if ((state.activeOverlayStatus === 'CANCELLED' || state.activeOverlayStatus === 'SUPERSEDED_PARENT') && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        dismissTrafficOverlay();
        return;
      }

      const now = Date.now();
      if (now - hidLastKeyTs > 120) hidBuffer = '';
      hidLastKeyTs = now;

      if (e.key === 'Enter') {
        if (hidBuffer.length >= 10) {
          e.preventDefault();
          const code = hidBuffer;
          hidBuffer = '';
          handleIncomingCode(code, 'gun');
        } else {
          hidBuffer = '';
        }
      } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        hidBuffer += e.key;
      }
    });

    // Quick Manual Entry button (works even from Camera Mode!)
    if ($('btn-quick-manual')) {
      $('btn-quick-manual').addEventListener('click', () => {
        const box = $('quick-manual-bar');
        if (!box) return;
        box.classList.toggle('hidden');
        if (!box.classList.contains('hidden')) {
          $('input-quick-manual')?.focus();
        }
      });
    }
    if ($('btn-submit-quick-manual') && $('input-quick-manual')) {
      const submitQuick = () => {
        const val = $('input-quick-manual').value.trim();
        if (val) {
          $('input-quick-manual').value = '';
          handleIncomingCode(val, 'manual');
        }
      };
      $('btn-submit-quick-manual').addEventListener('click', submitQuick);
      $('input-quick-manual').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); submitQuick(); }
      });
    }

    // Settings Modal
    if ($('btn-open-settings') && $('modal-fast-settings')) {
      $('btn-open-settings').addEventListener('click', () => $('modal-fast-settings').classList.remove('hidden'));
    }
    if ($('btn-close-settings') && $('modal-fast-settings')) {
      $('btn-close-settings').addEventListener('click', () => $('modal-fast-settings').classList.add('hidden'));
    }
    if ($('btn-close-photo-viewer') && $('modal-photo-viewer')) {
      $('btn-close-photo-viewer').addEventListener('click', () => $('modal-photo-viewer').classList.add('hidden'));
    }

    // Manual Sync button
    if ($('fs-sync-badge')) {
      $('fs-sync-badge').addEventListener('click', () => hydrateFromCloud(true));
    }

    // Bottom tabs
    document.querySelectorAll('.fs-bottom-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeBottomTab = btn.dataset.tab;
        renderBottomList();
      });
    });

    // Online / Offline listeners
    window.addEventListener('online', () => {
      state.isOnline = true;
      renderSyncBadge();
      showMiniToast('🌐 อินเทอร์เน็ตกลับมาแล้ว — กำลังซิงค์ข้อมูลขึ้น Cloud อัตโนมัติ...', 'emerald');
      flushOfflineQueue();
    });
    window.addEventListener('offline', () => {
      state.isOnline = false;
      renderSyncBadge();
      showMiniToast('📡 โหมดออฟไลน์ — ยังสแกนและเช็กกับ Cache ได้ต่อเนื่อง', 'amber');
    });

    // Realtime Multi-Device Sync (receives scans, orders, and blacklist from other devices instantly!)
    SyncService.init({
      onRemoteScan: (remoteScan) => {
        if (!remoteScan || !remoteScan.id) return;
        if (!state.scans7Days.some((s) => s.id === remoteScan.id)) {
          state.scans7Days.unshift(remoteScan);
          rebuildAndRender();
        }
      },
      onRemoteScans: (remoteScans) => {
        if (!Array.isArray(remoteScans)) return;
        const mergedToday = SyncService.mergeScansForDate(remoteScans, state.scans7Days.filter((s) => s.scanDate === state.today));
        const past = state.scans7Days.filter((s) => s.scanDate !== state.today);
        state.scans7Days = [...mergedToday, ...past];
        rebuildAndRender();
      },
      onRemoteOrders: (remoteOrders) => {
        if (!Array.isArray(remoteOrders)) return;
        const cancelledSet = new Set(state.blacklist.map((b) => normalizeTracking(b.cleanTracking || b.trackingId)).filter(Boolean));
        const mergedToday = SyncService.mergeOrdersForDate(remoteOrders.filter((o) => o.shipDate === state.today), state.orders7Days.filter((o) => o.shipDate === state.today), cancelledSet);
        const past = state.orders7Days.filter((o) => o.shipDate !== state.today);
        state.orders7Days = [...mergedToday, ...past];
        rebuildAndRender();
      },
      onRemoteBlacklist: (remoteBl) => {
        if (!Array.isArray(remoteBl)) return;
        state.blacklist = SyncService.mergeBlacklistArrays(state.blacklist, remoteBl);
        persistLocalCaches();
        rebuildAndRender();
        showMiniToast(`🛡️ อัปเดต Blacklist ยกเลิกล่าสุด (${state.blacklist.length} รายการ)`);
      },
      onRemotePairings: (remotePairings) => {
        if (!Array.isArray(remotePairings)) return;
        state.pairings = remotePairings;
        SyncService.saveLocalPairings(state.pairings, state.adminPin);
        rebuildAndRender();
        showMiniToast(`🔗 อัปเดตใบแยกชิ้นที่แอดมินจับคู่แล้ว (${state.pairings.length} ชุด)`, 'emerald');
      }
    });

    // -----------------------------------------------------------------------
    // ADMIN PAIR-LOCK MODAL (ANTI-FRAUD DUAL-SCAN PAIRING ON MOBILE)
    // -----------------------------------------------------------------------
    function setupAdminPairModal() {
      const modal = $('modal-admin-pair');
      const btnOpen = $('btn-open-admin-pair');
      const btnClose = $('btn-close-admin-pair');
      const pinGate = $('admin-pair-pin-gate');
      const workspace = $('admin-pair-workspace');
      const inputPin = $('input-admin-pair-pin');
      const btnUnlock = $('btn-unlock-admin-pair');
      const pinErr = $('admin-pair-pin-err');

      const inputParent = $('input-pair-parent');
      const parentInfo = $('pair-parent-info');
      const inputChild = $('input-pair-child');
      const btnAddChild = $('btn-pair-add-child');
      const childListEl = $('pair-children-list');
      const inputPhoto = $('input-pair-photo');
      const photoStatus = $('pair-photo-status');
      const btnSave = $('btn-pair-save');
      const msgBox = $('pair-msg-box');
      const existingListEl = $('pair-existing-list');

      let draftParent = '';
      let draftMatchingOrders = [];
      let draftChildren = [];
      let draftPhotoDataUrl = '';

      function showPairMsg(text, isErr = false) {
        if (!msgBox) return;
        msgBox.classList.remove('hidden');
        msgBox.className = isErr
          ? 'p-2.5 rounded-xl bg-red-950/80 border border-red-500 text-red-200 text-xs font-bold'
          : 'p-2.5 rounded-xl bg-emerald-950/80 border border-emerald-500 text-emerald-200 text-xs font-bold';
        msgBox.textContent = text;
      }

      function renderDraftChildren() {
        if (!childListEl) return;
        if (draftChildren.length === 0) {
          childListEl.innerHTML = '<div class="text-[11px] text-slate-500 text-center py-2">ยังไม่ได้สแกนใบแยกชิ้น (ยิงใบ 1/2 แล้วตามด้วย 2/2)</div>';
          return;
        }
        childListEl.innerHTML = draftChildren.map((c, idx) => `
          <div class="flex items-center justify-between bg-slate-950 px-3 py-2 rounded-lg border border-slate-700 text-xs font-mono">
            <span class="text-emerald-300 font-bold">กล่อง ${idx + 1}: ${escapeHtml(c)}</span>
            <button data-rm-child="${idx}" class="text-red-400 hover:text-red-300 text-xs font-sans font-bold">ลบ</button>
          </div>
        `).join('');
        childListEl.querySelectorAll('[data-rm-child]').forEach((b) => {
          b.addEventListener('click', () => {
            draftChildren.splice(parseInt(b.dataset.rmChild, 10), 1);
            renderDraftChildren();
          });
        });
      }

      function renderExistingPairings() {
        if (!existingListEl) return;
        if (!state.pairings || state.pairings.length === 0) {
          existingListEl.innerHTML = '<div class="text-[11px] text-slate-500 text-center py-3">ยังไม่มีรายการจับคู่ใบแยกชิ้น</div>';
          return;
        }
        existingListEl.innerHTML = state.pairings.slice(0, 20).map((p) => `
          <div class="bg-slate-950/90 p-2.5 rounded-xl border border-slate-800 space-y-1 text-xs">
            <div class="flex items-center justify-between gap-2">
              <span class="font-mono font-bold text-amber-300">เดิม: ${escapeHtml(p.parentTracking)}</span>
              <div class="flex items-center gap-1.5">
                ${p.hasEvidencePhoto ? `<button data-pair-photo="${escapeHtml(p.evidenceImageId || p.id)}" class="px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-300 text-[10px] font-bold">📸 รูป</button>` : ''}
                <button data-del-pair="${escapeHtml(p.parentTracking)}" class="px-1.5 py-0.5 rounded bg-red-500/20 text-red-300 text-[10px] font-bold">ยกเลิก</button>
              </div>
            </div>
            <div class="text-[11px] text-slate-300 truncate">${escapeHtml(p.sku || '-')} (${p.childTrackings.length} กล่อง · โดย ${escapeHtml(p.pairedBy || 'แอดมิน')})</div>
            <div class="flex flex-wrap gap-1">
              ${(p.childTrackings || []).map((c, i) => `<span class="font-mono text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">${i + 1}/${p.childTrackings.length}: ${escapeHtml(c)}</span>`).join('')}
            </div>
          </div>
        `).join('');

        existingListEl.querySelectorAll('[data-pair-photo]').forEach((b) => {
          b.addEventListener('click', () => openPhotoViewer(b.dataset.pairPhoto));
        });
        existingListEl.querySelectorAll('[data-del-pair]').forEach((b) => {
          b.addEventListener('click', async () => {
            const target = b.dataset.delPair;
            if (!confirm(`ยืนยันยกเลิกการจับคู่ของ ${target}?`)) return;
            const remaining = state.pairings.filter((x) => normalizeTracking(x.parentTracking) !== normalizeTracking(target));
            const res = await SyncService.pushSplitPairings(remaining, { replace: true, updatedBy: state.scannerName, adminPin: state.adminPin });
            state.pairings = res.pairings || remaining;
            rebuildAndRender();
            renderExistingPairings();
            showPairMsg(`ยกเลิกการจับคู่ ${target} เรียบร้อยแล้ว`);
          });
        });
      }

      function verifyParentInput() {
        const clean = normalizeTracking(inputParent?.value || '');
        draftParent = '';
        draftMatchingOrders = [];
        if (!clean) {
          if (parentInfo) parentInfo.innerHTML = '';
          return;
        }
        const isCancelled = Boolean(state.indexes.blacklistMap.get(clean) || state.indexes.cancelledOrderMap.get(clean));
        if (isCancelled) {
          if (parentInfo) parentInfo.innerHTML = '<div class="text-xs text-red-400 font-bold">🚫 ออเดอร์นี้ถูกยกเลิกแล้ว! ห้ามจับคู่เด็ดขาด</div>';
          return;
        }
        const matches = state.orders7Days.filter((o) => o && !o.isCancelled && normalizeTracking(o.cleanTracking || o.trackingId) === clean);
        if (matches.length === 0) {
          if (parentInfo) parentInfo.innerHTML = '<div class="text-xs text-amber-400 font-bold">⚠️ ไม่พบเลขพัสดุเดิมนี้ในรายการคำสั่งซื้อ 7 วันล่าสุด</div>';
          return;
        }
        draftParent = clean;
        draftMatchingOrders = matches;
        const maxBoxes = SplitPairingService.computeMaxSplitBoxes(matches);
        const ord = matches[0];
        if (parentInfo) {
          parentInfo.innerHTML = `
            <div class="p-2.5 rounded-xl bg-emerald-950/60 border border-emerald-500/40 text-xs space-y-0.5">
              <div class="font-bold text-emerald-300">✅ พบออเดอร์จริง: ${escapeHtml(ord.orderId || clean)}</div>
              <div class="text-white font-semibold">${escapeHtml(ord.sku || '-')} (จำนวน ${ord.qty || 1} ชิ้น)</div>
              <div class="text-[11px] text-amber-300 font-bold">🔒 โควต้ากันโกง: ผูกใบแยกชิ้นได้สูงสุด ${maxBoxes} กล่อง</div>
            </div>
          `;
        }
        if (inputChild) inputChild.focus();
      }

      function addChildBarcode() {
        const raw = (inputChild?.value || '').trim();
        if (!raw) return;
        const clean = normalizeTracking(raw);
        if (inputChild) inputChild.value = '';
        if (!clean || clean.length < 10) {
          showPairMsg('เลขใบแยกชิ้นสั้นเกินไป', true);
          return;
        }
        if (draftChildren.includes(clean)) {
          showPairMsg('เลขนี้ถูกเพิ่มไปแล้ว', true);
          return;
        }
        draftChildren.push(clean);
        renderDraftChildren();
        if (msgBox) msgBox.classList.add('hidden');
      }

      if (btnOpen && modal) {
        btnOpen.addEventListener('click', () => {
          FastScanCamera.setPaused(true);
          modal.classList.remove('hidden');
          if (state.adminUnlocked) {
            if (pinGate) pinGate.classList.add('hidden');
            if (workspace) workspace.classList.remove('hidden');
            renderDraftChildren();
            renderExistingPairings();
            setTimeout(() => inputParent?.focus(), 100);
          } else {
            if (pinGate) pinGate.classList.remove('hidden');
            if (workspace) workspace.classList.add('hidden');
            if (pinErr) pinErr.classList.add('hidden');
            if (inputPin) { inputPin.value = ''; setTimeout(() => inputPin.focus(), 100); }
          }
        });
      }

      if (btnClose && modal) {
        btnClose.addEventListener('click', () => {
          modal.classList.add('hidden');
          FastScanCamera.setPaused(false);
        });
      }

      if (btnUnlock && inputPin) {
        const tryUnlock = () => {
          if (inputPin.value.trim() === String(state.adminPin || '1973')) {
            state.adminUnlocked = true;
            if (pinGate) pinGate.classList.add('hidden');
            if (workspace) workspace.classList.remove('hidden');
            renderDraftChildren();
            renderExistingPairings();
            setTimeout(() => inputParent?.focus(), 100);
          } else {
            if (pinErr) {
              pinErr.textContent = '❌ รหัส PIN แอดมินไม่ถูกต้อง';
              pinErr.classList.remove('hidden');
            }
          }
        };
        btnUnlock.addEventListener('click', tryUnlock);
        inputPin.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); tryUnlock(); } });
      }

      if (inputParent) {
        inputParent.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); verifyParentInput(); } });
        inputParent.addEventListener('blur', verifyParentInput);
      }

      if (btnAddChild) btnAddChild.addEventListener('click', addChildBarcode);
      if (inputChild) {
        inputChild.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addChildBarcode(); } });
      }

      if (inputPhoto) {
        inputPhoto.addEventListener('change', (e) => {
          const file = e.target.files && e.target.files[0];
          if (!file) return;
          const reader = new FileReader();
          reader.onload = () => {
            const img = new Image();
            img.onload = () => {
              const ratio = Math.min(1, 960 / img.width);
              const canvas = document.createElement('canvas');
              canvas.width = Math.max(1, Math.round(img.width * ratio));
              canvas.height = Math.max(1, Math.round(img.height * ratio));
              canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
              draftPhotoDataUrl = canvas.toDataURL('image/jpeg', 0.65);
              if (photoStatus) photoStatus.textContent = '📸 แนบรูปหลักฐานใบแยกชิ้นเรียบร้อย';
            };
            img.src = reader.result;
          };
          reader.readAsDataURL(file);
        });
      }

      if (btnSave) {
        btnSave.addEventListener('click', async () => {
          verifyParentInput();
          const isCancelled = Boolean(draftParent && (state.indexes.blacklistMap.get(draftParent) || state.indexes.cancelledOrderMap.get(draftParent)));
          const check = SplitPairingService.validatePairing({
            parentTracking: draftParent,
            childTrackings: draftChildren,
            matchingOrders: draftMatchingOrders,
            existingPairings: state.pairings,
            isParentCancelled: isCancelled
          });
          if (!check.ok) {
            FastScanAudio.playNotFound();
            showPairMsg(check.error, true);
            return;
          }

          const ord = draftMatchingOrders[0];
          const pairId = 'PAIR-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6);
          const hasPhoto = Boolean(draftPhotoDataUrl);
          if (hasPhoto) {
            await SyncService.saveEvidenceImage(pairId, draftPhotoDataUrl, {
              trackingId: check.cleanParent,
              orderId: ord.orderId || '',
              scanDate: state.today
            });
          }

          const entry = {
            id: pairId,
            parentTracking: check.cleanParent,
            rawParentTracking: ord.trackingId || check.cleanParent,
            orderId: ord.orderId || '',
            sku: ord.sku || '',
            platform: ord.platform || 'Shopee',
            carrier: 'BEST Express',
            shipDate: ord.shipDate || state.today,
            expectedQty: check.maxBoxes,
            childTrackings: check.cleanChildren,
            groupSignature: check.groupSignature || '',
            pairedBy: state.scannerName || 'แอดมิน',
            pairedAt: new Date().toISOString(),
            hasEvidencePhoto: hasPhoto,
            evidenceImageId: hasPhoto ? pairId : ''
          };

          const res = await SyncService.pushSplitPairings([entry], { updatedBy: state.scannerName, adminPin: state.adminPin });
          state.pairings = res.pairings || SplitPairingService.mergePairings(state.pairings, [entry]);
          draftParent = '';
          draftMatchingOrders = [];
          draftChildren = [];
          draftPhotoDataUrl = '';
          if (inputParent) inputParent.value = '';
          if (parentInfo) parentInfo.innerHTML = '';
          if (photoStatus) photoStatus.textContent = 'ยังไม่ได้แนบรูป (แนะนำให้ถ่ายให้เห็นบรรทัด "หมายเหตุ")';
          if (inputPhoto) inputPhoto.value = '';
          renderDraftChildren();
          renderExistingPairings();
          rebuildAndRender();
          FastScanAudio.playSoftConfirm();
          showPairMsg(`✅ จับคู่สำเร็จ! ${entry.parentTracking} → ${entry.childTrackings.length} กล่อง (ซิงค์ไปยังทุกเครื่องแล้ว)`);
        });
      }
    }

    setupImportModal();
    setupAdminPairModal();
    rebuildAndRender();

    // Hydrate 7-day data & Blacklist from Supabase immediately
    hydrateFromCloud(false);

    // Periodic background cloud refresh & offline retry (every 25s)
    setInterval(() => {
      if (navigator.onLine) {
        if (state.offlineQueue.length > 0) flushOfflineQueue();
        else hydrateFromCloud(false);
      }
    }, 25000);

    // Register PWA Service Worker
    if ('serviceWorker' in navigator && location.protocol !== 'file:') {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }

    // Launch initial mode (Camera on mobile, or saved preference)
    switchMode(state.mode);
    if (typeof lucide !== 'undefined') lucide.createIcons();
  }
})(typeof window !== 'undefined' ? window : globalThis);
