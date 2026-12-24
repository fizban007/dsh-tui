import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {
  AI_GATEWAY_SERVICE_TYPE,
  DEFAULT_MDNS_DISCOVERY_TIMEOUT_MS,
  assembleDiscoveredServices,
  discoverMdnsServices,
  discoverServers,
  encodeMdnsPtrQuery,
  normalizeServerUrl,
  parseMdnsPacket,
  preferredAddress,
} from '../src/discovery.js';
import { FlareAdapter } from '../src/adapter.js';
import { SafetyScreener } from '../src/safety.js';
import { apply as applyFlare } from '../index.js';

// ---------------------------------------------------------------------------
// Synthetic DNS-SD packets
// ---------------------------------------------------------------------------

const TYPE_A = 1;
const TYPE_PTR = 12;
const TYPE_TXT = 16;
const TYPE_AAAA = 28;
const TYPE_SRV = 33;

/**
 * Build one mDNS packet with RFC 1035 name compression across records, so the
 * tests exercise the parser's pointer handling on realistic wire data.
 */
function makePacket(records, { qdcount = 0 } = {}) {
  const out = [];
  let offset = 12;
  const seen = new Map(); // lowercase name suffix -> absolute offset
  const push = (buf) => {
    out.push(buf);
    offset += buf.length;
  };
  const writeName = (name) => {
    const labels = String(name).replace(/\.$/, '').split('.').filter(label => label.length > 0);
    for (let index = 0; index < labels.length; index += 1) {
      const suffix = labels.slice(index).join('.').toLowerCase();
      const pointer = seen.get(suffix);
      if (pointer !== undefined) {
        push(Buffer.from([0xc0 | (pointer >> 8), pointer & 0xff]));
        return;
      }
      if (offset < 0x4000) seen.set(suffix, offset);
      const bytes = Buffer.from(labels[index], 'utf8');
      push(Buffer.concat([Buffer.from([bytes.length]), bytes]));
    }
    push(Buffer.from([0]));
  };
  for (const record of records) {
    writeName(record.name);
    const fixed = Buffer.alloc(10);
    fixed.writeUInt16BE(record.type, 0);
    fixed.writeUInt16BE(1, 2);
    fixed.writeUInt32BE(record.ttl ?? 120, 4);
    push(fixed);
    const rdataStart = offset;
    if (record.type === TYPE_PTR) {
      writeName(record.target);
    } else if (record.type === TYPE_SRV) {
      const head = Buffer.alloc(6);
      head.writeUInt16BE(record.priority ?? 0, 0);
      head.writeUInt16BE(record.weight ?? 0, 2);
      head.writeUInt16BE(record.port, 4);
      push(head);
      writeName(record.target);
    } else if (record.type === TYPE_TXT) {
      for (const entry of record.entries ?? []) {
        const bytes = Buffer.from(entry, 'utf8');
        push(Buffer.concat([Buffer.from([bytes.length]), bytes]));
      }
      if ((record.entries ?? []).length === 0) push(Buffer.from([0]));
    } else if (record.type === TYPE_A) {
      push(Buffer.from(String(record.address).split('.').map(part => Number(part))));
    } else if (record.type === TYPE_AAAA) {
      push(record.bytes);
    }
    fixed.writeUInt16BE(offset - rdataStart, 8);
  }
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0);
  header.writeUInt16BE(0x8400, 2); // response + authoritative
  header.writeUInt16BE(qdcount, 4);
  header.writeUInt16BE(records.length, 6);
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(0, 10);
  return Buffer.concat([header, ...out]);
}

/** `\x1b]11` style helpers are not needed here; IPv6 bytes for AAAA records. */
function ipv6Bytes(text) {
  // Only the fixed shapes the tests use: full eight groups or `::` once.
  const [head, tail = ''] = text.split('::');
  const left = head.length === 0 ? [] : head.split(':');
  const right = tail.length === 0 ? [] : tail.split(':');
  const groups = [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  const buf = Buffer.alloc(16);
  groups.forEach((group, index) => buf.writeUInt16BE(Number.parseInt(group, 16), index * 2));
  return buf;
}

function standardRecords({ instanceName = 'flare-abc', host = 'flare-host.local', address = '192.168.1.5' } = {}) {
  return [
    { name: AI_GATEWAY_SERVICE_TYPE, type: TYPE_PTR, target: `${instanceName}.${AI_GATEWAY_SERVICE_TYPE}` },
    {
      name: `${instanceName}.${AI_GATEWAY_SERVICE_TYPE}`,
      type: TYPE_SRV,
      port: 8001,
      target: host,
    },
    {
      name: `${instanceName}.${AI_GATEWAY_SERVICE_TYPE}`,
      type: TYPE_TXT,
      entries: ['protocols=continuations-grpc,openai', 'product=flare', 'id=srv-1', 'tls=0', 'path=/api/'],
    },
    { name: host, type: TYPE_A, address },
  ];
}

// ---------------------------------------------------------------------------
// normalizeServerUrl
// ---------------------------------------------------------------------------

test('normalizeServerUrl trims, defaults the scheme and keeps a path', () => {
  assert.equal(normalizeServerUrl('  http://127.0.0.1:8001/  '), 'http://127.0.0.1:8001');
  assert.equal(normalizeServerUrl('https://flare.example.com///'), 'https://flare.example.com');
  assert.equal(normalizeServerUrl('localhost:8001'), 'http://localhost:8001');
  assert.equal(normalizeServerUrl('10.0.0.4:8001/flare/'), 'http://10.0.0.4:8001/flare');
  assert.equal(normalizeServerUrl('[::1]:8001'), 'http://[::1]:8001');
});

test('normalizeServerUrl rejects credentials without echoing them', () => {
  assert.throws(
    () => normalizeServerUrl('http://alice:s3cr3t-token@127.0.0.1:8001'),
    (error) => {
      assert.match(error.message, /must not embed credentials/);
      assert.ok(!error.message.includes('s3cr3t-token'), 'the password must never be echoed');
      assert.ok(!error.message.includes('alice'), 'the user name must never be echoed');
      return true;
    },
  );
  assert.throws(
    () => normalizeServerUrl('https://onlyuser:s3cr3t-token@example.com'),
    (error) => !error.message.includes('s3cr3t-token'),
  );
  assert.throws(() => normalizeServerUrl('http://token@example.com'), /must not embed credentials/);
});

test('normalizeServerUrl rejects empty input, other schemes and garbage', () => {
  assert.throws(() => normalizeServerUrl(''), /empty/);
  assert.throws(() => normalizeServerUrl('   '), /empty/);
  assert.throws(() => normalizeServerUrl('ftp://example.com'), /http or https/);
  assert.throws(() => normalizeServerUrl('grpc://example.com:8001'), /http or https/);
  assert.throws(() => normalizeServerUrl('http://exa mple.com'), /invalid server URL/);
});

// ---------------------------------------------------------------------------
// encodeMdnsPtrQuery
// ---------------------------------------------------------------------------

test('encodeMdnsPtrQuery builds one standard PTR question', () => {
  assert.equal(AI_GATEWAY_SERVICE_TYPE, '_ai-gateway._tcp.local.');
  assert.equal(DEFAULT_MDNS_DISCOVERY_TIMEOUT_MS, 1200);
  const query = encodeMdnsPtrQuery();
  assert.equal(query.readUInt16BE(0), 0, 'transaction id 0');
  assert.equal(query.readUInt16BE(2), 0, 'standard query flags');
  assert.equal(query.readUInt16BE(4), 1, 'one question');
  assert.equal(query.readUInt16BE(6), 0);
  assert.equal(query.readUInt16BE(8), 0);
  assert.equal(query.readUInt16BE(10), 0);
  const name = Buffer.concat([
    Buffer.from([11]), Buffer.from('_ai-gateway'),
    Buffer.from([4]), Buffer.from('_tcp'),
    Buffer.from([5]), Buffer.from('local'),
    Buffer.from([0]),
  ]);
  assert.deepEqual(query.subarray(12, 12 + name.length), name);
  const tail = 12 + name.length;
  assert.equal(query.readUInt16BE(tail), TYPE_PTR, 'QTYPE=12');
  assert.equal(query.readUInt16BE(tail + 2), 1, 'QCLASS=1');
  assert.equal(query.length, tail + 4);
});

test('encodeMdnsPtrQuery encodes a custom service type', () => {
  const query = encodeMdnsPtrQuery('_x._tcp.local.');
  assert.equal(query[12], 2);
  assert.equal(query.subarray(13, 15).toString('utf8'), '_x');
});

// ---------------------------------------------------------------------------
// parseMdnsPacket
// ---------------------------------------------------------------------------

test('parseMdnsPacket reads PTR, SRV, TXT, A and AAAA records with compression pointers', () => {
  const packet = makePacket([
    ...standardRecords(),
    {
      name: 'flare-host.local',
      type: TYPE_AAAA,
      bytes: ipv6Bytes('2001:db8::1'),
    },
  ]);
  const records = parseMdnsPacket(packet);
  assert.equal(records.length, 5);
  const byType = new Map(records.map(record => [record.type, record]));
  // Records carry the decoded dotted name without a trailing root dot.
  assert.equal(byType.get(TYPE_PTR).name, '_ai-gateway._tcp.local');
  assert.equal(byType.get(TYPE_PTR).target, 'flare-abc._ai-gateway._tcp.local');
  assert.equal(byType.get(TYPE_PTR).section, 'answer');
  assert.equal(byType.get(TYPE_SRV).port, 8001);
  assert.equal(byType.get(TYPE_SRV).target, 'flare-host.local');
  assert.deepEqual(byType.get(TYPE_TXT).entries, [
    'protocols=continuations-grpc,openai', 'product=flare', 'id=srv-1', 'tls=0', 'path=/api/',
  ]);
  assert.equal(byType.get(TYPE_A).address, '192.168.1.5');
  assert.equal(byType.get(TYPE_A).name, 'flare-host.local');
  assert.equal(byType.get(TYPE_AAAA).address, '2001:db8::1');
  // Later names were pointers into the first record, so decoding them proves
  // compression worked rather than reading literal labels.
  assert.equal(byType.get(TYPE_SRV).name, 'flare-abc._ai-gateway._tcp.local');
});

test('parseMdnsPacket skips questions and ignores unknown record types', () => {
  const question = Buffer.concat([
    Buffer.from([11]), Buffer.from('_ai-gateway'),
    Buffer.from([4]), Buffer.from('_tcp'),
    Buffer.from([5]), Buffer.from('local'),
    Buffer.from([0]),
    Buffer.from([0, 12, 0, 1]),
  ]);
  const body = makePacket([{ name: 'srv.local', type: 47, ttl: 10 }]);
  const packet = Buffer.concat([body.subarray(0, 12), question, body.subarray(12)]);
  packet.writeUInt16BE(1, 4); // qdcount = 1
  const records = parseMdnsPacket(packet);
  assert.deepEqual(records, [], 'type 47 (NSEC) is skipped, not a crash');
});

test('parseMdnsPacket drops a short AAAA and stops a TXT entry at the rdata boundary', () => {
  const shortAaaa = makePacket([{ name: 'h.local', type: TYPE_AAAA, bytes: Buffer.alloc(4) }]);
  assert.deepEqual(parseMdnsPacket(shortAaaa), [], 'an AAAA needs 16 address bytes');
  // rdlength 2, but the first length byte claims 9 entry bytes: the entry is
  // dropped at the boundary instead of reading into the next record.
  const badTxt = Buffer.concat([
    Buffer.alloc(12),
    Buffer.from([1]), Buffer.from('h'), Buffer.from([5]), Buffer.from('local'), Buffer.from([0]),
    Buffer.from([0, 16, 0, 1, 0, 0, 0, 60, 0, 2, 9, 65]),
  ]);
  badTxt.writeUInt16BE(1, 6);
  const records = parseMdnsPacket(badTxt);
  assert.equal(records.length, 1);
  assert.deepEqual(records[0].entries, []);
  // A TXT whose only entry is the zero-length string stays a record with one empty entry.
  const emptyTxt = makePacket([{ name: 'h.local', type: TYPE_TXT, entries: [] }]);
  assert.deepEqual(parseMdnsPacket(emptyTxt)[0].entries, ['']);
});

test('parseMdnsPacket never throws or hangs on malformed packets', () => {
  assert.deepEqual(parseMdnsPacket(undefined), []);
  assert.deepEqual(parseMdnsPacket(null), []);
  assert.deepEqual(parseMdnsPacket(Buffer.alloc(0)), []);
  assert.deepEqual(parseMdnsPacket(Buffer.alloc(8)), [], 'short header');
  // Header claiming records that are not there.
  const empty = Buffer.alloc(12);
  empty.writeUInt16BE(4, 6);
  empty.writeUInt16BE(4, 10);
  assert.deepEqual(parseMdnsPacket(empty), []);
  // Label length running past the end of the packet.
  const truncated = Buffer.concat([Buffer.alloc(12), Buffer.from([63, 1, 2])]);
  truncated.writeUInt16BE(1, 6);
  assert.deepEqual(parseMdnsPacket(truncated), []);
  // Label type bits that mean neither literal length nor pointer.
  const badLabel = Buffer.concat([Buffer.alloc(12), Buffer.from([0x40, 0, 1]), Buffer.alloc(10)]);
  badLabel.writeUInt16BE(1, 6);
  assert.deepEqual(parseMdnsPacket(badLabel), []);
  // Compression pointer pointing out of bounds.
  const outOfBounds = Buffer.concat([Buffer.alloc(12), Buffer.from([0xc0, 0xff]), Buffer.alloc(10)]);
  outOfBounds.writeUInt16BE(1, 6);
  assert.deepEqual(parseMdnsPacket(outOfBounds), []);
  // Self-referential pointer.
  const selfLoop = Buffer.concat([Buffer.alloc(12), Buffer.from([0xc0, 0x0c]), Buffer.alloc(10)]);
  selfLoop.writeUInt16BE(1, 6);
  assert.deepEqual(parseMdnsPacket(selfLoop), []);
  // Two pointers pointing at each other.
  const crossLoop = Buffer.concat([
    Buffer.alloc(12),
    Buffer.from([0xc0, 0x10]), Buffer.alloc(2),
    Buffer.from([0xc0, 0x0c]), Buffer.alloc(10),
  ]);
  crossLoop.writeUInt16BE(1, 6);
  assert.deepEqual(parseMdnsPacket(crossLoop), []);
  // A record whose rdlength runs past the packet: earlier records survive.
  const valid = makePacket([{ name: 'a.local', type: TYPE_A, address: '10.0.0.1' }]);
  const clipped = Buffer.concat([valid, Buffer.from([4, 1, 2])]);
  clipped.writeUInt16BE(2, 6);
  const records = parseMdnsPacket(clipped);
  assert.equal(records.length, 1);
  assert.equal(records[0].address, '10.0.0.1');
  // Absurd record count is bounded, not an infinite loop.
  const many = Buffer.alloc(12);
  many.writeUInt16BE(3, 6);
  many.writeUInt16BE(3, 10);
  assert.ok(Array.isArray(parseMdnsPacket(many)));
});

// ---------------------------------------------------------------------------
// assembleDiscoveredServices
// ---------------------------------------------------------------------------

test('assembleDiscoveredServices joins PTR, SRV, TXT and A into a URL', () => {
  const records = parseMdnsPacket(makePacket(standardRecords()));
  const services = assembleDiscoveredServices(records);
  assert.equal(services.length, 1);
  const [service] = services;
  assert.equal(service.fullname, `flare-abc.${AI_GATEWAY_SERVICE_TYPE}`);
  assert.equal(service.instanceName, 'flare-abc');
  assert.deepEqual(service.addresses, ['192.168.1.5']);
  assert.equal(service.port, 8001);
  assert.deepEqual(service.protocols, ['continuations-grpc', 'openai']);
  assert.equal(service.product, 'flare');
  assert.equal(service.serverId, 'srv-1');
  assert.equal(service.tls, false);
  assert.equal(service.path, '/api/');
  assert.equal(service.preferredIp, '192.168.1.5');
  assert.equal(service.toUrl, 'http://192.168.1.5:8001/api');
});

test('assembleDiscoveredServices accepts server_id and tls in TXT', () => {
  const services = assembleDiscoveredServices([
    { name: AI_GATEWAY_SERVICE_TYPE, type: TYPE_PTR, target: `edge.${AI_GATEWAY_SERVICE_TYPE}` },
    { name: `edge.${AI_GATEWAY_SERVICE_TYPE}`, type: TYPE_SRV, port: 443, target: 'edge.local' },
    {
      name: `edge.${AI_GATEWAY_SERVICE_TYPE}`,
      type: TYPE_TXT,
      entries: ['protocols=continuations-grpc', 'product=gateway', 'server_id=abc-9', 'tls=1', 'path=flare'],
    },
    { name: 'edge.local', type: TYPE_A, address: '10.1.2.3' },
  ]);
  assert.equal(services.length, 1);
  assert.equal(services[0].serverId, 'abc-9');
  assert.equal(services[0].tls, true);
  assert.equal(services[0].product, 'gateway');
  assert.equal(services[0].toUrl, 'https://10.1.2.3:443/flare');
});

test('assembleDiscoveredServices prefers IPs the way flare-code does', () => {
  assert.equal(preferredAddress(['192.168.1.9', '127.0.0.1']), '192.168.1.9');
  assert.equal(preferredAddress(['127.0.0.1', '2001:db8::1']), '127.0.0.1');
  assert.equal(preferredAddress(['fe80::1', '2001:db8::9']), '2001:db8::9');
  assert.equal(preferredAddress(['fe80::1']), 'fe80::1');
  assert.equal(preferredAddress(['::1']), '::1');
  assert.equal(preferredAddress([]), undefined);
  const services = assembleDiscoveredServices([
    { name: AI_GATEWAY_SERVICE_TYPE, type: TYPE_PTR, target: `v6.${AI_GATEWAY_SERVICE_TYPE}` },
    { name: `v6.${AI_GATEWAY_SERVICE_TYPE}`, type: TYPE_SRV, port: 8001, target: 'v6host.local' },
    { name: 'v6host.local', type: TYPE_AAAA, address: 'fe80::5' },
    { name: 'v6host.local', type: TYPE_AAAA, address: '2001:db8::5' },
    { name: 'v6host.local', type: TYPE_A, address: '127.0.0.1' },
  ]);
  assert.equal(services[0].preferredIp, '127.0.0.1');
  assert.equal(services[0].toUrl, 'http://127.0.0.1:8001');
  const v6Only = assembleDiscoveredServices([
    { name: AI_GATEWAY_SERVICE_TYPE, type: TYPE_PTR, target: `v6.${AI_GATEWAY_SERVICE_TYPE}` },
    { name: `v6.${AI_GATEWAY_SERVICE_TYPE}`, type: TYPE_SRV, port: 8001, target: 'v6host.local' },
    { name: 'v6host.local', type: TYPE_AAAA, address: 'fe80::5' },
    { name: 'v6host.local', type: TYPE_AAAA, address: '2001:db8::5' },
  ]);
  assert.equal(v6Only[0].preferredIp, '2001:db8::5');
  assert.equal(v6Only[0].toUrl, 'http://[2001:db8::5]:8001');
});

test('assembleDiscoveredServices drops instances without SRV or addresses', () => {
  const records = [
    { name: AI_GATEWAY_SERVICE_TYPE, type: TYPE_PTR, target: `nosrv.${AI_GATEWAY_SERVICE_TYPE}` },
    { name: AI_GATEWAY_SERVICE_TYPE, type: TYPE_PTR, target: `noaddr.${AI_GATEWAY_SERVICE_TYPE}` },
    { name: `noaddr.${AI_GATEWAY_SERVICE_TYPE}`, type: TYPE_SRV, port: 8001, target: 'ghost.local' },
  ];
  const services = assembleDiscoveredServices(records);
  assert.equal(services.length, 1, 'only the instance with an SRV becomes a candidate');
  assert.equal(services[0].instanceName, 'noaddr');
  assert.equal(services[0].toUrl, undefined, 'no address means no URL');
  assert.equal(assembleDiscoveredServices(undefined).length, 0);
  assert.equal(assembleDiscoveredServices([null, 'junk', {}]).length, 0);
});

// ---------------------------------------------------------------------------
// discoverMdnsServices
// ---------------------------------------------------------------------------

function fakeSocket() {
  const handlers = new Map();
  const state = { sent: [], closed: false, bindArgs: undefined };
  return {
    state,
    on(event, callback) {
      handlers.set(event, callback);
      return this;
    },
    bind(options, callback) {
      state.bindArgs = options;
      callback?.();
      return this;
    },
    send(buf, port, address, callback) {
      state.sent.push({ buf, port, address });
      callback?.(null);
      return true;
    },
    close() {
      state.closed = true;
    },
    emit(event, value) {
      handlers.get(event)?.(value);
    },
  };
}

test('discoverMdnsServices queries 224.0.0.251:5353, collects replies and closes the socket', async () => {
  const socket = fakeSocket();
  const response = makePacket(standardRecords());
  const pending = discoverMdnsServices({ timeoutMs: 40, socketFactory: () => socket });
  assert.equal(socket.state.sent.length, 1, 'the PTR query is sent on bind');
  assert.equal(socket.state.sent[0].port, 5353);
  assert.equal(socket.state.sent[0].address, '224.0.0.251');
  assert.deepEqual(socket.state.bindArgs, { port: 0, exclusive: false });
  assert.equal(socket.state.sent[0].buf.toString('base64'), encodeMdnsPtrQuery().toString('base64'));
  socket.emit('message', response);
  socket.emit('message', Buffer.from([1, 2, 3]), 'junk datagram is ignored');
  const services = await pending;
  assert.equal(services.length, 1);
  assert.equal(services[0].toUrl, 'http://192.168.1.5:8001/api');
  assert.equal(socket.state.closed, true);
});

test('discoverMdnsServices degrades to an empty list on socket errors and bad factories', async () => {
  const failing = fakeSocket();
  const pending = discoverMdnsServices({ timeoutMs: 40, socketFactory: () => failing });
  failing.emit('error', new Error('ENODEV'));
  assert.deepEqual(await pending, []);
  assert.equal(failing.state.closed, true);

  const throwing = await discoverMdnsServices({
    timeoutMs: 40,
    socketFactory: () => { throw new Error('no multicast in this sandbox'); },
  });
  assert.deepEqual(throwing, []);

  const reportError = {
    on() { return this; },
    bind(_options, callback) { callback?.(); return this; },
    send(_buf, _port, _address, callback) { callback?.(new Error('ENETUNREACH')); return true; },
    close() {},
  };
  assert.deepEqual(await discoverMdnsServices({ timeoutMs: 40, socketFactory: () => reportError }), []);

  // Abort before the browser even starts.
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(await discoverMdnsServices({ timeoutMs: 1000, signal: aborted.signal }), []);
});

test('discoverMdnsServices returns what it collected when the window closes', async () => {
  const socket = fakeSocket();
  const pending = discoverMdnsServices({ timeoutMs: 15, socketFactory: () => socket });
  socket.emit('message', makePacket(standardRecords()));
  const services = await pending;
  assert.equal(services.length, 1);
  assert.equal(socket.state.closed, true);
});

// ---------------------------------------------------------------------------
// discoverServers
// ---------------------------------------------------------------------------

const CAPS = {
  model_id: 'flare/flare-code',
  max_model_len: '1048576',
  max_concurrency: 4,
  supports_vision: true,
  strict_tools: true,
  speculative_grammar_delivery: true,
};

function mdnsService(instanceName, toUrl, { protocols = ['continuations-grpc'], product = 'flare', serverId = '' } = {}) {
  return { fullname: `${instanceName}.${AI_GATEWAY_SERVICE_TYPE}`, instanceName, toUrl, protocols, product, serverId, path: '' };
}

test('discoverServers merges mDNS, saved and the current URL and dedupes by normalized URL', async () => {
  const probeCalls = [];
  const { currentUrl, servers } = await discoverServers({
    currentUrl: 'http://127.0.0.1:8001/',
    saved: [
      { url: '127.0.0.1:8001/', name: 'saved one' },
      { url: 'http://127.0.0.1:9000/', name: 'spare' },
      { url: 'ftp://nope' },
      { url: 'http://user:pw@127.0.0.1:9100' },
    ],
    discoverMdns: async () => [
      mdnsService('flare-abc', 'http://127.0.0.1:8001', { serverId: 'srv-mdns' }),
      mdnsService('flare-lan', 'http://192.168.1.20:8001'),
    ],
    probeCapabilities: async (url, options) => {
      probeCalls.push({ url, options });
      if (url === 'http://192.168.1.20:8001') throw new Error('unreachable');
      return CAPS;
    },
    apiKey: 'literal-key',
    apiKeyEnv: 'FLARE_API_KEY',
    timeoutMs: 25,
    probeTimeoutMs: 750,
  });
  assert.equal(currentUrl, 'http://127.0.0.1:8001');
  assert.deepEqual(
    probeCalls.map(call => call.url).sort(),
    ['http://127.0.0.1:8001', 'http://127.0.0.1:9000', 'http://192.168.1.20:8001'],
    'each distinct normalized endpoint is probed once',
  );
  assert.deepEqual(probeCalls[0].options, {
    apiKey: 'literal-key', apiKeyEnv: 'FLARE_API_KEY', timeoutMs: 750, signal: undefined,
  });
  const byUrl = new Map(servers.map(server => [server.url, server]));
  assert.equal(byUrl.get('http://127.0.0.1:8001').current, true);
  assert.equal(byUrl.get('http://127.0.0.1:8001').source, 'current');
  assert.equal(byUrl.get('http://127.0.0.1:8001').name, 'saved one', 'the deliberate saved label wins');
  assert.equal(byUrl.get('http://127.0.0.1:8001').serverId, 'srv-mdns');
  assert.equal(byUrl.get('http://127.0.0.1:9000').source, 'saved');
  assert.equal(byUrl.get('http://127.0.0.1:9000').current, false);
  assert.equal(byUrl.get('http://192.168.1.20:8001').source, 'mdns');
  assert.equal(byUrl.get('http://192.168.1.20:8001').name, 'flare-lan');
  assert.equal(byUrl.get('http://192.168.1.20:8001').reachable, false);
});

test('discoverServers enriches candidates from capabilities', async () => {
  const { servers } = await discoverServers({
    currentUrl: 'http://127.0.0.1:8001',
    saved: [{ url: 'http://127.0.0.1:8002' }],
    discoverMdns: async () => [],
    probeCapabilities: async (url) => (url.endsWith(':8001')
      ? { ...CAPS, served_names: ['flare/flare-code', 'flare/mini'] }
      : { model_id: 'other/model', max_concurrency: '2', supports_vision: false, strict_tools: true }),
  });
  const current = servers.find(server => server.url === 'http://127.0.0.1:8001');
  assert.deepEqual(current, {
    url: 'http://127.0.0.1:8001',
    name: '',
    modelId: 'flare/flare-code',
    servedNames: ['flare/flare-code', 'flare/mini'],
    serverId: '',
    product: '',
    maxModelLen: 1048576,
    maxConcurrency: 4,
    supportsVision: true,
    strictTools: true,
    supportsContinuationsGrpc: true,
    reachable: true,
    current: true,
    source: 'current',
  });
  const other = servers.find(server => server.url === 'http://127.0.0.1:8002');
  assert.equal(other.modelId, 'other/model');
  assert.deepEqual(other.servedNames, ['other/model'], 'the model id is served when no names are listed');
  assert.equal(other.maxModelLen, 0);
  assert.equal(other.maxConcurrency, 2);
  assert.equal(other.strictTools, false, 'strict tools need the speculative grammar delivery flag too');
  assert.equal(other.supportsContinuationsGrpc, true, 'a reachable probe speaks gRPC continuations');
  assert.equal(other.reachable, true);
});

test('discoverServers probes candidates concurrently', async () => {
  let active = 0;
  let peak = 0;
  const order = [];
  const { servers } = await discoverServers({
    currentUrl: 'http://127.0.0.1:8010',
    saved: [{ url: 'http://127.0.0.1:8011' }, { url: 'http://127.0.0.1:8012' }],
    discoverMdns: async () => [mdnsService('a', 'http://127.0.0.1:8013')],
    probeCapabilities: async (url) => {
      active += 1;
      peak = Math.max(peak, active);
      order.push(url);
      await new Promise(resolve => { setTimeout(resolve, 10); });
      active -= 1;
      return CAPS;
    },
  });
  assert.equal(servers.length, 4);
  assert.equal(peak, 4, 'every probe starts before the first one settles');
  assert.equal(order.length, 4);
});

test('discoverServers ranks reachable, gRPC, flare, current, then name and url', async () => {
  const { servers } = await discoverServers({
    currentUrl: 'http://127.0.0.1:8001',
    saved: [
      { url: 'http://10.0.0.1:8001', name: 'zeta' },
      { url: 'http://10.0.0.2:8001', name: 'alpha' },
    ],
    discoverMdns: async () => [
      // Reachable but generic gateway on a reachable IP, non-flare product.
      { ...mdnsService('generic', 'http://10.0.0.3:8001', { protocols: [], product: 'gateway' }) },
      // Reachable flare gateway with gRPC continuations, name after the current one.
      mdnsService('flare-b', 'http://10.0.0.4:8001'),
      mdnsService('flare-a', 'http://10.0.0.5:8001'),
    ],
    probeCapabilities: async (url) => {
      if (url === 'http://10.0.0.2:8001') throw new Error('down');
      if (url === 'http://10.0.0.1:8001') throw new Error('down');
      return CAPS;
    },
  });
  assert.deepEqual(servers.map(server => server.url), [
    // mdns flare gateways with gRPC continuations, ordered by instance name.
    'http://10.0.0.5:8001',
    'http://10.0.0.4:8001',
    // the current endpoint is reachable with gRPC continuations but advertises no
    // `flare` product, so it sits below the mDNS flare gateways (current only
    // breaks ties).
    'http://127.0.0.1:8001',
    // reachable but generic product/non-gRPC ranks below the flare gateways.
    'http://10.0.0.3:8001',
    // unreachable endpoints last, ordered by name then url.
    'http://10.0.0.2:8001',
    'http://10.0.0.1:8001',
  ]);
  assert.equal(servers.find(server => server.url === 'http://127.0.0.1:8001').current, true);
  const unreachable = servers.slice(-2);
  assert.ok(unreachable.every(server => server.reachable === false && server.modelId === ''));
});

test('discoverServers surfaces the current server even when mDNS fails', async () => {
  const { currentUrl, servers } = await discoverServers({
    currentUrl: '127.0.0.1:8001',
    discoverMdns: async () => { throw new Error('mdns down'); },
    probeCapabilities: async () => CAPS,
  });
  assert.equal(currentUrl, 'http://127.0.0.1:8001');
  assert.equal(servers.length, 1);
  assert.equal(servers[0].url, 'http://127.0.0.1:8001');
  assert.equal(servers[0].current, true);
  assert.equal(servers[0].reachable, true);
});

test('discoverServers tolerates an unusable currentUrl and no candidates at all', async () => {
  const empty = await discoverServers({
    currentUrl: 'ftp://bad',
    discoverMdns: async () => [],
    probeCapabilities: async () => { throw new Error('must not be called'); },
  });
  assert.deepEqual(empty, { currentUrl: '', servers: [] });
  const bare = await discoverServers({ discoverMdns: async () => [], probeCapabilities: async () => CAPS });
  assert.deepEqual(bare, { currentUrl: '', servers: [] });
});

// ---------------------------------------------------------------------------
// Live endpoint switching (Wave 1B-1): adapter.setBaseURL + plugin surface
// ---------------------------------------------------------------------------

const SWITCH_CAPS = {
  model_id: 'flare/flare-code',
  max_model_len: 1_048_576,
  max_concurrency: 9,
  supports_vision: false,
  strict_tools: false,
  speculative_grammar_delivery: false,
  reasoning_efforts: [],
  default_reasoning_effort: '',
};

/** A FlareClient stand-in for one endpoint: capabilities answer or reject, close counts. */
function endpointClient(url, { capabilities, fail = false } = {}) {
  const client = {
    baseURL: url,
    closed: 0,
    capabilityCalls: 0,
    async getCapabilities() {
      client.capabilityCalls += 1;
      if (fail) throw new Error(`cannot reach ${url}`);
      return capabilities ?? SWITCH_CAPS;
    },
    close() {
      client.closed += 1;
    },
  };
  return client;
}

/** An adapter whose current endpoint and every candidate built by `build` are fakes. */
function switchableAdapter(currentUrl, build) {
  const adapter = new FlareAdapter({ get: () => undefined }, {
    provider: 'flare',
    baseURL: currentUrl,
    apiKey: 'secret-token',
    apiKeyEnv: 'FLARE_API_KEY',
    timeoutMs: 1234,
    catalog: 'flare',
  });
  // Drop the real gRPC client: `createClient` is the seam every candidate goes through.
  const real = adapter.client;
  const current = endpointClient(currentUrl);
  adapter.client = current;
  real.close();
  const createdConfigs = [];
  adapter.createClient = (config) => {
    createdConfigs.push(config);
    return build(config);
  };
  return { adapter, current, createdConfigs };
}

test('setBaseURL probes the candidate, commits, closes the old client and emits capabilities', async () => {
  const nextCaps = { ...SWITCH_CAPS, max_concurrency: 6 };
  const next = endpointClient('http://127.0.0.1:8002', { capabilities: nextCaps });
  const { adapter, current, createdConfigs } = switchableAdapter('http://127.0.0.1:8001', () => next);
  const seen = [];
  adapter.onCapabilities(caps => seen.push(caps));
  // Warm the capability cache on the old endpoint so the switch has to replace it.
  assert.equal((await adapter.capabilities()).max_concurrency, 9);
  assert.equal(current.capabilityCalls, 1);

  const result = await adapter.setBaseURL('127.0.0.1:8002/');
  assert.equal(result.url, 'http://127.0.0.1:8002');
  assert.equal(result.capabilities.max_concurrency, 6);
  assert.equal(adapter.client, next);
  assert.equal(adapter.config.baseURL, 'http://127.0.0.1:8002');
  assert.equal(current.closed, 1, 'the superseded client is closed on commit');
  assert.equal(next.closed, 0);
  // apiKey/apiKeyEnv/timeoutMs carry over; only the URL changes.
  assert.deepEqual(createdConfigs, [{
    provider: 'flare',
    baseURL: 'http://127.0.0.1:8002',
    apiKey: 'secret-token',
    apiKeyEnv: 'FLARE_API_KEY',
    timeoutMs: 1234,
    catalog: 'flare',
  }]);
  // The probe result is emitted once for the new endpoint (followParallelBudget re-syncs),
  // and a later capabilities() read is served from the replaced cache.
  assert.deepEqual(seen.map(caps => caps.max_concurrency), [9, 6]);
  assert.equal(next.capabilityCalls, 1);
  assert.equal((await adapter.capabilities()).max_concurrency, 6);
  assert.equal(next.capabilityCalls, 1);
});

test('setBaseURL leaves the current endpoint live when the candidate is unreachable', async () => {
  const { adapter, current } = switchableAdapter(
    'http://127.0.0.1:8001',
    config => endpointClient(config.baseURL, { fail: true }),
  );
  const seen = [];
  adapter.onCapabilities(caps => seen.push(caps));

  await assert.rejects(
    () => adapter.setBaseURL('http://127.0.0.1:8003'),
    /cannot reach http:\/\/127\.0\.0\.1:8003/,
  );
  assert.equal(adapter.client, current, 'the working client stays installed');
  assert.equal(current.closed, 0);
  assert.equal(current.capabilityCalls, 0);
  assert.equal(adapter.config.baseURL, 'http://127.0.0.1:8001');
  assert.deepEqual(seen, [], 'a failed probe never announces capabilities');
  // The old endpoint still answers capability reads.
  assert.equal((await adapter.capabilities()).model_id, 'flare/flare-code');
  assert.equal(current.capabilityCalls, 1);
});

test('setBaseURL closes the rejected candidate when its probe fails', async () => {
  const next = endpointClient('http://127.0.0.1:8002', { fail: true });
  const { adapter, current } = switchableAdapter('http://127.0.0.1:8001', () => next);
  await assert.rejects(() => adapter.setBaseURL('http://127.0.0.1:8002'), /cannot reach/);
  assert.equal(next.closed, 1, 'the probe client is closed');
  assert.equal(adapter.client, current);
  assert.equal(current.closed, 0);
});

test('setBaseURL validates the URL before building or switching any client', async () => {
  const { adapter, current, createdConfigs } = switchableAdapter('http://127.0.0.1:8001', config => endpointClient(config.baseURL));
  await assert.rejects(() => adapter.setBaseURL('ftp://127.0.0.1:9'), /http or https/);
  await assert.rejects(() => adapter.setBaseURL(''), /empty/);
  await assert.rejects(
    () => adapter.setBaseURL('http://user:hunter2@127.0.0.1:9'),
    (error) => /must not embed credentials/.test(error.message) && !/hunter2/.test(error.message),
  );
  assert.deepEqual(createdConfigs, []);
  assert.equal(adapter.client, current);
  assert.equal(current.closed, 0);
  assert.equal(adapter.config.baseURL, 'http://127.0.0.1:8001');
});

test('replayState records the endpoint and reusableAnchor refuses a previous server', async () => {
  const adapter = new FlareAdapter({ get: () => undefined }, {
    provider: 'flare',
    baseURL: 'http://127.0.0.1:8001',
    timeoutMs: 1000,
  });
  const real = adapter.client;
  const client = {
    baseURL: 'http://127.0.0.1:8001',
    async createContinuation() { return { continuation_id: 'root-1' }; },
    async *sessionTurn() {
      yield { text_delta: { text: 'ok' } };
      yield { completed: { continuation: { continuation_id: 'leaf-1' }, finish_reason: 'stop', prompt_tokens: 10, reused_tokens: 0, output_tokens: 1 } };
    },
    close() {},
  };
  adapter.client = client;
  real.close();
  adapter.capabilities = async () => SWITCH_CAPS;
  const options = {
    sessionId: 'sess-endpoint-switch',
    provider: 'flare',
    model: 'flare/flare-code',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    tools: [],
  };
  let replayState;
  for await (const chunk of adapter.stream(options)) {
    if (chunk.type === 'finish') replayState = chunk.replayState;
  }
  assert.equal(replayState.response.baseURL, 'http://127.0.0.1:8001');
  assert.equal(replayState.response.continuationId, 'leaf-1');

  const assistant = {
    role: 'assistant',
    content: [{ type: 'text', text: 'ok' }],
    source: { kind: 'model', replayState },
  };
  const input = [...options.messages, assistant];
  const reusable = await adapter.reusableAnchor(input, options, replayState.response.toolsHash);
  assert.equal(reusable?.state.continuationId, 'leaf-1');

  // After switching endpoints, the continuation id belongs to a server we can no longer reach.
  adapter.client = { ...client, baseURL: 'http://127.0.0.1:8002' };
  assert.equal(await adapter.reusableAnchor(input, options, replayState.response.toolsHash), undefined);

  // A replayState written before the field existed is still trusted.
  const legacy = {
    ...assistant,
    source: {
      kind: 'model',
      replayState: { response: { ...replayState.response, baseURL: undefined } },
    },
  };
  const legacyAnchor = await adapter.reusableAnchor(
    [options.messages[0], legacy],
    options,
    replayState.response.toolsHash,
  );
  assert.equal(legacyAnchor?.state.continuationId, 'leaf-1');
});

test('SafetyScreener follows a live endpoint switch through getBaseURL', async () => {
  let current = 'http://127.0.0.1:8001';
  const screener = new SafetyScreener({ baseURL: current, getBaseURL: () => current, apiKey: 'k' });
  const requested = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    requested.push(String(url));
    return new Response(JSON.stringify({ answers: { safe: { noul: 0.95 } } }), { status: 200 });
  };
  try {
    const caps = { ...SWITCH_CAPS, allow_logprobs: true };
    const action = { kind: 'shell_command', command: 'ls', cwd: '/tmp', repo_root: '/tmp' };
    assert.equal((await screener.screen(action, caps)).verdict, 'safe');
    current = 'http://127.0.0.1:8002';
    assert.equal((await screener.screen(action, caps)).verdict, 'safe');
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(requested, [
    'http://127.0.0.1:8001/v1/systemone',
    'http://127.0.0.1:8002/v1/systemone',
  ]);
  // The static baseURL remains the fallback for callers that pass no getter.
  assert.equal(new SafetyScreener({ baseURL: 'http://127.0.0.1:8001/' }).currentBaseURL(), 'http://127.0.0.1:8001');
  assert.equal(screener.currentBaseURL(), 'http://127.0.0.1:8002');
});

test('the flare service exposes a live client getter plus discoverServers and setEndpoint', async () => {
  const provided = {};
  const ctx = {
    provide(name, value) { provided[name] = value; },
    effect(fn) { fn(); return () => {}; },
    llm: { registerAdapter: () => () => {} },
    get(name) { return name === 'flare' ? provided.flare : undefined; },
  };
  applyFlare(ctx, {
    provider: 'flare',
    baseURL: 'http://127.0.0.1:8001',
    apiKeyEnv: 'FLARE_API_KEY',
    timeoutMs: 1000,
    catalog: 'flare',
    followMaxConcurrency: false,
    retireTrunkOnSessionClose: false,
  });
  const service = provided.flare;
  const adapter = service.adapter;
  const realClient = adapter.client;
  try {
    assert.equal(service.client, realClient, 'the getter returns the active client');

    // A switch is visible through the getter, not a stale snapshot from provide() time.
    const replacement = endpointClient('http://127.0.0.1:8010');
    realClient.close();
    adapter.client = replacement;
    assert.equal(service.client, replacement);

    const switchCalls = [];
    adapter.setBaseURL = async (url, signal) => {
      switchCalls.push([url, signal]);
      return { url: 'http://127.0.0.1:8010', capabilities: SWITCH_CAPS };
    };
    const switched = await service.setEndpoint('127.0.0.1:8010');
    assert.deepEqual(switched, { url: 'http://127.0.0.1:8010', capabilities: SWITCH_CAPS });
    assert.deepEqual(switchCalls, [['127.0.0.1:8010', undefined]]);

    // Discovery reports the active endpoint and keeps saved labels; a tiny window keeps
    // the real mDNS browse and the (unreachable) probe fast and side-effect free.
    const discovered = await service.discoverServers({
      saved: [{ url: '127.0.0.1:8001', name: 'saved-lab' }],
      timeoutMs: 10,
      probeTimeoutMs: 10,
    });
    assert.equal(discovered.currentUrl, 'http://127.0.0.1:8010');
    assert.equal(discovered.servers.find(server => server.url === 'http://127.0.0.1:8001')?.name, 'saved-lab');
    assert.equal(discovered.servers.find(server => server.url === 'http://127.0.0.1:8010')?.current, true);
  } finally {
    replacementCleanup(adapter, realClient);
  }
});

test('the default probe ranks a refused port unreachable without a gRPC channel', async () => {
  // Bind then release a port so nothing is listening on it.
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));

  const started = Date.now();
  const { servers } = await discoverServers({
    currentUrl: `http://127.0.0.1:${port}`,
    discoverMdns: async () => [],
    probeTimeoutMs: 400,
  });
  assert.equal(servers.length, 1);
  assert.equal(servers[0].reachable, false);
  assert.equal(servers[0].current, true);
  assert.ok(Date.now() - started < 2000, 'a refused endpoint resolves promptly');
});

test('the default probe gives up on a listener that never speaks gRPC', async () => {
  const sockets = [];
  const server = net.createServer((socket) => { sockets.push(socket); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const { servers } = await discoverServers({
      currentUrl: `http://127.0.0.1:${port}`,
      discoverMdns: async () => [],
      probeTimeoutMs: 200,
    });
    assert.equal(servers[0].reachable, false);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  }
});

/** Close whatever the flare service test left installed. */
function replacementCleanup(adapter, realClient) {
  try {
    adapter.close();
  } catch {
    /* closing a fake client never fails the test */
  }
  try {
    realClient.close();
  } catch {
    /* already closed */
  }
}
