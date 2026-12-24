/**
 * Server discovery for the Flare plugin: DNS-SD browsing for the
 * `_ai-gateway._tcp.local.` service type over raw mDNS (RFC 6762) plus
 * `GetCapabilities` probing.
 *
 * The mDNS wire helpers are dependency-free so they can be unit-tested with
 * synthetic packets; only the default capability probe and the default mDNS
 * socket touch the network, and every network failure degrades to an empty
 * list instead of throwing — discovery is a convenience, never a requirement.
 */

import dgram from 'node:dgram';
import net from 'node:net';
import { FlareClient } from './client.js';

/** DNS-SD service type advertised by Flare HTTP/gRPC endpoints. */
export const AI_GATEWAY_SERVICE_TYPE = '_ai-gateway._tcp.local.';

/** Default mDNS browse window when discovering every advertised gateway. */
export const DEFAULT_MDNS_DISCOVERY_TIMEOUT_MS = 1200;

/** Default IP multicast address and port for mDNS queries. */
const MDNS_GROUP = '224.0.0.251';
const MDNS_PORT = 5353;

/** DNS record types this module understands. */
const TYPE_A = 1;
const TYPE_PTR = 12;
const TYPE_TXT = 16;
const TYPE_AAAA = 28;
const TYPE_SRV = 33;
const CLASS_IN = 1;

/** Bounds that keep a malformed packet from looping or growing without end. */
const MAX_NAME_JUMPS = 64;
const MAX_LABELS = 128;
const MAX_RECORDS = 512;

/** Case-insensitive, dot-trimmed comparison key for DNS names. */
function nameKey(name) {
  return String(name ?? '').trim().toLowerCase().replace(/\.+$/, '');
}

/** Drop trailing dots: DNS wire names are absolute, display names are not. */
function trimDots(name) {
  return String(name ?? '').trim().replace(/\.+$/, '');
}

/**
 * Normalize a Flare server base URL: trim whitespace and trailing slashes,
 * default to `http://` when no scheme is given, and allow only `http:`/`https:`.
 * Embedded credentials are rejected with a message that never echoes them.
 */
export function normalizeServerUrl(raw) {
  const trimmed = String(raw ?? '').trim().replace(/\/+$/, '');
  if (trimmed.length === 0) throw new Error('server URL is empty');
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let url;
  try {
    url = new URL(withScheme);
  } catch {
    // Never echo the input: it may carry a password or a token in its path.
    throw new Error('invalid server URL');
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new Error('server URL must not embed credentials; configure apiKey or apiKeyEnv instead');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('server URL must use http or https');
  }
  if (url.hostname.length === 0) throw new Error('server URL needs a host');
  const path = url.pathname.replace(/\/+$/, '');
  return `${url.protocol}//${url.host}${path}`;
}

/** Encode one dotted DNS name as length-prefixed labels with a root terminator. */
function encodeName(name) {
  const parts = [];
  for (const label of String(name ?? '').split('.')) {
    if (label.length === 0) continue;
    const bytes = Buffer.from(label, 'utf8');
    if (bytes.length === 0 || bytes.length > 63) continue;
    parts.push(Buffer.from([bytes.length]), bytes);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

/**
 * Build the standard DNS PTR query for a DNS-SD service type: id 0, one
 * question, QTYPE=PTR (12), QCLASS=IN (1).
 */
export function encodeMdnsPtrQuery(serviceType = AI_GATEWAY_SERVICE_TYPE) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0); // transaction id: mDNS uses 0
  header.writeUInt16BE(0, 2); // standard query, no flags
  header.writeUInt16BE(1, 4); // one question
  const question = Buffer.alloc(4);
  question.writeUInt16BE(TYPE_PTR, 0);
  question.writeUInt16BE(CLASS_IN, 2);
  return Buffer.concat([header, encodeName(serviceType), question]);
}

/**
 * Read one (possibly compressed) DNS name at `start`.
 * Returns `{ name, next }` or `undefined` when the packet is malformed: a
 * pointer out of bounds, a label that runs past the packet, a label type that
 * is neither a literal length nor a pointer, or a compression loop (bounded by
 * `MAX_NAME_JUMPS`). Never throws and never hangs.
 */
function readName(buf, start, seenLabels = 0) {
  const labels = [];
  let offset = start;
  let next = -1;
  let jumps = 0;
  while (offset >= 0 && offset < buf.length) {
    const length = buf[offset];
    if (length === 0) {
      if (next < 0) next = offset + 1;
      return { name: labels.join('.'), next };
    }
    if ((length & 0xc0) === 0xc0) {
      if (offset + 1 >= buf.length) return undefined;
      const pointer = ((length & 0x3f) << 8) | buf[offset + 1];
      if (next < 0) next = offset + 2;
      if (pointer >= buf.length || pointer === offset) return undefined;
      jumps += 1;
      if (jumps > MAX_NAME_JUMPS) return undefined;
      offset = pointer;
      continue;
    }
    if ((length & 0xc0) !== 0) return undefined;
    offset += 1;
    if (offset + length > buf.length) return undefined;
    labels.push(buf.toString('utf8', offset, offset + length));
    if (labels.length + seenLabels > MAX_LABELS) return undefined;
    offset += length;
  }
  return undefined;
}

/** Format 16 address bytes as a compressed IPv6 literal. */
function formatIpv6(bytes) {
  const groups = [];
  for (let index = 0; index < 16; index += 2) {
    groups.push(bytes.readUInt16BE(index));
  }
  // Compress the longest run of zero groups (first one on a tie), as RFC 5952 wants.
  let bestStart = -1;
  let bestLength = 0;
  let start = -1;
  for (let index = 0; index <= groups.length; index += 1) {
    if (index < groups.length && groups[index] === 0) {
      if (start < 0) start = index;
    } else if (start >= 0) {
      const length = index - start;
      if (length > bestLength && length > 1) {
        bestStart = start;
        bestLength = length;
      }
      start = -1;
    }
  }
  if (bestStart < 0) return groups.map(group => group.toString(16)).join(':');
  const head = groups.slice(0, bestStart).map(group => group.toString(16)).join(':');
  const tail = groups.slice(bestStart + bestLength).map(group => group.toString(16)).join(':');
  return `${head}::${tail}`;
}

/** Parse one resource record's RDATA into the record shape `assembleDiscoveredServices` reads. */
function parseRecordData(buf, cursor, end, base) {
  switch (base.type) {
    case TYPE_PTR: {
      const target = readName(buf, cursor);
      if (target === undefined) return undefined;
      return { ...base, target: target.name };
    }
    case TYPE_SRV: {
      if (cursor + 6 > end) return undefined;
      const port = buf.readUInt16BE(cursor + 4);
      const target = readName(buf, cursor + 6);
      if (target === undefined) return undefined;
      return {
        ...base,
        priority: buf.readUInt16BE(cursor),
        weight: buf.readUInt16BE(cursor + 2),
        port,
        target: target.name,
      };
    }
    case TYPE_TXT: {
      const entries = [];
      let at = cursor;
      while (at < end) {
        const length = buf[at];
        at += 1;
        if (at + length > end) break;
        entries.push(buf.toString('utf8', at, at + length));
        at += length;
      }
      return { ...base, entries };
    }
    case TYPE_A: {
      if (end - cursor < 4) return undefined;
      const address = `${buf[cursor]}.${buf[cursor + 1]}.${buf[cursor + 2]}.${buf[cursor + 3]}`;
      return { ...base, address };
    }
    case TYPE_AAAA: {
      if (end - cursor < 16) return undefined;
      return { ...base, address: formatIpv6(buf.subarray(cursor, cursor + 16)) };
    }
    default:
      return undefined;
  }
}

/**
 * Parse an mDNS response/query packet into its resource records: PTR, SRV, TXT,
 * A and AAAA, each tagged with the section it came from. Name compression is
 * supported; anything malformed ends the parse and returns the records read so
 * far — this function never throws.
 */
export function parseMdnsPacket(packet) {
  const records = [];
  if (packet === null || packet === undefined || typeof packet.length !== 'number' || packet.length < 12) {
    return records;
  }
  const buf = Buffer.isBuffer(packet) ? packet : Buffer.from(packet);
  const qdcount = buf.readUInt16BE(4);
  const ancount = buf.readUInt16BE(6);
  const nscount = buf.readUInt16BE(8);
  const arcount = buf.readUInt16BE(10);
  let offset = 12;
  for (let index = 0; index < qdcount; index += 1) {
    const question = readName(buf, offset);
    if (question === undefined) return records;
    offset = question.next + 4;
    if (offset > buf.length) return records;
  }
  /** @type {Array<[string, number]>} */
  const sections = [['answer', ancount], ['authority', nscount], ['additional', arcount]];
  for (const [section, count] of sections) {
    for (let index = 0; index < count; index += 1) {
      if (records.length >= MAX_RECORDS) return records;
      const name = readName(buf, offset);
      if (name === undefined) return records;
      let cursor = name.next;
      if (cursor + 10 > buf.length) return records;
      const type = buf.readUInt16BE(cursor);
      const klass = buf.readUInt16BE(cursor + 2) & 0x7fff;
      const ttl = buf.readUInt32BE(cursor + 4);
      const rdlength = buf.readUInt16BE(cursor + 8);
      cursor += 10;
      if (cursor + rdlength > buf.length) return records;
      const end = cursor + rdlength;
      if (klass === CLASS_IN) {
        const record = parseRecordData(buf, cursor, end, { name: name.name, type, section, ttl });
        if (record !== undefined) records.push(record);
      }
      offset = end;
    }
  }
  return records;
}

function isLoopbackV4(address) {
  return address.startsWith('127.');
}

function isLoopbackV6(address) {
  const lowered = address.toLowerCase();
  return lowered === '::1' || lowered === '0:0:0:0:0:0:0:1' || lowered === '::';
}

function isLinkLocalV6(address) {
  return /^fe[89ab]/.test(address.toLowerCase());
}

/**
 * The address to reach a service on, mirroring flare-code: a non-loopback IPv4
 * address first, then a loopback IPv4 address, then a global (non-link-local)
 * IPv6 address, then any other IPv6 address.
 */
export function preferredAddress(addresses = []) {
  let ipv4Fallback;
  let ipv6Global;
  let ipv6Fallback;
  for (const address of addresses) {
    const text = String(address ?? '').trim();
    if (text.length === 0) continue;
    if (!text.includes(':')) {
      if (!isLoopbackV4(text)) return text;
      if (ipv4Fallback === undefined) ipv4Fallback = text;
    } else if (!isLoopbackV6(text) && !isLinkLocalV6(text)) {
      if (ipv6Global === undefined) ipv6Global = text;
    } else if (ipv6Fallback === undefined) {
      ipv6Fallback = text;
    }
  }
  return ipv4Fallback ?? ipv6Global ?? ipv6Fallback;
}

/** Build the endpoint URL for a service, matching flare-code's `to_url`. */
function serviceUrl(service) {
  const ip = preferredAddress(service.addresses);
  if (ip === undefined) return undefined;
  const scheme = service.tls ? 'https' : 'http';
  const host = ip.includes(':') ? `[${ip}]` : ip;
  const suffix = String(service.path ?? '').replace(/\/+$/, '');
  if (suffix.length === 0) return `${scheme}://${host}:${service.port}`;
  if (suffix.startsWith('/')) return `${scheme}://${host}:${service.port}${suffix}`;
  return `${scheme}://${host}:${service.port}/${suffix}`;
}

/** Parse TXT entries (`key=value`) into the DNS-SD fields Flare advertises. */
function parseTxt(entries) {
  let protocols = [];
  let product = '';
  let serverId = '';
  let tls = false;
  let path = '';
  for (const entry of entries ?? []) {
    const text = String(entry ?? '');
    const equals = text.indexOf('=');
    const rawKey = equals < 0 ? text : text.slice(0, equals);
    const value = equals < 0 ? '' : text.slice(equals + 1);
    const key = rawKey.trim().toLowerCase();
    if (key === 'protocols') {
      protocols = value.split(',').map(part => part.trim().toLowerCase()).filter(part => part.length > 0);
    } else if (key === 'product') {
      product = value.trim().toLowerCase();
    } else if (key === 'id' || key === 'server_id') {
      // flare-code advertises `id`; older gateways used `server_id`.
      if (value.trim().length > 0) serverId = value.trim();
    } else if (key === 'tls') {
      tls = value.trim() === '1';
    } else if (key === 'path') {
      const trimmed = value.trim();
      if (trimmed.length > 0) path = trimmed;
    }
  }
  return { protocols, product, serverId, tls, path };
}

/**
 * Join parsed records into service candidates: PTR → instance, SRV → target
 * host and port, TXT → protocols/product/id/tls/path, A/AAAA → addresses.
 * Candidates keep the service type suffix stripped as `instanceName` and carry
 * the chosen `preferredIp` plus its `toUrl` (undefined without an address).
 */
export function assembleDiscoveredServices(records = []) {
  const serviceType = nameKey(AI_GATEWAY_SERVICE_TYPE);
  const instances = new Map();
  const srvByInstance = new Map();
  const txtByInstance = new Map();
  const addressesByHost = new Map();

  const remember = (fullname) => {
    const key = nameKey(fullname);
    if (key.length === 0) return undefined;
    if (!instances.has(key)) instances.set(key, { key, fullname: trimDots(fullname) });
    return key;
  };

  for (const record of Array.isArray(records) ? records : []) {
    if (record === null || typeof record !== 'object') continue;
    const owner = nameKey(record.name);
    switch (record.type) {
      case TYPE_PTR: {
        if (owner !== serviceType) break;
        remember(record.target);
        break;
      }
      case TYPE_SRV: {
        if (!owner.endsWith(`.${serviceType}`)) break;
        remember(owner);
        if (typeof record.port === 'number' && typeof record.target === 'string' && record.target.length > 0) {
          srvByInstance.set(owner, { target: trimDots(record.target), port: record.port });
        }
        break;
      }
      case TYPE_TXT: {
        if (!owner.endsWith(`.${serviceType}`)) break;
        remember(owner);
        txtByInstance.set(owner, Array.isArray(record.entries) ? record.entries : []);
        break;
      }
      case TYPE_A:
      case TYPE_AAAA: {
        if (typeof record.address !== 'string' || record.address.length === 0) break;
        const list = addressesByHost.get(owner) ?? [];
        if (!list.includes(record.address)) list.push(record.address);
        addressesByHost.set(owner, list);
        break;
      }
      default:
        break;
    }
  }

  const suffix = `.${serviceType}.`;
  const services = [];
  for (const instance of instances.values()) {
    const srv = srvByInstance.get(instance.key);
    if (srv === undefined) continue;
    const addresses = addressesByHost.get(nameKey(srv.target)) ?? [];
    const txt = parseTxt(txtByInstance.get(instance.key));
    // DNS wire names are absolute; keep the trailing root dot like flare-code's
    // `ResolvedService::fullname` so instance labels strip predictably.
    const absolute = instance.fullname.endsWith('.') ? instance.fullname : `${instance.fullname}.`;
    const lowered = absolute.toLowerCase();
    const instanceName = lowered.endsWith(suffix)
      ? absolute.slice(0, absolute.length - suffix.length)
      : instance.fullname;
    const service = {
      fullname: absolute,
      instanceName,
      addresses,
      port: srv.port,
      protocols: txt.protocols,
      product: txt.product,
      serverId: txt.serverId,
      tls: txt.tls,
      path: txt.path,
      preferredIp: preferredAddress(addresses),
      toUrl: undefined,
    };
    service.toUrl = serviceUrl(service);
    services.push(service);
  }
  return services;
}

/**
 * Browse `_ai-gateway._tcp.local.` over mDNS for `timeoutMs` and return the
 * assembled service candidates. Sends one PTR query to 224.0.0.251:5353 from a
 * `reuseAddr` udp4 socket; a bind/send failure (sandbox, no multicast) or an
 * abort resolves with what was collected so far instead of throwing.
 */
/**
 * @param {object} [options]
 * @param {number} [options.timeoutMs] how long to collect replies.
 * @param {AbortSignal} [options.signal] cancel the browse early.
 * @param {() => any} [options.socketFactory] injectable socket (tests).
 */
export function discoverMdnsServices({ timeoutMs = DEFAULT_MDNS_DISCOVERY_TIMEOUT_MS, signal, socketFactory } = {}) {
  return new Promise((resolve) => {
    const records = [];
    let socket;
    let settled = false;
    let timer;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      try { signal?.removeEventListener?.('abort', onAbort); } catch { /* best effort */ }
      try { socket?.close?.(); } catch { /* already closed */ }
      let services = [];
      try { services = assembleDiscoveredServices(records); } catch { services = []; }
      resolve(services);
    };
    const onAbort = () => finish();
    try {
      if (signal?.aborted === true) {
        resolve([]);
        return;
      }
      socket = typeof socketFactory === 'function'
        ? socketFactory()
        : dgram.createSocket({ type: 'udp4', reuseAddr: true });
      socket.on('error', () => finish());
      socket.on('message', (message) => {
        try {
          for (const record of parseMdnsPacket(message)) records.push(record);
        } catch { /* one malformed datagram never ends the browse */ }
      });
      const query = encodeMdnsPtrQuery(AI_GATEWAY_SERVICE_TYPE);
      const send = () => {
        try {
          socket.send(query, MDNS_PORT, MDNS_GROUP, (error) => {
            if (error) finish();
          });
        } catch {
          finish();
        }
      };
      signal?.addEventListener?.('abort', onAbort, { once: true });
      timer = setTimeout(finish, Math.max(0, Number(timeoutMs) || 0));
      timer.unref?.();
      socket.bind({ port: 0, exclusive: false }, send);
    } catch {
      finish();
    }
  });
}

/** The model names a server serves, mirroring `FlareAdapter`'s `modelIds`. */
function servedNames(capabilities) {
  const names = [];
  for (const name of capabilities?.served_names ?? []) {
    if (typeof name === 'string' && name.length > 0 && !names.includes(name)) names.push(name);
  }
  const modelId = capabilities?.model_id;
  if (typeof modelId === 'string' && modelId.length > 0 && !names.includes(modelId)) names.push(modelId);
  return names;
}

function integerField(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
}

/** Longest a raw TCP reachability pre-check may take before a candidate is unreachable. */
const TCP_PRECHECK_MAX_MS = 400;

/**
 * Does something accept TCP connections on this endpoint? Uses a plain socket that
 * is always destroyed, so an unroutable host costs one bounded timer instead of a
 * gRPC channel (grpc-js leaves a connecting socket alive for minutes after close()).
 * @param {URL} url parsed endpoint.
 * @param {number} timeoutMs connect budget.
 * @param {AbortSignal} [signal] cancel the check.
 * @returns {Promise<boolean>} true when the TCP handshake completed.
 */
function tcpReachable(url, timeoutMs, signal) {
  return new Promise((resolve) => {
    let settled = false;
    let socket;
    let timer;
    const finish = (reachable) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (signal !== undefined) signal.removeEventListener('abort', onAbort);
      try { socket?.destroy(); } catch { /* destroying a probe socket is best effort */ }
      resolve(reachable);
    };
    const onAbort = () => finish(false);
    try {
      const host = url.hostname.replace(/^\[|\]$/g, '');
      const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
      socket = net.connect({ host, port });
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
      timer = setTimeout(() => finish(false), Math.max(1, timeoutMs));
      if (signal !== undefined) {
        if (signal.aborted) finish(false);
        else signal.addEventListener('abort', onAbort, { once: true });
      }
    } catch {
      finish(false);
    }
  });
}

/**
 * Probe one endpoint for its capabilities: a bounded TCP reachability check first
 * (so an offline or filtered host is ranked unreachable without a gRPC channel),
 * then a short-lived `FlareClient` that is always closed.
 * @param {string} url candidate endpoint.
 * @param {object} [options] client options.
 * @param {string} [options.apiKey] literal bearer token.
 * @param {string} [options.apiKeyEnv] environment variable holding the token.
 * @param {number} [options.timeoutMs] unary deadline.
 * @param {AbortSignal} [options.signal] cancel the probe.
 */
async function defaultProbeCapabilities(url, { apiKey, apiKeyEnv, timeoutMs, signal } = {}) {
  const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 1500;
  const reachable = await tcpReachable(new URL(url), Math.min(budget, TCP_PRECHECK_MAX_MS), signal);
  if (!reachable) throw new Error(`endpoint did not accept a TCP connection: ${url}`);
  const client = new FlareClient({ baseURL: url, apiKey, apiKeyEnv, timeoutMs: budget });
  try {
    return await client.getCapabilities(signal);
  } finally {
    try { client.close(); } catch { /* closing a probe never fails a discovery */ }
  }
}

/** Ranking: reachable, gRPC continuations, Flare product, current, then name and URL. */
function compareServers(left, right) {
  return Number(right.reachable) - Number(left.reachable)
    || Number(right.supportsContinuationsGrpc) - Number(left.supportsContinuationsGrpc)
    || Number(right.product === 'flare') - Number(left.product === 'flare')
    || Number(right.current) - Number(left.current)
    || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
    || (left.url < right.url ? -1 : left.url > right.url ? 1 : 0);
}

/**
 * Discover every Flare endpoint this machine can reach: mDNS-advertised
 * gateways, previously saved URLs and the current URL, deduplicated by
 * normalized URL and enriched by concurrent `GetCapabilities` probes.
 *
 * `discoverMdns` and `probeCapabilities` are injectable for tests; the defaults
 * browse real mDNS and open a short-lived `FlareClient` per candidate. Returns
 * `{ currentUrl, servers }` with servers ranked reachable-first.
 * @param {object} [options] discovery inputs.
 * @param {string} [options.currentUrl] the endpoint the TUI is using now.
 * @param {Array<{ url?: string, name?: string }>} [options.saved] previously saved endpoints.
 * @param {string} [options.apiKey] literal bearer token for probes.
 * @param {string} [options.apiKeyEnv] environment variable holding the token.
 * @param {number} [options.timeoutMs] mDNS browse window.
 * @param {number} [options.probeTimeoutMs] per-candidate capability probe deadline.
 * @param {AbortSignal} [options.signal] cancel discovery.
 * @param {(options: { timeoutMs: number, signal?: AbortSignal }) => any} [options.discoverMdns] injectable mDNS browse.
 * @param {(url: string, options: { apiKey?: string, apiKeyEnv?: string, timeoutMs: number, signal?: AbortSignal }) => Promise<any>} [options.probeCapabilities] injectable capability probe.
 * @returns {Promise<{ currentUrl: string, servers: any[] }>} ranked candidates.
 */
export async function discoverServers({
  currentUrl,
  saved = [],
  apiKey,
  apiKeyEnv,
  timeoutMs = DEFAULT_MDNS_DISCOVERY_TIMEOUT_MS,
  probeTimeoutMs = 1500,
  signal,
  discoverMdns,
  probeCapabilities,
} = {}) {
  let mdnsServices = [];
  try {
    const browse = typeof discoverMdns === 'function' ? discoverMdns : discoverMdnsServices;
    const result = await browse({ timeoutMs, signal });
    if (Array.isArray(result)) mdnsServices = result;
  } catch {
    mdnsServices = [];
  }

  /** @type {Map<string, { url: string, name: string, current: boolean, source: string, serverId: string, product: string, supportsContinuationsGrpc: boolean }>} */
  const byUrl = new Map();
  const merge = (rawUrl, patch) => {
    let url;
    try {
      url = normalizeServerUrl(rawUrl);
    } catch {
      return;
    }
    const existing = byUrl.get(url);
    if (existing === undefined) {
      byUrl.set(url, {
        url,
        name: patch.name ?? '',
        current: patch.current === true,
        source: patch.source,
        serverId: patch.serverId ?? '',
        product: patch.product ?? '',
        supportsContinuationsGrpc: patch.supportsContinuationsGrpc === true,
      });
      return;
    }
    // A saved name is a deliberate label, so it outranks an advertised instance name.
    if ((patch.name ?? '').length > 0 && (existing.name.length === 0 || patch.nameSource === 'saved')) {
      existing.name = patch.name;
    }
    if (patch.serverId !== undefined && patch.serverId.length > 0 && existing.serverId.length === 0) {
      existing.serverId = patch.serverId;
    }
    if (patch.product !== undefined && patch.product.length > 0 && existing.product.length === 0) {
      existing.product = patch.product;
    }
    if (patch.supportsContinuationsGrpc === true) existing.supportsContinuationsGrpc = true;
    if (patch.current === true) existing.current = true;
    // Precedence for the primary source: current > mdns > saved.
    const rank = { current: 3, mdns: 2, saved: 1 };
    if ((rank[patch.source] ?? 0) > (rank[existing.source] ?? 0)) existing.source = patch.source;
  };

  for (const service of mdnsServices) {
    if (service === null || typeof service !== 'object') continue;
    merge(service.toUrl ?? service.url, {
      name: typeof service.instanceName === 'string'
        ? service.instanceName
        : (typeof service.name === 'string' ? service.name : ''),
      source: 'mdns',
      serverId: typeof service.serverId === 'string' ? service.serverId : '',
      product: typeof service.product === 'string' ? service.product : '',
      supportsContinuationsGrpc: Array.isArray(service.protocols)
        && service.protocols.includes('continuations-grpc'),
    });
  }
  for (const entry of Array.isArray(saved) ? saved : []) {
    if (entry === null || typeof entry !== 'object') continue;
    merge(entry.url, {
      name: typeof entry.name === 'string' ? entry.name.trim() : '',
      nameSource: 'saved',
      source: 'saved',
    });
  }
  let normalizedCurrent = '';
  if (typeof currentUrl === 'string' && currentUrl.trim().length > 0) {
    try {
      normalizedCurrent = normalizeServerUrl(currentUrl);
    } catch {
      normalizedCurrent = '';
    }
    if (normalizedCurrent.length > 0) merge(normalizedCurrent, { source: 'current', current: true });
  }

  const probe = typeof probeCapabilities === 'function' ? probeCapabilities : defaultProbeCapabilities;
  const candidates = [...byUrl.values()];
  // One probe per candidate, all started before the first await settles.
  const probed = await Promise.all(candidates.map(async (candidate) => {
    let capabilities;
    try {
      capabilities = await probe(candidate.url, { apiKey, apiKeyEnv, timeoutMs: probeTimeoutMs, signal });
    } catch {
      capabilities = undefined;
    }
    const reachable = capabilities !== null && typeof capabilities === 'object';
    const caps = reachable ? capabilities : {};
    return {
      url: candidate.url,
      name: candidate.name,
      modelId: typeof caps.model_id === 'string' ? caps.model_id : '',
      servedNames: servedNames(caps),
      serverId: candidate.serverId.length > 0
        ? candidate.serverId
        : (typeof caps.server_id === 'string' ? caps.server_id : ''),
      product: candidate.product,
      maxModelLen: integerField(caps.max_model_len),
      maxConcurrency: integerField(caps.max_concurrency),
      supportsVision: caps.supports_vision === true,
      strictTools: Boolean(caps.strict_tools && caps.speculative_grammar_delivery),
      supportsContinuationsGrpc: candidate.supportsContinuationsGrpc || reachable,
      reachable,
      current: candidate.current,
      source: candidate.source,
    };
  }));
  probed.sort(compareServers);
  return { currentUrl: normalizedCurrent, servers: probed };
}
