import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import App from '../../src/App.tsx';
import { CustomerOrderView } from '../../src/components/CustomerOrderView.tsx';
import type { CustomerCombinedOrderDTO } from '../../src/types/portal.ts';
import { buildShipmentReviewMailtoHref } from '../../src/utils/supportMailto.ts';
import { createBackendApp } from '../app.ts';
import { loadStoreConfig } from '../config/storeConfig.ts';
import { SecretManagerService } from '../services/secretManager.ts';
import {
  LiveShopifyMcpProvider,
  parseShopifyOrderContactPayload,
  parseShopifyOrderToolPayload,
} from '../services/shopifyMcpProvider.ts';

process.env.VERIFICATION_FLOOR_MS = '150';

const forbidden = (name: string) => async () => {
  throw new Error(`${name} must not be called on the unverified path`);
};

const parcelNinjaNotFound = {
  mode: 'live' as const,
  verifyAndGetShipmentsForOrder: async () => ({
    ok: false as const,
    reason: 'CHANNEL_ID_NOT_FOUND' as const,
  }),
  getShipmentsForVerifiedOrder: forbidden('getShipmentsForVerifiedOrder'),
};

const freshdeskStub = {
  getNoticesForVerifiedShipments: forbidden('getNoticesForVerifiedShipments'),
  lookupSupportReplyForVerifiedCustomer: forbidden('lookupSupportReplyForVerifiedCustomer'),
  resolvePublicSupportEmail: async () => null,
};

async function start(
  parcelNinjaProvider: unknown = parcelNinjaNotFound,
  freshdeskProvider: unknown = freshdeskStub
) {
  const { app } = createBackendApp({
    parcelNinjaProvider: parcelNinjaProvider as never,
    freshdeskNoticeProvider: freshdeskProvider as never,
  });
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/api/orders/view`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

test('unknown order returns generic 401 with no session token', async () => {
  const srv = await start();
  try {
    const res = await fetch(srv.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderNumber: 'J99999', email: 'attacker@example.com' }),
    });
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(body.code, 'VERIFICATION_FAILED');
    assert.equal('sessionToken' in body, false);
    assert.equal('order' in body, false);
  } finally {
    await srv.close();
  }
});

test('failed lookup is held to the latency floor', async () => {
  const srv = await start();
  try {
    const started = Date.now();
    const res = await fetch(srv.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderNumber: 'J99998', email: 'attacker@example.com' }),
    });
    const elapsed = Date.now() - started;
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.ok(elapsed >= 150, `expected >= 150ms, got ${elapsed}ms`);
  } finally {
    await srv.close();
  }
});

test('all verification failure reasons return identical 401 status, body, and Cache-Control: no-store without calling Freshdesk', async () => {
  const reasons = [
    'CHANNEL_ID_NOT_FOUND',
    'NOT_MATCHED',
    'VERIFICATION_ABSENT',
    'EMAIL_CONFLICT',
  ] as const;

  const responses: Array<{ status: number; cacheControl: string | null; body: string }> = [];

  for (const reason of reasons) {
    const srv = await start({
      mode: 'live' as const,
      verifyAndGetShipmentsForOrder: async () => ({
        ok: false as const,
        reason,
      }),
      getShipmentsForVerifiedOrder: forbidden('getShipmentsForVerifiedOrder'),
    });
    try {
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderNumber: 'J99997', email: 'attacker@example.com' }),
      });
      responses.push({
        status: res.status,
        cacheControl: res.headers.get('cache-control'),
        body: await res.text(),
      });
    } finally {
      await srv.close();
    }
  }

  for (const r of responses) {
    assert.equal(r.status, 401);
    assert.equal(r.cacheControl, 'no-store');
    assert.equal(r.body, responses[0].body);
  }
});

test('Shopify MCP probeConnectivity reports schema without leaking email/PII, and verifyOrderCheckoutEmail returns match-only outcomes', async () => {
  let mockOrderPayload: Record<string, unknown> = {};

  const mockMcpApp = express();
  mockMcpApp.use(express.json());
  mockMcpApp.post('/mcp', (req, res) => {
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
    if (msg.method === 'tools/list') {
      res.json({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          tools: [
            {
              name: 'get_order_by_name',
              inputSchema: {
                type: 'object',
                properties: { order_name: { type: 'string' } },
              },
            },
          ],
        },
      });
      return;
    }
    if (msg.method === 'tools/call') {
      res.json({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ order: mockOrderPayload }) }],
        },
      });
      return;
    }
    res.json({ jsonrpc: '2.0', id: msg.id, result: {} });
  });

  const mcpServer = await new Promise<Server>((resolve) => {
    const s = mockMcpApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const mcpPort = (mcpServer.address() as AddressInfo).port;
  const prevKey = process.env.JEEP_SHOPIFY_MCP_KEY;
  process.env.JEEP_SHOPIFY_MCP_KEY = 'test-shopify-mcp-key';

  try {
    const cfg = {
      ...loadStoreConfig(),
      shopifyMcpUrl: `http://127.0.0.1:${mcpPort}/mcp`,
    };
    const provider = new LiveShopifyMcpProvider(cfg, new SecretManagerService(cfg));

    // 1. Current live schema without order.email -> probe shows false and verifier rejects with VERIFICATION_ABSENT
    mockOrderPayload = {
      id: 'gid://shopify/Order/1',
      name: '#J23623',
      createdAt: '2026-12-07T08:00:00Z',
      lineItems: {
        nodes: [{ title: 'Jeep Tee', variantTitle: 'M', sku: 'SKU-1', quantity: 1, image: null }],
      },
    };
    const probeNoEmail = await provider.probeConnectivity('J23623');
    assert.equal(probeNoEmail.ok, true);
    assert.equal(probeNoEmail.orderFound, true);
    assert.equal(probeNoEmail.hasOrderCheckoutEmailField, false);
    assert.equal(probeNoEmail.hasCustomerProfileEmailField, false);
    assert.equal(probeNoEmail.lineItemCount, 1);

    const noEmailVerify = await provider.verifyOrderCheckoutEmail('J23623', 'buyer@example.com');
    assert.deepEqual(noEmailVerify, { matched: false, reason: 'VERIFICATION_ABSENT' });

    // 2. Customer profile email alone (customer.email) must NOT satisfy order checkout email check
    mockOrderPayload = {
      ...mockOrderPayload,
      customer: { email: 'buyer@example.com' },
    };
    const probeProfileOnly = await provider.probeConnectivity('J23623');
    assert.equal(probeProfileOnly.hasOrderCheckoutEmailField, false);
    assert.equal(probeProfileOnly.hasCustomerProfileEmailField, true);
    assert.equal(JSON.stringify(probeProfileOnly).includes('buyer@example.com'), false);

    const profileOnlyVerify = await provider.verifyOrderCheckoutEmail('J23623', 'buyer@example.com');
    assert.deepEqual(profileOnlyVerify, { matched: false, reason: 'VERIFICATION_ABSENT' });

    // 3. Order checkout email present (order.email): returns strictly match or no-match
    mockOrderPayload = {
      ...mockOrderPayload,
      email: 'Buyer@Example.com',
    };
    const matchRes = await provider.verifyOrderCheckoutEmail('#j23623', 'buyer@example.com');
    assert.deepEqual(matchRes, { matched: true });

    const mismatchRes = await provider.verifyOrderCheckoutEmail('J23623', 'other@example.com');
    assert.deepEqual(mismatchRes, { matched: false, reason: 'NOT_MATCHED' });
  } finally {
    if (prevKey === undefined) delete process.env.JEEP_SHOPIFY_MCP_KEY;
    else process.env.JEEP_SHOPIFY_MCP_KEY = prevKey;
    await new Promise<void>((resolve) => mcpServer.close(() => resolve()));
  }
});

test('probeConnectivity traces contactCandidate using strictly JEEP_SHOPIFY_MCP_CONTACT_URL and getShopifyMcpContactKey without falling back to verifier', async () => {
  let contactProbeAuth: string | undefined;
  let verifyServerHits = 0;

  const orderLookupApp = express();
  orderLookupApp.use(express.json());
  orderLookupApp.post('/mcp', (req, res) => {
    const msg = req.body as { id?: number | string; method?: string };
    if (msg.method === 'initialize') {
      res.json({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'mock-order-mcp', version: '1.0.0' },
        },
      });
      return;
    }
    if (msg.method === 'notifications/initialized') {
      res.status(204).end();
      return;
    }
    if (msg.method === 'tools/list') {
      res.json({
        jsonrpc: '2.0',
        id: msg.id,
        result: { tools: [{ name: 'get_order_by_name', inputSchema: { type: 'object', properties: { order_name: { type: 'string' } } } }] },
      });
      return;
    }
    if (msg.method === 'tools/call') {
      res.json({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ order: { id: 'gid://shopify/Order/1', name: '#J23623', lineItems: { nodes: [] } } }) }],
        },
      });
      return;
    }
    res.json({ jsonrpc: '2.0', id: msg.id, result: {} });
  });

  const contactApp = express();
  contactApp.use(express.json());
  contactApp.post('/mcp', (req, res) => {
    contactProbeAuth = req.headers.authorization;
    const msg = req.body as { id?: number | string; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };
    if (msg.method === 'initialize') {
      res.json({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'mock-contact-mcp', version: '1.0.0' },
        },
      });
      return;
    }
    if (msg.method === 'notifications/initialized') {
      res.status(204).end();
      return;
    }
    if (msg.method === 'tools/list') {
      res.json({
        jsonrpc: '2.0',
        id: msg.id,
        result: { tools: [{ name: 'get_order_contact', inputSchema: { type: 'object', properties: { order_name: { type: 'string' }, presence_only: { type: 'boolean' } } } }] },
      });
      return;
    }
    if (msg.method === 'tools/call') {
      assert.equal(msg.params?.name, 'get_order_contact');
      assert.deepEqual(msg.params?.arguments, { order_name: 'J23623', presence_only: true });
      res.json({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ order_name: 'J23623', has_name: true, has_phone: true }) }],
        },
      });
      return;
    }
    res.json({ jsonrpc: '2.0', id: msg.id, result: {} });
  });

  const verifyApp = express();
  verifyApp.use((_req, res) => {
    verifyServerHits += 1;
    res.status(500).end();
  });

  const orderServer = await new Promise<Server>((r) => {
    const s = orderLookupApp.listen(0, '127.0.0.1', () => r(s));
  });
  const contactServer = await new Promise<Server>((r) => {
    const s = contactApp.listen(0, '127.0.0.1', () => r(s));
  });
  const verifyServer = await new Promise<Server>((r) => {
    const s = verifyApp.listen(0, '127.0.0.1', () => r(s));
  });

  const orderPort = (orderServer.address() as AddressInfo).port;
  const contactPort = (contactServer.address() as AddressInfo).port;
  const verifyPort = (verifyServer.address() as AddressInfo).port;

  const prevOrderKey = process.env.JEEP_SHOPIFY_MCP_KEY;
  const prevVerifyKey = process.env.JEEP_SHOPIFY_MCP_VERIFY_KEY;
  const prevContactKey = process.env.JEEP_SHOPIFY_MCP_CONTACT_KEY;
  const prevContactUrl = process.env.JEEP_SHOPIFY_MCP_CONTACT_URL;

  try {
    process.env.JEEP_SHOPIFY_MCP_KEY = 'order-key';
    process.env.JEEP_SHOPIFY_MCP_VERIFY_KEY = 'verify-key';
    process.env.JEEP_SHOPIFY_MCP_CONTACT_KEY = 'contact-key';
    process.env.JEEP_SHOPIFY_MCP_CONTACT_URL = `http://127.0.0.1:${contactPort}/mcp`;

    const cfg = {
      ...loadStoreConfig(),
      shopifyMcpUrl: `http://127.0.0.1:${orderPort}/mcp`,
      shopifyMcpVerifyUrl: `http://127.0.0.1:${verifyPort}/mcp`,
    };
    const provider = new LiveShopifyMcpProvider(cfg, new SecretManagerService(cfg));
    const probe = await provider.probeConnectivity('J23623');
    assert.equal(probe.ok, true);
    const contactCandidate = probe.contactCandidate as Record<string, unknown>;
    assert.equal(contactCandidate.configured, true);
    assert.equal(contactCandidate.ok, true);
    assert.deepEqual(contactCandidate.toolNames, ['get_order_contact']);
    assert.equal(contactCandidate.sameConfigAsLiveLookup, true);
    assert.equal(contactCandidate.usesVerifyUrl, false);
    assert.equal(contactCandidate.usesVerifyKey, false);
    assert.deepEqual(contactCandidate.booleanFlags, { has_name: true, has_phone: true });
    assert.equal(contactProbeAuth, 'Bearer contact-key');
    assert.equal(verifyServerHits, 0);

    // Missing contact URL must report missing_contact_url without falling back to verifier
    delete process.env.JEEP_SHOPIFY_MCP_CONTACT_URL;
    const missingUrlCfg = {
      ...loadStoreConfig(),
      shopifyMcpUrl: `http://127.0.0.1:${orderPort}/mcp`,
      shopifyMcpVerifyUrl: `http://127.0.0.1:${verifyPort}/mcp`,
    };
    const missingUrlProbe = await new LiveShopifyMcpProvider(
      missingUrlCfg,
      new SecretManagerService(missingUrlCfg)
    ).probeConnectivity('J23623');
    assert.deepEqual(missingUrlProbe.contactCandidate, {
      configured: false,
      reason: 'missing_contact_url',
    });
    assert.equal(verifyServerHits, 0);
  } finally {
    if (prevOrderKey === undefined) delete process.env.JEEP_SHOPIFY_MCP_KEY;
    else process.env.JEEP_SHOPIFY_MCP_KEY = prevOrderKey;
    if (prevVerifyKey === undefined) delete process.env.JEEP_SHOPIFY_MCP_VERIFY_KEY;
    else process.env.JEEP_SHOPIFY_MCP_VERIFY_KEY = prevVerifyKey;
    if (prevContactKey === undefined) delete process.env.JEEP_SHOPIFY_MCP_CONTACT_KEY;
    else process.env.JEEP_SHOPIFY_MCP_CONTACT_KEY = prevContactKey;
    if (prevContactUrl === undefined) delete process.env.JEEP_SHOPIFY_MCP_CONTACT_URL;
    else process.env.JEEP_SHOPIFY_MCP_CONTACT_URL = prevContactUrl;
    await new Promise<void>((r) => orderServer.close(() => r()));
    await new Promise<void>((r) => contactServer.close(() => r()));
    await new Promise<void>((r) => verifyServer.close(() => r()));
  }
});

test('parseCandidateVerifyResult strictly accepts only literal booleans and fails closed on errors/malformed payloads', async () => {
  const { parseCandidateVerifyResult } = await import('../services/shopifyMcpProvider.ts');

  assert.deepEqual(
    parseCandidateVerifyResult({ content: [{ type: 'text', text: '{"matched":true}' }] }),
    { matched: true }
  );
  assert.deepEqual(
    parseCandidateVerifyResult({ content: [{ type: 'text', text: '{"matched":false}' }] }),
    { matched: false, reason: 'NOT_MATCHED' }
  );
  assert.deepEqual(
    parseCandidateVerifyResult({
      isError: true,
      content: [{ type: 'text', text: '{"error":"VERIFICATION_UNAVAILABLE"}' }],
    }),
    { matched: false, reason: 'UPSTREAM_UNAVAILABLE' }
  );
  assert.deepEqual(
    parseCandidateVerifyResult({
      content: [{ type: 'text', text: '{"error":"VERIFICATION_UNAVAILABLE"}' }],
    }),
    { matched: false, reason: 'UPSTREAM_UNAVAILABLE' }
  );
  assert.deepEqual(
    parseCandidateVerifyResult({ content: [{ type: 'text', text: '{"matched":"true"}' }] }),
    { matched: false, reason: 'UPSTREAM_UNAVAILABLE' }
  );
  assert.deepEqual(
    parseCandidateVerifyResult({ content: [{ type: 'text', text: 'not-json' }] }),
    { matched: false, reason: 'UPSTREAM_UNAVAILABLE' }
  );
  assert.deepEqual(parseCandidateVerifyResult({ content: [] }), {
    matched: false,
    reason: 'UPSTREAM_UNAVAILABLE',
  });
});

test('LiveShopifyMcpProvider.verifyOrderEmailViaCandidate sends Bearer JEEP_SHOPIFY_MCP_VERIFY_KEY, parses JSON/SSE, and fails closed on HTTP/JSON-RPC errors', async () => {
  let mode: 'match_true' | 'match_false' | 'sse_true' | 'tool_unavailable' | 'http_500' | 'jsonrpc_err' | 'unexpected' = 'match_true';
  let capturedAuth: string | undefined;
  let capturedAccept: string | undefined;
  let capturedToolName: string | undefined;
  let capturedArgs: Record<string, unknown> | undefined;

  const mockVerifyApp = express();
  mockVerifyApp.use(express.json());
  mockVerifyApp.post('/mcp', (req, res) => {
    capturedAuth = req.header('authorization');
    capturedAccept = req.header('accept');
    const msg = req.body as {
      id?: string | number;
      method?: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };

    if (mode === 'http_500' && msg.method === 'tools/call') {
      res.status(500).json({ error: 'internal' });
      return;
    }

    if (msg.method === 'initialize') {
      res.json({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'verify-candidate', version: '1.0.0' },
        },
      });
      return;
    }
    if (msg.method === 'notifications/initialized') {
      res.status(202).end();
      return;
    }
    if (msg.method === 'tools/call') {
      capturedToolName = msg.params?.name;
      capturedArgs = msg.params?.arguments;

      if (mode === 'jsonrpc_err') {
        res.json({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Server error' } });
        return;
      }
      if (mode === 'sse_true') {
        res.setHeader('Content-Type', 'text/event-stream');
        res.write(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: '{"matched":true}' }] },
          })}\n\n`
        );
        res.end();
        return;
      }
      if (mode === 'tool_unavailable') {
        res.json({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            isError: true,
            content: [{ type: 'text', text: '{"error":"VERIFICATION_UNAVAILABLE"}' }],
          },
        });
        return;
      }
      if (mode === 'unexpected') {
        res.json({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: '{"matched":"yes"}' }] },
        });
        return;
      }
      const text = mode === 'match_true' ? '{"matched":true}' : '{"matched":false}';
      res.json({
        jsonrpc: '2.0',
        id: msg.id,
        result: { content: [{ type: 'text', text }] },
      });
      return;
    }
    res.json({ jsonrpc: '2.0', id: msg.id, result: {} });
  });

  const server = await new Promise<Server>((resolve) => {
    const s = mockVerifyApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  const prevVerifyKey = process.env.JEEP_SHOPIFY_MCP_VERIFY_KEY;
  const prevOrderKey = process.env.JEEP_SHOPIFY_MCP_KEY;
  process.env.JEEP_SHOPIFY_MCP_VERIFY_KEY = 'verify-only-secret';
  process.env.JEEP_SHOPIFY_MCP_KEY = 'order-lookup-only-secret';

  try {
    const cfg = {
      ...loadStoreConfig(),
      shopifyMcpVerifyUrl: `http://127.0.0.1:${port}/mcp`,
    };
    const provider = new LiveShopifyMcpProvider(cfg, new SecretManagerService(cfg));

    mode = 'match_true';
    const matchedRes = await provider.verifyOrderEmailViaCandidate('#j23623', 'buyer@example.com');
    assert.deepEqual(matchedRes, { matched: true });
    assert.equal(capturedAuth, 'Bearer verify-only-secret');
    assert.ok(capturedAccept?.includes('application/json'));
    assert.ok(capturedAccept?.includes('text/event-stream'));
    assert.equal(capturedToolName, 'verify_order_email');
    assert.deepEqual(capturedArgs, { order_name: 'J23623', email: 'buyer@example.com' });

    mode = 'sse_true';
    assert.deepEqual(
      await provider.verifyOrderEmailViaCandidate('J23623', 'buyer@example.com'),
      { matched: true }
    );

    mode = 'match_false';
    assert.deepEqual(
      await provider.verifyOrderEmailViaCandidate('J23623', 'wrong@example.com'),
      { matched: false, reason: 'NOT_MATCHED' }
    );

    for (const failMode of ['tool_unavailable', 'http_500', 'jsonrpc_err', 'unexpected'] as const) {
      mode = failMode;
      assert.deepEqual(
        await provider.verifyOrderEmailViaCandidate('J23623', 'buyer@example.com'),
        { matched: false, reason: 'UPSTREAM_UNAVAILABLE' }
      );
    }
  } finally {
    if (prevVerifyKey === undefined) delete process.env.JEEP_SHOPIFY_MCP_VERIFY_KEY;
    else process.env.JEEP_SHOPIFY_MCP_VERIFY_KEY = prevVerifyKey;
    if (prevOrderKey === undefined) delete process.env.JEEP_SHOPIFY_MCP_KEY;
    else process.env.JEEP_SHOPIFY_MCP_KEY = prevOrderKey;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('LiveParcelNinjaProvider checks non-empty email mismatches before VERIFICATION_ABSENT on split orders', async () => {
  const { LiveParcelNinjaProvider } = await import('../services/parcelNinjaProvider.ts');
  const mockPnApp = express();
  mockPnApp.get('/api/v1/outbounds', (_req, res) => {
    res.json({
      outbounds: [
        { id: 301, channelId: 'JSPLIT1', clientId: 'SHP-301' },
        { id: 302, channelId: 'JSPLIT1', clientId: 'SHP-302' },
      ],
    });
  });
  mockPnApp.get('/api/v1/outbounds/301', (_req, res) =>
    res.json({ id: 301, channelId: 'JSPLIT1', deliveryInfo: { email: 'owner@example.com' } })
  );
  mockPnApp.get('/api/v1/outbounds/302', (_req, res) =>
    res.json({ id: 302, channelId: 'JSPLIT1', deliveryInfo: { email: '' } })
  );

  const pnServer = await new Promise<Server>((resolve) => {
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

    const wrongEmailRes = await pnProvider.verifyAndGetShipmentsForOrder(
      'JSPLIT1',
      'attacker@example.com'
    );
    assert.deepEqual(wrongEmailRes, { ok: false, reason: 'NOT_MATCHED' });

    const ownerEmailRes = await pnProvider.verifyAndGetShipmentsForOrder(
      'JSPLIT1',
      'owner@example.com'
    );
    assert.deepEqual(ownerEmailRes, { ok: false, reason: 'VERIFICATION_ABSENT' });
  } finally {
    if (prevUser === undefined) delete process.env.JEEP_APPAREL_WAREHOUSE_API_USERNAME;
    else process.env.JEEP_APPAREL_WAREHOUSE_API_USERNAME = prevUser;
    if (prevPass === undefined) delete process.env.JEEP_APPAREL_WAREHOUSE_API_PASSWORD;
    else process.env.JEEP_APPAREL_WAREHOUSE_API_PASSWORD = prevPass;
    if (prevStore === undefined) delete process.env.JEEP_APPAREL_WAREHOUSE_STORE_ID;
    else process.env.JEEP_APPAREL_WAREHOUSE_STORE_ID = prevStore;
    await new Promise<void>((resolve) => pnServer.close(() => resolve()));
  }
});

test('Phase 1 Shopify fallback: flag gating, secret requirement, ParcelNinja-first, downstream session access, 401 parity, 503 unavailability, and retryable item loading', async () => {
  let verifierCalls = 0;
  let itemLookupCalls = 0;
  let verifierBehavior: 'true' | 'false' | 'unavailable' = 'true';
  let itemLookupAvailable = true;
  let pnOutcome:
    | { ok: true }
    | {
        ok: false;
        reason:
          | 'CHANNEL_ID_NOT_FOUND'
          | 'VERIFICATION_ABSENT'
          | 'NOT_MATCHED'
          | 'EMAIL_CONFLICT'
          | 'UPSTREAM_UNAVAILABLE';
      } = { ok: false, reason: 'CHANNEL_ID_NOT_FOUND' };

  const buildApp = (enableFallback: boolean) =>
    createBackendApp({
      parcelNinjaRequestedMode: 'live',
      returnGoRequestedMode: 'mock',
      enableShopifyVerificationFallback: enableFallback,
      parcelNinjaProvider: {
        mode: 'live',
        verifyAndGetShipmentsForOrder: async (orderNumber, email) => {
          if (pnOutcome.ok) {
            return {
              ok: true as const,
              orderNumber: orderNumber.trim().replace(/^#+/, '').toUpperCase(),
              verifiedEmail: email.trim().toLowerCase(),
              section: {
                meta: {
                  sourceName: 'ParcelNinja' as const,
                  status: 'available' as const,
                  lastUpdatedAt: '2026-12-07T08:00:00Z',
                  servedFromCache: false,
                  statusMessage: null,
                  demoMode: false,
                },
                shipments: [
                  {
                    shipmentReference: 'SHP-PN-1',
                    warehouseStage: 'In transit',
                    shipmentStatus: 'IN_TRANSIT' as const,
                    courierName: 'DPD Laser',
                    trackingNumber: 'TRK-1',
                    trackingUrl: null,
                    deliveryEstimate: null,
                    lastUpdatedAt: '2026-12-07T08:00:00Z',
                    items: [{ title: 'Jeep Jacket', sku: 'A056-JACKET', quantity: 1 }],
                    events: [],
                  },
                ],
              },
            };
          }
          return pnOutcome;
        },
        getShipmentsForVerifiedOrder: async () => ({
          meta: {
            sourceName: 'ParcelNinja',
            status: 'available',
            lastUpdatedAt: '2026-12-07T08:00:00Z',
            servedFromCache: false,
            statusMessage: null,
            demoMode: false,
          },
          shipments: [
            {
              shipmentReference: 'SHP-ABSENT-1',
              warehouseStage: 'Preparing order',
              shipmentStatus: 'PROCESSING',
              courierName: 'Courier',
              trackingNumber: null,
              trackingUrl: null,
              deliveryEstimate: null,
              lastUpdatedAt: '2026-12-07T08:00:00Z',
              items: [],
              events: [],
            },
          ],
        }),
      },
      shopifyMcpProvider: {
        verifyOrderEmailViaCandidate: async () => {
          verifierCalls += 1;
          if (verifierBehavior === 'true') return { matched: true };
          if (verifierBehavior === 'false') return { matched: false, reason: 'NOT_MATCHED' };
          return { matched: false, reason: 'UPSTREAM_UNAVAILABLE' };
        },
        getOrderForVerifiedOrder: async (orderNumber) => {
          itemLookupCalls += 1;
          if (!itemLookupAvailable) {
            return {
              meta: {
                sourceName: 'Shopify',
                status: 'unavailable',
                lastUpdatedAt: null,
                servedFromCache: false,
                statusMessage: 'Product details are temporarily unavailable.',
                demoMode: false,
              },
              data: null,
            };
          }
          return {
            meta: {
              sourceName: 'Shopify',
              status: 'available',
              lastUpdatedAt: '2026-12-08T08:00:00Z',
              servedFromCache: false,
              statusMessage: null,
              demoMode: false,
            },
            data: {
              orderName: orderNumber,
              createdAt: '2026-12-01T08:00:00Z',
              products: [
                {
                  title: 'Jeep Trail Cap',
                  variantTitle: 'Olive',
                  sku: 'A056-CAP',
                  quantity: 1,
                  imageUrl: null,
                  imageAltText: null,
                },
              ],
              hasNextPage: false,
            },
          };
        },
      },
      freshdeskNoticeProvider: {
        getNoticesForVerifiedShipments: async () => ({
          meta: {
            sourceName: 'Freshdesk',
            status: 'empty',
            lastUpdatedAt: null,
            servedFromCache: false,
            statusMessage: null,
            demoMode: false,
          },
          notices: [],
        }),
        lookupSupportReplyForVerifiedCustomer: async () => ({
          status: 'no_ticket',
          ticketNumber: null,
          supportEmail: null,
          mailtoHref: 'mailto:',
        }),
        resolvePublicSupportEmail: async () => null,
      },
      warehouseNoticeProvider: {
        isAccessLikelyConfigured: async () => true,
        getNoticesForVerifiedOrder: async () => ({
          meta: {
            sourceName: 'Warehouse Notices',
            status: 'empty',
            lastUpdatedAt: null,
            servedFromCache: false,
            statusMessage: null,
            demoMode: false,
          },
          missingItems: [],
          fulfilmentDelay: null,
          needsReview: false,
        }),
      },
    });

  const listen = async (enableFallback: boolean) => {
    const { app } = buildApp(enableFallback);
    const server: Server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address() as AddressInfo;
    return {
      baseUrl: `http://127.0.0.1:${port}`,
      close: () => new Promise<void>((r) => server.close(() => r())),
    };
  };

  const prevVerifyKey = process.env.JEEP_SHOPIFY_MCP_VERIFY_KEY;

  try {
    // 1. Flag off -> fallback is never called even with secret present
    process.env.JEEP_SHOPIFY_MCP_VERIFY_KEY = 'preview-verify-secret';
    const flagOffSrv = await listen(false);
    try {
      const res = await fetch(`${flagOffSrv.baseUrl}/api/orders/view`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderNumber: 'J23623', email: 'buyer@example.com' }),
      });
      assert.equal(res.status, 401);
      assert.equal(verifierCalls, 0);

      // /api/readiness never exposes verify-candidate URL or secret value
      const readinessText = await (await fetch(`${flagOffSrv.baseUrl}/api/readiness`)).text();
      assert.equal(readinessText.includes('verify-candidate'), false);
      assert.equal(readinessText.includes('preview-verify-secret'), false);
    } finally {
      await flagOffSrv.close();
    }

    // 2. Flag on, secret missing -> fallback disabled, never calls verifier
    delete process.env.JEEP_SHOPIFY_MCP_VERIFY_KEY;
    const noSecretSrv = await listen(true);
    try {
      const res = await fetch(`${noSecretSrv.baseUrl}/api/orders/view`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderNumber: 'J23623', email: 'buyer@example.com' }),
      });
      assert.equal(res.status, 401);
      assert.equal(verifierCalls, 0);
    } finally {
      await noSecretSrv.close();
    }

    // 3. Flag on + secret present
    process.env.JEEP_SHOPIFY_MCP_VERIFY_KEY = 'preview-verify-secret';
    const liveSrv = await listen(true);
    try {
      // 3a. ParcelNinja succeeds -> fallback NOT called
      pnOutcome = { ok: true };
      const pnOkRes = await fetch(`${liveSrv.baseUrl}/api/orders/view`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderNumber: 'J23906', email: 'buyer@example.com' }),
      });
      assert.equal(pnOkRes.status, 200);
      assert.equal(verifierCalls, 0);

      // 3b. Explicit ParcelNinja NOT_MATCHED, EMAIL_CONFLICT, UPSTREAM_UNAVAILABLE never trigger fallback
      for (const blockedReason of ['NOT_MATCHED', 'EMAIL_CONFLICT', 'UPSTREAM_UNAVAILABLE'] as const) {
        pnOutcome = { ok: false, reason: blockedReason };
        const res = await fetch(`${liveSrv.baseUrl}/api/orders/view`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orderNumber: 'J23623', email: 'buyer@example.com' }),
        });
        assert.equal(res.status, blockedReason === 'UPSTREAM_UNAVAILABLE' ? 503 : 401);
        assert.equal(verifierCalls, 0);
      }

      // 3c. CHANNEL_ID_NOT_FOUND + verifier true -> 200, Shopify items shown, no raw EXCEPTION, downstream routes work & cross-order is 403
      pnOutcome = { ok: false, reason: 'CHANNEL_ID_NOT_FOUND' };
      verifierBehavior = 'true';
      itemLookupAvailable = true;
      const fallbackOk = await fetch(`${liveSrv.baseUrl}/api/orders/view`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderNumber: ' #j23623 ', email: 'buyer@example.com' }),
      });
      assert.equal(fallbackOk.status, 200);
      assert.equal(verifierCalls, 1);
      const okPayload = (await fallbackOk.json()) as {
        authenticated: boolean;
        orderNumber: string;
        sessionToken: string;
        order: {
          shopifyOrder?: { meta: { status: string }; data?: { products: Array<{ title: string }> } };
          parcelNinja: { shipments: unknown[]; meta: { statusMessage: string | null }; channelIdNotFound?: boolean };
        };
      };
      assert.equal(okPayload.authenticated, true);
      assert.equal(okPayload.orderNumber, 'J23623');
      assert.equal(okPayload.order.shopifyOrder?.meta.status, 'available');
      assert.equal(okPayload.order.shopifyOrder?.data?.products[0]?.title, 'Jeep Trail Cap');
      assert.equal(okPayload.order.parcelNinja.shipments.length, 0);
      assert.equal(okPayload.order.parcelNinja.channelIdNotFound, true);
      assert.equal(JSON.stringify(okPayload).includes('EXCEPTION'), false);

      // Downstream GET /api/orders/:orderNumber and missing-item-check work with issued session
      const getOrderRes = await fetch(`${liveSrv.baseUrl}/api/orders/J23623`, {
        headers: { Authorization: `Bearer ${okPayload.sessionToken}` },
      });
      assert.equal(getOrderRes.status, 200);

      const missingRes = await fetch(`${liveSrv.baseUrl}/api/orders/J23623/missing-item-check`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${okPayload.sessionToken}`,
        },
        body: JSON.stringify({ sku: 'A056-CAP', itemTitle: 'Jeep Trail Cap' }),
      });
      assert.equal(missingRes.status, 200);

      // Cross-order session access rejected (403)
      const crossOrderRes = await fetch(`${liveSrv.baseUrl}/api/orders/J99999`, {
        headers: { Authorization: `Bearer ${okPayload.sessionToken}` },
      });
      assert.equal(crossOrderRes.status, 403);

      // 3d. VERIFICATION_ABSENT + verifier true -> 200 and loads ParcelNinja shipments
      pnOutcome = { ok: false, reason: 'VERIFICATION_ABSENT' };
      const absentOk = await fetch(`${liveSrv.baseUrl}/api/orders/view`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderNumber: 'J23624', email: 'buyer@example.com' }),
      });
      assert.equal(absentOk.status, 200);
      const absentJson = (await absentOk.json()) as {
        order: { parcelNinja: { shipments: Array<{ shipmentReference: string }> } };
      };
      assert.equal(absentJson.order.parcelNinja.shipments[0]?.shipmentReference, 'SHP-ABSENT-1');

      // 3e. Verifier false -> same 401 as unknown order, no session, no items
      pnOutcome = { ok: false, reason: 'CHANNEL_ID_NOT_FOUND' };
      verifierBehavior = 'false';
      const callsBefore = itemLookupCalls;
      const failRes = await fetch(`${liveSrv.baseUrl}/api/orders/view`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderNumber: 'J23623', email: 'wrong@example.com' }),
      });
      const failJson = (await failRes.json()) as Record<string, unknown>;
      assert.equal(failRes.status, 401);
      assert.equal(failJson.code, 'VERIFICATION_FAILED');
      assert.equal('sessionToken' in failJson, false);
      assert.equal('order' in failJson, false);
      assert.equal(itemLookupCalls, callsBefore);

      // 3f. Verifier unavailable -> 503 retryable, no session
      verifierBehavior = 'unavailable';
      const unavailRes = await fetch(`${liveSrv.baseUrl}/api/orders/view`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderNumber: 'J23625', email: 'buyer@example.com' }),
      });
      const unavailJson = (await unavailRes.json()) as Record<string, unknown>;
      assert.equal(unavailRes.status, 503);
      assert.equal(unavailJson.code, 'LOOKUP_UNAVAILABLE');
      assert.equal('sessionToken' in unavailJson, false);

      // 3g. Post-verification item lookup unavailable -> returns 200 with session + unavailable status, and retry GET recovers
      verifierBehavior = 'true';
      itemLookupAvailable = false;
      const itemDownRes = await fetch(`${liveSrv.baseUrl}/api/orders/view`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderNumber: 'J23626', email: 'buyer@example.com' }),
      });
      assert.equal(itemDownRes.status, 200);
      const itemDownJson = (await itemDownRes.json()) as {
        sessionToken: string;
        order: { shopifyOrder?: { meta: { status: string } } };
      };
      assert.ok(itemDownJson.sessionToken);
      assert.equal(itemDownJson.order.shopifyOrder?.meta.status, 'unavailable');

      itemLookupAvailable = true;
      const retryRes = await fetch(`${liveSrv.baseUrl}/api/orders/J23626`, {
        headers: { Authorization: `Bearer ${itemDownJson.sessionToken}` },
      });
      assert.equal(retryRes.status, 200);
      const retryJson = (await retryRes.json()) as {
        shopifyOrder?: { meta: { status: string }; data?: { products: Array<{ title: string }> } };
      };
      assert.equal(retryJson.shopifyOrder?.meta.status, 'available');
      assert.equal(retryJson.shopifyOrder?.data?.products[0]?.title, 'Jeep Trail Cap');
    } finally {
      await liveSrv.close();
    }
  } finally {
    if (prevVerifyKey === undefined) delete process.env.JEEP_SHOPIFY_MCP_VERIFY_KEY;
    else process.env.JEEP_SHOPIFY_MCP_VERIFY_KEY = prevVerifyKey;
  }
});

test('parseShopifyOrderToolPayload extracts order-level contact fields safely and rejects cross-order or email values', () => {
  const sameOrder = parseShopifyOrderToolPayload(
    JSON.stringify({
      order: {
        name: 'J23623',
        createdAt: '2026-11-27T08:00:00Z',
        phone: '+27 11 000 0000',
        shippingAddress: {
          name: 'Alex Buyer',
          phone: '+27 82 111 2222',
        },
        billingAddress: {
          name: 'Billing Name',
          phone: '+27 83 333 4444',
        },
        lineItems: {
          nodes: [{ title: 'Compass Boot', quantity: 1, sku: 'J1865182' }],
        },
      },
    }),
    'J23623'
  );
  assert.equal(sameOrder.meta.status, 'available');
  assert.equal(sameOrder.data?.customerName, 'Alex Buyer');
  assert.equal(sameOrder.data?.contactNumber, '+27 82 111 2222');

  // Placeholder / email strings are stripped; firstName + lastName combined cleanly
  const billingFallback = parseShopifyOrderToolPayload(
    JSON.stringify({
      order: {
        name: '#J23623',
        createdAt: '2026-11-27T08:00:00Z',
        shippingAddress: {
          name: 'buyer@example.com',
          phone: 'Unavailable',
        },
        billingAddress: {
          firstName: 'Sam',
          lastName: 'Driver',
          phone: '+27 82 555 6666',
        },
        lineItems: { nodes: [] },
      },
    }),
    'J23623'
  );
  assert.equal(billingFallback.data?.customerName, 'Sam Driver');
  assert.equal(billingFallback.data?.contactNumber, '+27 82 555 6666');

  // Mismatched order payload cannot substitute another order's contact details or items
  const crossOrderPayload = parseShopifyOrderToolPayload(
    JSON.stringify({
      order: {
        name: 'J99999',
        createdAt: '2026-11-27T08:00:00Z',
        shippingAddress: {
          name: 'Other Customer',
          phone: '+27 82 999 0000',
        },
        lineItems: { nodes: [{ title: 'Other Boot', quantity: 1 }] },
      },
    }),
    'J23623'
  );
  assert.equal(crossOrderPayload.meta.status, 'empty');
  assert.equal(crossOrderPayload.data, null);
});

test('POST /api/orders/view merges customerDetails per-field (ParcelNinja first, same Shopify order fallback) without exposing order email', async () => {
  let pnMode: 'full' | 'name_only' | 'missing' | 'not_found' = 'full';
  let shopifyContactMode: 'both' | 'phone_only' | 'name_only' | 'none' = 'none';

  const { app } = createBackendApp({
    parcelNinjaRequestedMode: 'live',
    returnGoRequestedMode: 'mock',
    enableShopifyVerificationFallback: true,
    parcelNinjaProvider: {
      mode: 'live',
      verifyAndGetShipmentsForOrder: async (rawOrder, rawEmail) => {
        if (rawEmail.trim().toLowerCase() !== 'buyer@example.com') {
          return { ok: false, reason: 'NOT_MATCHED' };
        }
        if (pnMode === 'not_found') {
          return { ok: false, reason: 'CHANNEL_ID_NOT_FOUND' };
        }
        return {
          ok: true,
          orderNumber: rawOrder.trim().toUpperCase().replace(/^#/, ''),
          verifiedEmail: 'buyer@example.com',
          section: {
            meta: {
              sourceName: 'ParcelNinja',
              status: 'available',
              lastUpdatedAt: '2026-12-07T08:00:00Z',
              servedFromCache: false,
              statusMessage: null,
              demoMode: false,
            },
            customerName: pnMode === 'missing' ? 'Unavailable' : 'ParcelNinja Name',
            contactNumber: pnMode === 'full' ? '+27 82 100 2000' : null,
            orderCreatedAtIso: '2026-11-27T08:00:00Z',
            shipments: [
              {
                shipmentReference: 'SHP-1001',
                warehouseStage: 'Delivered',
                shipmentStatus: 'DELIVERED',
                courierName: 'DPD Laser',
                trackingNumber: 'TRK1001',
                trackingUrl: null,
                deliveryEstimate: null,
                lastUpdatedAt: '2026-12-07T08:00:00Z',
                items: [{ title: 'Compass Boot', sku: 'J1865182', quantity: 1 }],
                events: [],
              },
            ],
          },
        };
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
    shopifyMcpProvider: {
      verifyOrderEmailViaCandidate: async (_orderName, email) =>
        email.trim().toLowerCase() === 'buyer@example.com'
          ? { matched: true }
          : { matched: false, reason: 'NOT_MATCHED' },
      getOrderForVerifiedOrder: async (orderNumber) => ({
        meta: {
          sourceName: 'Shopify',
          status: 'available',
          lastUpdatedAt: '2026-12-07T08:00:00Z',
          servedFromCache: false,
          statusMessage: null,
          demoMode: false,
        },
        data: {
          orderName: orderNumber,
          createdAt: '2026-11-27T08:00:00Z',
          customerName:
            shopifyContactMode === 'both' || shopifyContactMode === 'name_only'
              ? 'Shopify Order Name'
              : null,
          contactNumber:
            shopifyContactMode === 'both' || shopifyContactMode === 'phone_only'
              ? '+27 83 300 4000'
              : null,
          products: [
            {
              title: 'Compass Boot',
              variantTitle: '9',
              sku: 'J1865182',
              quantity: 1,
              imageUrl: null,
              imageAltText: null,
            },
          ],
          hasNextPage: false,
        },
      }),
    },
    freshdeskNoticeProvider: {
      getNoticesForVerifiedShipments: async () => ({
        meta: {
          sourceName: 'Freshdesk',
          status: 'empty',
          lastUpdatedAt: null,
          servedFromCache: false,
          statusMessage: null,
          demoMode: false,
        },
        notices: [],
      }),
      lookupSupportReplyForVerifiedCustomer: async () => ({
        status: 'no_ticket',
        ticketNumber: null,
        supportEmail: null,
        mailtoHref: 'mailto:',
      }),
      resolvePublicSupportEmail: async () => null,
    },
    warehouseNoticeProvider: {
      isAccessLikelyConfigured: async () => true,
      getNoticesForVerifiedOrder: async () => ({
        meta: {
          sourceName: 'Warehouse Notices',
          status: 'empty',
          lastUpdatedAt: null,
          servedFromCache: false,
          statusMessage: null,
          demoMode: false,
        },
        missingItems: [],
        fulfilmentDelay: null,
        needsReview: false,
      }),
    },
  });

  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  const prevVerifyKey = process.env.JEEP_SHOPIFY_MCP_VERIFY_KEY;
  process.env.JEEP_SHOPIFY_MCP_VERIFY_KEY = 'preview-verify-secret';

  try {
    // 1. ParcelNinja contact values win when present
    pnMode = 'full';
    shopifyContactMode = 'both';
    const pnWinsRes = await fetch(`${baseUrl}/api/orders/view`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderNumber: 'J23901', email: 'buyer@example.com' }),
    });
    assert.equal(pnWinsRes.status, 200);
    const pnWinsJson = (await pnWinsRes.json()) as {
      sessionToken: string;
      order: CustomerCombinedOrderDTO;
    };
    assert.deepEqual(pnWinsJson.order.customerDetails, {
      customerName: 'ParcelNinja Name',
      contactNumber: '+27 82 100 2000',
    });
    assert.equal(JSON.stringify(pnWinsJson.order).toLowerCase().includes('buyer@example.com'), false);

    // 2. Per-field fallback: ParcelNinja supplies name, Shopify supplies missing phone
    pnMode = 'name_only';
    shopifyContactMode = 'phone_only';
    const partialRes = await fetch(`${baseUrl}/api/orders/view`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderNumber: 'J23902', email: 'buyer@example.com' }),
    });
    assert.equal(partialRes.status, 200);
    const partialJson = (await partialRes.json()) as { order: CustomerCombinedOrderDTO };
    assert.deepEqual(partialJson.order.customerDetails, {
      customerName: 'ParcelNinja Name',
      contactNumber: '+27 83 300 4000',
    });

    // 3. Shopify fallback path with only one Shopify contact field populated
    pnMode = 'not_found';
    shopifyContactMode = 'name_only';
    const singleShopifyRes = await fetch(`${baseUrl}/api/orders/view`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderNumber: 'J23623', email: 'buyer@example.com' }),
    });
    assert.equal(singleShopifyRes.status, 200);
    const singleShopifyJson = (await singleShopifyRes.json()) as {
      sessionToken: string;
      order: CustomerCombinedOrderDTO;
    };
    assert.deepEqual(singleShopifyJson.order.customerDetails, {
      customerName: 'Shopify Order Name',
      contactNumber: null,
    });
    assert.equal(singleShopifyJson.order.shopifyOrder?.data?.products[0]?.title, 'Compass Boot');
    assert.equal(
      singleShopifyJson.order.parcelNinja.meta.statusMessage,
      'Tracking isn’t available yet.'
    );

    // 4. Both missing -> customerDetails fields null, items and tracking notice still returned
    pnMode = 'not_found';
    shopifyContactMode = 'none';
    const bothMissingRes = await fetch(`${baseUrl}/api/orders/view`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderNumber: 'J23624', email: 'buyer@example.com' }),
    });
    assert.equal(bothMissingRes.status, 200);
    const bothMissingJson = (await bothMissingRes.json()) as { order: CustomerCombinedOrderDTO };
    assert.deepEqual(bothMissingJson.order.customerDetails, {
      customerName: null,
      contactNumber: null,
    });
    assert.equal(bothMissingJson.order.shopifyOrder?.data?.products[0]?.title, 'Compass Boot');

    // 5. Wrong email / unauthenticated / cross-order session return no contact details
    const wrongEmailRes = await fetch(`${baseUrl}/api/orders/view`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderNumber: 'J23623', email: 'wrong@example.com' }),
    });
    assert.equal(wrongEmailRes.status, 401);
    assert.equal(JSON.stringify(await wrongEmailRes.json()).includes('Shopify Order Name'), false);

    const noSessionRes = await fetch(`${baseUrl}/api/orders/J23623`);
    assert.equal(noSessionRes.status, 401);

    const crossSessionRes = await fetch(`${baseUrl}/api/orders/J99999`, {
      headers: { Authorization: `Bearer ${singleShopifyJson.sessionToken}` },
    });
    assert.equal(crossSessionRes.status, 403);
  } finally {
    if (prevVerifyKey === undefined) delete process.env.JEEP_SHOPIFY_MCP_VERIFY_KEY;
    else process.env.JEEP_SHOPIFY_MCP_VERIFY_KEY = prevVerifyKey;
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('CustomerOrderView renders Customer Details fields conditionally and hides card when neither is available without hiding items or tracking notice', () => {
  const buildOrder = (
    customerName: string | null,
    contactNumber: string | null
  ): CustomerCombinedOrderDTO => ({
    orderNumber: 'J23623',
    demoMode: false,
    demoNotice: null,
    customerDetails: { customerName, contactNumber },
    supportReply: {
      status: 'no_ticket',
      ticketNumber: null,
      supportEmail: null,
      mailtoHref: 'mailto:',
    },
    orderSummary: {
      meta: {
        sourceName: 'Order Summary',
        status: 'empty',
        lastUpdatedAt: null,
        servedFromCache: false,
        statusMessage: null,
        demoMode: false,
      },
      data: null,
    },

    parcelNinja: {
      meta: {
        sourceName: 'ParcelNinja',
        status: customerName || contactNumber ? 'available' : 'empty',
        lastUpdatedAt: '2026-12-07T08:00:00Z',
        servedFromCache: false,
        statusMessage: customerName || contactNumber ? null : 'Tracking isn’t available yet.',
        demoMode: false,
      },
      channelIdNotFound: !customerName && !contactNumber,
      customerName,
      contactNumber,
      shipments: [],
    },
    returnGo: {
      meta: {
        sourceName: 'ReturnGO',
        status: 'empty',
        lastUpdatedAt: null,
        servedFromCache: false,
        statusMessage: null,
        demoMode: false,
      },
      returns: [],
    },
    warehouseNotices: {
      meta: {
        sourceName: 'Warehouse Notices',
        status: 'empty',
        lastUpdatedAt: null,
        servedFromCache: false,
        statusMessage: null,
        demoMode: false,
      },
      missingItems: [],
      fulfilmentDelay: null,
      needsReview: false,
    },
    freshdeskNotices: {
      meta: {
        sourceName: 'Freshdesk',
        status: 'empty',
        lastUpdatedAt: null,
        servedFromCache: false,
        statusMessage: null,
        demoMode: false,
      },
      notices: [],
    },
  });

  const renderHtml = (name: string | null, phone: string | null) =>
    renderToStaticMarkup(
      React.createElement(CustomerOrderView, {
        order: buildOrder(name, phone),
        sessionToken: 'test-token',
        onSignOut: () => {},
      })
    );

  const bothHtml = renderHtml('Alex Buyer', '+27 82 123 4567');
  assert.equal(bothHtml.includes('Customer name'), true);
  assert.equal(bothHtml.includes('Alex Buyer'), true);
  assert.equal(bothHtml.includes('Contact number'), true);
  assert.equal(bothHtml.includes('+27 82 123 4567'), true);

  const nameOnlyHtml = renderHtml('Alex Buyer', null);
  assert.equal(nameOnlyHtml.includes('Customer name'), true);
  assert.equal(nameOnlyHtml.includes('Alex Buyer'), true);
  assert.equal(nameOnlyHtml.includes('Contact number'), false);

  const phoneOnlyHtml = renderHtml(null, '+27 82 123 4567');
  assert.equal(phoneOnlyHtml.includes('Customer name'), false);
  assert.equal(phoneOnlyHtml.includes('Contact number'), true);
  assert.equal(phoneOnlyHtml.includes('+27 82 123 4567'), true);

  const neitherHtml = renderHtml(null, null);
  assert.equal(neitherHtml.includes('Customer name'), false);
  assert.equal(neitherHtml.includes('Contact number'), false);
  assert.equal(neitherHtml.includes('There may be an exception affecting your shipment.'), true);
});

test('parseShopifyOrderContactPayload parses flat and nested contact fields, strips placeholders/emails, and rejects cross-order responses', () => {
  const flatOk = parseShopifyOrderContactPayload(
    JSON.stringify({
      order_name: '#j23623',
      customer_name: 'Jordan Customer',
      contact_number: '+27 82 555 0101',
    }),
    'J23623'
  );
  assert.deepEqual(flatOk, {
    ok: true,
    customerName: 'Jordan Customer',
    contactNumber: '+27 82 555 0101',
  });

  const nestedCleaned = parseShopifyOrderContactPayload(
    JSON.stringify({
      order: {
        name: 'J23623',
        shippingAddress: {
          name: 'buyer@example.com',
          phone: 'Unavailable',
        },
        billingAddress: {
          firstName: 'Sam',
          lastName: 'Driver',
          phone: '+27 83 444 9999',
        },
      },
    }),
    'J23623'
  );
  assert.deepEqual(nestedCleaned, {
    ok: true,
    customerName: 'Sam Driver',
    contactNumber: '+27 83 444 9999',
  });

  const crossOrder = parseShopifyOrderContactPayload(
    JSON.stringify({
      order_name: 'J99999',
      customer_name: 'Wrong Person',
      contact_number: '+27 82 000 0000',
    }),
    'J23623'
  );
  assert.deepEqual(crossOrder, {
    ok: false,
    customerName: null,
    contactNumber: null,
  });

  const customerObjPayload = parseShopifyOrderContactPayload(
    JSON.stringify({
      order_name: 'J23623',
      customer: {
        firstName: 'Taylor',
        lastName: 'Swift',
        phone: '+27 82 111 2222',
      },
    }),
    'J23623'
  );
  assert.deepEqual(customerObjPayload, {
    ok: true,
    customerName: 'Taylor Swift',
    contactNumber: '+27 82 111 2222',
  });

  const errorPayload = parseShopifyOrderContactPayload(
    JSON.stringify({ error: 'ORDER_NOT_FOUND' }),
    'J23623'
  );
  assert.deepEqual(errorPayload, {
    ok: false,
    customerName: null,
    contactNumber: null,
  });
});

test('LiveShopifyMcpProvider.getOrderContactForVerifiedOrder sends Bearer JEEP_SHOPIFY_MCP_CONTACT_KEY, passes presence_only: false, and fails softly', async () => {
  let capturedAuth = '';
  let capturedTool = '';
  let capturedArgs: Record<string, unknown> | undefined;
  let mode: 'json' | 'sse' | 'error' = 'json';

  const mockContactMcp = express();
  mockContactMcp.use(express.json());
  mockContactMcp.post('/mcp', (req, res) => {
    capturedAuth = String(req.headers.authorization || '');
    const msg = req.body as {
      id?: string | number;
      method?: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    if (msg.method === 'initialize') {
      res.json({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'mock-contact-mcp', version: '1.0.0' },
        },
      });
      return;
    }
    if (msg.method === 'notifications/initialized') {
      res.status(202).end();
      return;
    }
    if (msg.method === 'tools/call') {
      capturedTool = String(msg.params?.name || '');
      capturedArgs = msg.params?.arguments;
      if (mode === 'error') {
        res.json({
          jsonrpc: '2.0',
          id: msg.id,
          result: { isError: true, content: [{ type: 'text', text: '{"error":"UNAVAILABLE"}' }] },
        });
        return;
      }
      const rpcBody = {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                order_name: 'J23623',
                customer_name: 'Staged Name',
                contact_number: '+27 82 777 8888',
              }),
            },
          ],
        },
      };
      if (mode === 'sse') {
        res.setHeader('Content-Type', 'text/event-stream');
        res.send(`event: message\ndata: ${JSON.stringify(rpcBody)}\n\n`);
        return;
      }
      res.json(rpcBody);
      return;
    }
    res.json({ jsonrpc: '2.0', id: msg.id, result: {} });
  });

  const srv = await new Promise<Server>((resolve) => {
    const s = mockContactMcp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (srv.address() as AddressInfo).port;
  const prevContactUrl = process.env.JEEP_SHOPIFY_MCP_CONTACT_URL;
  const prevContactKey = process.env.JEEP_SHOPIFY_MCP_CONTACT_KEY;
  const prevOrderKey = process.env.JEEP_SHOPIFY_MCP_KEY;
  const prevVerifyKey = process.env.JEEP_SHOPIFY_MCP_VERIFY_KEY;

  try {
    process.env.JEEP_SHOPIFY_MCP_CONTACT_URL = `http://127.0.0.1:${port}/mcp`;
    process.env.JEEP_SHOPIFY_MCP_CONTACT_KEY = 'dedicated-contact-secret';
    process.env.JEEP_SHOPIFY_MCP_KEY = 'order-lookup-secret';
    process.env.JEEP_SHOPIFY_MCP_VERIFY_KEY = 'verify-secret';

    const cfg = loadStoreConfig();
    const provider = new LiveShopifyMcpProvider(cfg, new SecretManagerService(cfg));

    const jsonRes = await provider.getOrderContactForVerifiedOrder('#j23623');
    assert.equal(capturedAuth, 'Bearer dedicated-contact-secret');
    assert.equal(capturedTool, 'get_order_contact');
    assert.deepEqual(capturedArgs, { order_name: 'J23623', presence_only: false });
    assert.deepEqual(jsonRes, {
      ok: true,
      customerName: 'Staged Name',
      contactNumber: '+27 82 777 8888',
    });

    mode = 'sse';
    const sseRes = await provider.getOrderContactForVerifiedOrder('J23623');
    assert.deepEqual(sseRes, {
      ok: true,
      customerName: 'Staged Name',
      contactNumber: '+27 82 777 8888',
    });

    mode = 'error';
    const errRes = await provider.getOrderContactForVerifiedOrder('J23623');
    assert.deepEqual(errRes, { ok: false, customerName: null, contactNumber: null });

    // Missing dedicated key fails softly without throwing
    delete process.env.JEEP_SHOPIFY_MCP_CONTACT_KEY;
    const noKeyRes = await provider.getOrderContactForVerifiedOrder('J23623');
    assert.deepEqual(noKeyRes, { ok: false, customerName: null, contactNumber: null });
  } finally {
    if (prevContactUrl === undefined) delete process.env.JEEP_SHOPIFY_MCP_CONTACT_URL;
    else process.env.JEEP_SHOPIFY_MCP_CONTACT_URL = prevContactUrl;
    if (prevContactKey === undefined) delete process.env.JEEP_SHOPIFY_MCP_CONTACT_KEY;
    else process.env.JEEP_SHOPIFY_MCP_CONTACT_KEY = prevContactKey;
    if (prevOrderKey === undefined) delete process.env.JEEP_SHOPIFY_MCP_KEY;
    else process.env.JEEP_SHOPIFY_MCP_KEY = prevOrderKey;
    if (prevVerifyKey === undefined) delete process.env.JEEP_SHOPIFY_MCP_VERIFY_KEY;
    else process.env.JEEP_SHOPIFY_MCP_VERIFY_KEY = prevVerifyKey;
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('POST /api/orders/view only calls get_order_contact after session validation when ParcelNinja is missing name or phone, never overwrites ParcelNinja, and hides URL/key in readiness', async () => {
  let contactCalls = 0;
  let lastContactOrderArg = '';
  let contactBehavior: 'both' | 'fail' = 'both';
  let pnMode: 'both' | 'name_only' | 'not_found' = 'both';

  const { app } = createBackendApp({
    parcelNinjaRequestedMode: 'live',
    returnGoRequestedMode: 'mock',
    enableShopifyVerificationFallback: true,
    shopifyMcpContactUrl: null,
    parcelNinjaProvider: {
      mode: 'live',
      verifyAndGetShipmentsForOrder: async (rawOrder, rawEmail) => {
        if (rawEmail.trim().toLowerCase() !== 'buyer@example.com') {
          return { ok: false, reason: 'NOT_MATCHED' };
        }
        if (pnMode === 'not_found') {
          return { ok: false, reason: 'CHANNEL_ID_NOT_FOUND' };
        }
        return {
          ok: true,
          orderNumber: rawOrder.trim().toUpperCase().replace(/^#/, ''),
          verifiedEmail: 'buyer@example.com',
          section: {
            meta: {
              sourceName: 'ParcelNinja',
              status: 'available',
              lastUpdatedAt: '2026-12-08T08:00:00Z',
              servedFromCache: false,
              statusMessage: null,
              demoMode: false,
            },
            customerName: 'ParcelNinja Name',
            contactNumber: pnMode === 'both' ? '+27 82 111 0000' : null,
            orderCreatedAtIso: '2026-11-27T08:00:00Z',
            shipments: [
              {
                shipmentReference: 'SHP-5001',
                warehouseStage: 'In transit',
                shipmentStatus: 'IN_TRANSIT',
                courierName: 'DPD Laser',
                trackingNumber: 'TRK5001',
                trackingUrl: null,
                deliveryEstimate: null,
                lastUpdatedAt: '2026-12-08T08:00:00Z',
                items: [{ title: 'Compass Boot', sku: 'J1865182', quantity: 1 }],
                events: [],
              },
            ],
          },
        };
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
    shopifyMcpProvider: {
      verifyOrderEmailViaCandidate: async (_orderName, email) =>
        email.trim().toLowerCase() === 'buyer@example.com'
          ? { matched: true }
          : { matched: false, reason: 'NOT_MATCHED' },
      getOrderForVerifiedOrder: async (orderNumber) => ({
        meta: {
          sourceName: 'Shopify',
          status: 'available',
          lastUpdatedAt: '2026-12-08T08:00:00Z',
          servedFromCache: false,
          statusMessage: null,
          demoMode: false,
        },
        data: {
          orderName: orderNumber,
          createdAt: '2026-11-27T08:00:00Z',
          products: [
            {
              title: 'Compass Boot',
              variantTitle: '9',
              sku: 'J1865182',
              quantity: 1,
              imageUrl: null,
              imageAltText: null,
            },
          ],
          hasNextPage: false,
        },
      }),
      getOrderContactForVerifiedOrder: async (orderNumber) => {
        contactCalls += 1;
        lastContactOrderArg = orderNumber;
        if (contactBehavior === 'fail') {
          return { ok: false, customerName: null, contactNumber: null };
        }
        return {
          ok: true,
          customerName: 'Shopify Contact Name',
          contactNumber: '+27 83 999 8888',
        };
      },
    },
    freshdeskNoticeProvider: {
      getNoticesForVerifiedShipments: async () => ({
        meta: {
          sourceName: 'Freshdesk',
          status: 'empty',
          lastUpdatedAt: null,
          servedFromCache: false,
          statusMessage: null,
          demoMode: false,
        },
        notices: [],
      }),
      lookupSupportReplyForVerifiedCustomer: async () => ({
        status: 'no_ticket',
        ticketNumber: null,
        supportEmail: 'service@jeepapparel.co.za',
        mailtoHref: 'mailto:service@jeepapparel.co.za',
      }),
      resolvePublicSupportEmail: async () => 'service@jeepapparel.co.za',
    },
    warehouseNoticeProvider: {
      isAccessLikelyConfigured: async () => true,
      getNoticesForVerifiedOrder: async () => ({
        meta: {
          sourceName: 'Warehouse Notices',
          status: 'empty',
          lastUpdatedAt: null,
          servedFromCache: false,
          statusMessage: null,
          demoMode: false,
        },
        missingItems: [],
        fulfilmentDelay: null,
        needsReview: false,
      }),
    },
  });

  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const prevVerifyKey = process.env.JEEP_SHOPIFY_MCP_VERIFY_KEY;
  process.env.JEEP_SHOPIFY_MCP_VERIFY_KEY = 'preview-verify-secret';

  try {
    // Readiness reports missing Preview contact configuration without leaking secrets
    const readinessRes = await fetch(`${baseUrl}/api/readiness`);
    const readinessJson = (await readinessRes.json()) as {
      checks: Array<{ id: string; status: string; detail: string }>;
    };
    const contactCheck = readinessJson.checks.find((c) => c.id === 'shopify-order-contact');
    assert.equal(contactCheck?.status, 'missing');
    assert.equal(contactCheck?.detail.includes('JEEP_SHOPIFY_MCP_CONTACT_URL'), true);
    assert.equal(contactCheck?.detail.includes('JEEP_SHOPIFY_MCP_CONTACT_KEY'), true);

    // 1. ParcelNinja already has both name & phone -> get_order_contact NOT called
    pnMode = 'both';
    const pnBothRes = await fetch(`${baseUrl}/api/orders/view`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderNumber: 'J23950', email: 'buyer@example.com' }),
    });
    assert.equal(pnBothRes.status, 200);
    assert.equal(contactCalls, 0);

    // 2. ParcelNinja has name only -> get_order_contact called once using session orderNumber, fills phone only
    pnMode = 'name_only';
    const pnPartialRes = await fetch(`${baseUrl}/api/orders/view`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderNumber: ' #j23951 ', email: 'buyer@example.com' }),
    });
    assert.equal(pnPartialRes.status, 200);
    assert.equal(contactCalls, 1);
    assert.equal(lastContactOrderArg, 'J23951');
    const pnPartialJson = (await pnPartialRes.json()) as { order: CustomerCombinedOrderDTO };
    assert.deepEqual(pnPartialJson.order.customerDetails, {
      customerName: 'ParcelNinja Name',
      contactNumber: '+27 83 999 8888',
    });

    // 3. No ParcelNinja outbound (J23623) -> fills both from get_order_contact using verified session orderNumber
    pnMode = 'not_found';
    const j23623Res = await fetch(`${baseUrl}/api/orders/view`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderNumber: ' #j23623 ', email: 'buyer@example.com' }),
    });
    assert.equal(j23623Res.status, 200);
    assert.equal(contactCalls, 2);
    assert.equal(lastContactOrderArg, 'J23623');
    const j23623Json = (await j23623Res.json()) as {
      sessionToken: string;
      order: CustomerCombinedOrderDTO;
    };
    assert.deepEqual(j23623Json.order.customerDetails, {
      customerName: 'Shopify Contact Name',
      contactNumber: '+27 83 999 8888',
    });

    // 4. Contact lookup fails -> order & items remain visible without failing request
    contactBehavior = 'fail';
    const failSafeRes = await fetch(`${baseUrl}/api/orders/view`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderNumber: 'J23624', email: 'buyer@example.com' }),
    });
    assert.equal(failSafeRes.status, 200);
    const failSafeJson = (await failSafeRes.json()) as { order: CustomerCombinedOrderDTO };
    assert.deepEqual(failSafeJson.order.customerDetails, {
      customerName: null,
      contactNumber: null,
    });
    assert.equal(failSafeJson.order.shopifyOrder?.data?.products[0]?.title, 'Compass Boot');

    // 5. Wrong email & cross-order attempts never call get_order_contact or reveal contact info
    const callsBefore = contactCalls;
    const badAuthRes = await fetch(`${baseUrl}/api/orders/view`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderNumber: 'J23623', email: 'wrong@example.com' }),
    });
    assert.equal(badAuthRes.status, 401);
    assert.equal(contactCalls, callsBefore);

    const crossRes = await fetch(`${baseUrl}/api/orders/J99999`, {
      headers: { Authorization: `Bearer ${j23623Json.sessionToken}` },
    });
    assert.equal(crossRes.status, 403);
    assert.equal(contactCalls, callsBefore);
  } finally {
    if (prevVerifyKey === undefined) delete process.env.JEEP_SHOPIFY_MCP_VERIFY_KEY;
    else process.env.JEEP_SHOPIFY_MCP_VERIFY_KEY = prevVerifyKey;
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('buildShipmentReviewMailtoHref encodes subject & body separately without PII, and CustomerOrderView restricts review note to confirmed missing outbound or exception', () => {
  const href = buildShipmentReviewMailtoHref({
    supportEmail: 'service@jeepapparel.co.za',
    orderNumber: 'J23623',
  });
  assert.ok(href);
  const expectedSubject = 'Customer Query Portal | Shipment review | Order J23623';
  const expectedBody =
    'Hi Jeep Apparel Support,\n\nI checked order J23623 in the Customer Query Portal, but tracking isn’t available. Could you please review the shipment and let me know the next steps?\n\nThank you';
  assert.equal(
    href,
    `mailto:service@jeepapparel.co.za?subject=${encodeURIComponent(expectedSubject)}&body=${encodeURIComponent(expectedBody)}`
  );

  // Missing support inbox -> returns null rather than guessing an email
  assert.equal(buildShipmentReviewMailtoHref({ supportEmail: null, fallbackMailtoHref: 'mailto:', orderNumber: 'J23623' }), null);

  const makeOrder = (
    parcelNinja: CustomerCombinedOrderDTO['parcelNinja'],
    supportEmail: string | null = 'service@jeepapparel.co.za'
  ): CustomerCombinedOrderDTO => ({
    orderNumber: 'J23623',
    demoMode: false,
    demoNotice: null,
    customerDetails: { customerName: 'Alex Buyer', contactNumber: '+27 82 555 0101' },
    supportReply: {
      status: 'no_ticket',
      ticketNumber: null,
      supportEmail,
      mailtoHref: supportEmail ? `mailto:${supportEmail}` : 'mailto:',
    },
    orderSummary: {
      meta: {
        sourceName: 'Order Summary',
        status: 'empty',
        lastUpdatedAt: null,
        servedFromCache: false,
        statusMessage: null,
        demoMode: false,
      },
      data: null,
    },
    shopifyOrder: {
      meta: {
        sourceName: 'Shopify',
        status: 'available',
        lastUpdatedAt: '2026-12-08T08:00:00Z',
        servedFromCache: false,
        statusMessage: null,
        demoMode: false,
      },
      data: {
        orderName: 'J23623',
        createdAt: '2026-11-27T08:00:00Z',
        products: [
          {
            title: 'Compass Boot',
            variantTitle: '9',
            sku: 'J1865182',
            quantity: 1,
            imageUrl: null,
            imageAltText: null,
          },
        ],
        hasNextPage: false,
      },
    },
    parcelNinja,
    returnGo: {
      meta: {
        sourceName: 'ReturnGO',
        status: 'empty',
        lastUpdatedAt: null,
        servedFromCache: false,
        statusMessage: null,
        demoMode: false,
      },
      returns: [],
    },
    warehouseNotices: {
      meta: {
        sourceName: 'Warehouse Notices',
        status: 'empty',
        lastUpdatedAt: null,
        servedFromCache: false,
        statusMessage: null,
        demoMode: false,
      },
      missingItems: [],
      fulfilmentDelay: null,
      needsReview: false,
    },
    freshdeskNotices: {
      meta: {
        sourceName: 'Freshdesk',
        status: 'empty',
        lastUpdatedAt: null,
        servedFromCache: false,
        statusMessage: null,
        demoMode: false,
      },
      notices: [],
    },
  });

  const renderView = (order: CustomerCombinedOrderDTO) =>
    renderToStaticMarkup(
      React.createElement(CustomerOrderView, {
        order,
        sessionToken: 'secret-session-token-must-not-appear',
        onSignOut: () => {},
        onRetryOrderLoad: async () => {},
      })
    );

  // 1. Confirmed no outbound record -> shows exception review copy + encoded mailto link, no Try again, no session token in href
  const noOutboundHtml = renderView(
    makeOrder({
      meta: {
        sourceName: 'ParcelNinja',
        status: 'empty',
        lastUpdatedAt: '2026-12-08T08:00:00Z',
        servedFromCache: false,
        statusMessage: 'Tracking isn’t available yet.',
        demoMode: false,
      },
      channelIdNotFound: true,
      shipments: [],
    })
  );
  assert.equal(
    noOutboundHtml.includes('There may be an exception affecting your shipment. Please '),
    true
  );
  assert.equal(noOutboundHtml.includes('contact our dedicated support team</a>'), true);
  assert.equal(
    noOutboundHtml.includes(' so we can review your order and let you know the next steps.'),
    true
  );
  assert.equal(
    noOutboundHtml.includes('Customer%20Query%20Portal%20%7C%20Shipment%20review%20%7C%20Order%20J23623'),
    true
  );
  assert.equal(noOutboundHtml.includes('Try again'), false);
  assert.equal(noOutboundHtml.includes('flagged for review'), false);
  assert.equal(noOutboundHtml.includes('secret-session-token-must-not-appear'), false);

  // 2. Confirmed shipment exception -> shows exception review copy + mailto link, no Try again
  const exceptionHtml = renderView(
    makeOrder({
      meta: {
        sourceName: 'ParcelNinja',
        status: 'available',
        lastUpdatedAt: '2026-12-08T08:00:00Z',
        servedFromCache: false,
        statusMessage: null,
        demoMode: false,
      },
      shipments: [
        {
          shipmentReference: 'SHP-EXC-1',
          warehouseStage: 'COURIER_DELIVERY_UNSUCCESSFUL',
          shipmentStatus: 'EXCEPTION',
          courierName: 'DPD Laser',
          trackingNumber: null,
          trackingUrl: null,
          deliveryEstimate: null,
          lastUpdatedAt: '2026-12-08T08:00:00Z',
          items: [],
          events: [],
        },
      ],
    })
  );
  assert.equal(
    exceptionHtml.includes('There may be an exception affecting your shipment. Please '),
    true
  );
  assert.equal(exceptionHtml.includes('contact our dedicated support team</a>'), true);
  assert.equal(
    exceptionHtml.includes('Customer%20Query%20Portal%20%7C%20Shipment%20review%20%7C%20Order%20J23623'),
    true
  );
  assert.equal(exceptionHtml.includes('Try again'), false);
  assert.equal(exceptionHtml.includes('flagged for review'), false);

  // 3a. Normal pending shipment (no tracking number yet, PROCESSING) -> normal view without exception/outage note or draft link
  const pendingHtml = renderView(
    makeOrder({
      meta: {
        sourceName: 'ParcelNinja',
        status: 'available',
        lastUpdatedAt: '2026-12-08T08:00:00Z',
        servedFromCache: false,
        statusMessage: null,
        demoMode: false,
      },
      shipments: [
        {
          shipmentReference: 'SHP-OK-1',
          warehouseStage: 'Being picked at warehouse',
          shipmentStatus: 'PROCESSING',
          courierName: 'DPD Laser',
          trackingNumber: null,
          trackingUrl: null,
          deliveryEstimate: null,
          lastUpdatedAt: '2026-12-08T08:00:00Z',
          items: [],
          events: [],
        },
      ],
    })
  );
  assert.equal(pendingHtml.includes('Tracking isn’t available yet.'), true);
  assert.equal(pendingHtml.includes('There may be an exception'), false);
  assert.equal(pendingHtml.includes('We couldn’t retrieve your shipment status'), false);
  assert.equal(pendingHtml.includes('Shipment%20review'), false);
  assert.equal(pendingHtml.includes('Try again'), false);

  // 3b. Normal in-transit shipment -> normal tracking view without exception/outage note or draft link
  const inTransitHtml = renderView(
    makeOrder({
      meta: {
        sourceName: 'ParcelNinja',
        status: 'available',
        lastUpdatedAt: '2026-12-08T08:00:00Z',
        servedFromCache: false,
        statusMessage: null,
        demoMode: false,
      },
      shipments: [
        {
          shipmentReference: 'SHP-TRK-1',
          warehouseStage: 'In transit',
          shipmentStatus: 'IN_TRANSIT',
          courierName: 'DPD Laser',
          trackingNumber: 'TRK-98765',
          trackingUrl: 'https://track.example.com/TRK-98765',
          deliveryEstimate: null,
          lastUpdatedAt: '2026-12-08T08:00:00Z',
          items: [],
          events: [],
        },
      ],
    })
  );
  assert.equal(inTransitHtml.includes('SHP-TRK-1'), true);
  assert.equal(inTransitHtml.includes('In transit'), true);
  assert.equal(inTransitHtml.includes('Tracking isn’t available yet.'), false);
  assert.equal(inTransitHtml.includes('There may be an exception'), false);
  assert.equal(inTransitHtml.includes('We couldn’t retrieve your shipment status'), false);
  assert.equal(inTransitHtml.includes('Shipment%20review'), false);

  // 4. ParcelNinja outage -> removes Try again, shows neutral outage message + mailto link, NOT exception copy
  const outageHtml = renderView(
    makeOrder({
      meta: {
        sourceName: 'ParcelNinja',
        status: 'unavailable',
        lastUpdatedAt: null,
        servedFromCache: false,
        statusMessage: 'Warehouse & shipment tracking service unavailable.',
        demoMode: false,
      },
      shipments: [],
    })
  );
  assert.equal(
    outageHtml.includes('We couldn’t retrieve your shipment status. Please '),
    true
  );
  assert.equal(outageHtml.includes('contact our dedicated support team</a>'), true);
  assert.equal(outageHtml.includes(' so we can check it for you.'), true);
  assert.equal(
    outageHtml.includes('Customer%20Query%20Portal%20%7C%20Shipment%20review%20%7C%20Order%20J23623'),
    true
  );
  assert.equal(outageHtml.includes('Try again'), false);
  assert.equal(outageHtml.includes('exception'), false);

  // 5. Missing support inbox -> flags missing inbox without guessing an address
  const noInboxHtml = renderView(
    makeOrder(
      {
        meta: {
          sourceName: 'ParcelNinja',
          status: 'empty',
          lastUpdatedAt: '2026-12-08T08:00:00Z',
          servedFromCache: false,
          statusMessage: 'Tracking isn’t available yet.',
          demoMode: false,
        },
        channelIdNotFound: true,
        shipments: [],
      },
      null
    )
  );
  assert.equal(noInboxHtml.includes('Support email inbox is not configured for this portal yet.'), true);
  assert.equal(noInboxHtml.includes('contact our dedicated support team</a>'), false);
  assert.equal(noInboxHtml.includes('Customer%20Query%20Portal%20%7C%20Shipment%20review'), false);

  // 6. Unverified landing screen -> no order-specific shipment copy or review draft link
  const unverifiedHtml = renderToStaticMarkup(React.createElement(App));
  assert.equal(unverifiedHtml.includes('VIEW ORDER'), true);
  assert.equal(unverifiedHtml.includes('There may be an exception'), false);
  assert.equal(unverifiedHtml.includes('We couldn’t retrieve your shipment status'), false);
  assert.equal(unverifiedHtml.includes('Shipment%20review'), false);
});



