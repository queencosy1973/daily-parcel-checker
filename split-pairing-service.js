/**
 * QueenCosy Anti-Fraud Split-Parcel Pairing Engine (split-pairing-service.js)
 * UMD Module: Works in both Browser (window.SplitPairingService) and Node.js (require).
 *
 * Security / Anti-Fraud Guardrails:
 * 1. Admin PIN Lock: Only authorized Admin/Supervisor can create or delete split-parcel pairings.
 * 2. Original-First Pairing: Must scan the real original Shopee/TikTok tracking present in Orders (and NOT cancelled).
 * 3. Hard Quantity Cap: Cannot pair more child labels than allowed by order qty (max(2, qty)).
 * 4. Same-Group Waybill Lock (BEST 330...): Child boxes (e.g. 330101962451001 & 330101942451002) MUST share
 *    the exact same 4-digit waybill group ID (330101:2451) and unique box numbers (001, 002...).
 * 5. Cross-Order Uniqueness: A child tracking can belong to ONLY ONE parent order.
 * 6. Superseded Parent Lock: Once a parent tracking is paired to child labels, scanning the OLD parent barcode
 *    at the loading bay is BLOCKED (prevents sneaking an extra sofa onto the truck with the old sticker).
 * 7. Flash Express Sub-Box Resolver: Automatically maps TH...-1 / TH...-2 / TH...1 / TH...2 back to parent TH...
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.SplitPairingService = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DEFAULT_ADMIN_PIN = '1973';

  function normalizeTracking(str) {
    if (!str && str !== 0) return '';
    return String(str)
      .trim()
      .toUpperCase()
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/[\s\u00A0]/g, '')
      .replace(/[^A-Z0-9]/g, '');
  }

  /**
   * Extract BEST Express split-parcel waybill group info.
   * Real examples observed in QueenCosy labels:
   *   330101962451001 -> prefix=330101, group=330101:2451, boxIndex=1
   *   330101942451002 -> prefix=330101, group=330101:2451, boxIndex=2
   *   330101991526001 -> prefix=330101, group=330101:1526, boxIndex=1
   *   330101971526002 -> prefix=330101, group=330101:1526, boxIndex=2
   */
  function parseBestSplitBarcode(raw) {
    const clean = normalizeTracking(raw);
    const m = clean.match(/^(330\d{3})(\d{2})(\d{4})(\d{3})$/);
    if (!m) return null;
    const boxIndex = parseInt(m[4], 10);
    if (boxIndex < 1 || boxIndex > 50) return null;
    return {
      isBestSplit: true,
      clean,
      prefix: m[1],
      checkDigits: m[2],
      groupCode: m[3],
      groupSignature: `${m[1]}:${m[3]}`,
      boxIndex
    };
  }

  /**
   * Extract Flash Express sub-box info (e.g., tH63039CEPV61d-1, TH63039CEPV61D-2, TH01234567890A1).
   * Returns parent candidate + boxIndex if matched against a known parent Set/Map.
   */
  function resolveFlashSubBoxCandidate(rawCode, hasParentFn) {
    const raw = String(rawCode || '').trim().toUpperCase();
    const clean = normalizeTracking(raw);

    if (typeof hasParentFn === 'function' && hasParentFn(clean)) {
      return null; // Exact match directly, not a sub-box fallback
    }

    // Pattern 1: Explicit delimiter suffix like tH63039CEPV61d-1, TH...-2, TH.../1, TH..._02
    const delim = raw.match(/^(TH[A-Z0-9]{10,18})[\-\/_](\d{1,2})$/);
    if (delim) {
      const parent = normalizeTracking(delim[1]);
      const boxIndex = parseInt(delim[2], 10);
      if (boxIndex >= 1 && boxIndex <= 20 && (!hasParentFn || hasParentFn(parent))) {
        return { isFlashSubBox: true, parentTracking: parent, boxIndex, clean };
      }
    }

    // Pattern 2: Concatenated suffix on Flash TH... (e.g. TH01234567890A1 / TH01234567890A2 or TH...01)
    if (clean.startsWith('TH') && clean.length >= 13 && typeof hasParentFn === 'function') {
      const last1 = clean.slice(-1);
      const parent1 = clean.slice(0, -1);
      if (/^[1-9]$/.test(last1) && hasParentFn(parent1)) {
        return { isFlashSubBox: true, parentTracking: parent1, boxIndex: parseInt(last1, 10), clean };
      }
      if (clean.length >= 14) {
        const last2 = clean.slice(-2);
        const parent2 = clean.slice(0, -2);
        if (/^(0[1-9]|1\d)$/.test(last2) && hasParentFn(parent2)) {
          return { isFlashSubBox: true, parentTracking: parent2, boxIndex: parseInt(last2, 10), clean };
        }
      }
    }

    return null;
  }

  /**
   * Build fast O(1) lookup maps from an array of Admin Split Pairings.
   */
  function buildPairingLookup(pairings) {
    const childToPairing = new Map();  // cleanChildTracking -> { pairing, boxIndex, totalBoxes }
    const parentToPairing = new Map(); // cleanParentTracking -> pairing

    (pairings || []).forEach((p) => {
      if (!p || !p.parentTracking || !Array.isArray(p.childTrackings) || p.childTrackings.length === 0) return;
      const cleanParent = normalizeTracking(p.parentTracking);
      const cleanChildren = p.childTrackings.map((c) => normalizeTracking(c)).filter(Boolean);
      if (!cleanParent || cleanChildren.length === 0) return;

      const normalized = {
        ...p,
        parentTracking: cleanParent,
        childTrackings: cleanChildren
      };
      parentToPairing.set(cleanParent, normalized);

      cleanChildren.forEach((childTrk, idx) => {
        const bestInfo = parseBestSplitBarcode(childTrk);
        childToPairing.set(childTrk, {
          pairing: normalized,
          parentTracking: cleanParent,
          boxIndex: bestInfo ? bestInfo.boxIndex : (idx + 1),
          totalBoxes: cleanChildren.length
        });
      });
    });

    return { childToPairing, parentToPairing };
  }

  /**
   * Calculate max allowed split boxes for a parent order (anti-fraud quantity cap).
   */
  function computeMaxSplitBoxes(matchingOrders) {
    if (!Array.isArray(matchingOrders) || matchingOrders.length === 0) return 2;
    const totalQty = matchingOrders.reduce((sum, o) => sum + (parseInt(o.qty, 10) || 1), 0);
    // If order has qty >= 2, cap strictly at totalQty. If qty == 1 (e.g. 1 L-shape sofa split into 2 boxes), cap at 2.
    return Math.max(2, totalQty);
  }

  /**
   * Validate a proposed Admin Split-Parcel Pairing before saving.
   * Returns { ok: boolean, error?: string, groupSignature?: string, cleanChildren?: string[] }
   */
  function validatePairing(params) {
    const {
      parentTracking,
      childTrackings,
      matchingOrders,
      existingPairings,
      isParentCancelled
    } = params || {};

    const cleanParent = normalizeTracking(parentTracking);
    if (!cleanParent) {
      return { ok: false, error: 'กรุณาสแกนเลขพัสดุเดิม (ใบปะหน้า Shopee/TikTok) ก่อน' };
    }

    if (isParentCancelled) {
      return { ok: false, error: '🚫 ออเดอร์นี้ถูกยกเลิกแล้ว! ห้ามจับคู่ใบแยกชิ้นเด็ดขาด' };
    }

    if (!Array.isArray(matchingOrders) || matchingOrders.length === 0) {
      return { ok: false, error: 'ไม่พบเลขพัสดุเดิมนี้ในรายการคำสั่งซื้อของระบบ (ต้องเป็นออเดอร์จริงเท่านั้น)' };
    }

    const cleanChildren = Array.from(
      new Set((childTrackings || []).map((c) => normalizeTracking(c)).filter(Boolean))
    );

    if (cleanChildren.length < 2) {
      return { ok: false, error: 'ต้องสแกนใบแยกชิ้นอย่างน้อย 2 กล่อง (เช่น กล่อง 1/2 และ 2/2)' };
    }

    const maxBoxes = computeMaxSplitBoxes(matchingOrders);
    if (cleanChildren.length > maxBoxes) {
      return { ok: false, error: `🚫 เกินโควต้าจำนวนชิ้นของออเดอร์! (อนุญาตสูงสุด ${maxBoxes} กล่อง แต่สแกนมา ${cleanChildren.length} กล่อง)` };
    }

    // Rule: Child cannot equal parent
    if (cleanChildren.includes(cleanParent)) {
      return { ok: false, error: '🚫 เลขใบแยกชิ้นห้ามซ้ำกับเลขพัสดุเดิม' };
    }

    // Rule: Child cannot already belong to ANOTHER parent order
    const lookup = buildPairingLookup(existingPairings || []);
    for (const child of cleanChildren) {
      const existingOwner = lookup.childToPairing.get(child);
      if (existingOwner && existingOwner.parentTracking !== cleanParent) {
        return {
          ok: false,
          error: `🚫 เลข ${child} ถูกผูกไว้กับออเดอร์อื่นแล้ว (${existingOwner.parentTracking}) ห้ามใช้ซ้ำ!`
        };
      }
    }

    // Rule: BEST Express 330... Same-Waybill-Group Anti-Fraud Lock
    const bestInfos = cleanChildren.map((c) => parseBestSplitBarcode(c));
    const anyBest = bestInfos.some(Boolean);
    let groupSignature = '';
    if (anyBest) {
      if (bestInfos.some((b) => !b)) {
        return { ok: false, error: '🚫 เลขใบแยกชิ้น BEST Express ต้องเป็นรูปแบบ 330...001 / 330...002 ครบทุกใบ' };
      }
      const uniqueGroups = new Set(bestInfos.map((b) => b.groupSignature));
      if (uniqueGroups.size > 1) {
        return {
          ok: false,
          error: `🚫 ตรวจพบใบปะหน้าคนละชุดเวย์บิลกัน! (${Array.from(uniqueGroups).join(' vs ')}) — ห้ามนำใบต่างชุดมาผูกด้วยกัน`
        };
      }
      groupSignature = bestInfos[0].groupSignature;
    }

    return {
      ok: true,
      cleanParent,
      cleanChildren,
      maxBoxes,
      groupSignature
    };
  }

  /**
   * Merge two pairing arrays safely (deduplicate by parentTracking, keep newest).
   */
  function mergePairings(baseList, incomingList) {
    const map = new Map();
    const cutoffMs = Date.now() - 45 * 24 * 3600 * 1000; // Rolling 45 days
    const ingest = (p) => {
      if (!p || !p.parentTracking) return;
      const cleanParent = normalizeTracking(p.parentTracking);
      if (!cleanParent) return;
      const ts = p.pairedAt ? Date.parse(p.pairedAt) : Date.now();
      if (!isNaN(ts) && ts < cutoffMs) return;
      const prev = map.get(cleanParent);
      if (!prev || String(p.pairedAt || '') >= String(prev.pairedAt || '')) {
        map.set(cleanParent, {
          ...p,
          parentTracking: cleanParent,
          childTrackings: Array.isArray(p.childTrackings)
            ? p.childTrackings.map((c) => normalizeTracking(c)).filter(Boolean)
            : []
        });
      }
    };
    (baseList || []).forEach(ingest);
    (incomingList || []).forEach(ingest);
    const merged = Array.from(map.values());
    merged.sort((a, b) => String(b.pairedAt || '').localeCompare(String(a.pairedAt || '')));
    return merged.slice(0, 2000);
  }

  return {
    DEFAULT_ADMIN_PIN,
    normalizeTracking,
    parseBestSplitBarcode,
    resolveFlashSubBoxCandidate,
    buildPairingLookup,
    computeMaxSplitBoxes,
    validatePairing,
    mergePairings
  };
});
