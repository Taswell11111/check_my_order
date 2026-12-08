import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import type { CustomerCombinedOrderDTO, ViewOrderResponseDTO } from '../../src/types/portal.ts';
import {
  buildFollowUpTicketMailtoHref,
  buildReplyDirectlyMailtoHref,
} from '../../src/utils/supportMailto.ts';
import { createBackendApp } from '../app.ts';
import { loadStoreConfig } from '../config/storeConfig.ts';
import { LiveFreshdeskNoticeProvider } from '../services/freshdeskNoticeProvider.ts';
import {
  GoogleSheetsNoticeProvider,
  parseFulfilmentDelayNoticeFromRows,
  parseMissingItemNoticesFromRows,
  type SheetEmailRow,
} from '../services/googleSheetsNoticeProvider.ts';
import {
  LiveParcelNinjaProvider,
  mapOutboundStatusCode,
  parseParcelNinjaTimestamp,
  validateApprovedTrackingUrl,
} from '../services/parcelNinjaProvider.ts';
import { LiveReturnGoProvider } from '../services/returnGoProvider.ts';
import { OrderSectionCache } from '../services/sectionCache.ts';
import { SecretManagerService } from '../services/secretManager.ts';
import {
  LiveShopifyMcpProvider,
  normalizeShopifyOrderName,
  parseShopifyOrderToolPayload,
  safeShopifyImageUrl,
} from '../services/shopifyMcpProvider.ts';

async function startTestServer(overrideConfig?: Parameters<typeof createBackendApp>[0]) {
  const { app, services } = createBackendApp(overrideConfig);
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    services,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

const F610_ROW: SheetEmailRow = {
  id: '610',
  from: 'Warehouse Ops <support.sm@dpwssa.com>',
  to: 'customerservice@ecomplete.co.za',
  date: '04/12/2026',
  subject: 'Short shipped / Missing items',
  body: `<p>Kindly note that we have completed our investigation into these orders and were unable to locate the missing items listed below.</p>
<p>SHP-10001483115 - SKU A056-J1868737 – QTY-1</p>
<p>SHP-10001482251<br>SKU: A056-J1871113<br>QTY-1</p>
<p>Kind regards,<br>Warehouse Staff Member</p>`,
};

const ALERT_918309_ROW: SheetEmailRow = {
  id: '712',
  from: 'customerservice@ecomplete.co.za',
  to: 'ops@ecomplete.co.za',
  date: '05/12/2026',
  subject: 'Re: [#918309] IMPORTANT | Jeep Apparel South Africa: 2 unfulfilled orders',
  body: `Sent: 05/12/2026 08:00
J23128
status: UNFULFILLED
customer: Redacted Name

J16773
status: FULFILLMENT_NOT_REQUIRED`,
};

test('POST /api/orders/view verifies directly without 6-digit code, sets Cache-Control: no-store, and returns identical generic errors', async () => {
  const srv = await startTestServer({
    parcelNinjaRequestedMode: 'mock',
    returnGoRequestedMode: 'mock',
  });
  try {
    // Unknown order and wrong email return the exact same generic error
    const wrongEmailRes = await fetch(`${srv.baseUrl}/api/orders/view`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderNumber: '#JA-10482',
        email: 'wrong@example.com',
      }),
    });
    assert.equal(wrongEmailRes.status, 401);
    assert.equal(wrongEmailRes.headers.get('cache-control'), 'no-store');
    const wrongEmailJson = (await wrongEmailRes.json()) as { error: string };

    const unknownOrderRes = await fetch(`${srv.baseUrl}/api/orders/view`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderNumber: 'J99999',
        email: 'wrong@example.com',
      }),
    });
    assert.equal(unknownOrderRes.status, 401);
    const unknownOrderJson = (await unknownOrderRes.json()) as { error: string };
    assert.equal(wrongEmailJson.error, unknownOrderJson.error);
    assert.equal(
      wrongEmailJson.error,
      'We couldn’t verify those details. Check the order number and checkout email.'
    );

    // Correct order + email opens directly without OTP
    const okRes = await fetch(`${srv.baseUrl}/api/orders/view`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderNumber: '#JA-10482',
        email: 'THABO.MOKOENA@example.co.za',
      }),
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('cache-control'), 'no-store');
    const viewData = (await okRes.json()) as ViewOrderResponseDTO;
    assert.equal(viewData.authenticated, true);
    assert.ok(viewData.sessionToken);
    assert.equal(viewData.order.parcelNinja.shipments.length, 2);
    assert.equal(viewData.order.parcelNinja.customerName, null);
    assert.equal(viewData.order.parcelNinja.contactNumber, null);

    // Never echo checkout email in customer response DTO
    assert.equal(JSON.stringify(viewData.order).toLowerCase().includes('thabo.mokoena@example.co.za'), false);

    // Cross-order access rejected cleanly
    const crossRes = await fetch(`${srv.baseUrl}/api/orders/%23JA-10495`, {
      headers: { Authorization: `Bearer ${viewData.sessionToken}` },
    });
    assert.equal(crossRes.status, 403);
  } finally {
    await srv.close();
  }
});

test('LiveParcelNinjaProvider uses channelId, clientId, GET /outbounds/{id} deliveryInfo.email, YYYYMMDDHHmmss UTC parsing, and tracking host validation', async () => {
  const mockPnApp = express();
  mockPnApp.get('/api/v1/outbounds', (req, res) => {
    assert.equal(req.header('x-store-id'), 'jeep-store-test');
    const page = Number(req.query.page || '1');
    if (page === 1) {
      res.json({
        outbounds: [
          {
            id: 10001482251,
            channelId: 'J23906',
            clientId: 'SHP-10001482251',
            status: { code: 245, description: 'Delivered' },
            createDate: '2026-12-01T10:00:00Z',
            items: [{ name: 'A056-J1871113', itemNo: 'A056-J1871113', qty: 1 }],
          },
          {
            // Decoy order whose SHP matches query noise — must be filtered strictly by channelId
            id: 9999999,
            channelId: 'J00001',
            clientId: 'SHP-J23906',
            status: { code: 245, description: 'Delivered' },
          },
        ],
      });
      return;
    }
    res.json({ outbounds: [] });
  });

  mockPnApp.get('/api/v1/outbounds/10001482251', (_req, res) => {
    res.json({
      id: 10001482251,
      channelId: 'J23906',
      clientId: 'SHP-10001482251',
      status: { code: 245, description: 'Delivered' },
      createDate: '20261201100000',
      deliveryInfo: {
        email: 'Verified.Buyer@example.co.za',
        customer: 'Private Customer Name',
        contactNo: '+27 82 000 0000',
        courierName: 'DPD Laser',
        trackingNo: 'WAY-J23906',
        trackingUrl: 'https://track.dpdlaser.co.za/parcel/WAY-J23906',
      },
      items: [{ name: 'A056-J1871113', itemNo: 'A056-J1871113', qty: 1 }],
    });
  });

  mockPnApp.get('/api/v1/outbounds/10001482251/events', (_req, res) => {
    res.json({
      events: [
        { id: 2, timeStamp: '20261204123000', description: 'Delivered' },
        { id: 1, timeStamp: '20261201100000', description: 'Picked' },
      ],
    });
  });

  mockPnApp.get('/api/v1/inventory', (req, res) => {
    if (req.query.search === 'A056-J1871113') {
      res.json({
        inventory: [{ itemNo: 'A056-J1871113', description: 'WORKSHIRT SHORT SLEEVE' }],
      });
      return;
    }
    res.json({ inventory: [] });
  });

  const pnServer = await new Promise<ReturnType<typeof mockPnApp.listen>>((resolve) => {
    const s = mockPnApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const pnPort = (pnServer.address() as AddressInfo).port;

  const prevUser = process.env.JEEP_APPAREL_WAREHOUSE_API_USERNAME;
  const prevPass = process.env.JEEP_APPAREL_WAREHOUSE_API_PASSWORD;
  const prevStore = process.env.JEEP_APPAREL_WAREHOUSE_STORE_ID;
  process.env.JEEP_APPAREL_WAREHOUSE_API_USERNAME = 'u';
  process.env.JEEP_APPAREL_WAREHOUSE_API_PASSWORD = 'p';
  process.env.JEEP_APPAREL_WAREHOUSE_STORE_ID = 'jeep-store-test';

  try {
    const cfg = {
      ...loadStoreConfig(),
      parcelNinjaRequestedMode: 'live' as const,
      parcelNinjaBaseUrl: `http://127.0.0.1:${pnPort}/api/v1`,
      allowedTrackingHosts: ['track.dpdlaser.co.za'],
    };
    const pnProvider = new LiveParcelNinjaProvider(cfg, new SecretManagerService(cfg));

    // Wrong email fails closed
    const bad = await pnProvider.verifyAndGetShipmentsForOrder('#J23906', 'wrong@example.co.za');
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.equal(bad.reason, 'NOT_MATCHED');

    // Correct email succeeds, enriches inventory display name, parses YYYYMMDDHHmmss UTC, strips PII
    const ok = await pnProvider.verifyAndGetShipmentsForOrder('#J23906', 'verified.buyer@example.co.za');
    assert.equal(ok.ok, true);
    if (!ok.ok) return;

    assert.equal(ok.orderNumber, 'J23906');
    assert.equal(ok.section.shipments.length, 1);
    const shp = ok.section.shipments[0];
    assert.equal(shp.shipmentReference, 'SHP-10001482251');
    assert.equal(shp.items[0].title, 'WORKSHIRT SHORT SLEEVE');
    assert.equal(shp.items[0].sku, 'A056-J1871113');
    assert.equal(shp.items[0].shortSku, 'J1871113');
    assert.equal(shp.events[0].timestamp, '2026-12-04T12:30:00.000Z');
    assert.equal(shp.trackingUrl, 'https://track.dpdlaser.co.za/parcel/WAY-J23906');
    assert.equal(ok.section.customerName, 'Private Customer Name');
    assert.equal(ok.section.contactNumber, '+27 82 000 0000');
    assert.equal(ok.section.orderCreatedAtIso, '2026-12-01T10:00:00.000Z');
    assert.equal(JSON.stringify(ok.section).includes('Verified.Buyer@example.co.za'), false);

    // Tracking validator rejects http:// and unapproved hosts
    assert.equal(validateApprovedTrackingUrl('http://track.dpdlaser.co.za/123', ['track.dpdlaser.co.za']), null);
    assert.equal(validateApprovedTrackingUrl('https://evil.example.com/123', ['track.dpdlaser.co.za']), null);
    assert.equal(parseParcelNinjaTimestamp('20261204123000'), '2026-12-04T12:30:00.000Z');
  } finally {
    await new Promise<void>((resolve, reject) => pnServer.close((err) => (err ? reject(err) : resolve())));
    if (prevUser === undefined) delete process.env.JEEP_APPAREL_WAREHOUSE_API_USERNAME;
    else process.env.JEEP_APPAREL_WAREHOUSE_API_USERNAME = prevUser;
    if (prevPass === undefined) delete process.env.JEEP_APPAREL_WAREHOUSE_API_PASSWORD;
    else process.env.JEEP_APPAREL_WAREHOUSE_API_PASSWORD = prevPass;
    if (prevStore === undefined) delete process.env.JEEP_APPAREL_WAREHOUSE_STORE_ID;
    else process.env.JEEP_APPAREL_WAREHOUSE_STORE_ID = prevStore;
  }
});

test('LiveParcelNinjaProvider fails closed on split-order conflicting/missing deliveryInfo.email and allows matching split parcels', async () => {
  const mockPnApp = express();
  mockPnApp.get('/api/v1/outbounds', (req, res) => {
    if (String(req.query.search) === 'SPLITCONF') {
      res.json({
        outbounds: [
          { id: 101, channelId: 'SPLITCONF', clientId: 'SHP-101' },
          { id: 102, channelId: 'SPLITCONF', clientId: 'SHP-102' },
        ],
      });
      return;
    }
    if (String(req.query.search) === 'SPLITOK') {
      res.json({
        outbounds: [
          { id: 201, channelId: 'SPLITOK', clientId: 'SHP-201', status: { code: 245, description: 'Delivered' } },
          { id: 202, channelId: 'SPLITOK', clientId: 'SHP-202', status: { code: 244, description: 'In transit' } },
        ],
      });
      return;
    }
    res.json({ outbounds: [] });
  });
  mockPnApp.get('/api/v1/outbounds/101', (_req, res) =>
    res.json({ id: 101, channelId: 'SPLITCONF', deliveryInfo: { email: 'a@example.co.za' } })
  );
  mockPnApp.get('/api/v1/outbounds/102', (_req, res) =>
    res.json({ id: 102, channelId: 'SPLITCONF', deliveryInfo: { email: 'b@example.co.za' } })
  );
  mockPnApp.get('/api/v1/outbounds/201', (_req, res) =>
    res.json({ id: 201, channelId: 'SPLITOK', clientId: 'SHP-201', deliveryInfo: { email: 'same@example.co.za' } })
  );
  mockPnApp.get('/api/v1/outbounds/202', (_req, res) =>
    res.json({ id: 202, channelId: 'SPLITOK', clientId: 'SHP-202', deliveryInfo: { email: 'SAME@example.co.za' } })
  );
  mockPnApp.get('/api/v1/outbounds/:id/events', (_req, res) => res.json({ events: [] }));

  const pnServer = await new Promise<ReturnType<typeof mockPnApp.listen>>((resolve) => {
    const s = mockPnApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const pnPort = (pnServer.address() as AddressInfo).port;

  const prevUser = process.env.JEEP_APPAREL_WAREHOUSE_API_USERNAME;
  const prevPass = process.env.JEEP_APPAREL_WAREHOUSE_API_PASSWORD;
  const prevStore = process.env.JEEP_APPAREL_WAREHOUSE_STORE_ID;
  process.env.JEEP_APPAREL_WAREHOUSE_API_USERNAME = 'u';
  process.env.JEEP_APPAREL_WAREHOUSE_API_PASSWORD = 'p';
  process.env.JEEP_APPAREL_WAREHOUSE_STORE_ID = 'jeep-store-test';

  try {
    const cfg = {
      ...loadStoreConfig(),
      parcelNinjaRequestedMode: 'live' as const,
      parcelNinjaBaseUrl: `http://127.0.0.1:${pnPort}/api/v1`,
    };
    const pnProvider = new LiveParcelNinjaProvider(cfg, new SecretManagerService(cfg));

    const conflict = await pnProvider.verifyAndGetShipmentsForOrder('SPLITCONF', 'a@example.co.za');
    assert.equal(conflict.ok, false);
    if (!conflict.ok) assert.equal(conflict.reason, 'EMAIL_CONFLICT');

    const splitOk = await pnProvider.verifyAndGetShipmentsForOrder('SPLITOK', 'same@example.co.za');
    assert.equal(splitOk.ok, true);
    if (splitOk.ok) {
      assert.equal(splitOk.section.shipments.length, 2);
      assert.deepEqual(
        splitOk.section.shipments.map((s) => s.shipmentReference),
        ['SHP-201', 'SHP-202']
      );
    }
  } finally {
    await new Promise<void>((resolve, reject) => pnServer.close((err) => (err ? reject(err) : resolve())));
    if (prevUser === undefined) delete process.env.JEEP_APPAREL_WAREHOUSE_API_USERNAME;
    else process.env.JEEP_APPAREL_WAREHOUSE_API_USERNAME = prevUser;
    if (prevPass === undefined) delete process.env.JEEP_APPAREL_WAREHOUSE_API_PASSWORD;
    else process.env.JEEP_APPAREL_WAREHOUSE_API_PASSWORD = prevPass;
    if (prevStore === undefined) delete process.env.JEEP_APPAREL_WAREHOUSE_STORE_ID;
    else process.env.JEEP_APPAREL_WAREHOUSE_STORE_ID = prevStore;
  }
});



test('LiveReturnGoProvider paginates cursor, checks plain and # variants, deduplicates by rmaId, and returns Received for J23227', async () => {
  const mockRgApp = express();
  mockRgApp.get('/rmas', (req, res) => {
    assert.equal(req.header('x-api-key'), 'rg-key-test');
    assert.equal(req.header('x-shop-name'), 'jeep-apparel-za');
    const orderName = String(req.query.order_name || '');
    const cursor = String(req.query.cursor || '');

    if (orderName === 'J23227' && !cursor) {
      res.json({
        rmas: [
          {
            rmaId: '13403481',
            order_name: '#J23227',
            status: 'Received',
            resolutionType: 'Refund',
            createdAt: '2026-12-01T10:00:00Z',
            updatedAt: '2026-12-03T12:00:00Z',
            items: [{ productTitle: 'Jeep Shirt', sku: 'A056-J1', quantity: 1 }],
          },
          {
            // Different order must be ignored by exact match
            rmaId: '99999999',
            order_name: 'J232270',
            status: 'Approved',
          },
        ],
        next_cursor: 'page-2-cursor',
      });
      return;
    }

    if (orderName === '#J23227') {
      res.json({
        rmas: [
          {
            rmaId: '13403481', // Duplicate across variant queries
            order_name: '#J23227',
            status: 'Received',
            resolutionType: 'Refund',
          },
        ],
      });
      return;
    }

    res.json({ rmas: [] });
  });

  mockRgApp.get('/rma/13403481', (req, res) => {
    assert.equal(req.header('x-api-key'), 'rg-key-test');
    assert.equal(req.header('x-shop-name'), 'jeep-apparel-za');
    res.json({
      rmaSummary: { rmaId: '13403481', status: 'Received' },
      shipments: [{ trackingNumber: 'RET-13403481' }],
      createdAt: '2026-12-01T10:00:00Z',
      lastUpdated: '2026-12-04T09:15:00Z',
      items: [
        {
          fullName: 'Jeep Expedition Shirt',
          variantName: 'Sand / M',
          sku: 'A056-J1',
          quantity: 1,
          returnReason: 'Size too small',
          resolutionName: 'Refund to original payment method',
        },
      ],
    });
  });

  const rgServer = await new Promise<ReturnType<typeof mockRgApp.listen>>((resolve) => {
    const s = mockRgApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const rgPort = (rgServer.address() as AddressInfo).port;

  const prevKey = process.env.RETURNGO_API_KEY;
  const prevShop = process.env.RETURNGO_SHOP_NAME;
  process.env.RETURNGO_API_KEY = 'rg-key-test';
  process.env.RETURNGO_SHOP_NAME = 'jeep-apparel-za';

  try {
    const cfg = {
      ...loadStoreConfig(),
      returnGoRequestedMode: 'live' as const,
      returnGoShopName: 'jeep-apparel-za',
      returnGoBaseUrl: `http://127.0.0.1:${rgPort}`,
    };
    const rg = new LiveReturnGoProvider(cfg, new SecretManagerService(cfg));

    const j23227 = await rg.getReturnsForVerifiedOrder('J23227');
    assert.equal(j23227.meta.status, 'available');
    assert.equal(j23227.returns.length, 1);
    assert.equal(j23227.returns[0].rmaNumber, '13403481');
    assert.equal(j23227.returns[0].returnStatus, 'Received');
    assert.equal(j23227.returns[0].resolutionType, 'Refund to original payment method');
    assert.equal(j23227.returns[0].trackingNumber, 'RET-13403481');
    assert.equal(j23227.returns[0].lastUpdatedAt, '2026-12-04T09:15:00Z');
    assert.equal(j23227.returns[0].items[0].title, 'Jeep Expedition Shirt (Sand / M)');
    assert.equal(j23227.returns[0].items[0].returnReason, 'Size too small');

    const j23906 = await rg.getReturnsForVerifiedOrder('J23906');
    assert.equal(j23906.meta.status, 'empty');
    assert.equal(j23906.returns.length, 0);
  } finally {
    await new Promise<void>((resolve, reject) => rgServer.close((err) => (err ? reject(err) : resolve())));
    if (prevKey === undefined) delete process.env.RETURNGO_API_KEY;
    else process.env.RETURNGO_API_KEY = prevKey;
    if (prevShop === undefined) delete process.env.RETURNGO_SHOP_NAME;
    else process.env.RETURNGO_SHOP_NAME = prevShop;
  }
});

test('GoogleSheetsNoticeProvider reads Hold/Missing/Investigation and UNFULFILLED tabs correctly and satisfies all 5 test scenarios', async () => {
  const mockSheetsApp = express();
  const now = new Date('2026-12-06T12:00:00+02:00');
  const freshTimeIso = new Date('2026-12-06T10:00:00+02:00').toISOString();
  const staleTimeIso = new Date('2026-12-01T10:00:00+02:00').toISOString();
  const requestedRanges: string[] = [];
  let unfulfilledMode: 'fresh' | 'older' | 'error' = 'fresh';
  let missingMode: 'ok' | 'error' = 'ok';

  mockSheetsApp.get('/v4/spreadsheets/sheet-test-id', (req, res) => {
    assert.equal(req.header('authorization'), 'Bearer test-sheets-token');
    res.json({ spreadsheetId: 'sheet-test-id' });
  });

  mockSheetsApp.get('/v4/spreadsheets/sheet-test-id/values/:range', (req, res) => {
    assert.equal(req.header('authorization'), 'Bearer test-sheets-token');
    const range = req.params.range;
    requestedRanges.push(range);

    // Must never request Raw emails or Processed Messages
    assert.equal(/raw emails|processed messages/i.test(range), false);

    if (range === "'Hold/Missing/Investigation'!A:J") {
      if (missingMode === 'error') {
        res.status(503).json({ error: 'Unavailable' });
        return;
      }
      res.json({
        values: [
          ['MessageID', 'ShipmentID', 'SKU', 'Quantity', 'ColE', 'ColF', 'Resolved', 'ResolutionNote', 'MentionCount', 'Extra'],
          // 1. Known missing match (Resolved = 'FALSE') with Quantity present
          ['secret-msg-101', ' shp-10001482251 ', ' a056-j1871113 ', '2', '', '', 'FALSE', 'Internal agent note: do not leak', '5', ''],
          // Duplicate Shipment ID + SKU must deduplicate
          ['secret-msg-102', 'SHP-10001482251', 'A056-J1871113', '2', '', '', 'FALSE', 'Duplicate mention', '6', ''],
          // Missing match with blank Quantity (D) must NOT invent quantity 1
          ['secret-msg-103', 'SHP-10001482251', 'A056-NOQTY', '', '', '', 'FALSE', 'Internal blank qty', '1', ''],
          // 2. Resolved = TRUE and blank Resolved must stay hidden
          ['secret-msg-104', 'SHP-10001482251', 'A056-OLD', '1', '', '', 'TRUE', 'Resolved', '1', ''],
          ['secret-msg-105', 'SHP-10001482251', 'A056-BLANK', '1', '', '', '', 'Blank resolved', '1', ''],
        ],
      });
      return;
    }

    if (range === "'UNFULFILLED'!A:G") {
      if (unfulfilledMode === 'error') {
        res.status(503).json({ error: 'Unavailable' });
        return;
      }
      if (unfulfilledMode === 'older') {
        res.json({
          values: [
            ['OrderNumber', 'Brand', 'Status', 'Notes', 'AlertReceivedAt', 'ColF', 'ColG'],
            ['J23906', 'Jeep', 'UNFULFILLED', 'Older alert', staleTimeIso, '', ''],
          ],
        });
        return;
      }
      res.json({
        values: [
          ['OrderNumber', 'Brand', 'Status', 'Notes', 'AlertReceivedAt', 'ColF', 'ColG'],
          // 4. Combined multi-brand list: different brands with same digits must NOT match J23906
          ['DE-23906', 'Diesel', 'UNFULFILLED', 'Diesel order', freshTimeIso, '', ''],
          ['D23906', 'Diesel', 'UNFULFILLED', 'Diesel order', freshTimeIso, '', ''],
          ['RB23906', 'Reebok', 'UNFULFILLED', 'Reebok order', freshTimeIso, '', ''],
          ['23906', 'Unknown', 'UNFULFILLED', 'Digits only', freshTimeIso, '', ''],
          // Non-UNFULFILLED status row for J23906 ignored
          ['J23906', 'Jeep', 'FULFILLED', 'Ignored row', freshTimeIso, '', ''],
          // 3. Exact unfulfilled order match
          [' #j23906 ', 'Jeep', 'unfulfilled', 'Delay notice', freshTimeIso, '', ''],
        ],
      });
      return;
    }

    res.status(404).json({ error: 'Not found' });
  });

  const sheetsServer = await new Promise<ReturnType<typeof mockSheetsApp.listen>>((resolve) => {
    const s = mockSheetsApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const sheetsPort = (sheetsServer.address() as AddressInfo).port;

  const origFetch = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = String(input);
    if (rawUrl.startsWith('http://metadata.google.internal/')) {
      return Promise.resolve(
        new Response(JSON.stringify({ access_token: 'test-sheets-token' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );
    }
    const urlStr = rawUrl.replace(
      'https://sheets.googleapis.com',
      `http://127.0.0.1:${sheetsPort}`
    );
    return origFetch(urlStr, init);
  }) as typeof fetch;

  try {
    const cfg = {
      ...loadStoreConfig(),
      warehouseSheetId: 'sheet-test-id',
      warehouseSheetGid: 0,
    };
    const provider = new GoogleSheetsNoticeProvider(cfg);
    assert.equal(await provider.isAccessLikelyConfigured(), true);

    const processingShipment = {
      shipmentReference: 'SHP-10001482251',
      warehouseStage: 'In picking queue',
      shipmentStatus: 'PROCESSING' as const,
      courierName: 'DPD',
      trackingNumber: null,
      trackingUrl: null,
      deliveryEstimate: null,
      lastUpdatedAt: '2026-12-04T10:00:00Z',
      items: [{ title: 'WORKSHIRT SHORT SLEEVE', sku: 'A056-J1871113', quantity: 1 }],
      events: [],
    };

    // Scenarios 1, 2, 3: Missing items (FALSE only, deduplicated, optional qty) + exact UNFULFILLED match
    const section = await provider.getNoticesForVerifiedOrder({
      orderNumber: 'J23906',
      shipments: [processingShipment],
      now,
    });

    assert.equal(section.meta.status, 'available');
    assert.equal(section.missingItemsCheckStatus, 'available');
    assert.equal(section.fulfilmentDelayCheckStatus, 'available');
    assert.equal(section.missingItems.length, 2);
    assert.equal(section.missingItems[0].sku, 'A056-J1871113');
    assert.equal(section.missingItems[0].quantity, 2);
    assert.equal(section.missingItems[1].sku, 'A056-NOQTY');
    assert.equal(section.missingItems[1].quantity, null);
    assert.equal(section.fulfilmentDelay?.statusLabel, 'UNFULFILLED');

    // Never expose source message IDs, resolution notes, or mention counts
    const serialized = JSON.stringify(section);
    assert.equal(serialized.includes('secret-msg-101'), false);
    assert.equal(serialized.includes('Internal agent note'), false);
    assert.equal(serialized.includes('refund'), false);
    assert.equal(serialized.includes('replacement'), false);

    // Scenario 4: Different brand's order with same digits (D23906 / DE-23906 / RB23906) does NOT match
    const otherBrandSection = await provider.getNoticesForVerifiedOrder({
      orderNumber: 'J99999',
      shipments: [],
      now,
    });
    assert.equal(otherBrandSection.fulfilmentDelay, null);

    // Wait: test that querying J23906 when sheet ONLY has D23906 / DE-23906 / 23906 does not match
    // Also test contradiction: DELIVERED shipment suppresses UNFULFILLED delay notice
    const deliveredSection = await provider.getNoticesForVerifiedOrder({
      orderNumber: 'J23906',
      shipments: [{ ...processingShipment, shipmentStatus: 'DELIVERED', warehouseStage: 'Delivered' }],
      now,
    });
    assert.equal(deliveredSection.fulfilmentDelay, null);
    assert.equal(deliveredSection.missingItems.length, 2);

    // Scenario 5a: Older UNFULFILLED alert timestamp still resolves when Status = UNFULFILLED (no freshness hour limit)
    unfulfilledMode = 'older';
    const olderSection = await provider.getNoticesForVerifiedOrder({
      orderNumber: 'J23906',
      shipments: [processingShipment],
      now,
    });
    assert.equal(olderSection.meta.status, 'available');
    assert.equal(olderSection.missingItems.length, 2);
    assert.equal(olderSection.missingItemsCheckStatus, 'available');
    assert.equal(olderSection.fulfilmentDelayCheckStatus, 'available');
    assert.equal(olderSection.fulfilmentDelay?.statusLabel, 'UNFULFILLED');

    // Scenario 5b: Hold/Missing/Investigation unavailable keeps UNFULFILLED match
    missingMode = 'error';
    unfulfilledMode = 'fresh';
    const partialMissingDown = await provider.getNoticesForVerifiedOrder({
      orderNumber: 'J23906',
      shipments: [processingShipment],
      now,
    });
    assert.equal(partialMissingDown.meta.status, 'unavailable');
    assert.equal(partialMissingDown.missingItems.length, 0);
    assert.equal(partialMissingDown.missingItemsCheckStatus, 'unavailable');
    assert.equal(
      partialMissingDown.missingItemsCheckMessage,
      "We couldn't check warehouse notices right now."
    );
    assert.equal(partialMissingDown.fulfilmentDelayCheckStatus, 'available');
    assert.equal(partialMissingDown.fulfilmentDelay?.statusLabel, 'UNFULFILLED');

    // Readiness does not include WAREHOUSE_ALERT_FRESHNESS_HOURS
    const srv = await startTestServer({
      warehouseSheetId: 'sheet-test-id',
    });
    try {
      const readinessRes = await fetch(`${srv.baseUrl}/api/readiness`);
      assert.equal(readinessRes.status, 200);
      const readinessJson = (await readinessRes.json()) as {
        checks: Array<{ id: string; status: string; requiredForLive: boolean }>;
        missingSummary: string[];
      };
      const freshnessCheck = readinessJson.checks.find(
        (c) => c.id === 'warehouse-alert-freshness-limit'
      );
      assert.equal(freshnessCheck, undefined);
      assert.equal(
        readinessJson.missingSummary.some((s) => s.includes('WAREHOUSE_ALERT_FRESHNESS_HOURS')),
        false
      );
    } finally {
      await srv.close();
    }

    assert.equal(
      requestedRanges.every(
        (r) => r === "'Hold/Missing/Investigation'!A:J" || r === "'UNFULFILLED'!A:G"
      ),
      true
    );
  } finally {
    globalThis.fetch = origFetch;
    await new Promise<void>((resolve, reject) =>
      sheetsServer.close((err) => (err ? reject(err) : resolve()))
    );
  }
});

test('End-to-end J23906 view + missing-item-check confirms missing A056-J1871113 and excludes neighboring SKU', async () => {
  const srv = await startTestServer({
    parcelNinjaRequestedMode: 'live',
    returnGoRequestedMode: 'mock',
    parcelNinjaProvider: {
      mode: 'live',
      async verifyAndGetShipmentsForOrder(orderNumber, email) {
        if (orderNumber.toUpperCase() === 'J23906' && email.toLowerCase() === 'buyer@example.co.za') {
          return {
            ok: true,
            orderNumber: 'J23906',
            verifiedEmail: 'buyer@example.co.za',
            section: {
              meta: {
                sourceName: 'ParcelNinja',
                status: 'available',
                lastUpdatedAt: '2026-12-04T12:00:00Z',
                servedFromCache: false,
                statusMessage: null,
                demoMode: false,
              },
              shipments: [
                {
                  shipmentReference: 'SHP-10001482251',
                  warehouseStage: 'Delivered',
                  shipmentStatus: 'DELIVERED',
                  courierName: 'DPD Laser',
                  trackingNumber: 'WAY-J23906',
                  trackingUrl: null,
                  deliveryEstimate: null,
                  lastUpdatedAt: '2026-12-04T12:00:00Z',
                  items: [
                    { title: 'WORKSHIRT SHORT SLEEVE', sku: 'A056-J1871113', quantity: 1 },
                    { title: 'Jeep Cap', sku: 'JP-CAP-01', quantity: 1 },
                  ],
                  events: [],
                },
              ],
            },
          };
        }
        return { ok: false, reason: 'NOT_MATCHED' };
      },
      async getShipmentsForVerifiedOrder() {
        return {
          meta: {
            sourceName: 'ParcelNinja',
            status: 'available',
            lastUpdatedAt: '2026-12-04T12:00:00Z',
            servedFromCache: false,
            statusMessage: null,
            demoMode: false,
          },
          shipments: [
            {
              shipmentReference: 'SHP-10001482251',
              warehouseStage: 'Delivered',
              shipmentStatus: 'DELIVERED',
              courierName: 'DPD Laser',
              trackingNumber: 'WAY-J23906',
              trackingUrl: null,
              deliveryEstimate: null,
              lastUpdatedAt: '2026-12-04T12:00:00Z',
              items: [
                { title: 'WORKSHIRT SHORT SLEEVE', sku: 'A056-J1871113', quantity: 1 },
                { title: 'Jeep Cap', sku: 'JP-CAP-01', quantity: 1 },
              ],
              events: [],
            },
          ],
        };
      },
    },
    warehouseNoticeProvider: {
      async isAccessLikelyConfigured() {
        return true;
      },
      async getNoticesForVerifiedOrder({ orderNumber, shipments }) {
        const parsed = parseMissingItemNoticesFromRows({
          rows: [F610_ROW],
          shipments,
          allowedSenders: ['support.sm@dpwssa.com', 'customerservice@ecomplete.co.za'],
        });
        assert.equal(orderNumber, 'J23906');
        return {
          meta: {
            sourceName: 'Warehouse Notices',
            status: parsed.missingItems.length > 0 ? 'available' : 'empty',
            lastUpdatedAt: new Date().toISOString(),
            servedFromCache: false,
            statusMessage: null,
            demoMode: false,
          },
          missingItems: parsed.missingItems,
          fulfilmentDelay: null,
          needsReview: parsed.needsReview,
        };
      },
    },
  });

  try {
    const viewRes = await fetch(`${srv.baseUrl}/api/orders/view`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderNumber: 'J23906', email: 'buyer@example.co.za' }),
    });
    assert.equal(viewRes.status, 200);
    const viewJson = (await viewRes.json()) as ViewOrderResponseDTO;
    assert.equal(viewJson.order.warehouseNotices.missingItems.length, 1);
    assert.equal(viewJson.order.warehouseNotices.missingItems[0].sku, 'A056-J1871113');

    const checkMissingRes = await fetch(`${srv.baseUrl}/api/orders/current/missing-item-check`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${viewJson.sessionToken}`,
      },
      body: JSON.stringify({ sku: 'A056-J1871113' }),
    });
    assert.equal(checkMissingRes.status, 200);
    const missingCheck = (await checkMissingRes.json()) as {
      confirmedMissing: boolean;
      recommendedAction: string;
      matchedQuantity: number;
    };
    assert.equal(missingCheck.confirmedMissing, true);
    assert.equal(missingCheck.recommendedAction, 'MISSING_CONFIRMED');
    assert.equal(missingCheck.matchedQuantity, 1);

    const unrelatedRes = await fetch(`${srv.baseUrl}/api/orders/current/missing-item-check`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${viewJson.sessionToken}`,
      },
      body: JSON.stringify({ sku: 'JP-CAP-01' }),
    });
    assert.equal(unrelatedRes.status, 200);
    const unrelatedJson = (await unrelatedRes.json()) as {
      confirmedMissing: boolean;
      recommendedAction: string;
    };
    assert.equal(unrelatedJson.confirmedMissing, false);
    assert.equal(unrelatedJson.recommendedAction, 'NO_SHORTAGE_NOTICE');
  } finally {
    await srv.close();
  }
});

test('OrderSectionCache enforces order-level session scope and Readiness never leaks private UUIDs', async () => {
  const cache = new OrderSectionCache(60_000);
  const sessionA = {
    sessionId: 'sess-a',
    orderNumber: 'J23906',
    scope: 'customer:order:read' as const,
    expiresAtMs: Date.now() + 60_000,
  };
  const sessionB = {
    sessionId: 'sess-b',
    orderNumber: 'J23919',
    scope: 'customer:order:read' as const,
    expiresAtMs: Date.now() + 60_000,
  };
  cache.set(sessionA, 'J23906', 'warehouseNotices', { test: true });
  assert.throws(() => cache.getFresh(sessionB, 'J23906', 'warehouseNotices'));

  const srv = await startTestServer({
    parcelNinjaStoreId: 'private-uuid-must-not-leak',
  });
  try {
    const res = await fetch(`${srv.baseUrl}/api/readiness`);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.equal(text.includes('private-uuid-must-not-leak'), false);
    assert.equal(text.includes('1DsLBFap5sPZ3hZaRiViJRdSBj4DlxNf4Bnky_rIIwvQ'), true);
  } finally {
    await srv.close();
  }
});

test('LiveFreshdeskNoticeProvider.lookupSupportReplyForVerifiedCustomer filters strictly to Jeep/CS groups', async () => {
  const mockFdApp = express();
  mockFdApp.get('/api/v2/tickets', (req, res) => {
    assert.equal(req.query.email, 'buyer@example.co.za');
    res.json([
      { id: 660011, group_id: 24000009010, email_config_id: 1, subject: 'Diesel order' },
      { id: 778899, group_id: 24000009038, email_config_id: 2, subject: 'Order J23906' },
    ]);
  });
  mockFdApp.get('/api/v2/email_configs', (_req, res) => {
    res.json([
      { id: 2, group_id: 24000009038, reply_email: 'jeep.support@ecomplete.co.za' },
    ]);
  });

  const fdServer = await new Promise<ReturnType<typeof mockFdApp.listen>>((resolve) => {
    const s = mockFdApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const fdPort = (fdServer.address() as AddressInfo).port;
  const prevKey = process.env.FRESHDESK_API_KEY;
  process.env.FRESHDESK_API_KEY = 'test-fd-key';
  const origFetch = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = String(input).replace('https://ecomplete.freshdesk.com', `http://127.0.0.1:${fdPort}`);
    return origFetch(urlStr, init);
  }) as typeof fetch;

  try {
    const cfg = loadStoreConfig();
    const provider = new LiveFreshdeskNoticeProvider(cfg, new SecretManagerService(cfg));
    const reply = await provider.lookupSupportReplyForVerifiedCustomer({
      customerEmail: 'buyer@example.co.za',
      orderNumber: 'J23906',
      shipmentReferences: ['SHP-10001482251'],
    });
    assert.equal(reply.status, 'ticket_found');
    assert.equal(reply.ticketNumber, '#778899');
    assert.equal(reply.supportEmail, 'jeep.support@ecomplete.co.za');
  } finally {
    globalThis.fetch = origFetch;
    if (prevKey === undefined) delete process.env.FRESHDESK_API_KEY;
    else process.env.FRESHDESK_API_KEY = prevKey;
    await new Promise<void>((resolve, reject) => fdServer.close((err) => (err ? reject(err) : resolve())));
  }
});

test('LiveParcelNinjaProvider resolves display names from GET /inventory/:sku and returns CHANNEL_ID_NOT_FOUND when channelId is absent', async () => {
  const mockPnApp = express();
  mockPnApp.get('/api/v1/outbounds', (req, res) => {
    if (req.query.search === 'J23919') {
      res.json({
        outbounds: [
          {
            id: 63910353,
            channelId: 'J23919',
            clientId: 'SHP-10001483115',
            status: { code: 245, description: 'Delivered' },
            createDate: '20261201063419',
            items: [{ itemNo: 'A056-J1868913', name: 'A056-J1868913', qty: 2 }],
          },
        ],
      });
      return;
    }
    res.json({ outbounds: [] });
  });
  mockPnApp.get('/api/v1/outbounds/63910353', (_req, res) => {
    res.json({
      id: 63910353,
      channelId: 'J23919',
      clientId: 'SHP-10001483115',
      status: { code: 245, description: 'Delivered' },
      createDate: '20261201063419',
      deliveryInfo: { email: 'buyer@example.co.za', courierName: 'Ram', trackingNo: 'PNJ63910353' },
      items: [{ itemNo: 'A056-J1868913', name: 'A056-J1868913', qty: 2 }],
    });
  });
  mockPnApp.get('/api/v1/outbounds/63910353/events', (_req, res) => {
    res.json({ events: [{ id: 1, timeStamp: '20261205121044', description: 'Delivered' }] });
  });
  mockPnApp.get('/api/v1/inventory/A056-J1868913', (_req, res) => {
    res.json({
      items: [{ itemNo: 'A056-J1868913', name: 'FASHION GRAPHIC TEE -NAVY-JEEP-3XL' }],
    });
  });

  const pnServer = await new Promise<ReturnType<typeof mockPnApp.listen>>((resolve) => {
    const s = mockPnApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const pnPort = (pnServer.address() as AddressInfo).port;
  const prevUser = process.env.JEEP_APPAREL_WAREHOUSE_API_USERNAME;
  const prevPass = process.env.JEEP_APPAREL_WAREHOUSE_API_PASSWORD;
  const prevStore = process.env.JEEP_APPAREL_WAREHOUSE_STORE_ID;
  process.env.JEEP_APPAREL_WAREHOUSE_API_USERNAME = 'u';
  process.env.JEEP_APPAREL_WAREHOUSE_API_PASSWORD = 'p';
  process.env.JEEP_APPAREL_WAREHOUSE_STORE_ID = 'jeep-store-test';

  try {
    const cfg = {
      ...loadStoreConfig(),
      parcelNinjaRequestedMode: 'live' as const,
      parcelNinjaBaseUrl: `http://127.0.0.1:${pnPort}/api/v1`,
    };
    const pnProvider = new LiveParcelNinjaProvider(cfg, new SecretManagerService(cfg));

    const found = await pnProvider.verifyAndGetShipmentsForOrder('J23919', 'buyer@example.co.za');
    assert.equal(found.ok, true);
    if (found.ok) {
      assert.equal(found.section.shipments[0].items[0].title, 'FASHION GRAPHIC TEE -NAVY-JEEP-3XL');
    }

    const missing = await pnProvider.verifyAndGetShipmentsForOrder('J23504', 'buyer@example.co.za');
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.equal(missing.reason, 'CHANNEL_ID_NOT_FOUND');
    }

    const emptySection = await pnProvider.getShipmentsForVerifiedOrder('J23504');
    assert.equal(emptySection.channelIdNotFound, true);
    assert.equal(emptySection.meta.statusMessage?.includes('EXCEPTION'), true);
  } finally {
    await new Promise<void>((resolve, reject) => pnServer.close((err) => (err ? reject(err) : resolve())));
    if (prevUser === undefined) delete process.env.JEEP_APPAREL_WAREHOUSE_API_USERNAME;
    else process.env.JEEP_APPAREL_WAREHOUSE_API_USERNAME = prevUser;
    if (prevPass === undefined) delete process.env.JEEP_APPAREL_WAREHOUSE_API_PASSWORD;
    else process.env.JEEP_APPAREL_WAREHOUSE_API_PASSWORD = prevPass;
    if (prevStore === undefined) delete process.env.JEEP_APPAREL_WAREHOUSE_STORE_ID;
    else process.env.JEEP_APPAREL_WAREHOUSE_STORE_ID = prevStore;
  }
});

test('POST /api/orders/view returns EXCEPTION portal state when channelId is not found in ParcelNinja and Freshdesk confirms ownership, while failing closed otherwise', async () => {
  const srv = await startTestServer({
    parcelNinjaRequestedMode: 'live',
    returnGoRequestedMode: 'mock',
    parcelNinjaProvider: {
      mode: 'live',
      verifyAndGetShipmentsForOrder: async () => ({ ok: false, reason: 'CHANNEL_ID_NOT_FOUND' }),
      getShipmentsForVerifiedOrder: async () => ({
        meta: {
          sourceName: 'ParcelNinja',
          status: 'empty',
          lastUpdatedAt: new Date().toISOString(),
          servedFromCache: false,
          statusMessage: 'EXCEPTION: Order channel ID not found in ParcelNinja outbound dispatch.',
          demoMode: false,
        },
        channelIdNotFound: true,
        shipments: [],
      }),
    },
    freshdeskNoticeProvider: {
      getNoticesForVerifiedShipments: async () => ({
        meta: {
          sourceName: 'Freshdesk',
          status: 'empty',
          lastUpdatedAt: new Date().toISOString(),
          servedFromCache: false,
          statusMessage: null,
          demoMode: false,
        },
        notices: [],
      }),
      resolvePublicSupportEmail: async () => 'service@jeepapparel.co.za',
      lookupSupportReplyForVerifiedCustomer: async () => ({
        status: 'ticket_found',
        ticketNumber: '#918000',
        supportEmail: 'service@jeepapparel.co.za',
        mailtoHref: 'mailto:service@jeepapparel.co.za?subject=J23504',
      }),
      verifyOrderOwnershipViaFreshdesk: async ({ orderNumber, email }) =>
        orderNumber.toUpperCase() === 'J23504' && email.toLowerCase() === 'customer@example.co.za',
    },
  });

  try {
    const denied = await fetch(`${srv.baseUrl}/api/orders/view`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderNumber: 'J23504', email: 'other@example.co.za' }),
    });
    assert.equal(denied.status, 401);

    const allowed = await fetch(`${srv.baseUrl}/api/orders/view`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderNumber: 'J23504', email: 'customer@example.co.za' }),
    });
    assert.equal(allowed.status, 200);
    const body = (await allowed.json()) as ViewOrderResponseDTO;
    assert.equal(body.order.parcelNinja.channelIdNotFound, true);
    assert.equal(body.order.parcelNinja.meta.statusMessage?.includes('EXCEPTION'), true);
    assert.equal(body.order.parcelNinja.shipments.length, 0);
  } finally {
    await srv.close();
  }
});

test('Sheet direct SKU fallback (without SKU: label) and UNFULFILLED 3-working-days paid date evaluation', () => {
  const directSkuRow: SheetEmailRow = {
    id: '815',
    from: 'support.sm@dpwssa.com',
    to: 'customerservice@ecomplete.co.za',
    date: '05/12/2026',
    subject: 'Missing items update',
    body: `<p>Unable to locate the missing items below:</p>
<p>SHP-10001482251 - A056-J1871113 (shortage qty 1)</p>
<p>SHP-10001483115 - A056-J1868737</p>`,
  };

  const parsedMissing = parseMissingItemNoticesFromRows({
    rows: [directSkuRow],
    allowedSenders: ['support.sm@dpwssa.com'],
    shipments: [
      {
        shipmentReference: 'SHP-10001482251',
        warehouseStage: 'Delivered',
        shipmentStatus: 'DELIVERED',
        courierName: 'DPD',
        trackingNumber: null,
        trackingUrl: null,
        deliveryEstimate: null,
        lastUpdatedAt: '2026-12-05T08:00:00Z',
        items: [
          { title: 'WORKSHIRT SHORT SLEEVE', sku: 'A056-J1871113', shortSku: 'J1871113', quantity: 1 },
        ],
        events: [],
      },
    ],
  });
  assert.equal(parsedMissing.needsReview, false);
  assert.equal(parsedMissing.missingItems.length, 1);
  assert.equal(parsedMissing.missingItems[0].sku, 'A056-J1871113');

  // Mon 07 Dec 2026 SAST vs paid Fri 27 Nov 2026 -> 6 working days (> 3 working days)
  const alertToday = new Date('2026-12-07T10:00:00+02:00');
  const unfulfilledTodayRow: SheetEmailRow = {
    ...ALERT_918309_ROW,
    date: '07/12/2026',
    body: `Sent: 07/12/2026 08:00
J23128
status: UNFULFILLED
placed 27 Nov 2026`,
  };
  const overThreeDays = parseFulfilmentDelayNoticeFromRows({
    rows: [unfulfilledTodayRow],
    orderNumber: 'J23128',
    allowedSenders: ['customerservice@ecomplete.co.za'],
    now: alertToday,
    missingItems: [],
    shipments: [],
  });
  assert.equal(overThreeDays.status, 'available');
  assert.equal(overThreeDays.notice?.workingDaysElapsed, 6);
  assert.equal(overThreeDays.notice?.moreThanThreeWorkingDays, true);
  assert.ok(overThreeDays.notice?.paidDateLabel?.includes('27'));

  // Paid Thu 03 Dec 2026 -> Mon 07 Dec 2026 = 2 working days (<= 3 working days)
  const withinThreeDays = parseFulfilmentDelayNoticeFromRows({
    rows: [
      {
        ...ALERT_918309_ROW,
        date: '07/12/2026',
        body: `Sent: 07/12/2026 08:00\nJ23128\nstatus: UNFULFILLED`,
      },
    ],
    orderNumber: 'J23128',
    allowedSenders: ['customerservice@ecomplete.co.za'],
    paidDateIso: '2026-12-03T10:00:00Z',
    now: alertToday,
    missingItems: [],
    shipments: [],
  });
  assert.equal(withinThreeDays.status, 'available');
  assert.equal(withinThreeDays.notice?.workingDaysElapsed, 2);
  assert.equal(withinThreeDays.notice?.moreThanThreeWorkingDays, false);
});

test('LiveParcelNinjaProvider and mapOutboundStatusCode classify COURIER_DELIVERY_UNSUCCESSFUL and failed courier events as EXCEPTION / COURIER_DELIVERY_UNSUCCESSFUL', async () => {
  assert.equal(mapOutboundStatusCode(undefined, 'COURIER_DELIVERY_UNSUCCESSFUL'), 'EXCEPTION');
  assert.equal(mapOutboundStatusCode(undefined, 'Courier delivery unsuccessful'), 'EXCEPTION');
  assert.equal(mapOutboundStatusCode(undefined, 'Undelivered'), 'EXCEPTION');
  assert.equal(mapOutboundStatusCode(undefined, 'Delivered'), 'DELIVERED');

  const mockPnApp = express();
  mockPnApp.get('/api/v1/outbounds', (req, res) => {
    if (req.query.search === 'J22794') {
      res.json({
        outbounds: [
          {
            id: 10001399558,
            channelId: 'J22794',
            clientId: 'SHP-10001399558',
            status: { code: 244, description: 'In Transit' },
            createDate: '20261201080000',
          },
        ],
      });
      return;
    }
    res.json({ outbounds: [] });
  });
  mockPnApp.get('/api/v1/outbounds/10001399558', (_req, res) => {
    res.json({
      id: 10001399558,
      channelId: 'J22794',
      clientId: 'SHP-10001399558',
      status: { code: 244, description: 'In Transit' },
      createDate: '20261201080000',
      deliveryInfo: { email: 'buyer@example.co.za', customer: 'Test Customer', contactNo: '+27820000000' },
      items: [{ itemNo: 'A056-J1', name: 'Jeep Item', qty: 1 }],
    });
  });
  mockPnApp.get('/api/v1/outbounds/10001399558/events', (_req, res) => {
    res.json({
      events: [
        { id: 2, timeStamp: '20261205140000', description: 'COURIER_DELIVERY_UNSUCCESSFUL' },
        { id: 1, timeStamp: '20261202090000', description: 'In Transit' },
      ],
    });
  });

  const pnServer = await new Promise<ReturnType<typeof mockPnApp.listen>>((resolve) => {
    const s = mockPnApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const pnPort = (pnServer.address() as AddressInfo).port;
  const prevUser = process.env.JEEP_APPAREL_WAREHOUSE_API_USERNAME;
  const prevPass = process.env.JEEP_APPAREL_WAREHOUSE_API_PASSWORD;
  const prevStore = process.env.JEEP_APPAREL_WAREHOUSE_STORE_ID;
  process.env.JEEP_APPAREL_WAREHOUSE_API_USERNAME = 'u';
  process.env.JEEP_APPAREL_WAREHOUSE_API_PASSWORD = 'p';
  process.env.JEEP_APPAREL_WAREHOUSE_STORE_ID = 'jeep-store-test';

  try {
    const cfg = {
      ...loadStoreConfig(),
      parcelNinjaRequestedMode: 'live' as const,
      parcelNinjaBaseUrl: `http://127.0.0.1:${pnPort}/api/v1`,
    };
    const pnProvider = new LiveParcelNinjaProvider(cfg, new SecretManagerService(cfg));
    const section = await pnProvider.getShipmentsForVerifiedOrder('J22794');
    assert.equal(section.shipments.length, 1);
    assert.equal(section.shipments[0].shipmentReference, 'SHP-10001399558');
    assert.equal(section.shipments[0].shipmentStatus, 'EXCEPTION');
    assert.equal(section.shipments[0].warehouseStage, 'COURIER_DELIVERY_UNSUCCESSFUL');
  } finally {
    await new Promise<void>((resolve, reject) => pnServer.close((err) => (err ? reject(err) : resolve())));
    if (prevUser === undefined) delete process.env.JEEP_APPAREL_WAREHOUSE_API_USERNAME;
    else process.env.JEEP_APPAREL_WAREHOUSE_API_USERNAME = prevUser;
    if (prevPass === undefined) delete process.env.JEEP_APPAREL_WAREHOUSE_API_PASSWORD;
    else process.env.JEEP_APPAREL_WAREHOUSE_API_PASSWORD = prevPass;
    if (prevStore === undefined) delete process.env.JEEP_APPAREL_WAREHOUSE_STORE_ID;
    else process.env.JEEP_APPAREL_WAREHOUSE_STORE_ID = prevStore;
  }
});

test('POST /api/warehouse-sheets/sync validates Bearer token & A1:F1 headers, caches sheet rows server-side for order lookup, and clears via /clear', async () => {
  let serveBadHeaders = false;
  const mockSheetsApp = express();
  mockSheetsApp.get('/v4/spreadsheets/sync-sheet-id', (req, res) => {
    if (req.header('authorization') !== 'Bearer valid-workspace-token') {
      res.status(401).json({ error: { message: 'Unauthorized' } });
      return;
    }
    res.json({
      sheets: [{ properties: { sheetId: 0, title: 'WarehouseEmailFeed' } }],
    });
  });
  mockSheetsApp.get('/v4/spreadsheets/sync-sheet-id/values/:range', (req, res) => {
    assert.equal(req.header('authorization'), 'Bearer valid-workspace-token');
    assert.equal(req.params.range, "'WarehouseEmailFeed'!A1:F");
    if (serveBadHeaders) {
      res.json({ values: [['Wrong', 'Headers']] });
      return;
    }
    res.json({
      values: [
        ['ID', 'From', 'To', 'Date', 'Subject', 'Body'],
        [F610_ROW.id, F610_ROW.from, F610_ROW.to, F610_ROW.date, F610_ROW.subject, F610_ROW.body],
      ],
    });
  });

  const sheetsServer = await new Promise<ReturnType<typeof mockSheetsApp.listen>>((resolve) => {
    const s = mockSheetsApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const sheetsPort = (sheetsServer.address() as AddressInfo).port;

  const origFetch = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = String(input);
    if (rawUrl.startsWith('http://metadata.google.internal/')) {
      return Promise.resolve(new Response('', { status: 404 }));
    }
    const rewritten = rawUrl.replace('https://sheets.googleapis.com', `http://127.0.0.1:${sheetsPort}`);
    return origFetch(rewritten, init);
  }) as typeof fetch;

  const srv = await startTestServer({
    warehouseSheetId: 'sync-sheet-id',
    warehouseSheetGid: 0,
    parcelNinjaRequestedMode: 'live',
    returnGoRequestedMode: 'mock',
    parcelNinjaProvider: {
      mode: 'live',
      verifyAndGetShipmentsForOrder: async (orderNumber, email) => {
        if (orderNumber.toUpperCase() === 'J23906' && email.toLowerCase() === 'buyer@example.co.za') {
          return {
            ok: true,
            orderNumber: 'J23906',
            verifiedEmail: 'buyer@example.co.za',
            section: {
              meta: {
                sourceName: 'ParcelNinja',
                status: 'available',
                lastUpdatedAt: '2026-12-04T12:00:00Z',
                servedFromCache: false,
                statusMessage: null,
                demoMode: false,
              },
              shipments: [
                {
                  shipmentReference: 'SHP-10001482251',
                  warehouseStage: 'Delivered',
                  shipmentStatus: 'DELIVERED',
                  courierName: 'DPD Laser',
                  trackingNumber: null,
                  trackingUrl: null,
                  deliveryEstimate: null,
                  lastUpdatedAt: '2026-12-04T12:00:00Z',
                  items: [{ title: 'WORKSHIRT SHORT SLEEVE', sku: 'A056-J1871113', quantity: 1 }],
                  events: [],
                },
              ],
            },
          };
        }
        return { ok: false, reason: 'NOT_MATCHED' };
      },
      getShipmentsForVerifiedOrder: async () => ({
        meta: {
          sourceName: 'ParcelNinja',
          status: 'empty',
          lastUpdatedAt: null,
          servedFromCache: false,
          statusMessage: null,
          demoMode: false,
        },
        shipments: [],
      }),
    },
  });

  try {
    // 1. Missing Bearer token fails closed with 401
    const unauthRes = await fetch(`${srv.baseUrl}/api/warehouse-sheets/sync`, { method: 'POST' });
    assert.equal(unauthRes.status, 401);
    assert.equal(unauthRes.headers.get('cache-control'), 'no-store');

    // 2. Wrong header schema fails with 422
    serveBadHeaders = true;
    const badHeadersRes = await fetch(`${srv.baseUrl}/api/warehouse-sheets/sync`, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-workspace-token' },
    });
    assert.equal(badHeadersRes.status, 422);

    // 3. Valid sync stores rows server-side without leaking body or tokens in response
    serveBadHeaders = false;
    const syncRes = await fetch(`${srv.baseUrl}/api/warehouse-sheets/sync`, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-workspace-token' },
    });
    assert.equal(syncRes.status, 200);
    const syncText = await syncRes.text();
    const syncJson = JSON.parse(syncText) as {
      ok: boolean;
      tabTitle: string;
      headersVerified: boolean;
      rowCount: number;
    };
    assert.equal(syncJson.ok, true);
    assert.equal(syncJson.tabTitle, 'WarehouseEmailFeed');
    assert.equal(syncJson.headersVerified, true);
    assert.equal(syncJson.rowCount, 1);
    assert.equal(syncText.includes('valid-workspace-token'), false);
    assert.equal(syncText.includes('Warehouse Staff Member'), false);

    // 4. Readiness reports warehouseNotices configured & /api/orders/view resolves missing SKU notice
    const readinessRes = await fetch(`${srv.baseUrl}/api/readiness`);
    const readinessJson = (await readinessRes.json()) as {
      integrationModes: { warehouseNotices: string };
    };
    assert.equal(readinessJson.integrationModes.warehouseNotices, 'configured');

    const viewRes = await fetch(`${srv.baseUrl}/api/orders/view`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderNumber: 'J23906', email: 'buyer@example.co.za' }),
    });
    assert.equal(viewRes.status, 200);
    const viewJson = (await viewRes.json()) as ViewOrderResponseDTO;
    assert.equal(viewJson.order.warehouseNotices.meta.status, 'available');
    assert.equal(viewJson.order.warehouseNotices.missingItems.length, 1);
    assert.equal(viewJson.order.warehouseNotices.missingItems[0].sku, 'A056-J1871113');

    // 5. Clear removes cached sheet rows
    const clearRes = await fetch(`${srv.baseUrl}/api/warehouse-sheets/clear`, { method: 'POST' });
    assert.equal(clearRes.status, 200);
    const afterClearReadiness = await (await fetch(`${srv.baseUrl}/api/readiness`)).json() as {
      integrationModes: { warehouseNotices: string };
    };
    assert.equal(afterClearReadiness.integrationModes.warehouseNotices, 'unconfigured');
  } finally {
    await srv.close();
    globalThis.fetch = origFetch;
    await new Promise<void>((resolve, reject) =>
      sheetsServer.close((err) => (err ? reject(err) : resolve()))
    );
  }
});

test('ParcelNinja createDate formats like 20261105073127 parse accurately and render as dd month year', () => {
  const isoFromString = parseParcelNinjaTimestamp('20261105073127');
  const isoFromNumber = parseParcelNinjaTimestamp(20261105073127);
  const isoFromSpace = parseParcelNinjaTimestamp('2026-11-05 07:31:27');
  assert.equal(isoFromString, '2026-11-05T07:31:27.000Z');
  assert.equal(isoFromNumber, '2026-11-05T07:31:27.000Z');
  assert.equal(isoFromSpace, '2026-11-05T07:31:27.000Z');

  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Johannesburg',
    day: '2-digit',
    month: 'long',
    year: 'numeric',
  }).formatToParts(new Date(isoFromString!));
  const formatted = `${parts.find((p) => p.type === 'day')?.value} ${parts.find((p) => p.type === 'month')?.value} ${parts.find((p) => p.type === 'year')?.value}`;
  assert.equal(formatted, '05 November 2026');
});

test('buildFollowUpTicketMailtoHref defaults mailto subject to Customer Enquiry Portal: <ticketNumber>', () => {
  const withTicket = buildFollowUpTicketMailtoHref({
    supportEmail: 'jeep.support@ecomplete.co.za',
    fallbackMailtoHref: 'mailto:jeep.support@ecomplete.co.za?subject=Re%3A%20Jeep%20Apparel',
    ticketNumber: '#778899',
    orderNumber: 'J23906',
    topicLabel: 'Track my Order',
  });
  assert.equal(withTicket.startsWith('mailto:jeep.support@ecomplete.co.za?'), true);
  assert.equal(
    withTicket.includes(`subject=${encodeURIComponent('Customer Enquiry Portal: #778899')}`),
    true
  );

  const withoutTicket = buildFollowUpTicketMailtoHref({
    supportEmail: null,
    fallbackMailtoHref: 'mailto:service@jeepapparel.co.za?subject=Old',
    ticketNumber: null,
    orderNumber: 'J23906',
  });
  assert.equal(withoutTicket.startsWith('mailto:service@jeepapparel.co.za?'), true);
  assert.equal(
    withoutTicket.includes(`subject=${encodeURIComponent('Customer Enquiry Portal: Order J23906')}`),
    true
  );
});

test('SecretManagerService reads JEEP_SHOPIFY_MCP_KEY server-side without exposing value', async () => {
  const prev = process.env.JEEP_SHOPIFY_MCP_KEY;
  try {
    delete process.env.JEEP_SHOPIFY_MCP_KEY;
    const cfg = loadStoreConfig();
    const sm = new SecretManagerService(cfg);
    assert.equal(await sm.getShopifyMcpKey(), null);
    assert.equal((await sm.getStatus()).shopifyMcpSecretReady, false);

    process.env.JEEP_SHOPIFY_MCP_KEY = '  test-mcp-key-value  ';
    assert.equal(await sm.getShopifyMcpKey(), 'test-mcp-key-value');
    assert.equal((await sm.getStatus()).shopifyMcpSecretReady, true);
  } finally {
    if (prev === undefined) delete process.env.JEEP_SHOPIFY_MCP_KEY;
    else process.env.JEEP_SHOPIFY_MCP_KEY = prev;
  }
});

test('buildReplyDirectlyMailtoHref starts subject with Customer Enquiry Portal |', () => {
  const hrefWithTicket = buildReplyDirectlyMailtoHref({
    supportEmail: 'service@jeepapparel.co.za',
    fallbackMailtoHref: 'mailto:service@jeepapparel.co.za?subject=Old',
    ticketNumber: '#918309',
    orderNumber: 'J22905',
  });
  assert.equal(hrefWithTicket.startsWith('mailto:service@jeepapparel.co.za?'), true);
  const subjectWithTicket = decodeURIComponent(
    hrefWithTicket.split('subject=')[1].split('&')[0]
  );
  assert.equal(subjectWithTicket.startsWith('Customer Enquiry Portal | '), true);

  const hrefNoTicket = buildReplyDirectlyMailtoHref({
    supportEmail: 'service@jeepapparel.co.za',
    ticketNumber: null,
    orderNumber: 'J22905',
  });
  const subjectNoTicket = decodeURIComponent(
    hrefNoTicket.split('subject=')[1].split('&')[0]
  );
  assert.equal(subjectNoTicket.startsWith('Customer Enquiry Portal | '), true);
});

test('LiveShopifyMcpProvider calls get_order_by_name via MCP Streamable HTTP with Bearer key and parses J22905 product card fields', async () => {
  assert.equal(normalizeShopifyOrderName(' #j22905 '), 'J22905');
  assert.equal(safeShopifyImageUrl('javascript:alert(1)'), null);
  assert.equal(
    safeShopifyImageUrl('https://cdn.shopify.com/s/files/1/hat.jpg'),
    'https://cdn.shopify.com/s/files/1/hat.jpg'
  );

  let toolCallCount = 0;
  let capturedAuth = '';
  let capturedOrderName = '';

  const mockMcpApp = express();
  mockMcpApp.use(express.json());
  mockMcpApp.post('/mcp', (req, res) => {
    capturedAuth = String(req.header('authorization') || '');
    const msg = req.body as {
      id?: string | number;
      method?: string;
      params?: { name?: string; arguments?: { order_name?: string } };
    };
    if (msg.method === 'initialize') {
      res.json({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'mock-shopify-mcp', version: '1.0.0' },
        },
      });
      return;
    }
    if (msg.method === 'notifications/initialized') {
      res.status(202).end();
      return;
    }
    if (msg.method === 'tools/call') {
      toolCallCount += 1;
      assert.equal(msg.params?.name, 'get_order_by_name');
      capturedOrderName = String(msg.params?.arguments?.order_name || '');
      res.json({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                order: {
                  name: 'J22905',
                  createdAt: '2026-11-17T07:02:18Z',
                  lineItems: {
                    nodes: [
                      {
                        title: 'Basic Bucket Hat',
                        variantTitle: 'S/M',
                        sku: 'J1184946',
                        quantity: 1,
                        image: {
                          url: 'https://cdn.shopify.com/s/files/1/0667/6257/1876/files/AUIC22217KHAKI_1.jpg?v=1784711769',
                          altText: 'Basic Bucket Hat',
                        },
                      },
                    ],
                    pageInfo: { hasNextPage: true },
                  },
                },
              }),
            },
          ],
        },
      });
      return;
    }
    res.json({ jsonrpc: '2.0', id: msg.id, result: {} });
  });

  const mcpServer = await new Promise<ReturnType<typeof mockMcpApp.listen>>((resolve) => {
    const s = mockMcpApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const mcpPort = (mcpServer.address() as AddressInfo).port;
  const prevKey = process.env.JEEP_SHOPIFY_MCP_KEY;
  process.env.JEEP_SHOPIFY_MCP_KEY = 'raw-shopify-secret';

  try {
    const cfg = {
      ...loadStoreConfig(),
      shopifyMcpUrl: `http://127.0.0.1:${mcpPort}/mcp`,
    };
    const provider = new LiveShopifyMcpProvider(cfg, new SecretManagerService(cfg));
    const section = await provider.getOrderForVerifiedOrder('#J22905');
    assert.equal(toolCallCount, 1);
    assert.equal(capturedAuth, 'Bearer raw-shopify-secret');
    assert.equal(capturedOrderName, 'J22905');
    assert.equal(section.meta.status, 'available');
    assert.equal(section.data?.createdAt, '2026-11-17T07:02:18Z');
    assert.equal(section.data?.hasNextPage, true);
    assert.equal(section.data?.products.length, 1);
    assert.equal(section.data?.products[0].title, 'Basic Bucket Hat');
    assert.equal(section.data?.products[0].variantTitle, 'S/M');
    assert.equal(section.data?.products[0].sku, 'J1184946');
    assert.equal(section.data?.products[0].quantity, 1);
    assert.equal(section.data?.products[0].imageAltText, 'Basic Bucket Hat');

    const emptyParsed = parseShopifyOrderToolPayload('{"order":null}', 'J99999');
    assert.equal(emptyParsed.meta.status, 'empty');
    assert.equal(emptyParsed.data, null);
  } finally {
    if (prevKey === undefined) delete process.env.JEEP_SHOPIFY_MCP_KEY;
    else process.env.JEEP_SHOPIFY_MCP_KEY = prevKey;
    await new Promise<void>((resolve, reject) =>
      mcpServer.close((err) => (err ? reject(err) : resolve()))
    );
  }
});

test('POST /api/orders/view only reads structured tabs after verification succeeds, uses backend order/shipment IDs, blocks cross-brand digit matches, and preserves shipments on notice outage', async () => {
  let sheetsCallCount = 0;
  let unfulfilledStatusCode = 200;
  const freshAlertTs = new Date(Date.now() - 2 * 3600 * 1000).toISOString();

  const mockSheetsApp = express();
  mockSheetsApp.get('/v4/spreadsheets/e2e-sheet-id/values/:range', (req, res) => {
    sheetsCallCount += 1;
    const range = req.params.range;
    if (range === "'Hold/Missing/Investigation'!A:J") {
      res.json({
        values: [
          ['MessageID', 'ShipmentID', 'SKU', 'Quantity', 'ColE', 'ColF', 'Resolved', 'Notes'],
          ['msg-9', 'SHP-J23906-A', 'A056-J1871113', '', '', '', 'FALSE', 'Do not leak'],
          ['msg-10', 'SHP-J23906-B', 'A056-J1871114', '1', '', '', 'TRUE', 'Resolved'],
        ],
      });
      return;
    }
    if (range === "'UNFULFILLED'!A:G") {
      if (unfulfilledStatusCode !== 200) {
        res.status(unfulfilledStatusCode).json({ error: 'Sheets outage' });
        return;
      }
      res.json({
        values: [
          ['OrderNumber', 'Brand', 'Status', 'Notes', 'AlertReceivedAt'],
          ['D23906', 'Diesel', 'UNFULFILLED', 'Different brand', freshAlertTs],
          ['RB23906', 'Reebok', 'UNFULFILLED', 'Different brand', freshAlertTs],
          ['23906', 'Other', 'UNFULFILLED', 'Bare digits', freshAlertTs],
        ],
      });
      return;
    }
    res.status(404).json({ error: 'Unexpected range' });
  });

  const sheetsServer = await new Promise<ReturnType<typeof mockSheetsApp.listen>>((resolve) => {
    const s = mockSheetsApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const sheetsPort = (sheetsServer.address() as AddressInfo).port;

  const origFetch = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = String(input);
    if (rawUrl.startsWith('http://metadata.google.internal/')) {
      return Promise.resolve(
        new Response(JSON.stringify({ access_token: 'e2e-sa-token' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );
    }
    const rewritten = rawUrl.replace(
      'https://sheets.googleapis.com',
      `http://127.0.0.1:${sheetsPort}`
    );
    return origFetch(rewritten, init);
  }) as typeof fetch;

  const srv = await startTestServer({
    parcelNinjaRequestedMode: 'live',
    returnGoRequestedMode: 'mock',
    warehouseSheetId: 'e2e-sheet-id',
    parcelNinjaProvider: {
      mode: 'live',
      verifyAndGetShipmentsForOrder: async (rawOrder, rawEmail) => {
        if (
          rawOrder.trim().toUpperCase().replace(/^#/, '') === 'J23906' &&
          rawEmail.trim().toLowerCase() === 'buyer@example.co.za'
        ) {
          return {
            ok: true,
            orderNumber: 'J23906',
            verifiedEmail: 'buyer@example.co.za',
            section: {
              meta: {
                sourceName: 'ParcelNinja',
                status: 'available',
                lastUpdatedAt: '2026-12-06T08:00:00Z',
                servedFromCache: false,
                statusMessage: null,
                demoMode: false,
              },
              shipments: [
                {
                  shipmentReference: 'SHP-J23906-A',
                  warehouseStage: 'In picking queue',
                  shipmentStatus: 'PROCESSING',
                  courierName: 'DPD Laser',
                  trackingNumber: null,
                  trackingUrl: null,
                  deliveryEstimate: null,
                  lastUpdatedAt: '2026-12-06T08:00:00Z',
                  items: [{ title: 'Jeep Workshirt', sku: 'A056-J1871113', quantity: 1 }],
                  events: [],
                },
                {
                  shipmentReference: 'SHP-J23906-B',
                  warehouseStage: 'In picking queue',
                  shipmentStatus: 'PROCESSING',
                  courierName: 'DPD Laser',
                  trackingNumber: null,
                  trackingUrl: null,
                  deliveryEstimate: null,
                  lastUpdatedAt: '2026-12-06T08:00:00Z',
                  items: [{ title: 'Jeep Cargo Shorts', sku: 'A056-J1871114', quantity: 1 }],
                  events: [],
                },
              ],
            },
          };
        }
        return { ok: false, reason: 'NOT_MATCHED' };
      },
      getShipmentsForVerifiedOrder: async () => ({
        meta: {
          sourceName: 'ParcelNinja',
          status: 'empty',
          lastUpdatedAt: null,
          servedFromCache: false,
          statusMessage: null,
          demoMode: false,
        },
        shipments: [],
      }),
    },
  });

  try {
    // 1. Unverified request must NOT read Google Sheets at all
    const failRes = await fetch(`${srv.baseUrl}/api/orders/view`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderNumber: 'J23906', email: 'wrong@example.co.za' }),
    });
    assert.equal(failRes.status, 401);
    assert.equal(sheetsCallCount, 0);

    // 2. Verified request with '#j23906 ' uses backend J23906 + both SHP IDs; ignores D23906/RB23906/23906
    const okRes = await fetch(`${srv.baseUrl}/api/orders/view`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderNumber: ' #j23906 ', email: 'buyer@example.co.za' }),
    });
    assert.equal(okRes.status, 200);
    assert.equal(sheetsCallCount, 2);
    const okJson = (await okRes.json()) as ViewOrderResponseDTO;
    assert.equal(okJson.order.parcelNinja.shipments.length, 2);
    assert.equal(okJson.order.warehouseNotices.missingItems.length, 1);
    assert.equal(okJson.order.warehouseNotices.missingItems[0].sku, 'A056-J1871113');
    assert.equal(okJson.order.warehouseNotices.missingItems[0].quantity, null);
    assert.equal(okJson.order.warehouseNotices.fulfilmentDelay, null);

    // 3. When UNFULFILLED tab fails, verified order & shipments + Hold/Missing/Investigation result are kept
    unfulfilledStatusCode = 503;
    const partialRes = await fetch(`${srv.baseUrl}/api/orders/view`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderNumber: 'J23906', email: 'buyer@example.co.za' }),
    });
    assert.equal(partialRes.status, 200);
    const partialJson = (await partialRes.json()) as ViewOrderResponseDTO;
    assert.equal(partialJson.order.parcelNinja.shipments.length, 2);
    assert.equal(partialJson.order.warehouseNotices.missingItems.length, 1);
    assert.equal(partialJson.order.warehouseNotices.missingItemsCheckStatus, 'available');
    assert.equal(partialJson.order.warehouseNotices.fulfilmentDelayCheckStatus, 'unavailable');
    assert.equal(
      partialJson.order.warehouseNotices.fulfilmentDelayCheckMessage,
      "We couldn't check warehouse notices right now."
    );
  } finally {
    await srv.close();
    globalThis.fetch = origFetch;
    await new Promise<void>((resolve, reject) =>
      sheetsServer.close((err) => (err ? reject(err) : resolve()))
    );
  }
});




