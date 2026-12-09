/**
 * js/tracking-api.js
 * Official Trax (Sonic API v2.0) & Leopards Courier (LCS) Live Tracking Engine.
 * Built strictly against Official Sonic API Documentation v2.0:
 *  - GET  /api/shipment/track            (Full CN tracking + origin/destination/consignee/history)
 *  - GET  /api/shipment/track/order_id   (Track by Order ID)
 *  - GET  /api/shipment/status           (Current status)
 *  - GET  /api/shipment/payment_status   (COD payment status)
 *  - GET  /api/shipment/charges          (Shipping charges & net payable)
 *  - POST /api/request/rcp               (Return Confirm type=1 / Re-Attempt Request type=2)
 *  - POST /api/request/crm               (CRM Complaint: Delay=2, Return=5)
 */
(function (global) {
  const App = (global.DispatchApp = global.DispatchApp || {});

  const API_CFG_KEY = 'virsa_ops_api_config_v2';

  const DEFAULT_ENDPOINTS = {
    leopardsApiUrl: 'https://merchantapi.leopardscourier.com/api/trackBookedPacket/format/json/',
    traxLiveBase: 'https://sonic.pk',
    traxTestBase: 'https://app.sonic.pk',
    leopardsWebUrl: 'https://www.leopardscourier.com/leopards-tracking?track_number=',
    traxWebUrl: 'https://trax.pk/tracking/?tracking_number='
  };

  function defaultApiConfig() {
    return {
      mode: 'live', // Always default to real LIVE API (no fake dummy Lahore fallback!)
      traxEnv: 'live', // 'live' (sonic.pk) | 'testing' (app.sonic.pk)
      leopardsApiKey: '',
      leopardsApiPassword: '',
      traxApiKey: '',
      corsProxyUrl: '',
      autoMarkDeliveredOnSync: true,
      autoLiveTrackEnabled: true,
      lastSyncedAt: null
    };
  }

  function loadConfig() {
    try {
      const raw = global.localStorage.getItem(API_CFG_KEY) || global.localStorage.getItem('virsa_ops_api_config_v1');
      if (!raw) return defaultApiConfig();
      const parsed = App.Security ? App.Security.safeJSONParse(raw) : JSON.parse(raw);
      if (parsed && parsed.autoLiveTrackEnabled === undefined) {
        parsed.autoLiveTrackEnabled = true;
      }
      return Object.assign(defaultApiConfig(), parsed, { mode: 'live' });
    } catch (_) {
      return defaultApiConfig();
    }
  }

  function saveConfig(patch) {
    const curr = loadConfig();
    const next = Object.assign({}, curr, patch, { mode: 'live' });
    try {
      global.localStorage.setItem(API_CFG_KEY, JSON.stringify(next));
    } catch (_) {}
    if (App.Security) {
      App.Security.logAudit('API_CONFIG', `Updated Courier API config (Trax env: ${next.traxEnv})`);
    }
    return next;
  }

  function isLocalProxyActive() {
    return Boolean(
      global.location &&
        (global.location.hostname === 'localhost' || global.location.hostname === '127.0.0.1') &&
        global.location.port === '8787'
    );
  }

  function getTraxBaseUrl(cfg) {
    return cfg && cfg.traxEnv === 'testing' ? DEFAULT_ENDPOINTS.traxTestBase : DEFAULT_ENDPOINTS.traxLiveBase;
  }

  function hasLiveCredentials(courierName, cfg) {
    const c = cfg || loadConfig();
    const key = String(courierName || '').toLowerCase();
    if (key.includes('leopard')) {
      return Boolean(c.leopardsApiKey && c.leopardsApiPassword);
    }
    if (key.includes('trax')) {
      return Boolean(c.traxApiKey);
    }
    return false;
  }

  function getOfficialPortalUrl(courierName, trackingNumber) {
    const tn = encodeURIComponent(App.Couriers.normalizeTracking(trackingNumber));
    const key = String(courierName || '').toLowerCase();
    if (key.includes('trax')) return DEFAULT_ENDPOINTS.traxWebUrl + tn;
    return DEFAULT_ENDPOINTS.leopardsWebUrl + tn;
  }

  /**
   * Executes HTTP requests through:
   *  1. Built-in VIRSA Local Proxy (/api/proxy on localhost:8787 — zero CORS!)
   *  2. User-configured CORS Proxy URL if set
   *  3. Direct browser fetch (works in Desktop .exe or CORS-enabled endpoints)
   */
  async function courierFetch(targetUrl, options, cfg) {
    const opts = options || {};
    const method = (opts.method || 'GET').toUpperCase();
    const headers = Object.assign({}, opts.headers || {});
    const body = opts.body;

    if (isLocalProxyActive()) {
      const proxyRes = await fetch('/api/proxy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: targetUrl,
          method,
          headers,
          body: body || null
        })
      });
      const text = await proxyRes.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch (_) {
        throw new Error(`Invalid response from courier server (HTTP ${proxyRes.status}).`);
      }
      if (!proxyRes.ok && json && json.proxyError) {
        throw new Error(json.proxyError);
      }
      return { ok: proxyRes.ok, status: proxyRes.status, data: json };
    }

    const customProxy = String((cfg && cfg.corsProxyUrl) || '').trim();
    const finalUrl = customProxy
      ? customProxy.includes('{url}')
        ? customProxy.replace('{url}', encodeURIComponent(targetUrl))
        : customProxy + encodeURIComponent(targetUrl)
      : targetUrl;

    const res = await fetch(finalUrl, {
      method,
      headers,
      body: method === 'GET' ? undefined : body
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (_) {
      throw new Error(`Courier API returned non-JSON response (HTTP ${res.status}).`);
    }
    return { ok: res.ok, status: res.status, data: json };
  }

  function classifyCourierStatus(statusText) {
    const s = String(statusText || '').toLowerCase();
    if (/\bcancel|\bvoid\b|\bdeleted\b/.test(s) && !/delivered|returned to shipper/.test(s)) {
      return 'cancelled';
    }
    if (/delivered|pod|cash collected/.test(s) && !/undelivered|not delivered|unsuccessful|return/.test(s)) {
      return 'delivered';
    }
    if (/returned to shipper|return\s*-|return confirm|return in transit|return on hold|return dispatched|ready for return|being return|rts|return to origin|returned/.test(s)) {
      return 'rts';
    }
    if (
      /booked|order placed|pickup request|ready for pickup|information received|shipment created|manifested|not received|awaiting pickup/.test(s) &&
      !/picked up|arrived|in transit|dispatched|out for delivery|delivered/.test(s)
    ) {
      return 'booked';
    }
    if (/unsuccessful|refused|unreachable|failed|hold|pending|incomplete|closed|re-attempt/.test(s)) {
      return 'exception';
    }
    return 'in_transit';
  }

  // -------------------------------------------------------------------------
  // Exact Official Trax Sonic API v2.0 Parser (Pages 21–25 & 38–39)
  // -------------------------------------------------------------------------
  function parseSonicShipmentDetails(details, extraMeta) {
    const pickup = details.pickup || {};
    const shipper = details.shipper || {};
    const consignee = details.consignee || {};
    const orderInfo = details.order_information || {};
    const history = Array.isArray(details.tracking_history) ? details.tracking_history : [];

    const origin = pickup.origin || shipper.city || 'Origin';
    const destination = consignee.destination || 'Destination';

    const checkpoints = history.map((h) => ({
      status: h.status || 'Shipment Event',
      location: /origin|booked|service center/i.test(h.status || '') ? origin : destination,
      timestamp: h.date_time || (h.timestamp ? App.Aging.formatDateTime(h.timestamp * 1000) : ''),
      detail: h.status_reason ? `Reason: ${h.status_reason}` : ''
    }));

    const rawTopStatus = String(details.current_status || details.shipment_status || details.status || '');
    const histLatest = (checkpoints[0] && checkpoints[0].status) || '';
    const latestStatus = /\bcancel|\bvoid\b/i.test(`${rawTopStatus} ${histLatest}`)
      ? (/\bcancel/i.test(rawTopStatus) ? rawTopStatus : histLatest || 'Shipment - Cancelled')
      : (histLatest || rawTopStatus || 'Booked');
    const latestReason = history[0] && history[0].status_reason ? history[0].status_reason : '';
    const amountNum = orderInfo.amount !== undefined && orderInfo.amount !== null ? Number(orderInfo.amount) : null;
    const itemSummary = Array.isArray(orderInfo.items)
      ? orderInfo.items.map((it) => `${it.description || it.product_type || 'Item'} (x${it.quantity || 1})`).join(', ')
      : '';

    return {
      source: 'live',
      courier: 'Trax',
      trackingNumber: String(details.tracking_number || ''),
      orderId: details.order_id || '',
      liveStatus: latestReason ? `${latestStatus} (${latestReason})` : latestStatus,
      normalizedState: classifyCourierStatus(latestStatus),
      origin,
      destination,
      codAmount: amountNum !== null && !isNaN(amountNum) ? `Rs. ${amountNum.toLocaleString()}` : '',
      weight: orderInfo.weight ? `${orderInfo.weight} kg` : '',
      shippingMode: orderInfo.shipping_mode || '',
      itemSummary,
      consignee: consignee.name || '',
      consigneePhone: consignee.phone_number_1 || '',
      consigneeAddress: consignee.address || '',
      paymentStatus: (extraMeta && extraMeta.paymentStatus) || '',
      charges: (extraMeta && extraMeta.charges) || null,
      syncedAt: new Date().toISOString(),
      checkpoints: checkpoints.length
        ? checkpoints
        : [{ status: latestStatus, location: destination, timestamp: new Date().toISOString(), detail: 'Synced from Trax Sonic API' }]
    };
  }

  async function fetchTraxLive(trackingNumber, cfg) {
    const base = getTraxBaseUrl(cfg);
    // Endpoint 6: Tracking of a Shipment (Sonic PDF Page 21) — type=0 for Shipper tracking
    const trackUrl = `${base}/api/shipment/track?tracking_number=${encodeURIComponent(trackingNumber)}&type=0`;
    const headers = {
      Authorization: cfg.traxApiKey,
      Accept: 'application/json'
    };

    const res = await courierFetch(trackUrl, { method: 'GET', headers }, cfg);
    const data = res.data || {};

    // Sonic API: status === 0 is SUCCESS; status !== 0 is ERROR
    if (data.status !== 0 || !data.details) {
      throw new Error(data.message || `Trax Sonic API error (status ${data.status}). Check Tracking Number & API Key.`);
    }

    // Also fetch Payment Status (Page 27) & Charges (Page 26) in parallel (best-effort)
    const extraMeta = {};
    try {
      const [payRes, chgRes] = await Promise.allSettled([
        courierFetch(`${base}/api/shipment/payment_status?Tracking_number=${encodeURIComponent(trackingNumber)}&tracking_number=${encodeURIComponent(trackingNumber)}`, { method: 'GET', headers }, cfg),
        courierFetch(`${base}/api/shipment/charges?tracking_number=${encodeURIComponent(trackingNumber)}`, { method: 'GET', headers }, cfg)
      ]);
      if (payRes.status === 'fulfilled' && payRes.value.data && payRes.value.data.status === 0) {
        extraMeta.paymentStatus = payRes.value.data.current_payment_status || '';
      }
      if (chgRes.status === 'fulfilled' && chgRes.value.data && chgRes.value.data.status === 0 && chgRes.value.data.charges) {
        extraMeta.charges = chgRes.value.data.charges;
      }
    } catch (_) {}

    return parseSonicShipmentDetails(data.details, extraMeta);
  }

  // Endpoint 16: Order ID Tracking (Sonic PDF Page 38-39)
  async function fetchTraxByOrderId(orderId, cfg) {
    const c = cfg || loadConfig();
    if (!hasLiveCredentials('Trax', c)) {
      return { ok: false, missingCredentials: true, error: 'Enter your Trax Sonic API Key in API Settings first.' };
    }
    const base = getTraxBaseUrl(c);
    const url = `${base}/api/shipment/track/order_id?order_id=${encodeURIComponent(orderId)}&type=0`;
    try {
      const res = await courierFetch(
        url,
        { method: 'GET', headers: { Authorization: c.traxApiKey, Accept: 'application/json' } },
        c
      );
      const data = res.data || {};
      let rawShipments = [];
      if (Array.isArray(data.details)) {
        rawShipments = data.details;
      } else if (data.details && typeof data.details === 'object') {
        rawShipments = Object.values(data.details).filter((v) => v && typeof v === 'object' && v.tracking_number);
      }
      if (data.status !== 0 || rawShipments.length === 0) {
        return { ok: false, error: data.message || `No Trax shipments found for Order ID "${orderId}".` };
      }
      return {
        ok: true,
        shipments: rawShipments.map((d) => parseSonicShipmentDetails(d))
      };
    } catch (err) {
      return formatFetchError(err);
    }
  }

  // Endpoints 18 & 19: Return Confirm (type=1) / Re-Attempt Request (type=2) (Sonic PDF Pages 41-42 & Appendix J)
  async function sendTraxRcpRequest(trackingNumber, typeCode, remarks) {
    const cfg = loadConfig();
    if (!hasLiveCredentials('Trax', cfg)) {
      return { ok: false, error: 'Trax Sonic API Key is not configured.' };
    }
    const base = getTraxBaseUrl(cfg);
    const url = `${base}/api/request/rcp`;
    try {
      const res = await courierFetch(
        url,
        {
          method: 'POST',
          headers: {
            Authorization: cfg.traxApiKey,
            'Content-Type': 'application/json',
            Accept: 'application/json'
          },
          body: JSON.stringify({
            tracking_number: App.Couriers.normalizeTracking(trackingNumber),
            type: Number(typeCode), // 1 = Return Confirm, 2 = Re-Attempt Request
            remarks: String(remarks || '').trim()
          })
        },
        cfg
      );
      const data = res.data || {};
      if (data.status !== 0) {
        return { ok: false, error: data.message || 'Trax request rejected.' };
      }
      if (App.Security) {
        App.Security.logAudit('TRAX_RCP', `CN ${trackingNumber}: type=${typeCode} (${data.message || 'Success'})`);
      }
      return { ok: true, message: data.message || 'Trax request submitted successfully.' };
    } catch (err) {
      return formatFetchError(err);
    }
  }

  // Endpoint 21: CRM Complaint (Sonic PDF Page 45 & Appendix H/I)
  // case_nature_id: 1 = Complaint | case_nature_type_id: 2 = Delay in Delivery, 5 = Return
  async function sendTraxCrmComplaint(trackingNumber, caseNatureTypeId, description) {
    const cfg = loadConfig();
    if (!hasLiveCredentials('Trax', cfg)) {
      return { ok: false, error: 'Trax Sonic API Key is not configured.' };
    }
    const base = getTraxBaseUrl(cfg);
    const url = `${base}/api/request/crm`;
    try {
      const res = await courierFetch(
        url,
        {
          method: 'POST',
          headers: {
            Authorization: cfg.traxApiKey,
            'Content-Type': 'application/json',
            Accept: 'application/json'
          },
          body: JSON.stringify({
            case_nature_id: 1,
            tracking_number: App.Couriers.normalizeTracking(trackingNumber),
            case_nature_type_id: Number(caseNatureTypeId || 2),
            description: String(description || 'Urgent delivery/return escalation from VIRSA Ops').trim()
          })
        },
        cfg
      );
      const data = res.data || {};
      if (data.status !== 0) {
        return { ok: false, error: data.message || 'Trax CRM complaint failed.' };
      }
      if (App.Security) {
        App.Security.logAudit('TRAX_CRM', `Complaint #${data.id || ''} logged for CN ${trackingNumber}`);
      }
      return { ok: true, id: data.id, message: data.message || 'CRM Complaint submitted.' };
    } catch (err) {
      return formatFetchError(err);
    }
  }

  // -------------------------------------------------------------------------
  // Official Leopards Courier (LCS) API Adapter
  // -------------------------------------------------------------------------
  async function fetchLeopardsLive(trackingNumber, cfg) {
    const res = await courierFetch(
      DEFAULT_ENDPOINTS.leopardsApiUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          api_key: cfg.leopardsApiKey,
          api_password: cfg.leopardsApiPassword,
          track_numbers: trackingNumber
        })
      },
      cfg
    );

    const data = res.data || {};
    if (data.status !== 1 || !Array.isArray(data.packet_list) || data.packet_list.length === 0) {
      throw new Error(data.error || 'Tracking number not found in Leopards API.');
    }

    const pkt = data.packet_list[0];
    const rawDetail = Array.isArray(pkt['Tracking Detail']) ? pkt['Tracking Detail'] : [];
    const checkpoints = rawDetail.map((step) => ({
      status: step.Status || 'Update',
      location: step.Origin || step.Destination || pkt.destination_city_name || 'Pakistan Hub',
      timestamp: step.Activity_datetime || step.Activity_Date || '',
      detail: step.Reason || ''
    }));

    const combinedSt = `${pkt.booked_packet_status || ''} ${(checkpoints[0] && checkpoints[0].status) || ''}`;
    const latestStatus = /\bcancel|\bvoid\b/i.test(combinedSt)
      ? 'Cancelled'
      : (pkt.booked_packet_status || (checkpoints[0] && checkpoints[0].status) || 'In Transit');
    return {
      source: 'live',
      courier: 'Leopards',
      trackingNumber,
      orderId: pkt.booked_packet_order_id || '',
      liveStatus: latestStatus,
      normalizedState: classifyCourierStatus(latestStatus),
      origin: pkt.origin_city_name || 'Origin',
      destination: pkt.destination_city_name || 'Destination',
      codAmount: pkt.booked_packet_collect_amount ? `Rs. ${pkt.booked_packet_collect_amount}` : '',
      weight: pkt.booked_packet_weight ? `${pkt.booked_packet_weight}g` : '',
      shippingMode: pkt.shipment_type || '',
      consignee: pkt.consignment_name_eng || '',
      consigneePhone: pkt.consignment_phone || '',
      consigneeAddress: pkt.consignment_address || '',
      syncedAt: new Date().toISOString(),
      checkpoints: checkpoints.length
        ? checkpoints
        : [{ status: latestStatus, location: pkt.destination_city_name || 'Hub', timestamp: new Date().toISOString(), detail: 'Latest status from Leopards API' }]
    };
  }

  function formatFetchError(err) {
    const isCors = err && (err.name === 'TypeError' || /failed to fetch|cors|network/i.test(err.message));
    return {
      ok: false,
      corsBlocked: isCors,
      error: isCors
        ? 'Browser blocked direct API call (CORS). Double-click "Start-VIRSA-Portal.bat" in your project folder to launch on http://localhost:8787 with built-in zero-CORS Live API proxy!'
        : (err && err.message) || 'Live courier API request failed.'
    };
  }

  /**
   * Tracks a single parcel against the REAL Live Courier API.
   * NEVER returns fake/hardcoded "Lahore" dummy results!
   */
  async function trackParcel(trackingRaw, courierHint, parcelRef) {
    const trackingNumber = App.Couriers.normalizeTracking(trackingRaw);
    const p = parcelRef || App.Storage.findByTracking(trackingNumber);
    const courier =
      courierHint ||
      (p && p.courier) ||
      App.Couriers.detectCourier(trackingNumber, App.Storage.getState().customCouriers).courier ||
      'Trax';

    const cfg = loadConfig();

    if (!hasLiveCredentials(courier, cfg)) {
      return {
        ok: false,
        missingCredentials: true,
        courier,
        trackingNumber,
        error: `${courier} Live API Key is not configured yet. Go to "Live Tracking & API" → enter your ${courier} API credentials and click Save (on Sonic Portal: Profile → API Key at bottom).`
      };
    }

    try {
      let result;
      if (courier.toLowerCase().includes('trax')) {
        result = await fetchTraxLive(trackingNumber, cfg);
      } else if (courier.toLowerCase().includes('leopard')) {
        result = await fetchLeopardsLive(trackingNumber, cfg);
      } else {
        return {
          ok: false,
          courier,
          trackingNumber,
          error: `Live API integration is currently configured for Trax (Sonic) and Leopards (LCS). Use Official Portal link for ${courier}.`
        };
      }
      persistTrackingSnapshot(p, result, cfg);
      return { ok: true, data: result };
    } catch (err) {
      return Object.assign({ courier, trackingNumber }, formatFetchError(err));
    }
  }

  function persistTrackingSnapshot(parcel, trackingData, cfg) {
    if (!parcel || !trackingData) return;
    // Ignore pre-transit / booked-only API responses so booked parcels stay Pending until actually picked up/dispatched
    if (trackingData.normalizedState === 'booked') return;
    const patch = {
      liveCheckpoint: trackingData.liveStatus,
      courierStatus: trackingData.liveStatus,
      liveLocation: `${trackingData.origin} → ${trackingData.destination}`,
      liveSyncedAt: trackingData.syncedAt,
      liveSource: 'live',
      trackingHistory: trackingData.checkpoints.slice(0, 15)
    };
    if (!parcel.customerName && trackingData.consignee) patch.customerName = trackingData.consignee;
    if (!parcel.customerPhone && trackingData.consigneePhone) patch.customerPhone = trackingData.consigneePhone;
    if (!parcel.destinationCity && trackingData.destination) patch.destinationCity = trackingData.destination;
    if (!parcel.codAmount && trackingData.codAmount) {
      const n = parseFloat(String(trackingData.codAmount).replace(/[^\d.]/g, ''));
      if (!isNaN(n) && n > 0) patch.codAmount = Math.round(n);
    }
    if ((!parcel.orderId || parcel.orderId.startsWith('ORD-')) && trackingData.orderId) {
      patch.orderId = trackingData.orderId;
    }
    if (
      trackingData.paymentStatus &&
      !/not\s*paid|unpaid|pending|awaiting|due/i.test(String(trackingData.paymentStatus)) &&
      /\bpaid\b|payment\s*-\s*paid|settled|transferred|completed/i.test(String(trackingData.paymentStatus))
    ) {
      patch.paymentStatus = 'Paid';
    }

    App.Storage.updateParcel(parcel.id, patch);

    if (
      trackingData.normalizedState === 'cancelled' &&
      (parcel.status === 'Booked / Pickup' || parcel.status === 'In Transit' || parcel.status === 'Return In Transit')
    ) {
      App.Storage.updateParcelStatus(parcel.id, 'Cancelled');
    } else if (
      cfg &&
      cfg.autoMarkDeliveredOnSync &&
      trackingData.normalizedState === 'delivered' &&
      (parcel.status === 'In Transit' || parcel.status === 'Booked / Pickup')
    ) {
      App.Storage.updateParcelStatus(parcel.id, 'Delivered');
    } else if (
      (trackingData.normalizedState === 'returned' || trackingData.normalizedState === 'rts') &&
      (parcel.status === 'In Transit' || parcel.status === 'Booked / Pickup')
    ) {
      // Never auto-verify returns from courier API; keep as Return In Transit until physically scanned
      App.Storage.updateParcelStatus(parcel.id, 'Return In Transit');
    } else if (trackingData.normalizedState === 'in_transit' && parcel.status === 'Booked / Pickup') {
      // Courier confirmed pickup/dispatch — automatically move out of Pending into Processing (In Transit)!
      App.Storage.updateParcelStatus(parcel.id, 'In Transit');
    }
  }

  let autoTrackTimer = null;
  let autoTrackBusy = false;

  async function syncAllInTransit(onProgress, options) {
    const opts = options || {};
    const st = App.Storage.getState();
    if (!st || st.isSampleData || !Array.isArray(st.parcels) || st.parcels.length === 0) {
      return { total: 0, synced: 0, failed: 0, skippedNoKey: 0, autoDelivered: 0, corsError: false, lastError: '' };
    }
    const minAgeMs = Number(opts.minAgeMs || 0);
    const now = Date.now();

    const active = App.Storage.getParcels().filter((p) => {
      if (!['Booked / Pickup', 'In Transit', 'Return In Transit'].includes(p.status)) return false;
      if (minAgeMs > 0 && p.liveSyncedAt) {
        const last = Date.parse(p.liveSyncedAt);
        if (!isNaN(last) && now - last < minAgeMs) return false;
      }
      return true;
    });

    const cfg = loadConfig();
    let synced = 0;
    let failed = 0;
    let skippedNoKey = 0;
    let autoDelivered = 0;
    let corsError = false;
    let lastError = '';

    for (let i = 0; i < active.length; i++) {
      const p = active[i];
      if (!hasLiveCredentials(p.courier, cfg)) {
        skippedNoKey++;
        if (onProgress) onProgress(i + 1, active.length, p);
        continue;
      }
      const beforeStatus = p.status;
      const res = await trackParcel(p.trackingNumber, p.courier, p);
      if (res.ok) {
        synced++;
        const updated = App.Storage.findById(p.id);
        if (beforeStatus !== 'Delivered' && updated && updated.status === 'Delivered') {
          autoDelivered++;
        }
      } else {
        failed++;
        lastError = res.error || '';
        if (res.corsBlocked) {
          corsError = true;
          break;
        }
      }
      if (onProgress) onProgress(i + 1, active.length, p);
    }

    if (synced > 0) saveConfig({ lastSyncedAt: new Date().toISOString() });
    if (App.Security && !opts.silent) {
      App.Security.logAudit('LIVE_SYNC', `Live synced ${synced}/${active.length} parcels (${failed} failed, ${skippedNoKey} missing key)`);
    }

    return { total: active.length, synced, failed, skippedNoKey, autoDelivered, corsError, lastError };
  }

  /**
   * Automatically tracks active parcels in the background every 5 minutes
   * (plus once shortly after startup) whenever Courier API keys are configured.
   */
  function startTimelyTrackingLoop(onUpdated) {
    if (autoTrackTimer) clearInterval(autoTrackTimer);
    const runTick = async () => {
      if (autoTrackBusy) return;
      const st = App.Storage.getState();
      if (!st || st.isSampleData || !Array.isArray(st.parcels) || st.parcels.length === 0) return;
      const cfg = loadConfig();
      if (!cfg.autoLiveTrackEnabled) return;
      if (!hasLiveCredentials('Trax', cfg) && !hasLiveCredentials('Leopards', cfg)) return;
      autoTrackBusy = true;
      try {
        const res = await syncAllInTransit(null, { minAgeMs: 4 * 60 * 1000, silent: true });
        if (res.synced > 0 && typeof onUpdated === 'function') onUpdated(res);
      } catch (_) {}
      autoTrackBusy = false;
    };

    setTimeout(runTick, 4500);
    autoTrackTimer = setInterval(runTick, 5 * 60 * 1000);
  }

  /**
   * On-demand Dashboard Courier Scan Audit:
   *  - Updates parcels confirmed scanned/delivered/RTO by Trax or Leopards API
   *  - Flags OUR-end mismatches (we marked In Transit, but courier still says Booked / Not Received)
   *  - Flags COURIER-end issues (exceptions, refused, hold, failed attempts, API not found)
   *  - Flags Missed Local Scans (still Pending/Booked in app, but courier already picked up / scanned)
   */
  async function verifyCourierScans(onProgress) {
    const st = App.Storage.getState();
    if (!st || st.isSampleData || !Array.isArray(st.parcels) || st.parcels.length === 0) {
      return { ok: false, error: 'No parcels in app yet. Upload a sheet or add parcels first.' };
    }
    const cfg = loadConfig();
    const candidates = st.parcels.filter((p) =>
      ['Booked / Pickup', 'In Transit', 'Return In Transit'].includes(p.status)
    );
    if (candidates.length === 0) {
      return { ok: true, checked: 0, updated: 0, ourEndIssues: [], courierEndIssues: [], missedLocalScans: [], skippedNoKey: 0 };
    }

    let checked = 0;
    let updated = 0;
    let skippedNoKey = 0;
    const ourEndIssues = [];
    const courierEndIssues = [];
    const missedLocalScans = [];

    for (let i = 0; i < candidates.length; i++) {
      const p = candidates[i];
      if (!hasLiveCredentials(p.courier, cfg)) {
        skippedNoKey++;
        if (onProgress) onProgress(i + 1, candidates.length, p);
        continue;
      }
      checked++;
      const prevStatus = p.status;
      const res = await trackParcel(p.trackingNumber, p.courier, p);
      if (!res.ok) {
        courierEndIssues.push({
          parcel: p,
          side: 'Courier / API',
          detail: res.error || 'Tracking number not found at courier'
        });
        if (res.corsBlocked) break;
      } else {
        const d = res.data;
        const norm = d.normalizedState;
        if (norm === 'booked') {
          if (prevStatus === 'In Transit') {
            ourEndIssues.push({
              parcel: p,
              side: 'Our End / Handover',
              detail: `Marked Dispatched by us, but ${p.courier} still shows "${d.liveStatus}" (not scanned by courier yet)`
            });
          }
        } else {
          // Courier HAS scanned this parcel (in_transit, delivered, rts, or exception)
          if (prevStatus === 'Booked / Pickup') {
            const target =
              norm === 'cancelled'
                ? 'Cancelled'
                : norm === 'delivered' && cfg.autoMarkDeliveredOnSync
                ? 'Delivered'
                : (norm === 'rts' || norm === 'returned')
                ? 'Return In Transit'
                : 'In Transit';
            App.Storage.updateParcel(p.id, {
              liveCheckpoint: d.liveStatus,
              courierStatus: d.liveStatus,
              liveLocation: `${d.origin} → ${d.destination}`,
              liveSyncedAt: d.syncedAt,
              liveSource: 'live',
              trackingHistory: (d.checkpoints || []).slice(0, 15)
            });
            App.Storage.updateParcelStatus(p.id, target);
            updated++;
            missedLocalScans.push({
              parcel: App.Storage.findById(p.id) || p,
              side: 'Missed Our Scan',
              detail: `Updated to ${target} — ${p.courier} already scanned ("${d.liveStatus}")`
            });
          } else {
            updated++;
          }
          if (norm === 'exception' || norm === 'rts') {
            courierEndIssues.push({
              parcel: App.Storage.findById(p.id) || p,
              side: 'Courier End',
              detail: `${p.courier}: ${d.liveStatus}`
            });
          }
        }
      }
      if (onProgress) onProgress(i + 1, candidates.length, p);
    }

    if (checked > 0) saveConfig({ lastSyncedAt: new Date().toISOString() });
    if (App.Security) {
      App.Security.logAudit(
        'COURIER_VERIFY',
        `Verified ${checked} parcels: ${updated} updated, ${ourEndIssues.length} handover gaps, ${courierEndIssues.length} courier issues`
      );
    }
    return { ok: true, checked, updated, ourEndIssues, courierEndIssues, missedLocalScans, skippedNoKey };
  }

  /**
   * Live Cheque / Payment Settlement Fetcher:
   *  - Leopards: POST/GET getPaymentDetails/format/json/ (batches of 50 CNs)
   *  - Trax Sonic v2.0: GET /api/shipment/payment_status + /api/shipment/charges
   * Groups paid parcels by Cheque/Invoice # and upserts into App.Storage.settlements.
   */
  async function fetchChequeSettlements(onProgress) {
    const cfg = loadConfig();
    const parcels = App.Storage.getParcels();
    const num = (v) => {
      const n = parseFloat(String(v == null ? '' : v).replace(/[^\d.-]/g, ''));
      return isNaN(n) ? 0 : n;
    };

    const lcsParcels = parcels.filter(
      (p) => String(p.courier || '').toLowerCase().includes('leopard') && (p.status === 'Delivered' || p.status === 'Return In Transit' || p.status === 'Returned & Verified')
    );
    const traxParcels = parcels.filter(
      (p) => String(p.courier || '').toLowerCase().includes('trax') && p.status === 'Delivered'
    );

    let chequesSaved = 0;
    let parcelsChecked = 0;
    let lcsChecked = 0;
    let traxChecked = 0;
    let paidParcelsFound = 0;
    let lcsPaid = 0;
    let traxPaid = 0;
    const errors = [];
    const parcelChequeUpdates = [];
    const parcelCodByCn = new Map();
    const parcelByCn = new Map();
    parcels.forEach((p) => {
      const k = App.Couriers.normalizeTracking(p.trackingNumber);
      if (k) {
        parcelCodByCn.set(k, Number(p.codAmount) || 0);
        parcelByCn.set(k, p);
      }
    });

    // 1. Leopards Official Settlement Sync:
    //    (a) GET getInvoices (exact bank deposit invoice_cheque_amount + bank_name + pay_status_name)
    //    (b) GET getPaymentDetails (50 CNs/batch -> invoice_cheque_no, invoice_cheque_date, Paid/Pending status)
    //    (c) GET getShippingCharges (50 CNs/batch -> exact shipment_charges, return_charges, fuel, gst_amount, COD)
    if (lcsParcels.length > 0 && hasLiveCredentials('Leopards', cfg)) {
      const ak = encodeURIComponent(cfg.leopardsApiKey);
      const ap = encodeURIComponent(cfg.leopardsApiPassword);
      const byCheque = {};
      const invoiceMetaByRef = {};

      // (a) Fetch official Leopards IBFT/Cheque Invoices list (last 120 days -> today)
      try {
        if (onProgress) onProgress('Fetching Leopards bank invoices...');
        const invStart = isoDateOffset(120);
        const invEnd = isoDateOffset(0);
        const invUrl = `https://merchantapi.leopardscourier.com/api/getInvoices/format/json/?api_key=${ak}&api_password=${ap}&start_date=${invStart}&end_date=${invEnd}`;
        const invRes = await courierFetch(invUrl, { method: 'GET', headers: { Accept: 'application/json' } }, cfg);
        const invData = invRes.data || {};
        const invList = Array.isArray(invData.data) ? invData.data : [];
        invList.forEach((inv) => {
          const ref = String(inv.invoice_cheque_no || '').trim();
          if (!ref) return;
          invoiceMetaByRef[ref] = {
            date: String(inv.invoice_cheque_date || '').slice(0, 10),
            amount: num(inv.invoice_cheque_amount),
            bank: String(inv.bank_name || '').trim(),
            method: String(inv.payment_method_name || 'IBFT').trim(),
            payStatus: String(inv.pay_status_name || 'PAID').trim()
          };
        });
      } catch (_) {}

      const ensureLcsCheque = (ref, chqDate) => {
        if (!byCheque[ref]) {
          const meta = invoiceMetaByRef[ref] || null;
          byCheque[ref] = {
            courier: 'Leopards',
            refNumber: ref,
            date: (meta && meta.date) || chqDate || App.Aging.getTodayISO(),
            grossCod: 0,
            shippingFee: 0,
            taxDeducted: 0,
            rtoOtherDeduction: 0,
            netReceived: 0,
            officialChequeAmount: meta && meta.amount > 0 ? meta.amount : 0,
            bank: (meta && meta.bank) || '',
            payStatus: (meta && meta.payStatus) || '',
            cnt: 0,
            seenCns: new Set()
          };
        }
        return byCheque[ref];
      };

      const batchSize = 50;
      for (let i = 0; i < lcsParcels.length; i += batchSize) {
        const batch = lcsParcels.slice(i, i + batchSize);
        const cns = batch.map((p) => App.Couriers.normalizeTracking(p.trackingNumber)).filter(Boolean);
        const cnParam = encodeURIComponent(cns.join(','));
        parcelsChecked += batch.length;
        lcsChecked += batch.length;
        if (onProgress) onProgress(`Leopards cheques (${Math.min(i + batchSize, lcsParcels.length)}/${lcsParcels.length})...`);
        try {
          const payUrl = `https://merchantapi.leopardscourier.com/api/getPaymentDetails/format/json/?api_key=${ak}&api_password=${ap}&cn_numbers=${cnParam}`;
          const chgUrl = `https://merchantapi.leopardscourier.com/api/getShippingCharges/format/json/?api_key=${ak}&api_password=${ap}&cn_numbers=${cnParam}`;
          const [payCall, chgCall] = await Promise.allSettled([
            courierFetch(payUrl, { method: 'GET', headers: { Accept: 'application/json' } }, cfg),
            courierFetch(chgUrl, { method: 'GET', headers: { Accept: 'application/json' } }, cfg)
          ]);

          const chgByCn = new Map();
          if (chgCall.status === 'fulfilled' && chgCall.value && chgCall.value.data) {
            const cList = Array.isArray(chgCall.value.data.data) ? chgCall.value.data.data : [];
            cList.forEach((cr) => {
              const k = App.Couriers.normalizeTracking(cr.cn_number || cr.booked_packet_cn || '');
              if (k) chgByCn.set(k, cr);
            });
          }

          const d = payCall.status === 'fulfilled' && payCall.value && payCall.value.data ? payCall.value.data : {};
          const rawList = d.payment_list || d.payment_details || d.data || d.packet_list || (Array.isArray(d) ? d : []);
          const list = Array.isArray(rawList)
            ? rawList
            : rawList && typeof rawList === 'object'
            ? Object.values(rawList)
            : [];
          if (!list.length && (d.error && String(d.error) !== '0') && errors.length < 3) {
            errors.push(`Leopards: ${d.error || d.message}`);
          }
          list.forEach((row) => {
            if (!row || typeof row !== 'object') return;
            const rowCn = App.Couriers.normalizeTracking(row.booked_packet_cn || row.cn_number || row.cn || row.tracking_number || '');
            const pObj = rowCn ? parcelByCn.get(rowCn) : null;
            const isReturnedParcel = Boolean(pObj && pObj.status !== 'Delivered');
            const chgRow = rowCn ? chgByCn.get(rowCn) : null;
            const st = String(row.status || row.payment_status || row.cheque_status || '').toLowerCase();
            const chqNo = String(
              row.invoice_cheque_no ||
              (chgRow && chgRow.invoice_cheque_no) ||
              row.cheque_no ||
              row.cheque_number ||
              row.invoice_no ||
              row.cpr_no ||
              ''
            ).trim();
            const isPaidStatus = !/not\s*paid|unpaid/.test(st) && /\bpaid\b|settled|cleared|transferred|processing/.test(st);
            const hasChequeIssued = Boolean(chqNo) && chqNo !== '0' && chqNo !== '-';
            if (!hasChequeIssued && !isPaidStatus) return;

            const chqDate = String(
              row.invoice_cheque_date ||
              (chgRow && chgRow.invoice_cheque_date) ||
              row.cheque_date ||
              row.payout_date ||
              row.payment_date ||
              row.invoice_date ||
              App.Aging.getTodayISO()
            ).slice(0, 10);
            const ref = hasChequeIssued ? chqNo : `LCS-${chqDate}`;
            const payBadge = /pending|process/i.test(st) ? 'Processing' : 'Paid';
            if (!isReturnedParcel) {
              paidParcelsFound++;
              lcsPaid++;
              if (rowCn) {
                parcelChequeUpdates.push({
                  trackingNumber: rowCn,
                  chequeNo: ref,
                  chequeDate: chqDate,
                  paymentStatus: payBadge
                });
              }
            }
            const g = ensureLcsCheque(ref, chqDate);
            if (rowCn && g.seenCns.has(rowCn)) return;
            if (rowCn) g.seenCns.add(rowCn);

            // CRITICAL: Returned parcels on a Leopards invoice only deduct return/shipping fees — NEVER add their uncollected COD to grossCod!
            const gross = isReturnedParcel
              ? 0
              : (chgRow && num(chgRow.booked_packet_collect_amount)) ||
                num(row.cod_amount || row.collect_amount || row.booked_packet_collect_amount || row.amount) ||
                (rowCn ? parcelCodByCn.get(rowCn) || 0 : 0);
            const ship = chgRow
              ? num(chgRow.shipment_charges) + num(chgRow.cash_handling_charges) + num(chgRow.fuel_surcharge_amount) + num(chgRow.insurance_charges) + num(chgRow.osa_charges)
              : num(row.delivery_charges || row.shipping_charges || row.service_charges || row.fuel_charges);
            const tax = chgRow
              ? num(chgRow.gst_amount)
              : num(row.gst || row.tax || row.sales_tax || row.wht_st) + num(row.wht || row.withholding_tax || row.income_tax || row.wht_it);
            const rto = chgRow
              ? num(chgRow.return_charges)
              : num(row.rto_charges || row.return_charges || row.other_charges || row.deduction || row.deductions);

            g.grossCod += gross;
            g.shippingFee += ship;
            g.taxDeducted += tax;
            g.rtoOtherDeduction += rto;
            if (!isReturnedParcel) g.cnt++;
          });
        } catch (err) {
          if (errors.length < 3) errors.push(`Leopards: ${err.message || 'API error'}`);
        }
      }

      Object.values(byCheque).forEach((g) => {
        if (g.grossCod > 0 || g.officialChequeAmount > 0) {
          const computedNet = Math.max(0, g.grossCod - (g.shippingFee + g.taxDeducted + g.rtoOtherDeduction));
          // Always trust official Leopards bank deposit invoice_cheque_amount from getInvoices when available!
          const finalNet = g.officialChequeAmount > 0 ? g.officialChequeAmount : computedNet;
          const finalGross = Math.max(g.grossCod, finalNet);
          const extraNote = [g.payStatus, g.bank].filter(Boolean).join(' • ');
          App.Storage.upsertSettlementByRef({
            courier: g.courier,
            refNumber: g.refNumber,
            date: g.date,
            grossCod: finalGross,
            shippingFee: g.shippingFee,
            taxDeducted: g.taxDeducted,
            rtoOtherDeduction: g.rtoOtherDeduction,
            netReceived: finalNet,
            notes: `Leopards API (${g.cnt} parcels${extraNote ? ' • ' + extraNote : ''})`
          });
          chequesSaved++;
        }
      });
    } else if (lcsParcels.length > 0 && !hasLiveCredentials('Leopards', cfg)) {
      errors.push('Leopards API credentials missing in Settings');
    }

    // 2. Trax Sonic v2.0 payment_status + charges (ALL Delivered parcels in parallel batches of 8)
    if (traxParcels.length > 0 && hasLiveCredentials('Trax', cfg)) {
      const base = getTraxBaseUrl(cfg);
      const headers = { Authorization: cfg.traxApiKey, Accept: 'application/json' };
      const byInv = {};
      const concurrency = 8;
      for (let i = 0; i < traxParcels.length; i += concurrency) {
        const chunk = traxParcels.slice(i, i + concurrency);
        if (onProgress) onProgress(`Trax payments (${Math.min(i + concurrency, traxParcels.length)}/${traxParcels.length})...`);
        await Promise.all(
          chunk.map(async (p) => {
            const tn = App.Couriers.normalizeTracking(p.trackingNumber);
            parcelsChecked++;
            traxChecked++;
            try {
              const [payRes, chgRes] = await Promise.allSettled([
                courierFetch(`${base}/api/shipment/payment_status?Tracking_number=${encodeURIComponent(tn)}&tracking_number=${encodeURIComponent(tn)}`, { method: 'GET', headers }, cfg),
                courierFetch(`${base}/api/shipment/charges?tracking_number=${encodeURIComponent(tn)}`, { method: 'GET', headers }, cfg)
              ]);
              if (payRes.status === 'rejected' && errors.length < 3) {
                errors.push(`Trax: ${payRes.reason && payRes.reason.message ? payRes.reason.message : 'API error'}`);
              }
              const payData = payRes.status === 'fulfilled' && payRes.value.data ? payRes.value.data : {};
              if (payData && payData.status !== undefined && payData.status !== 0 && payData.message && errors.length < 3) {
                errors.push(`Trax: ${payData.message}`);
              }
              const chgData = chgRes.status === 'fulfilled' && chgRes.value.data && chgRes.value.data.charges ? chgRes.value.data.charges : {};
              const pStat = String(payData.current_payment_status || payData.payment_status || payData.status_message || '').toLowerCase();
              const rawRef = String(payData.invoice_number || payData.cheque_no || payData.payment_id || '').trim();
              const isExplicitlyUnpaid = /not\s*paid|unpaid|pending|awaiting|due/i.test(pStat);
              const isExplicitlyPaid = !isExplicitlyUnpaid && /\bpaid\b|payment\s*-\s*paid|settled|transferred|completed/i.test(pStat);
              if (!isExplicitlyPaid && !rawRef) return;
              paidParcelsFound++;
              traxPaid++;
              const invDate = String(payData.invoice_date || payData.payment_date || p.deliveredAt || p.dispatchDate || App.Aging.getTodayISO()).slice(0, 10);
              const ref = rawRef || `TRX-${invDate}`;
              if (!byInv[ref]) {
                byInv[ref] = {
                  courier: 'Trax',
                  refNumber: ref,
                  date: invDate,
                  grossCod: 0,
                  shippingFee: 0,
                  taxDeducted: 0,
                  rtoOtherDeduction: 0,
                  netReceived: 0,
                  cnt: 0
                };
              }
              const g = byInv[ref];
              const ship =
                num(chgData.total_charges) ||
                (num(chgData.service_charges || chgData.weight_charges || chgData.shipping_charges) +
                  num(chgData.fuel_surcharge) +
                  num(chgData.cash_handling_charges) +
                  num(chgData.wallet_charges) +
                  num(chgData.faf_charges));
              const tax = num(chgData.gst || chgData.sales_tax || chgData.tax) + num(chgData.wht || chgData.withholding_tax);
              const rto = num(chgData.rto_charges || chgData.other_charges);
              const rawNet = num(chgData.net_payable || chgData.net_amount);
              const inferredGross = rawNet > 0 ? Math.round(rawNet + ship + tax + rto) : 0;
              const storedGross = num(chgData.cod_amount || chgData.amount) || Number(p.codAmount) || 0;
              const gross = Math.max(storedGross, inferredGross);
              const net = rawNet > 0 ? rawNet : Math.max(0, gross - (ship + tax + rto));
              const upd = {
                trackingNumber: tn,
                chequeNo: ref,
                chequeDate: invDate,
                paymentStatus: 'Paid'
              };
              if (inferredGross > 10 && (Number(p.codAmount) || 0) <= 10) {
                upd.codAmount = inferredGross;
              }
              parcelChequeUpdates.push(upd);
              g.grossCod += gross;
              g.shippingFee += ship;
              g.taxDeducted += tax;
              g.rtoOtherDeduction += rto;
              g.netReceived += net;
              g.cnt++;
            } catch (err) {
              if (errors.length < 3) errors.push(`Trax: ${err.message || 'API error'}`);
            }
          })
        );
      }
      Object.values(byInv).forEach((g) => {
        if (g.grossCod > 0 || g.netReceived > 0) {
          App.Storage.upsertSettlementByRef({
            courier: g.courier,
            refNumber: g.refNumber,
            date: g.date,
            grossCod: g.grossCod,
            shippingFee: g.shippingFee,
            taxDeducted: g.taxDeducted,
            rtoOtherDeduction: g.rtoOtherDeduction,
            netReceived: g.netReceived,
            notes: `Auto-fetched from Trax API (${g.cnt} parcels)`
          });
          chequesSaved++;
        }
      });
    } else if (traxParcels.length > 0 && !hasLiveCredentials('Trax', cfg)) {
      errors.push('Trax API key missing in Settings');
    }

    if (parcelChequeUpdates.length && App.Storage && App.Storage.markParcelCheques) {
      App.Storage.markParcelCheques(parcelChequeUpdates);
    }

    return {
      ok: true,
      parcelsChecked,
      lcsChecked,
      traxChecked,
      paidParcelsFound,
      lcsPaid,
      traxPaid,
      chequesSaved,
      errors
    };
  }

  // =========================================================================
  // Direct API Order Sync (Pull New Bookings from Leopards & Trax — Zero CSV!)
  // =========================================================================
  function mapNormalizedToAppStatus(normState) {
    if (normState === 'cancelled') return 'Cancelled';
    if (normState === 'delivered') return 'Delivered';
    if (normState === 'rts' || normState === 'returned') return 'Return In Transit';
    if (normState === 'booked') return 'Booked / Pickup';
    return 'In Transit';
  }

  function isoDateOffset(daysBack) {
    const d = new Date();
    d.setDate(d.getDate() - Math.max(0, Number(daysBack) || 0));
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  async function syncNewOrdersFromAPI(options, onProgress) {
    const opts = options || {};
    const days = Math.max(1, Math.min(60, Number(opts.days || 7)));
    const cfg = loadConfig();
    const hasLcs = hasLiveCredentials('Leopards', cfg);
    const hasTrax = hasLiveCredentials('Trax', cfg);

    if (!hasLcs && !hasTrax) {
      return {
        ok: false,
        error: 'Enter Leopards or Trax API keys in Settings first.',
        added: 0,
        updated: 0,
        skipped: 0,
        lcsFetched: 0,
        traxFetched: 0,
        errors: ['No Courier API keys configured in Settings']
      };
    }

    const toISO = isoDateOffset(0);
    const fromISO = isoDateOffset(days - 1);
    const rowsToUpsert = [];
    const errors = [];
    let lcsFetched = 0;
    let traxFetched = 0;
    const seenCN = new Set();
    const existingCNSet = new Set(
      (App.Storage ? App.Storage.getParcels() : []).map((p) => App.Couriers.normalizeTracking(p.trackingNumber))
    );

    // 1. LEOPARDS: Official Date-Range Bookings Endpoint (GET getBookedPacketLastStatus)
    if (hasLcs) {
      // Chunk into 14-day windows to keep Leopards API fast & reliable
      let cursorEnd = 0;
      while (cursorEnd < days) {
        const chunkStart = Math.min(days - 1, cursorEnd + 13);
        const cFrom = isoDateOffset(chunkStart);
        const cTo = isoDateOffset(cursorEnd);
        if (onProgress) onProgress(`Fetching Leopards orders (${cFrom} to ${cTo})...`);
        try {
          const qs =
            `api_key=${encodeURIComponent(cfg.leopardsApiKey)}` +
            `&api_password=${encodeURIComponent(cfg.leopardsApiPassword)}` +
            `&from_date=${encodeURIComponent(cFrom)}` +
            `&to_date=${encodeURIComponent(cTo)}`;
          const url = `https://merchantapi.leopardscourier.com/api/getBookedPacketLastStatus/format/json/?${qs}`;
          const res = await courierFetch(url, { method: 'GET', headers: { Accept: 'application/json' } }, cfg);
          const data = res.data || {};
          const list = Array.isArray(data.packet_list)
            ? data.packet_list
            : Array.isArray(data.data)
            ? data.data
            : [];
          if (!list.length && data.error && String(data.error) !== '0' && errors.length < 3) {
            errors.push(`Leopards: ${data.error}`);
          }
          list.forEach((p) => {
            if (!p || !p.tracking_number) return;
            const cn = App.Couriers.normalizeTracking(p.tracking_number);
            if (!cn || seenCN.has(cn)) return;
            seenCN.add(cn);
            const rawSt = String(p.booked_packet_status || p.status || '').trim();
            const norm = classifyCourierStatus(rawSt);
            lcsFetched++;
            const codVal = parseFloat(String(p.cod_value || p.booked_packet_collect_amount || 0).replace(/[^\d.]/g, '')) || 0;
            const bDate = String(p.booking_date || '').slice(0, 10);
            rowsToUpsert.push({
              trackingNumber: cn,
              orderId: String(p.booked_packet_order_id || '').trim(),
              courier: 'Leopards',
              customerName: String(p.consignment_name_eng || p.consignee_name || '').trim(),
              customerPhone: String(p.consignment_phone || p.consignee_phone || '').trim(),
              destinationCity: String(p.destination_city || '').trim(),
              address: String(p.consignment_address || '').trim(),
              codAmount: Math.round(codVal),
              dispatchDate: /^\d{4}-\d{2}-\d{2}$/.test(bDate) ? bDate : toISO,
              status: mapNormalizedToAppStatus(norm),
              courierStatus: rawSt
            });
          });
        } catch (err) {
          if (errors.length < 3) errors.push(`Leopards: ${err.message || 'API error'}`);
        }
        cursorEnd = chunkStart + 1;
      }
    }

    // 2. TRAX SONIC: Smart New Order Discovery via /api/shipment/track/order_id
    if (hasTrax) {
      const base = getTraxBaseUrl(cfg);
      const headers = { Authorization: cfg.traxApiKey, Accept: 'application/json' };
      const existingParcels = App.Storage ? App.Storage.getParcels() : [];

      // Collect all known numeric order IDs (both existing in REED + freshly fetched from Leopards)
      const knownOrderNums = new Set();
      let maxOverallNum = 0;
      let maxTraxNum = 0;
      const parseOrdNum = (oid) => {
        const m = String(oid || '').trim().match(/^#?(\d{4,7})$/);
        return m ? parseInt(m[1], 10) : 0;
      };
      existingParcels.forEach((p) => {
        const n = parseOrdNum(p.orderId);
        if (n > 0) {
          knownOrderNums.add(n);
          if (n > maxOverallNum) maxOverallNum = n;
          if (String(p.courier || '').toLowerCase().includes('trax') && n > maxTraxNum) maxTraxNum = n;
        }
      });
      rowsToUpsert.forEach((r) => {
        const n = parseOrdNum(r.orderId);
        if (n > 0) {
          knownOrderNums.add(n);
          if (n > maxOverallNum) maxOverallNum = n;
        }
      });

      // Build candidate Order IDs to probe on Trax:
      //  a) Keyword bookings ('whatsapp', 'Whatsapp', '#whatsapp')
      //  b) Missing numeric #OrderIDs near the frontier (up to 40 probes max)
      const probeOrderIds = ['whatsapp', 'Whatsapp', '#whatsapp'];
      if (maxOverallNum > 0) {
        const startNum = Math.max(maxOverallNum - 45, maxTraxNum > 0 ? maxTraxNum + 1 : maxOverallNum - 25);
        const endNum = maxOverallNum + 15;
        const missingNums = [];
        for (let n = endNum; n >= startNum; n--) {
          if (!knownOrderNums.has(n)) missingNums.push(`#${n}`);
          if (missingNums.length >= 40) break;
        }
        probeOrderIds.push(...missingNums);
      }

      const parseAnyDateToISO = (raw) => {
        const s = String(raw || '').trim();
        if (!s) return '';
        const isoM = s.match(/(\d{4}-\d{2}-\d{2})/);
        if (isoM) return isoM[1];
        const parsedMs = Date.parse(s);
        if (!isNaN(parsedMs)) {
          const dt = new Date(parsedMs);
          if (dt.getFullYear() >= 2020 && dt.getFullYear() <= 2035) {
            return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
          }
        }
        return '';
      };

      const ingestTraxDetails = (detailsObj) => {
        if (!detailsObj || typeof detailsObj !== 'object') return;
        const list = Array.isArray(detailsObj)
          ? detailsObj
          : Object.values(detailsObj).filter((v) => v && typeof v === 'object' && v.tracking_number);
        list.forEach((d) => {
          const cn = App.Couriers.normalizeTracking(d.tracking_number);
          if (!cn || seenCN.has(cn)) return;
          const hist = Array.isArray(d.tracking_history) ? d.tracking_history : [];
          const oldestHistDate = hist.length ? (hist[hist.length - 1].date_time || hist[hist.length - 1].timestamp || '') : '';
          const bDate =
            parseAnyDateToISO(d.booking_date) ||
            parseAnyDateToISO(d.order_information && d.order_information.order_date) ||
            parseAnyDateToISO(oldestHistDate) ||
            (list.length === 1 ? parseAnyDateToISO(detailsObj.booking_date || detailsObj.order_date) : '');
          // STRICT DATE GUARD: Never default missing/unparseable dates to today!
          if (!bDate || bDate < fromISO || bDate > toISO) return;
          seenCN.add(cn);
          const parsed = parseSonicShipmentDetails(d);
          traxFetched++;
          const amtNum = parseFloat(String(parsed.codAmount || '0').replace(/[^\d.]/g, '')) || 0;
          rowsToUpsert.push({
            trackingNumber: cn,
            orderId: String(parsed.orderId || d.order_id || '').trim(),
            courier: 'Trax',
            customerName: parsed.consignee || '',
            customerPhone: parsed.consigneePhone || '',
            destinationCity: parsed.destination || '',
            address: parsed.consigneeAddress || '',
            itemDescription: parsed.itemSummary || '',
            codAmount: Math.round(amtNum),
            dispatchDate: bDate,
            status: mapNormalizedToAppStatus(parsed.normalizedState),
            courierStatus: parsed.liveStatus || ''
          });
        });
      };

      const batchSize = 8;
      for (let i = 0; i < probeOrderIds.length; i += batchSize) {
        const batch = probeOrderIds.slice(i, i + batchSize);
        if (onProgress) {
          onProgress(`Scanning Trax orders (${Math.min(i + batchSize, probeOrderIds.length)}/${probeOrderIds.length})...`);
        }
        await Promise.all(
          batch.map(async (oid) => {
            try {
              const url = `${base}/api/shipment/track/order_id?order_id=${encodeURIComponent(oid)}&type=0`;
              const res = await courierFetch(url, { method: 'GET', headers }, cfg);
              const data = res.data || {};
              if (data.status === 0 && data.details) {
                ingestTraxDetails(data.details, toISO);
              }
            } catch (err) {
              if (errors.length < 3 && !String(err.message || '').includes('Invalid')) {
                errors.push(`Trax: ${err.message || 'API error'}`);
              }
            }
          })
        );
      }
    }

    // 3. Upsert all fetched orders safely into REED Storage
    let result = { added: [], updated: [], skipped: [] };
    if (rowsToUpsert.length > 0 && App.Storage && App.Storage.bulkAddParcels) {
      result = App.Storage.bulkAddParcels(rowsToUpsert, {
        sheetMode: 'auto',
        updateExisting: true,
        skipCancelled: false
      });
    }

    saveConfig({ lastOrderSyncAt: new Date().toISOString() });

    return {
      ok: true,
      fromDate: fromISO,
      toDate: toISO,
      lcsFetched,
      traxFetched,
      added: result.added ? result.added.length : 0,
      updated: result.updated ? result.updated.length : 0,
      skipped: result.skipped ? result.skipped.length : 0,
      errors
    };
  }

  App.TrackingAPI = {
    DEFAULT_ENDPOINTS,
    loadConfig,
    saveConfig,
    isLocalProxyActive,
    hasLiveCredentials,
    getOfficialPortalUrl,
    trackParcel,
    fetchTraxByOrderId,
    sendTraxRcpRequest,
    sendTraxCrmComplaint,
    syncAllInTransit,
    syncNewOrdersFromAPI,
    verifyCourierScans,
    fetchChequeSettlements,
    startTimelyTrackingLoop
  };
})(window);
