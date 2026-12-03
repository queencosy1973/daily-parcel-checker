/**
 * QueenCosy Fast Scan - 1-Click Order & Cancelled Blacklist Importer
 * Supports TikTok Shop (CSV/XLSX) and Shopee (XLSX) "All Orders" exports.
 * Uses SheetJS with { raw: true } to prevent DD/MM/YYYY date swapping and scientific notation corruption.
 * Automatically separates rows into:
 *   1) validOrders (ที่จะจัดส่ง / ที่ต้องจัดส่ง / จัดส่งแล้ว / To Ship / Shipped / Completed)
 *   2) cancelledOrders (ยกเลิกแล้ว / Cancelled / ยังไม่ชำระ / Unpaid / คำขอยกเลิก / Void)
 */
const FastScanImport = (function () {
  'use strict';

  function normalizeTracking(str) {
    if (!str && str !== 0) return '';
    return String(str)
      .replace(/[\s\u00A0\u200B-\u200D\uFEFF]/g, '')
      .toUpperCase();
  }

  function detectCarrier(rawTracking, explicitCarrier) {
    const exp = String(explicitCarrier || '').trim();
    if (exp && !/^\d+$/.test(exp) && !exp.startsWith('Qs-') && exp !== '1') {
      if (/flash/i.test(exp)) return 'Flash Express';
      if (/best/i.test(exp)) return 'BEST Express';
      if (/spx|shopee\s*xpress/i.test(exp)) return 'SPX Express';
      if (/j&t|jnt/i.test(exp)) return 'J&T Express';
      if (/kerry|kex/i.test(exp)) return 'KEX Express';
      if (/lex|lazada/i.test(exp)) return 'LEX Express';
      if (/thai\s*post|ems|ไปรษณีย์/i.test(exp)) return 'ไปรษณีย์ไทย';
      return exp;
    }
    const clean = normalizeTracking(rawTracking);
    if (!clean) return 'ไม่ระบุขนส่ง';
    if (/^SPXTH/i.test(clean)) return 'SPX Express';
    if (/^(THT|TH\d{10,}|TH[A-Z0-9]{8,})/i.test(clean)) return 'Flash Express';
    if (/^66\d{12,14}$/.test(clean)) return 'BEST Express';
    if (/^(KEX|KER|SDOF|SHP)/i.test(clean)) return 'KEX Express';
    if (/^(JNT|TIK)/i.test(clean) || /^(82|83|86|61|78)\d{10,12}$/.test(clean)) return 'J&T Express';
    if (/^(LEX|THMP)/i.test(clean)) return 'LEX Express';
    if (/^[ERCL][A-Z]\d{9}TH$/i.test(clean)) return 'ไปรษณีย์ไทย';
    return 'ขนส่งทั่วไป';
  }

  function detectPlatform(filename, headers, orderId, carrier) {
    const fn = String(filename || '').toLowerCase();
    const hdrStr = (headers || []).join(' ').toLowerCase();
    const ord = String(orderId || '').trim();
    const car = String(carrier || '').toLowerCase();

    if (fn.includes('shopee') || hdrStr.includes('หมายเลขคำสั่งซื้อ') || hdrStr.includes('ชื่อผู้ใช้ (ผู้ซื้อ)') || hdrStr.includes('เลขอ้างอิง sku')) {
      return 'Shopee';
    }
    if (fn.includes('tiktok') || hdrStr.includes('order substatus') || hdrStr.includes('seller sku') || hdrStr.includes('shipping provider name') || hdrStr.includes('cancelation/return type')) {
      return 'TikTok';
    }
    if (fn.includes('lazada') || hdrStr.includes('orderitem')) {
      return 'Lazada';
    }
    if (/^57\d{16,}$/.test(ord) || /^\d{18,}$/.test(ord)) return 'TikTok';
    if (/^2\d{5}[A-Z0-9]{8}$/i.test(ord) || car.includes('spx') || car.includes('shopee')) return 'Shopee';
    return 'ทั่วไป';
  }

  function extractDateFromFilename(filename) {
    if (!filename) return '';
    const str = String(filename);

    // Match YYYY-MM-DD or YYYY.MM.DD
    const iso = str.match(/(20\d{2}|25\d{2})[\.\-_](\d{1,2})[\.\-_](\d{1,2})/);
    if (iso) {
      let y = parseInt(iso[1], 10);
      if (y > 2400) y -= 543;
      const m = parseInt(iso[2], 10);
      const d = parseInt(iso[3], 10);
      if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
        return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      }
    }

    // Match DD.MM.YY or DD-MM-YYYY (supports Thai พ.ศ. 69 -> 2026)
    const dmy = str.match(/(?<!\d)(\d{1,2})[\.\-_](\d{1,2})[\.\-_](\d{2,4})(?!\d)/);
    if (dmy) {
      const d = parseInt(dmy[1], 10);
      const m = parseInt(dmy[2], 10);
      let y = parseInt(dmy[3], 10);
      if (y > 2400) y -= 543;
      else if (y >= 60 && y <= 99) y = y + 2500 - 543;
      else if (y < 60) y += 2000;
      if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
        return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      }
    }
    return '';
  }

  /**
   * Parse DD/MM/YYYY, YYYY-MM-DD, or Excel serial date strictly without US MM/DD swapping.
   */
  function parseRawDate(cellVal) {
    if (cellVal === null || cellVal === undefined || cellVal === '') return '';
    if (typeof cellVal === 'number' && cellVal > 25000 && cellVal < 70000 && typeof XLSX !== 'undefined' && XLSX.SSF) {
      try {
        const d = XLSX.SSF.parse_date_code(cellVal);
        if (d && d.y) {
          let y = d.y;
          if (y > 2400) y -= 543;
          return `${y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}`;
        }
      } catch (e) {}
    }
    const str = String(cellVal).trim();
    if (!str) return '';

    // YYYY-MM-DD or YYYY/MM/DD
    const ym = str.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
    if (ym) {
      let y = parseInt(ym[1], 10);
      if (y > 2400) y -= 543;
      return `${y}-${String(ym[2]).padStart(2, '0')}-${String(ym[3]).padStart(2, '0')}`;
    }

    // Strictly DD/MM/YYYY or DD-MM-YYYY (Thailand / TikTok / Shopee standard)
    const dm = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})/);
    if (dm) {
      const d = parseInt(dm[1], 10);
      const m = parseInt(dm[2], 10);
      let y = parseInt(dm[3], 10);
      if (y > 2400) y -= 543;
      else if (y >= 60 && y <= 99) y = y + 2500 - 543;
      else if (y < 60) y += 2000;
      if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
        return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      }
    }
    return '';
  }

  /**
   * Convert a raw cell (especially large integer tracking/order IDs) to exact string without scientific notation.
   */
  function rawCellToString(val) {
    if (val === null || val === undefined) return '';
    if (typeof val === 'number') {
      if (Number.isInteger(val)) return val.toFixed(0);
      return String(val);
    }
    return String(val).trim();
  }

  /**
   * Classify order status into 'CANCELLED' (Blacklist) or 'VALID' (To Ship / Shipped)
   */
  function classifyOrderStatus(rawStatus, rawSubStatus = '', rawCancelReason = '') {
    const combined = `${rawStatus || ''} ${rawSubStatus || ''}`.trim().toLowerCase();
    const reason = String(rawCancelReason || '').trim();

    if (!combined && !reason) return 'VALID';

    // Blacklist keywords (Cancelled / Unpaid / Void / Return-Refund)
    const cancelKeywords = [
      'ยกเลิก',
      'cancel',
      'ยังไม่ชำระ',
      'รอการชำระ',
      'รอชำระ',
      'unpaid',
      'void',
      'invalid',
      'คืนเงิน',
      'คืนสินค้า',
      'refund',
      'failed'
    ];
    if (cancelKeywords.some((kw) => combined.includes(kw))) {
      return 'CANCELLED';
    }

    // Valid keywords (To Ship / Shipped / Completed)
    const validKeywords = [
      'ที่จะจัดส่ง',
      'ที่ต้องจัดส่ง',
      'จัดส่งแล้ว',
      'สำเร็จแล้ว',
      'กำลังจัดส่ง',
      'รอขนส่ง',
      'to ship',
      'shipped',
      'awaiting',
      'in transit',
      'delivered',
      'completed',
      'ready to ship',
      'processing'
    ];
    if (validKeywords.some((kw) => combined.includes(kw))) {
      return 'VALID';
    }

    // If there is an explicit cancel reason and status isn't explicitly valid
    if (reason && !combined) return 'CANCELLED';

    return 'VALID';
  }

  function resolveColumns(headerRow) {
    if (!headerRow) return null;
    const headers = [];
    for (let i = 0; i < headerRow.length; i++) {
      headers.push(String(headerRow[i] ?? '').trim().toLowerCase().replace(/[\*\_\-]/g, ' '));
    }

    const findCol = (patterns, excludes = []) => {
      for (const p of patterns) {
        const idx = headers.findIndex((h) => h && !excludes.some((ex) => h.includes(ex)) && h === p);
        if (idx !== -1) return idx;
      }
      for (const p of patterns) {
        const idx = headers.findIndex((h) => h && !excludes.some((ex) => h.includes(ex)) && h.includes(p));
        if (idx !== -1) return idx;
      }
      return -1;
    };

    const idxTrack = findCol(
      ['หมายเลขติดตามพัสดุ', 'tracking id', 'tracking number', 'tracking no', 'เลขติดตามพัสดุ', 'เลขพัสดุ', 'หมายเลขพัสดุ', 'tracking', 'waybill'],
      ['วัน', 'date', 'เวลา', 'time']
    );
    const idxOrder = findCol(
      ['หมายเลขคำสั่งซื้อ', 'order id', 'รหัสคำสั่งซื้อ', 'order number', 'order no', 'คำสั่งซื้อ', 'เลขออเดอร์', 'order sn'],
      ['วัน', 'date', 'เวลา', 'time', 'สถานะ', 'status', 'tracking', 'พัสดุ', 'substatus']
    );
    const idxStatus = findCol(
      ['สถานะการสั่งซื้อ', 'สถานะคำสั่งซื้อ', 'order status', 'สถานะ', 'status'],
      ['วัน', 'date', 'เวลา', 'time', 'ขนส่ง', 'tracking', 'carrier', 'delivery', 'substatus', 'การคืน']
    );
    const idxSubStatus = findCol(
      ['order substatus', 'substatus', 'สถานะย่อย', 'cancelation/return type', 'สถานะการคืนเงิน']
    );
    const idxCancelReason = findCol(
      ['เหตุผลการยกเลิก', 'cancel reason', 'cancellation reason', 'เหตุผลในการยกเลิก']
    );
    const idxDate = findCol(
      ['วันที่คาดว่าจะทำการจัดส่งสินค้า', 'วันที่ต้องส่ง', 'วันที่จัดส่ง', 'ship date', 'shipping date', 'วันที่นัดรับ', 'วันส่งของ'],
      ['created', 'สร้าง', 'paid', 'ชำระ', 'rts', 'ready to ship', 'time', 'เวลา']
    );
    let idxSku = findCol([
      'seller sku', 'เลขอ้างอิง sku (sku reference no.)', 'เลขอ้างอิง sku', 'sku reference no', 'รหัสสินค้าผู้ขาย'
    ]);
    if (idxSku === -1) {
      idxSku = findCol(
        ['สินค้า (sku)', 'รหัสสินค้า', 'ชื่อสินค้า', 'product name', 'sku'],
        ['วัน', 'date', 'เวลา', 'time', 'quantity', 'จำนวน', 'sku id']
      );
    }
    const idxVariation = findCol(['ชื่อตัวเลือก', 'variation', 'ตัวเลือก', 'option']);
    const idxQty = findCol(
      ['จำนวน', 'quantity', 'qty', 'จำนวนสินค้า'],
      ['return', 'คืน', 'ยกเลิก', 'cancel']
    );
    const idxCarrier = findCol(
      ['shipping provider name', 'shipping provider', 'ผู้ให้บริการจัดส่ง', 'บริษัทขนส่ง', 'ขนส่ง', 'ตัวเลือกการจัดส่ง', 'carrier', 'courier'],
      ['วัน', 'date', 'เวลา', 'time']
    );

    return {
      headers,
      idxTrack,
      idxOrder,
      idxStatus,
      idxSubStatus,
      idxCancelReason,
      idxDate,
      idxSku,
      idxVariation,
      idxQty,
      idxCarrier
    };
  }

  function parseRowsToBuckets(rows, options = {}) {
    const filename = options.filename || '';
    const defaultDate = options.targetDate || SyncService.getThailandTodayString();

    if (!Array.isArray(rows) || rows.length === 0) {
      return { validOrders: [], cancelledOrders: [], platform: 'ทั่วไป', detectedDate: defaultDate, skippedRows: 0 };
    }

    let headerRowIdx = -1;
    let cols = null;
    let maxScore = 0;

    for (let r = 0; r < Math.min(12, rows.length); r++) {
      const candidate = resolveColumns(rows[r]);
      if (!candidate) continue;
      let score = 0;
      if (candidate.idxOrder !== -1) score += 2;
      if (candidate.idxTrack !== -1) score += 2;
      if (candidate.idxStatus !== -1) score += 1;
      if (candidate.idxSku !== -1) score += 1;
      if (candidate.idxQty !== -1) score += 1;
      if (candidate.idxCarrier !== -1) score += 1;
      if (score >= 3 && score > maxScore) {
        maxScore = score;
        headerRowIdx = r;
        cols = candidate;
      }
    }

    if (!cols) {
      return { validOrders: [], cancelledOrders: [], platform: 'ทั่วไป', detectedDate: defaultDate, skippedRows: rows.length };
    }

    const detectedDate = extractDateFromFilename(filename) || defaultDate;
    const validOrders = [];
    const cancelledOrders = [];
    let skippedRows = 0;
    const now = Date.now();
    const nowIso = new Date().toISOString();

    for (let r = headerRowIdx + 1; r < rows.length; r++) {
      const row = rows[r];
      if (!row) continue;

      let rawOrder = cols.idxOrder !== -1 ? rawCellToString(row[cols.idxOrder]) : '';
      let rawTrack = cols.idxTrack !== -1 ? rawCellToString(row[cols.idxTrack]) : '';
      let rawStatus = cols.idxStatus !== -1 ? rawCellToString(row[cols.idxStatus]) : '';
      let rawSubStatus = cols.idxSubStatus !== -1 ? rawCellToString(row[cols.idxSubStatus]) : '';
      let rawCancelReason = cols.idxCancelReason !== -1 ? rawCellToString(row[cols.idxCancelReason]) : '';
      let rawDate = cols.idxDate !== -1 ? row[cols.idxDate] : '';
      let rawSku = cols.idxSku !== -1 ? rawCellToString(row[cols.idxSku]) : '';
      let rawVar = cols.idxVariation !== -1 ? rawCellToString(row[cols.idxVariation]) : '';
      let rawCarrier = cols.idxCarrier !== -1 ? rawCellToString(row[cols.idxCarrier]) : '';

      if (!rawOrder && !rawTrack && !rawSku) continue;

      // Skip TikTok template description row (Row 2 instructions)
      const lowerOrd = rawOrder.toLowerCase();
      const lowerTrk = rawTrack.toLowerCase();
      if (
        lowerOrd.includes('unique order id') ||
        lowerOrd.includes('platform unique') ||
        lowerTrk.includes("the order's tracking") ||
        lowerTrk.includes('tracking number.')
      ) {
        skippedRows++;
        continue;
      }

      // Clean SKU + Variation
      let finalSku = rawSku;
      if (rawVar && finalSku && !finalSku.includes(rawVar)) {
        finalSku = `${finalSku} [${rawVar}]`;
      } else if (rawVar && !finalSku) {
        finalSku = rawVar;
      }
      if (!finalSku) finalSku = 'โซฟา/สินค้า QueenCosy';

      let qty = 1;
      if (cols.idxQty !== -1 && row[cols.idxQty] !== undefined && row[cols.idxQty] !== '') {
        const parsedQty = parseInt(String(row[cols.idxQty]).replace(/[^0-9]/g, ''), 10);
        if (!isNaN(parsedQty) && parsedQty > 0) qty = parsedQty;
      }

      const cleanTrk = normalizeTracking(rawTrack);
      const carrier = detectCarrier(rawTrack, rawCarrier);
      const platform = detectPlatform(filename, cols.headers, rawOrder, carrier);
      const parsedDate = parseRawDate(rawDate);
      const shipDate = detectedDate || parsedDate || defaultDate;

      const classification = classifyOrderStatus(rawStatus, rawSubStatus, rawCancelReason);

      if (classification === 'CANCELLED') {
        if (cleanTrk || rawOrder) {
          cancelledOrders.push({
            trackingId: rawTrack || cleanTrk,
            cleanTracking: cleanTrk,
            orderId: rawOrder,
            sku: finalSku,
            qty: qty,
            carrier: carrier,
            platform: platform,
            orderStatus: rawStatus || rawSubStatus || 'ยกเลิกแล้ว',
            cancelReason: rawCancelReason || rawSubStatus || '',
            shipDate: shipDate,
            isCancelled: true,
            updatedAt: nowIso
          });
        }
      } else {
        validOrders.push({
          id: `ORD-FS-${now}-${r}-${Math.random().toString(36).substring(2, 6)}`,
          shipDate: shipDate,
          orderId: rawOrder,
          trackingId: rawTrack,
          cleanTracking: cleanTrk,
          sku: finalSku,
          qty: qty,
          carrier: carrier,
          platform: platform,
          packer: 'ทีมแพ็ค',
          notes: '',
          orderStatus: rawStatus || 'ที่จะจัดส่ง',
          isCancelled: false
        });
      }
    }

    const primaryPlatform = validOrders[0]?.platform || cancelledOrders[0]?.platform || detectPlatform(filename, cols.headers, '', '');
    return {
      validOrders,
      cancelledOrders,
      platform: primaryPlatform,
      detectedDate,
      skippedRows
    };
  }

  /**
   * Read an uploaded File (.xlsx, .xls, .csv) using SheetJS with { raw: true }
   */
  async function parseFile(file, targetDate) {
    if (typeof XLSX === 'undefined') {
      throw new Error('SheetJS (xlsx.full.min.js) ยังไม่พร้อมใช้งาน');
    }
    const arrayBuffer = await file.arrayBuffer();
    const data = new Uint8Array(arrayBuffer);

    // Strictly pass raw: true so DD/MM/YYYY strings never get misparsed as MM/DD/YYYY!
    const workbook = XLSX.read(data, { type: 'array', raw: true, cellStyles: true });
    if (!workbook || !workbook.SheetNames || workbook.SheetNames.length === 0) {
      throw new Error(`ไฟล์ ${file.name} ไม่มีข้อมูล Sheet`);
    }

    const sheetName =
      workbook.SheetNames.find((s) => /order|คำสั่งซื้อ|รายการที่ต้องส่ง/i.test(String(s))) ||
      workbook.SheetNames[0];
    const ws = workbook.Sheets[sheetName];
    const allRows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: true });
    const rowProps = ws['!rows'] || [];
    const visibleRows = allRows.filter((_, idx) => !(rowProps[idx] && rowProps[idx].hidden));

    return parseRowsToBuckets(visibleRows, {
      filename: file.name,
      targetDate: targetDate
    });
  }

  return {
    parseFile,
    parseRowsToBuckets,
    classifyOrderStatus,
    parseRawDate,
    detectCarrier,
    detectPlatform,
    normalizeTracking,
    extractDateFromFilename
  };
})();
if (typeof window !== 'undefined') window.FastScanImport = FastScanImport;
