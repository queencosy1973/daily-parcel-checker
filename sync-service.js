/**
 * QueenCosy Daily Parcel Checker - Real-Time Multi-Device Sync & Cloud Persistence Service
 * Seamlessly connects Mobile Phone Scanners, Desktop Dashboards, and Management Views.
 * Features:
 * 1. Supabase Cloud Database Persistence (PostgREST REST API) - works across all devices, even when offline/asynchronous.
 * 2. Supabase Realtime WebSocket Broadcast - instant peer-to-peer live scan updates (< 0.1s).
 * 3. Browser Tab-to-Tab BroadcastChannel & LocalStorage fallback.
 */
const SyncService = (function () {
  'use strict';

  const STORAGE_ORDERS_KEY = 'qc_daily_parcel_orders_v1';
  const STORAGE_SCANS_KEY = 'qc_daily_parcel_scans_v1';
  const STORAGE_CONFIG_KEY = 'qc_daily_parcel_config_v1';

  const DEFAULT_SUPABASE_URL = 'https://yercmidyvfetvbbrewlf.supabase.co';
  const DEFAULT_SUPABASE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InllcmNtaWR5dmZldHZiYnJld2xmIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODg2MTA4MzUsImV4cCI6MjEwNDE4NjgzNX0.7tGbXNoogdLh6UQOJBJe9MABmY7W5J1aixPLJSXGSGk';

  let supabaseClient = null;
  let realtimeChannel = null;
  let localBc = null;
  let onRemoteScanCallback = null;
  let onRemoteScansCallback = null;
  let onRemoteOrdersCallback = null;
  let onRemoteBlacklistCallback = null;
  let onRemotePairingsCallback = null;
  let onSyncStatusCallback = null;

  function parseItemsJson(raw) {
    if (!raw) return {};
    if (typeof raw === 'string') {
      try {
        return JSON.parse(raw);
      } catch (e) {
        return {};
      }
    }
    if (typeof raw === 'object') return raw;
    return {};
  }

  function getThailandTodayString() {
    const now = new Date(Date.now() + 7 * 3600 * 1000);
    return now.toISOString().slice(0, 10);
  }

  function shiftDateString(dateStr, offsetDays) {
    const base = dateStr || getThailandTodayString();
    const parts = base.split('-').map(Number);
    const dt = new Date(Date.UTC(parts[0], (parts[1] || 1) - 1, (parts[2] || 1) + offsetDays));
    return dt.toISOString().slice(0, 10);
  }

  function getConfig() {
    try {
      const raw = localStorage.getItem(STORAGE_CONFIG_KEY);
      if (raw) return JSON.parse(raw);
    } catch (e) {}
    return {
      supabaseUrl: DEFAULT_SUPABASE_URL,
      supabaseKey: DEFAULT_SUPABASE_KEY,
      scannerName: 'มือถือจุดโหลด',
      deviceId: 'DEV-' + Math.random().toString(36).substring(2, 8).toUpperCase()
    };
  }

  function saveConfig(cfg) {
    localStorage.setItem(STORAGE_CONFIG_KEY, JSON.stringify(cfg));
  }

  function init(callbacks = {}) {
    onRemoteScanCallback = callbacks.onRemoteScan || null;
    onRemoteScansCallback = callbacks.onRemoteScans || null;
    onRemoteOrdersCallback = callbacks.onRemoteOrders || null;
    onRemoteBlacklistCallback = callbacks.onRemoteBlacklist || null;
    onRemotePairingsCallback = callbacks.onRemotePairings || null;
    onSyncStatusCallback = callbacks.onSyncStatus || null;

    // 1. Browser Tab-to-Tab BroadcastChannel
    if (typeof window.BroadcastChannel !== 'undefined') {
      try {
        localBc = new BroadcastChannel('qc_parcel_sync_channel');
        localBc.onmessage = (event) => {
          handleIncomingMessage(event.data);
        };
      } catch (e) {
        console.warn('BroadcastChannel error:', e);
      }
    }

    // 2. Supabase Realtime Cloud Channel
    const cfg = getConfig();
    if (cfg.supabaseUrl && cfg.supabaseKey && typeof window.supabase !== 'undefined') {
      try {
        supabaseClient = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey);
        realtimeChannel = supabaseClient.channel('qc_daily_parcel_room', {
          config: { broadcast: { self: false } }
        });

        realtimeChannel
          .on('broadcast', { event: 'scan_action' }, (payload) => {
            handleIncomingMessage({ type: 'scan_action', data: payload.payload });
          })
          .on('broadcast', { event: 'orders_update' }, (payload) => {
            handleIncomingMessage({ type: 'orders_update', data: payload.payload });
          })
          .on('broadcast', { event: 'scans_update' }, (payload) => {
            handleIncomingMessage({ type: 'scans_update', data: payload.payload });
          })
          .on('broadcast', { event: 'blacklist_update' }, (payload) => {
            handleIncomingMessage({ type: 'blacklist_update', data: payload.payload });
          })
          .on('broadcast', { event: 'pairings_update' }, (payload) => {
            handleIncomingMessage({ type: 'pairings_update', data: payload.payload });
          })
          .on('broadcast', { event: 'request_state' }, () => {
            // When a peer asks for state, share both local orders AND scans
            const orders = getLocalOrders();
            if (orders && orders.length > 0) {
              broadcastOrders(orders);
            }
            const scans = getLocalScans();
            if (scans && scans.length > 0) {
              broadcastScans(scans);
            }
          })
          .subscribe((status) => {
            console.log('Supabase Realtime Channel Status:', status);
            if (typeof onSyncStatusCallback === 'function') {
              onSyncStatusCallback(status === 'SUBSCRIBED' ? 'online' : 'connecting');
            }
            if (status === 'SUBSCRIBED') {
              // Request latest state from any active peer
              requestPeerState();
            }
          });
      } catch (err) {
        console.warn('Supabase Realtime setup failed, running offline/local mode:', err);
        if (typeof onSyncStatusCallback === 'function') {
          onSyncStatusCallback('offline');
        }
      }
    }
  }

  function handleIncomingMessage(msg) {
    if (!msg || !msg.type) return;

    if (msg.type === 'scan_action' && msg.data) {
      if (typeof onRemoteScanCallback === 'function') {
        onRemoteScanCallback(msg.data);
      }
    } else if (msg.type === 'scans_update' && msg.data) {
      if (typeof onRemoteScansCallback === 'function') {
        onRemoteScansCallback(msg.data);
      }
    } else if (msg.type === 'orders_update' && msg.data) {
      if (typeof onRemoteOrdersCallback === 'function') {
        onRemoteOrdersCallback(msg.data);
      }
    } else if (msg.type === 'blacklist_update' && msg.data) {
      if (typeof onRemoteBlacklistCallback === 'function') {
        onRemoteBlacklistCallback(msg.data);
      }
    } else if (msg.type === 'pairings_update' && msg.data) {
      if (typeof onRemotePairingsCallback === 'function') {
        onRemotePairingsCallback(msg.data);
      }
    } else if (msg.type === 'request_state') {
      const orders = getLocalOrders();
      if (orders && orders.length > 0) {
        broadcastOrders(orders);
      }
      const scans = getLocalScans();
      if (scans && scans.length > 0) {
        broadcastScans(scans);
      }
    }
  }

  // Broadcast a single scan event to all connected devices in real time
  function broadcastScan(scanItem) {
    if (localBc) {
      localBc.postMessage({ type: 'scan_action', data: scanItem });
    }
    if (realtimeChannel) {
      realtimeChannel.send({
        type: 'broadcast',
        event: 'scan_action',
        payload: scanItem
      });
    }
  }

  // Broadcast full scans array to peers
  function broadcastScans(scans) {
    if (localBc) {
      localBc.postMessage({ type: 'scans_update', data: scans });
    }
    if (realtimeChannel) {
      realtimeChannel.send({
        type: 'broadcast',
        event: 'scans_update',
        payload: scans
      });
    }
  }

  // Broadcast orders array to peers
  function broadcastOrders(orders) {
    if (localBc) {
      localBc.postMessage({ type: 'orders_update', data: orders });
    }
    if (realtimeChannel) {
      realtimeChannel.send({
        type: 'broadcast',
        event: 'orders_update',
        payload: orders
      });
    }
  }

  // Broadcast cancelled blacklist updates to peers
  function broadcastBlacklist(blacklist) {
    if (localBc) {
      localBc.postMessage({ type: 'blacklist_update', data: blacklist });
    }
    if (realtimeChannel) {
      realtimeChannel.send({
        type: 'broadcast',
        event: 'blacklist_update',
        payload: blacklist
      });
    }
  }

  // Broadcast Admin split-parcel pairings to all devices immediately
  function broadcastPairings(pairings) {
    if (localBc) {
      localBc.postMessage({ type: 'pairings_update', data: pairings });
    }
    if (realtimeChannel) {
      realtimeChannel.send({
        type: 'broadcast',
        event: 'pairings_update',
        payload: pairings
      });
    }
  }

  // Request latest state from any connected peer
  function requestPeerState() {
    const cfg = getConfig();
    if (localBc) {
      localBc.postMessage({ type: 'request_state', requester: cfg.deviceId });
    }
    if (realtimeChannel) {
      realtimeChannel.send({
        type: 'broadcast',
        event: 'request_state',
        payload: { requester: cfg.deviceId }
      });
    }
  }

  // =========================================================================
  // SUPABASE CLOUD PERSISTENCE (REST API POSTGREST)
  // Ensures data is never lost even if devices close or sleep
  // =========================================================================

  function deduplicateOrderArray(arr) {
    if (!Array.isArray(arr)) return [];
    const seen = new Set();
    const result = [];
    arr.forEach((o) => {
      if (!o) return;
      const cleanTrk = o.cleanTracking ? String(o.cleanTracking).trim() : (o.trackingId ? String(o.trackingId).replace(/[\s\u00A0\u200B-\u200D\uFEFF]/g, '').toUpperCase() : '');
      const sku = String(o.sku || '').trim();
      const orderId = String(o.orderId || '').trim();
      const shipDate = String(o.shipDate || '').trim();
      const key = cleanTrk 
        ? `${shipDate}|TRK:${cleanTrk}|${sku}` 
        : `${shipDate}|ORD:${orderId}|${sku}`;
      if (!seen.has(key)) {
        seen.add(key);
        result.push(o);
      }
    });
    return result;
  }

  async function fetchCloudData(date) {
    const cfg = getConfig();
    if (!cfg.supabaseUrl || !cfg.supabaseKey) return null;
    try {
      const batchId = 'QC_PARCEL_DATA_' + date;
      const res = await fetch(`${cfg.supabaseUrl}/rest/v1/production_batches?batch_id=eq.${encodeURIComponent(batchId)}`, {
        headers: {
          'apikey': cfg.supabaseKey,
          'Authorization': `Bearer ${cfg.supabaseKey}`
        }
      });
      if (!res.ok) return null;
      const rows = await res.json();
      if (!rows || rows.length === 0) return null;
      const parsed = parseItemsJson(rows[0].items_json);
      const rawOrders = Array.isArray(parsed.orders) ? parsed.orders : [];
      const cleanOrders = deduplicateOrderArray(rawOrders);
      const rawScans = Array.isArray(parsed.scans) ? parsed.scans : [];
      const cleanScans = rawScans.filter((s) => !s.scanDate || s.scanDate === date);
      return {
        date: parsed.date || date,
        orders: cleanOrders,
        scans: cleanScans,
        updatedAt: parsed.updatedAt || rows[0].updated_at,
        updatedBy: parsed.updatedBy || rows[0].imported_by
      };
    } catch (e) {
      console.warn('fetchCloudData error:', e);
      return null;
    }
  }

  async function fetchRecentCloudData(days = 7, baseDate = null) {
    const cfg = getConfig();
    if (!cfg.supabaseUrl || !cfg.supabaseKey) return [];
    const anchor = baseDate || getThailandTodayString();
    const dates = [];
    for (let i = 0; i < days; i++) {
      dates.push(shiftDateString(anchor, -i));
    }
    const batchIds = dates.map((d) => 'QC_PARCEL_DATA_' + d);
    try {
      const inClause = batchIds.map((b) => encodeURIComponent(b)).join(',');
      const res = await fetch(`${cfg.supabaseUrl}/rest/v1/production_batches?batch_id=in.(${inClause})&order=batch_id.desc`, {
        headers: {
          'apikey': cfg.supabaseKey,
          'Authorization': `Bearer ${cfg.supabaseKey}`
        }
      });
      if (!res.ok) return [];
      const rows = await res.json();
      if (!Array.isArray(rows) || rows.length === 0) return [];
      return rows.map((r) => {
        try {
          const parsed = parseItemsJson(r.items_json);
          const batchDate = parsed.date || r.batch_id.replace('QC_PARCEL_DATA_', '');
          const rawOrders = Array.isArray(parsed.orders) ? parsed.orders : [];
          const cleanOrders = deduplicateOrderArray(rawOrders);
          const rawScans = Array.isArray(parsed.scans) ? parsed.scans : [];
          const cleanScans = rawScans.filter((s) => !s.scanDate || s.scanDate === batchDate);
          return {
            batchId: r.batch_id,
            date: batchDate,
            orders: cleanOrders,
            scans: cleanScans,
            updatedAt: parsed.updatedAt || r.updated_at,
            updatedBy: parsed.updatedBy || r.imported_by
          };
        } catch (e) {
          return null;
        }
      }).filter(Boolean);
    } catch (e) {
      console.warn('fetchRecentCloudData error:', e);
      return [];
    }
  }

  async function fetchDateRangeCloudData(startDate, endDate) {
    const cfg = getConfig();
    if (!cfg.supabaseUrl || !cfg.supabaseKey || !startDate || !endDate) return [];
    try {
      const startId = 'QC_PARCEL_DATA_' + startDate;
      const endId = 'QC_PARCEL_DATA_' + endDate;
      const url = `${cfg.supabaseUrl}/rest/v1/production_batches?batch_id=gte.${encodeURIComponent(startId)}&batch_id=lte.${encodeURIComponent(endId)}&order=batch_id.asc`;
      const res = await fetch(url, {
        headers: {
          'apikey': cfg.supabaseKey,
          'Authorization': `Bearer ${cfg.supabaseKey}`
        }
      });
      if (!res.ok) return [];
      const rows = await res.json();
      if (!Array.isArray(rows) || rows.length === 0) return [];
      return rows.map((r) => {
        try {
          const parsed = parseItemsJson(r.items_json);
          const batchDate = parsed.date || r.batch_id.replace('QC_PARCEL_DATA_', '');
          const rawOrders = Array.isArray(parsed.orders) ? parsed.orders : [];
          const cleanOrders = deduplicateOrderArray(rawOrders);
          const rawScans = Array.isArray(parsed.scans) ? parsed.scans : [];
          const cleanScans = rawScans.filter((s) => !s.scanDate || s.scanDate === batchDate);
          return {
            batchId: r.batch_id,
            date: batchDate,
            orders: cleanOrders,
            scans: cleanScans,
            updatedAt: parsed.updatedAt || r.updated_at,
            updatedBy: parsed.updatedBy || r.imported_by
          };
        } catch (e) {
          return null;
        }
      }).filter(Boolean);
    } catch (e) {
      console.warn('fetchDateRangeCloudData error:', e);
      return [];
    }
  }

  async function fetchMasterPool() {
    const cfg = getConfig();
    if (!cfg.supabaseUrl || !cfg.supabaseKey) return [];
    try {
      const res = await fetch(`${cfg.supabaseUrl}/rest/v1/production_batches?batch_id=eq.QC_PARCEL_MASTER_POOL`, {
        headers: {
          'apikey': cfg.supabaseKey,
          'Authorization': `Bearer ${cfg.supabaseKey}`
        }
      });
      if (!res.ok) return [];
      const rows = await res.json();
      if (!Array.isArray(rows) || rows.length === 0) return [];
      const parsed = parseItemsJson(rows[0].items_json);
      return Array.isArray(parsed.pool) ? parsed.pool : [];
    } catch (e) {
      console.warn('fetchMasterPool error:', e);
      return [];
    }
  }

  function mergeMasterPoolArrays(baseList, incomingList) {
    const map = new Map();
    const cutoffMs = Date.now() - 35 * 24 * 3600 * 1000; // Rolling 35 days
    const ingest = (item) => {
      if (!item) return;
      const cleanTrk = String(item.cleanTracking || item.trackingId || '').replace(/[^A-Z0-9_-]/gi, '').toUpperCase();
      const orderId = String(item.orderId || '').trim();
      if (!cleanTrk && !orderId) return;
      const key = cleanTrk ? `TRK:${cleanTrk}` : `ORD:${orderId}`;
      const ts = item.updatedAt ? Date.parse(item.updatedAt) : Date.now();
      if (!isNaN(ts) && ts < cutoffMs) return;
      const prev = map.get(key);
      if (!prev) {
        map.set(key, {
          trackingId: item.trackingId || cleanTrk,
          cleanTracking: cleanTrk,
          orderId: orderId,
          sku: item.sku || '',
          qty: parseInt(item.qty, 10) || 1,
          carrier: item.carrier || '',
          platform: item.platform || '',
          orderType: item.orderType || 'Pre-order',
          orderStatus: item.orderStatus || '',
          isCancelled: Boolean(item.isCancelled),
          sourceDate: item.sourceDate || item.shipDate || '',
          updatedAt: item.updatedAt || new Date().toISOString()
        });
      } else {
        map.set(key, {
          ...prev,
          trackingId: item.trackingId || prev.trackingId,
          cleanTracking: cleanTrk || prev.cleanTracking,
          orderId: orderId || prev.orderId,
          sku: item.sku || prev.sku,
          qty: parseInt(item.qty, 10) || prev.qty || 1,
          carrier: item.carrier || prev.carrier,
          platform: item.platform || prev.platform,
          orderType: item.orderType || prev.orderType,
          orderStatus: item.orderStatus || prev.orderStatus,
          isCancelled: Boolean(prev.isCancelled || item.isCancelled),
          sourceDate: item.sourceDate || item.shipDate || prev.sourceDate,
          updatedAt: item.updatedAt || new Date().toISOString()
        });
      }
    };
    (baseList || []).forEach(ingest);
    (incomingList || []).forEach(ingest);
    const merged = Array.from(map.values());
    merged.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    return merged.slice(0, 6000);
  }

  async function pushMasterPool(incomingPool, updatedBy = 'Folder Auto-Sync') {
    const cfg = getConfig();
    if (!cfg.supabaseUrl || !cfg.supabaseKey) return { ok: false, pool: incomingPool || [] };
    try {
      const existingCloud = await fetchMasterPool();
      const merged = mergeMasterPoolArrays(existingCloud, incomingPool || []);
      const payload = {
        batch_id: 'QC_PARCEL_MASTER_POOL',
        batch_name: 'Master Pre-order & Backlog Lookup Pool (Rolling 35d)',
        source: 'DAILY_PARCEL_MASTER_POOL',
        status: 'COMPLETED',
        total_skus: merged.length,
        total_units: merged.length,
        total_material_cost: 0,
        imported_by: updatedBy,
        items_json: JSON.stringify({
          pool: merged,
          updatedAt: new Date().toISOString(),
          updatedBy: updatedBy
        })
      };
      const res = await fetch(`${cfg.supabaseUrl}/rest/v1/production_batches?on_conflict=batch_id`, {
        method: 'POST',
        headers: {
          'apikey': cfg.supabaseKey,
          'Authorization': `Bearer ${cfg.supabaseKey}`,
          'Content-Type': 'application/json',
          'Prefer': 'resolution=merge-duplicates'
        },
        body: JSON.stringify(payload)
      });
      return { ok: res.ok || res.status === 201, pool: merged };
    } catch (e) {
      console.warn('pushMasterPool error:', e);
      return { ok: false, pool: incomingPool || [] };
    }
  }

  async function fetchCancelBlacklist() {
    const cfg = getConfig();
    if (!cfg.supabaseUrl || !cfg.supabaseKey) return [];
    try {
      const res = await fetch(`${cfg.supabaseUrl}/rest/v1/production_batches?batch_id=eq.QC_PARCEL_BLACKLIST`, {
        headers: {
          'apikey': cfg.supabaseKey,
          'Authorization': `Bearer ${cfg.supabaseKey}`
        }
      });
      if (!res.ok) return [];
      const rows = await res.json();
      if (!Array.isArray(rows) || rows.length === 0) return [];
      const parsed = parseItemsJson(rows[0].items_json);
      return Array.isArray(parsed.blacklist) ? parsed.blacklist : [];
    } catch (e) {
      console.warn('fetchCancelBlacklist error:', e);
      return [];
    }
  }

  function mergeBlacklistArrays(baseList, incomingList) {
    const map = new Map();
    const cutoffMs = Date.now() - 35 * 24 * 3600 * 1000; // Rolling 35 days
    const ingest = (item) => {
      if (!item) return;
      const cleanTrk = String(item.cleanTracking || item.trackingId || '').replace(/[\s\u00A0\u200B-\u200D\uFEFF]/g, '').toUpperCase();
      const orderId = String(item.orderId || '').trim();
      if (!cleanTrk && !orderId) return;
      const key = cleanTrk ? `TRK:${cleanTrk}` : `ORD:${orderId}`;
      const ts = item.updatedAt ? Date.parse(item.updatedAt) : Date.now();
      if (!isNaN(ts) && ts < cutoffMs) return;
      const prev = map.get(key);
      if (!prev) {
        map.set(key, {
          trackingId: item.trackingId || cleanTrk,
          cleanTracking: cleanTrk,
          orderId: orderId,
          sku: item.sku || '',
          qty: parseInt(item.qty, 10) || 1,
          carrier: item.carrier || '',
          platform: item.platform || '',
          orderStatus: item.orderStatus || 'ยกเลิกแล้ว',
          cancelReason: item.cancelReason || '',
          shipDate: item.shipDate || '',
          updatedAt: item.updatedAt || new Date().toISOString()
        });
      } else {
        map.set(key, {
          ...prev,
          trackingId: item.trackingId || prev.trackingId,
          cleanTracking: cleanTrk || prev.cleanTracking,
          orderId: orderId || prev.orderId,
          sku: item.sku || prev.sku,
          qty: parseInt(item.qty, 10) || prev.qty || 1,
          carrier: item.carrier || prev.carrier,
          platform: item.platform || prev.platform,
          orderStatus: item.orderStatus || prev.orderStatus,
          cancelReason: item.cancelReason || prev.cancelReason,
          shipDate: item.shipDate || prev.shipDate,
          updatedAt: item.updatedAt || new Date().toISOString()
        });
      }
    };
    (baseList || []).forEach(ingest);
    (incomingList || []).forEach(ingest);
    const merged = Array.from(map.values());
    merged.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    return merged.slice(0, 5000);
  }

  async function pushCancelBlacklist(incomingBlacklist, updatedBy = 'แอดมิน') {
    const cfg = getConfig();
    if (!cfg.supabaseUrl || !cfg.supabaseKey) return { ok: false, blacklist: incomingBlacklist || [] };
    try {
      const existingCloud = await fetchCancelBlacklist();
      const merged = mergeBlacklistArrays(existingCloud, incomingBlacklist || []);
      const payload = {
        batch_id: 'QC_PARCEL_BLACKLIST',
        batch_name: 'Cancelled Orders Blacklist (Rolling 30d)',
        source: 'DAILY_PARCEL_BLACKLIST',
        status: 'COMPLETED',
        total_skus: merged.length,
        total_units: merged.length,
        total_material_cost: 0,
        imported_by: updatedBy,
        items_json: JSON.stringify({
          blacklist: merged,
          updatedAt: new Date().toISOString(),
          updatedBy: updatedBy
        })
      };
      const res = await fetch(`${cfg.supabaseUrl}/rest/v1/production_batches?on_conflict=batch_id`, {
        method: 'POST',
        headers: {
          'apikey': cfg.supabaseKey,
          'Authorization': `Bearer ${cfg.supabaseKey}`,
          'Content-Type': 'application/json',
          'Prefer': 'resolution=merge-duplicates'
        },
        body: JSON.stringify(payload)
      });
      const ok = res.ok || res.status === 201;
      if (ok) {
        broadcastBlacklist(merged);
      }
      return { ok, blacklist: merged };
    } catch (e) {
      console.warn('pushCancelBlacklist error:', e);
      return { ok: false, blacklist: incomingBlacklist || [] };
    }
  }

  const STORAGE_PAIRINGS_KEY = 'qc_daily_parcel_split_pairings_v1';

  function getLocalPairings() {
    try {
      const raw = localStorage.getItem(STORAGE_PAIRINGS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return { pairings: parsed, adminPin: '1973' };
        if (parsed && Array.isArray(parsed.pairings)) return parsed;
      }
    } catch (e) {}
    return { pairings: [], adminPin: '1973' };
  }

  function saveLocalPairings(pairings, adminPin = '1973') {
    const data = { pairings: Array.isArray(pairings) ? pairings : [], adminPin: adminPin || '1973' };
    try {
      localStorage.setItem(STORAGE_PAIRINGS_KEY, JSON.stringify(data));
    } catch (e) {}
    idbSet('split_pairings', data);
  }

  async function fetchSplitPairings() {
    const cfg = getConfig();
    if (!cfg.supabaseUrl || !cfg.supabaseKey) return getLocalPairings();
    try {
      const res = await fetch(`${cfg.supabaseUrl}/rest/v1/production_batches?batch_id=eq.QC_SPLIT_PAIRINGS`, {
        headers: {
          'apikey': cfg.supabaseKey,
          'Authorization': `Bearer ${cfg.supabaseKey}`
        }
      });
      if (!res.ok) return getLocalPairings();
      const rows = await res.json();
      if (!Array.isArray(rows) || rows.length === 0) return getLocalPairings();
      const parsed = parseItemsJson(rows[0].items_json);
      const pairings = Array.isArray(parsed.pairings) ? parsed.pairings : [];
      const adminPin = parsed.adminPin || '1973';
      saveLocalPairings(pairings, adminPin);
      return { pairings, adminPin, updatedAt: parsed.updatedAt || rows[0].updated_at };
    } catch (e) {
      console.warn('fetchSplitPairings error:', e);
      return getLocalPairings();
    }
  }

  async function pushSplitPairings(incomingPairings, options = {}) {
    const cfg = getConfig();
    const updatedBy = options.updatedBy || 'แอดมิน';
    const replaceMode = Boolean(options.replace);
    const localData = getLocalPairings();
    const targetPin = options.adminPin || localData.adminPin || '1973';

    const mergeFn = (base, inc) => {
      if (replaceMode) return Array.isArray(inc) ? inc : [];
      if (typeof SplitPairingService !== 'undefined' && SplitPairingService.mergePairings) {
        return SplitPairingService.mergePairings(base, inc);
      }
      const map = new Map();
      (base || []).forEach((p) => { if (p && p.parentTracking) map.set(p.parentTracking, p); });
      (inc || []).forEach((p) => { if (p && p.parentTracking) map.set(p.parentTracking, p); });
      return Array.from(map.values());
    };

    if (!cfg.supabaseUrl || !cfg.supabaseKey) {
      const merged = mergeFn(localData.pairings, incomingPairings);
      saveLocalPairings(merged, targetPin);
      return { ok: false, pairings: merged, adminPin: targetPin };
    }

    try {
      const cloud = await fetchSplitPairings();
      const merged = mergeFn(cloud.pairings || [], incomingPairings || []);
      const finalPin = options.adminPin || cloud.adminPin || targetPin || '1973';
      const payload = {
        batch_id: 'QC_SPLIT_PAIRINGS',
        batch_name: 'Admin Split-Parcel Pairings (Anti-Fraud Pair-Lock)',
        source: 'DAILY_PARCEL_SPLIT_PAIRINGS',
        status: 'COMPLETED',
        total_skus: merged.length,
        total_units: merged.reduce((s, p) => s + ((p.childTrackings || []).length), 0),
        total_material_cost: 0,
        imported_by: updatedBy,
        items_json: JSON.stringify({
          pairings: merged,
          adminPin: finalPin,
          updatedAt: new Date().toISOString(),
          updatedBy: updatedBy
        })
      };
      const res = await fetch(`${cfg.supabaseUrl}/rest/v1/production_batches?on_conflict=batch_id`, {
        method: 'POST',
        headers: {
          'apikey': cfg.supabaseKey,
          'Authorization': `Bearer ${cfg.supabaseKey}`,
          'Content-Type': 'application/json',
          'Prefer': 'resolution=merge-duplicates'
        },
        body: JSON.stringify(payload)
      });
      const ok = res.ok || res.status === 201;
      saveLocalPairings(merged, finalPin);
      if (ok) {
        broadcastPairings(merged);
      }
      return { ok, pairings: merged, adminPin: finalPin };
    } catch (e) {
      console.warn('pushSplitPairings error:', e);
      return { ok: false, pairings: incomingPairings || [], adminPin: targetPin };
    }
  }

  function mergeOrdersForDate(cloudOrders, localOrders, cancelledTrackingSet) {
    const map = new Map();
    const put = (o, preferIncoming) => {
      if (!o) return;
      const cleanTrk = o.cleanTracking ? String(o.cleanTracking).trim() : (o.trackingId ? String(o.trackingId).replace(/[\s\u00A0\u200B-\u200D\uFEFF]/g, '').toUpperCase() : '');
      const sku = String(o.sku || '').trim();
      const orderId = String(o.orderId || '').trim();
      const shipDate = String(o.shipDate || '').trim();
      const key = cleanTrk ? `${shipDate}|TRK:${cleanTrk}|${sku}` : `${shipDate}|ORD:${orderId}|${sku}`;
      const normalized = { ...o, cleanTracking: cleanTrk };
      if (cancelledTrackingSet && cleanTrk && cancelledTrackingSet.has(cleanTrk)) {
        normalized.isCancelled = true;
        if (!normalized.orderStatus) normalized.orderStatus = 'ยกเลิกแล้ว';
      }
      if (!map.has(key)) {
        map.set(key, normalized);
      } else {
        const prev = map.get(key);
        const merged = preferIncoming ? { ...prev, ...normalized } : { ...normalized, ...prev };
        if (prev.isCancelled || normalized.isCancelled) merged.isCancelled = true;
        if (!merged.carrier) merged.carrier = prev.carrier || normalized.carrier || '';
        if (!merged.platform) merged.platform = prev.platform || normalized.platform || '';
        map.set(key, merged);
      }
    };
    (cloudOrders || []).forEach((o) => put(o, false));
    (localOrders || []).forEach((o) => put(o, true));
    return Array.from(map.values());
  }

  function mergeScansForDate(cloudScans, localScans) {
    const byId = new Map();
    const byTrk = new Map();
    const result = [];
    const ingest = (s) => {
      if (!s) return;
      const clean = s.cleanTracking ? String(s.cleanTracking).trim() : String(s.trackingId || '').replace(/[\s\u00A0\u200B-\u200D\uFEFF]/g, '').toUpperCase();
      const idKey = s.id || `${s.scanDate || ''}|${clean}|${s.scanTime || ''}`;
      const trkKey = clean ? `${s.scanDate || ''}|${clean}` : '';
      const existing = byId.get(idKey) || (trkKey ? byTrk.get(trkKey) : null);
      if (existing) {
        if (s.isPulledBack && !existing.isPulledBack) {
          existing.isPulledBack = true;
          existing.pulledBackAt = s.pulledBackAt || existing.pulledBackAt || '';
          existing.pulledBackDate = s.pulledBackDate || existing.pulledBackDate || '';
          existing.pulledBackBy = s.pulledBackBy || existing.pulledBackBy || '';
          existing.pulledBackReason = s.pulledBackReason || existing.pulledBackReason || '';
        }
        if (s.hasEvidencePhoto && !existing.hasEvidencePhoto) {
          existing.hasEvidencePhoto = true;
          existing.evidenceImageId = s.evidenceImageId || s.id;
        }
        if (s.matchedOrderId && !existing.matchedOrderId) {
          existing.matchedOrderId = s.matchedOrderId;
          existing.matchedSku = s.matchedSku || existing.matchedSku;
          existing.matchedQty = s.matchedQty || existing.matchedQty;
          existing.matchedCarrier = s.matchedCarrier || existing.matchedCarrier;
          existing.matchResult = s.matchResult || existing.matchResult;
        }
        return;
      }
      const copy = { ...s, cleanTracking: clean };
      byId.set(idKey, copy);
      if (trkKey) byTrk.set(trkKey, copy);
      result.push(copy);
    };
    (localScans || []).forEach(ingest);
    (cloudScans || []).forEach(ingest);
    result.sort((a, b) => String(b.scanTime || '').localeCompare(String(a.scanTime || '')));
    return result;
  }

  /**
   * Safe Merge-Push: Reads latest QC_PARCEL_DATA_<date> from Supabase before upserting
   * so mobile devices NEVER overwrite desktop orders or another phone's scans.
   */
  async function safeMergePushCloudData(date, localOrders = [], localScans = [], scannerName = 'Fast Scan', cancelledTrackingSet = null) {
    const cfg = getConfig();
    if (!cfg.supabaseUrl || !cfg.supabaseKey) return { ok: false, orders: localOrders, scans: localScans };
    try {
      const cloud = await fetchCloudData(date);
      const dateLocalOrders = (localOrders || []).filter((o) => o && o.shipDate === date);
      const dateLocalScans = (localScans || []).filter((s) => s && s.scanDate === date);

      const mergedOrders = mergeOrdersForDate(cloud ? cloud.orders : [], dateLocalOrders, cancelledTrackingSet);
      const mergedScans = mergeScansForDate(cloud ? cloud.scans : [], dateLocalScans);

      const ok = await pushCloudData(date, mergedOrders, mergedScans, scannerName);
      return { ok, orders: mergedOrders, scans: mergedScans };
    } catch (e) {
      console.warn('safeMergePushCloudData error:', e);
      return { ok: false, orders: localOrders, scans: localScans };
    }
  }

  /**
   * Save compressed evidence photo to IndexedDB + isolated Supabase row QC_LABEL_IMG_<scanId>
   * 100% compatible with parcel-label-tracker without bloating QC_PARCEL_DATA_<date>.
   */
  async function saveEvidenceImage(scanId, imageDataUrl, meta = {}) {
    if (!scanId || !imageDataUrl) return false;
    idbSet('img_' + scanId, imageDataUrl);
    const cfg = getConfig();
    if (!cfg.supabaseUrl || !cfg.supabaseKey) return false;
    try {
      const payload = {
        batch_id: `QC_LABEL_IMG_${scanId}`,
        batch_name: `FastScan Label ${meta.trackingId || scanId} (${meta.scanDate || ''})`,
        source: 'QC_LABEL_IMAGE',
        status: 'COMPLETED',
        total_skus: 1,
        total_units: 1,
        total_material_cost: 0,
        items_json: {
          scanId: scanId,
          trackingId: meta.trackingId || '',
          orderId: meta.orderId || '',
          scanDate: meta.scanDate || '',
          source: 'FAST_SCAN',
          imageDataUrl: imageDataUrl
        }
      };
      const res = await fetch(`${cfg.supabaseUrl}/rest/v1/production_batches?on_conflict=batch_id`, {
        method: 'POST',
        headers: {
          'apikey': cfg.supabaseKey,
          'Authorization': `Bearer ${cfg.supabaseKey}`,
          'Content-Type': 'application/json',
          'Prefer': 'resolution=merge-duplicates,return=minimal'
        },
        body: JSON.stringify(payload)
      });
      return res.ok || res.status === 201;
    } catch (e) {
      console.warn('saveEvidenceImage error:', e);
      return false;
    }
  }

  async function fetchEvidenceImage(scanId) {
    if (!scanId) return '';
    const cached = await idbGet('img_' + scanId);
    if (cached) return cached;
    const cfg = getConfig();
    if (!cfg.supabaseUrl || !cfg.supabaseKey) return '';
    try {
      const res = await fetch(`${cfg.supabaseUrl}/rest/v1/production_batches?batch_id=eq.${encodeURIComponent('QC_LABEL_IMG_' + scanId)}&select=items_json`, {
        headers: {
          'apikey': cfg.supabaseKey,
          'Authorization': `Bearer ${cfg.supabaseKey}`
        }
      });
      if (!res.ok) return '';
      const rows = await res.json();
      if (!Array.isArray(rows) || rows.length === 0) return '';
      const parsed = parseItemsJson(rows[0].items_json);
      const url = parsed.imageDataUrl || '';
      if (url) idbSet('img_' + scanId, url);
      return url;
    } catch (e) {
      console.warn('fetchEvidenceImage error:', e);
      return '';
    }
  }

  async function fetchMonthlyCloudData(yearMonth) {
    const cfg = getConfig();
    if (!cfg.supabaseUrl || !cfg.supabaseKey) return [];
    try {
      const pattern = 'QC_PARCEL_DATA_' + yearMonth + '%';
      const res = await fetch(`${cfg.supabaseUrl}/rest/v1/production_batches?batch_id=like.${encodeURIComponent(pattern)}&order=batch_id.asc`, {
        headers: {
          'apikey': cfg.supabaseKey,
          'Authorization': `Bearer ${cfg.supabaseKey}`
        }
      });
      if (!res.ok) return [];
      const rows = await res.json();
      if (!rows || rows.length === 0) return [];
      return rows.map((r) => {
        try {
          const parsed = parseItemsJson(r.items_json);
          const batchDate = parsed.date || r.batch_id.replace('QC_PARCEL_DATA_', '');
          const rawOrders = Array.isArray(parsed.orders) ? parsed.orders : [];
          const cleanOrders = deduplicateOrderArray(rawOrders);
          const rawScans = Array.isArray(parsed.scans) ? parsed.scans : [];
          const cleanScans = rawScans.filter((s) => !s.scanDate || s.scanDate === batchDate);
          return {
            batchId: r.batch_id,
            date: batchDate,
            orders: cleanOrders,
            scans: cleanScans,
            updatedAt: parsed.updatedAt || r.updated_at,
            updatedBy: parsed.updatedBy || r.imported_by
          };
        } catch (e) {
          return null;
        }
      }).filter(Boolean);
    } catch (e) {
      console.warn('fetchMonthlyCloudData error:', e);
      return [];
    }
  }

  async function pushCloudData(date, orders, scans, scannerName = 'พนักงาน') {
    const cfg = getConfig();
    if (!cfg.supabaseUrl || !cfg.supabaseKey) return false;
    try {
      const batchId = 'QC_PARCEL_DATA_' + date;
      // Strictly filter and deduplicate records belonging to this date
      const dateOrders = (orders || []).filter((o) => o.shipDate === date);
      const targetOrders = deduplicateOrderArray(dateOrders);
      const targetScans = (scans || []).filter((s) => s.scanDate === date);

      const payload = {
        batch_id: batchId,
        batch_name: 'Parcel Data ' + date,
        source: 'DAILY_PARCEL_CHECKER',
        status: 'COMPLETED',
        total_skus: targetOrders.length,
        total_units: targetScans.length,
        total_material_cost: 0,
        items_json: JSON.stringify({
          date: date,
          orders: targetOrders,
          scans: targetScans,
          updatedAt: new Date().toISOString(),
          updatedBy: scannerName
        })
      };

      const res = await fetch(`${cfg.supabaseUrl}/rest/v1/production_batches`, {
        method: 'POST',
        headers: {
          'apikey': cfg.supabaseKey,
          'Authorization': `Bearer ${cfg.supabaseKey}`,
          'Content-Type': 'application/json',
          'Prefer': 'resolution=merge-duplicates'
        },
        body: JSON.stringify(payload)
      });
      return res.ok || res.status === 201;
    } catch (e) {
      console.warn('pushCloudData error:', e);
      return false;
    }
  }

  // =========================================================================
  // INDEXEDDB MULTI-GIGABYTE RESILIENT PERSISTENCE ENGINE
  // =========================================================================
  const IDB_NAME = 'qc_daily_parcel_db_v1';
  const IDB_VERSION = 1;
  let idbInstance = null;

  function getIDB() {
    if (typeof window === 'undefined' || !window.indexedDB) return Promise.resolve(null);
    if (idbInstance) return Promise.resolve(idbInstance);
    return new Promise((resolve) => {
      try {
        const req = indexedDB.open(IDB_NAME, IDB_VERSION);
        req.onupgradeneeded = (e) => {
          const db = e.target.result;
          if (!db.objectStoreNames.contains('store')) {
            db.createObjectStore('store');
          }
        };
        req.onsuccess = (e) => {
          idbInstance = e.target.result;
          resolve(idbInstance);
        };
        req.onerror = () => resolve(null);
      } catch (e) {
        resolve(null);
      }
    });
  }

  function idbSet(key, val) {
    getIDB().then((db) => {
      if (!db) return;
      try {
        const tx = db.transaction('store', 'readwrite');
        tx.objectStore('store').put(val, key);
      } catch (e) {}
    }).catch(() => {});
  }

  function idbGet(key) {
    return new Promise((resolve) => {
      getIDB().then((db) => {
        if (!db) return resolve(null);
        try {
          const tx = db.transaction('store', 'readonly');
          const req = tx.objectStore('store').get(key);
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => resolve(null);
        } catch (e) {
          resolve(null);
        }
      }).catch(() => resolve(null));
    });
  }

  // =========================================================================
  // LOCAL STORAGE & CACHE MANAGEMENT (WITH AUTOMATIC QUOTA-OVERFLOW PROTECTION)
  // =========================================================================
  function getLocalOrders() {
    try {
      const s = localStorage.getItem(STORAGE_ORDERS_KEY);
      if (s) return JSON.parse(s);
    } catch (e) {}
    return [];
  }

  function saveLocalOrders(orders) {
    // 1. Asynchronously persist full dataset into IndexedDB (zero quota limitation)
    if (Array.isArray(orders)) {
      idbSet('orders', orders);
    }

    // 2. Persist to localStorage with multi-tier quota-safe compression/pruning
    try {
      localStorage.setItem(STORAGE_ORDERS_KEY, JSON.stringify(orders));
    } catch (e) {
      console.warn('LocalStorage 5MB quota exceeded. Applying intelligent cache pruning to protect stability...', e);
      try {
        // Keep most recent 2,000 orders in localStorage cache
        const trimmed = Array.isArray(orders) ? orders.slice(-2000) : [];
        localStorage.setItem(STORAGE_ORDERS_KEY, JSON.stringify(trimmed));
      } catch (e2) {
        try {
          // If still exceeding, keep only recent 800 orders
          const minimal = Array.isArray(orders) ? orders.slice(-800) : [];
          localStorage.setItem(STORAGE_ORDERS_KEY, JSON.stringify(minimal));
        } catch (e3) {
          // If browser storage is completely full, remove the key so it never throws QuotaExceededError
          // Data is completely safe in IndexedDB and Supabase Cloud
          try {
            localStorage.removeItem(STORAGE_ORDERS_KEY);
          } catch (e4) {}
        }
      }
    }
    broadcastOrders(orders);
  }

  function getLocalScans() {
    try {
      const s = localStorage.getItem(STORAGE_SCANS_KEY);
      if (s) return JSON.parse(s);
    } catch (e) {}
    return [];
  }

  function saveLocalScans(scans) {
    if (Array.isArray(scans)) {
      idbSet('scans', scans);
    }
    try {
      localStorage.setItem(STORAGE_SCANS_KEY, JSON.stringify(scans));
    } catch (e) {
      console.warn('LocalStorage quota exceeded for scans. Trimming scans cache...', e);
      try {
        const trimmed = Array.isArray(scans) ? scans.slice(0, 2000) : [];
        localStorage.setItem(STORAGE_SCANS_KEY, JSON.stringify(trimmed));
      } catch (e2) {
        try {
          localStorage.removeItem(STORAGE_SCANS_KEY);
        } catch (e3) {}
      }
    }
  }

  function addLocalScan(scanItem) {
    const list = getLocalScans();
    list.unshift(scanItem); // Newest first
    saveLocalScans(list);
    broadcastScan(scanItem);
    return list;
  }

  function clearAllData() {
    try {
      localStorage.removeItem(STORAGE_ORDERS_KEY);
      localStorage.removeItem(STORAGE_SCANS_KEY);
    } catch (e) {}
    idbSet('orders', []);
    idbSet('scans', []);
    if (localBc) {
      localBc.postMessage({ type: 'orders_update', data: [] });
      localBc.postMessage({ type: 'scans_update', data: [] });
    }
    if (realtimeChannel) {
      realtimeChannel.send({
        type: 'broadcast',
        event: 'orders_update',
        payload: []
      });
      realtimeChannel.send({
        type: 'broadcast',
        event: 'scans_update',
        payload: []
      });
    }
  }

  return {
    init,
    getConfig,
    saveConfig,
    getLocalOrders,
    saveLocalOrders,
    getLocalScans,
    saveLocalScans,
    addLocalScan,
    clearAllData,
    broadcastScan,
    broadcastScans,
    broadcastOrders,
    broadcastBlacklist,
    broadcastPairings,
    requestPeerState,
    fetchCloudData,
    fetchRecentCloudData,
    fetchDateRangeCloudData,
    fetchMonthlyCloudData,
    fetchMasterPool,
    pushMasterPool,
    mergeMasterPoolArrays,
    fetchCancelBlacklist,
    pushCancelBlacklist,
    getLocalPairings,
    saveLocalPairings,
    fetchSplitPairings,
    pushSplitPairings,
    pushCloudData,
    safeMergePushCloudData,
    saveEvidenceImage,
    fetchEvidenceImage,
    mergeBlacklistArrays,
    mergeOrdersForDate,
    mergeScansForDate,
    deduplicateOrderArray,
    parseItemsJson,
    getThailandTodayString,
    shiftDateString,
    idbGet,
    idbSet
  };
})();

if (typeof window !== 'undefined') {
  window.SyncService = SyncService;
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { SyncService };
}
