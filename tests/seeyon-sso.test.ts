import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SeeyonTicketCoordinator,
  buildLoginTrampolineHtml,
  escapeHtmlAttr,
  extractLoginNameFromOaResponse,
  isValidSeeyonTicket,
  parseSeeyonTicket,
  resolveSafeAppOrigin,
  resolveSsoStage,
} from '../lib/seeyon-sso';

test('parseSeeyonTicket validates 64-bit signed tickets, aliases, and placeholders', () => {
  assert.equal(
    parseSeeyonTicket(new URLSearchParams('ticket=-5314822922476173687&v5ticket=-5314822922476173687')),
    '-5314822922476173687'
  );
  assert.equal(parseSeeyonTicket(new URLSearchParams('v5ticket=1234567890123456789')), '1234567890123456789');
  assert.equal(parseSeeyonTicket(new URLSearchParams('ticket=111&v5ticket=222')), null);
  assert.equal(parseSeeyonTicket(new URLSearchParams('ticket=111&ticket=111')), null);
  assert.equal(parseSeeyonTicket(new URLSearchParams('ticket={ticket}')), null);
  assert.equal(parseSeeyonTicket(new URLSearchParams('ticket=$$Ticket$$')), null);
  assert.equal(isValidSeeyonTicket('bad ticket'), false);
  assert.equal(isValidSeeyonTicket('bad\nticket'), false);
});

test('resolveSsoStage handles explicit stages and legacy fallback', () => {
  const oaHeaders = new Headers({ 'user-agent': 'Jakarta Commons-HttpClient/3.1' });
  const browserHeaders = new Headers({
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    accept: 'text/html',
  });

  assert.equal(resolveSsoStage(new URLSearchParams('stage=handshake'), browserHeaders), 'handshake');
  assert.equal(resolveSsoStage(new URLSearchParams('stage=login'), oaHeaders), 'login');
  assert.equal(resolveSsoStage(new URLSearchParams('stage=unknown'), browserHeaders), 'invalid');
  assert.equal(resolveSsoStage(new URLSearchParams('stage=login&stage=handshake'), browserHeaders), 'invalid');
  assert.equal(resolveSsoStage(new URLSearchParams('ticket=1'), oaHeaders), 'handshake');
  assert.equal(resolveSsoStage(new URLSearchParams('ticket=1'), browserHeaders), 'login');
  assert.equal(
    resolveSsoStage(new URLSearchParams('ticket=1&interneturl=http://oa.izpje.com:80'), oaHeaders),
    'login'
  );
});

test('resolveSafeAppOrigin ignores spoofed x-forwarded-host and respects safe Host', () => {
  const spoofed = new Headers({
    host: 'omni.izpje.com',
    'x-forwarded-host': 'evil.example.com',
    'x-forwarded-proto': 'https',
  });
  assert.equal(resolveSafeAppOrigin(spoofed, ''), 'https://omni.izpje.com');

  const local = new Headers({ host: 'localhost:4000' });
  assert.equal(resolveSafeAppOrigin(local, ''), 'http://localhost:4000');

  const invalidHost = new Headers({ host: 'bad host/path' });
  assert.equal(resolveSafeAppOrigin(invalidHost, ''), 'https://omni.izpje.com');

  assert.equal(resolveSafeAppOrigin(spoofed, 'https://custom.izpje.com/'), 'https://custom.izpje.com');
});

test('buildLoginTrampolineHtml escapes untrusted characters and builds auto-submit POST form', () => {
  assert.equal(escapeHtmlAttr(`a"b'c<d>&e`), 'a&quot;b&#39;c&lt;d&gt;&amp;e');
  const html = buildLoginTrampolineHtml('"><script>alert(1)</script>');
  assert.match(html, /method="POST"/);
  assert.match(html, /action="\/api\/sso\/seeyon"/);
  assert.match(html, /value="&quot;&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;"/);
  assert.match(html, /document\.getElementById\("sso-form"\)\.submit\(\)/);
  assert.equal(html.includes('"><script>alert(1)</script>'), false);
});

test('extractLoginNameFromOaResponse prefers LoginName header and rejects reserved literals', async () => {
  const fromHeader = new Response('SSOOK', {
    status: 200,
    headers: { LoginName: 'gft220031' },
  });
  assert.equal(await extractLoginNameFromOaResponse(fromHeader), 'gft220031');

  const fromJson = new Response(JSON.stringify({ data: { loginName: 'zhangsan' } }), { status: 200 });
  assert.equal(await extractLoginNameFromOaResponse(fromJson), 'zhangsan');

  const fromXml = new Response('<root><loginName>lisi</loginName></root>', { status: 200 });
  assert.equal(await extractLoginNameFromOaResponse(fromXml), 'lisi');

  assert.equal(await extractLoginNameFromOaResponse(new Response('SSOOK', { status: 200 })), null);
  assert.equal(await extractLoginNameFromOaResponse(new Response('SSOLogoutError', { status: 200 })), null);
  assert.equal(await extractLoginNameFromOaResponse(new Response('', { status: 200 })), null);
  assert.equal(await extractLoginNameFromOaResponse(new Response('ok', { status: 500 })), null);
});

test('SeeyonTicketCoordinator supports dual-ticket flow, blocks replay, and stays compatible with single-ticket', async () => {
  let now = 1_000;
  const oaCalls: string[] = [];
  const ticketMap = new Map<string, string>([
    ['TICKET_A', 'alice'],
    ['TICKET_B', 'alice'],
    ['TICKET_SINGLE', 'bob'],
  ]);

  const coordinator = new SeeyonTicketCoordinator({
    oaOrigin: 'https://oa.izpje.com',
    nowFn: () => now,
    ttlMs: 60_000,
    fetchFn: async (input) => {
      const url = new URL(String(input));
      const ticket = url.searchParams.get('ticket') || '';
      oaCalls.push(ticket);
      const user = ticketMap.get(ticket);
      return user
        ? new Response('', { status: 200, headers: { LoginName: user } })
        : new Response('', { status: 200 });
    },
  });

  // 双票独立签发场景：handshake 验 TICKET_A，浏览器 POST 携带全新 TICKET_B
  assert.equal(await coordinator.handshake('TICKET_A'), true);
  assert.equal(await coordinator.consumeForLogin('TICKET_B'), 'alice');
  assert.deepEqual(oaCalls, ['TICKET_A', 'TICKET_B']);

  // 防重放：同一张 TICKET_B 第二次 POST 被拦截且不再回源 OA
  assert.equal(await coordinator.consumeForLogin('TICKET_B'), null);
  assert.deepEqual(oaCalls, ['TICKET_A', 'TICKET_B']);

  // 传统单票复用场景：handshake 与 login 使用同一张 TICKET_SINGLE，只回源一次 OA
  assert.equal(await coordinator.handshake('TICKET_SINGLE'), true);
  assert.equal(await coordinator.consumeForLogin('TICKET_SINGLE'), 'bob');
  assert.equal(await coordinator.consumeForLogin('TICKET_SINGLE'), null);
  assert.deepEqual(oaCalls, ['TICKET_A', 'TICKET_B', 'TICKET_SINGLE']);

  // 过期后墓碑自动清理
  now += 61_000;
  assert.equal(await coordinator.consumeForLogin('TICKET_SINGLE'), 'bob');
});

test('SeeyonTicketCoordinator deduplicates concurrent OA requests and handles network failure', async () => {
  let calls = 0;
  const coordinator = new SeeyonTicketCoordinator({
    oaOrigin: 'https://oa.izpje.com',
    fetchFn: async (input) => {
      calls += 1;
      const ticket = new URL(String(input)).searchParams.get('ticket');
      if (ticket === 'NET_ERR') {
        throw new Error('simulated timeout');
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
      return new Response('', { status: 200, headers: { LoginName: 'concurrent_user' } });
    },
  });

  const [r1, r2] = await Promise.all([
    coordinator.handshake('CONCURRENT_1'),
    coordinator.handshake('CONCURRENT_1'),
  ]);
  assert.equal(r1, true);
  assert.equal(r2, true);
  assert.equal(calls, 1);

  assert.equal(await coordinator.consumeForLogin('NET_ERR'), null);
  assert.equal(calls, 2);
});
