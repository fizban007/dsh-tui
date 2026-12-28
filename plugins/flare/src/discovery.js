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

/**
 * Cap on mDNS-advertised candidates kept from one browse: a hostile (or broken) LAN
 * responder cannot flood the picker or the probe fan-out with thousands of instances.
 */
export const MAX_MDNS_CANDIDATES = 32;

/** Concurrent capability probes: a bounded worker pool, never `Promise.all` over everything. */
export const MAX_PROBE_CONCURRENCY = 6;

/**
 * Characters stripped from advertised names, products and server ids before they are
 * shown or compared: ASCII controls and the Unicode bidi overrides that would let a
 * responder visually reorder a row (e.g. `U+202E` flipping `http://evil` into a lie).
 */
const DISPLAY_UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Remove control and bidi-override characters from an mDNS-sourced display string. */
function sanitizeDisplay(value) {
  return String(value ?? '').replace(DISPLAY_UNSAFE, '').trim();
}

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
  // Whitespace and control characters inside the URL are never valid in an authority or a
  // path this plugin dials: WHATWG `new URL` silently strips tabs and newlines, so
  // `https://u:SE\tCRET@host` would otherwise parse as a credential URL and
  // `https:\t//u:SECRET@host` as a scheme it accepts. Refuse outright; never echo the
  // input (it may carry a password or token).
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) throw new Error('invalid server URL');
  // A backslash is never part of an `http`/`https` URL this plugin dials: WHATWG `new URL`
  // treats `\` as `/` for special schemes, so `https:/\user:SECRET@host/repo.git` and
  // `https:\\user:SECRET@host/repo.git` would parse as credential-carrying URLs (or smuggle
  // a different authority past the scheme check) instead of being refused. Never echoed in
  // the message: the input may carry a password or a token.
  if (trimmed.includes('\\')) throw new Error('invalid server URL');
  // A scheme that is not followed by `//` — and is not a bare `host:port` authority — is
  // not a URL this accepts: WHATWG `new URL('https:user:pass@host')` parses as a credential
  // URL, while `normalizeServerUrl` only takes `scheme://host[:port][/path]` or a schemeless
  // `host:port` (digits, optionally followed by `/`) that gets `http://` prepended.
  if (/^[a-z][a-z0-9+.-]*:(?!\/\/|\d+(?:\/|$))/i.test(trimmed)) throw new Error('invalid server URL');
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
  return lowered === '::1' || lowered === '0:0:0:0:0:0:0:1';
}

function isLinkLocalV6(address) {
  return /^fe[89ab]/.test(address.toLowerCase());
}

/**
 * The four octets of a CANONICAL dotted-quad IPv4 literal, or `undefined` for anything
 * else. Only `a.b.c.d` with one to three decimal digits per part and no leading zeros
 * beyond `0` itself is accepted: `169.254.43518`, `0251.0376.0376.0251`, `0xa9fea9fe` and
 * `2852039166` are alternative IPv4 spellings glibc / curl / browsers still resolve, so
 * they must never be mistaken for "not an IPv4 address" (see `isUnsafeAddress`, which
 * fails closed on `undefined`).
 */
function ipv4Octets(address) {
  const parts = address.split('.');
  if (parts.length !== 4) return undefined;
  const octets = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return undefined;
    const value = Number(part);
    if (value > 255) return undefined;
    octets.push(value);
  }
  return octets;
}

/** Expand an IPv6 literal into its eight 16-bit groups, or `undefined` when malformed. */
function ipv6Groups(address) {
  const text = address.toLowerCase();
  // A zone id (`fe80::1%eth0`) or anything weird is not an address we will dial.
  if (text.includes('%')) return undefined;
  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const parseSide = (side) => {
    if (side.length === 0) return [];
    const groups = [];
    for (const part of side.split(':')) {
      if (part.length === 0) return undefined;
      if (part.includes('.')) {
        // A trailing dotted-quad (`::ffff:169.254.169.254`) is two 16-bit groups.
        const octets = ipv4Octets(part);
        if (octets === undefined) return undefined;
        groups.push(((octets[0] ?? 0) << 8) | (octets[1] ?? 0), ((octets[2] ?? 0) << 8) | (octets[3] ?? 0));
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/.test(part)) return undefined;
      groups.push(Number.parseInt(part, 16));
    }
    return groups;
  };
  const head = parseSide(halves[0] ?? '');
  if (head === undefined) return undefined;
  if (halves.length === 1) return head.length === 8 ? head : undefined;
  const tail = parseSide(halves[1] ?? '');
  if (tail === undefined) return undefined;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return undefined;
  return [...head, ...new Array(missing).fill(0), ...tail];
}

/**
 * Whether four IPv4 octets name a target that must never be dialled: `0.0.0.0` ("this
 * network"), link-local (`169.254.0.0/16`, the cloud metadata range), multicast
 * (`224.0.0.0/4`), the reserved range and broadcast (`255.255.255.255`).
 * @param {number[]} octets four octets 0–255.
 * @returns {boolean} true when the address must be ignored.
 */
function ipv4Unsafe(octets) {
  const [first, second] = octets;
  if (first === 0) return true; // 0.0.0.0 ("this network") and friends
  if (first === 169 && second === 254) return true; // link-local, e.g. 169.254.169.254
  if (first >= 224) return true; // multicast (224/4) through reserved and 255.255.255.255
  return false;
}

/** The four octets an IPv4 address has when it sits in two 16-bit groups. */
function octetsFromGroups(high, low) {
  return [(high >> 8) & 0xff, high & 0xff, (low >> 8) & 0xff, low & 0xff];
}

/**
 * The IPv4 address an IPv6 wrapper stands for, or `undefined` when the address does not
 * carry one (or carries it somewhere that must never be dialled regardless).
 *
 * Several wrappers put a real IPv4 target behind an IPv6 literal, so judging only the
 * IPv6 text would let the cloud metadata range, multicast or the unspecified address slip
 * past as "just another global IPv6":
 *
 * - IPv4-mapped `::ffff:0:0/96` (`::ffff:a9fe:a9fe`, `::ffff:169.254.169.254`): the IPv4
 *   address is the low 32 bits;
 * - IPv4-translated `::ffff:0:0:0/96` (`::ffff:0:a9fe:a9fe`): same low 32 bits, behind
 *   the `ffff:0` prefix;
 * - IPv4-compatible `::/96` (`::a9fe:a9fe`): the low 32 bits again — every one of these is
 *   rejected outright except `::1` (the loopback address, `null` means "always unsafe");
 * - Teredo `2001:0000::/32`: rejected outright — its IPv4 bits are obfuscated (XORed with
 *   the port and inverted) and it exists to tunnel through NAT, never a LAN gateway;
 * - NAT64 `64:ff9b::/96` (`64:ff9b::a9fe:a9fe`): the well-known prefix, again the low 32
 *   bits — and the local-use `64:ff9b:1::/48` prefix, whose IPv4 bits have no fixed
 *   position, is rejected outright;
 * - 6to4 `2002::/16` (`2002:a9fe:a9fe::`): bytes 2–5, i.e. the second and third groups.
 * @param {number[]} groups eight 16-bit IPv6 groups.
 * @returns {number[] | null | undefined} IPv4 octets, `null` to reject outright, else undefined.
 */
function embeddedIpv4(groups) {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return octetsFromGroups(g6, g7); // IPv4-mapped ::ffff:0:0/96
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return octetsFromGroups(g6, g7); // IPv4-translated ::ffff:0:0:0/96
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    // IPv4-compatible ::/96. `::1` is the ordinary IPv6 loopback and stays allowed (the
    // caller's normal link-local/multicast rules decide what to do with it); every other
    // `::x` is an obsolete IPv4-compatible address and must never be dialled.
    if (g6 === 0 && g7 === 1) return undefined;
    return null;
  }
  if (g0 === 0x2001 && g1 === 0) return null; // Teredo 2001:0000::/32
  if (g0 === 0x0064 && g1 === 0xff9b) {
    if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return octetsFromGroups(g6, g7);
    return null; // `64:ff9b:1::/48` local-use NAT64: the IPv4 target is not well-defined
  }
  if (g0 === 0x2002) return octetsFromGroups(g1, g2); // 6to4: bytes 2–5 are the IPv4 address
  return undefined;
}

/**
 * Whether an address an mDNS responder advertised must never be dialled or listed.
 *
 * Discovery is unauthenticated: anyone on the LAN can publish an `_ai-gateway._tcp`
 * instance. Link-local (`169.254.0.0/16`, `fe80::/10` — the cloud metadata range),
 * multicast (`224.0.0.0/4`, `ff00::/8`), the unspecified addresses (`0.0.0.0`, `::`),
 * broadcast (`255.255.255.255`) and the rest of the reserved IPv4 space are dropped so a
 * crafted reply can never turn a `/servers` browse into an SSRF probe. An IPv6 wrapper
 * that carries an IPv4 address — IPv4-mapped (`::ffff:…`), IPv4-translated
 * (`::ffff:0:…`), NAT64 (`64:ff9b::/96`) or 6to4 (`2002::/16`) — is decoded to the IPv4
 * address it stands for and judged by the same IPv4 rules (a wrapped loopback address is
 * refused too), while IPv4-compatible `::/96` (except `::1`) and Teredo `2001:0000::/32`
 * are refused outright.
 *
 * Anything that does not parse as a canonical dotted-quad IPv4 or a plain IPv6 literal —
 * alternative IPv4 spellings (`169.254.43518`, `0251.0376.0251.0376`, `0xa9fea9fe`,
 * `2852039166`), zone-qualified or bracketed forms — is treated as unsafe (fail closed):
 * a resolver would still accept those spellings, so "did not parse" must never mean
 * "assume it is fine".
 * @param {string} address candidate IP literal.
 * @returns {boolean} true when the address must be ignored.
 */
function isUnsafeAddress(address) {
  const text = String(address ?? '').trim();
  if (text.length === 0) return true;
  if (!text.includes(':')) {
    // Only a canonical dotted-quad is understood. Anything else — `169.254.43518`,
    // `0251.0376.0251.0376`, `0xa9fea9fe`, `2852039166` — is an alternative IPv4 spelling
    // that glibc, curl and browsers still resolve, so it must never fall through as
    // "not an IPv4 address, therefore fine": fail closed.
    const octets = ipv4Octets(text);
    return octets === undefined ? true : ipv4Unsafe(octets);
  }
  const lowered = text.toLowerCase();
  if (lowered === '::' || lowered === '0:0:0:0:0:0:0:0') return true; // unspecified
  const groups = ipv6Groups(lowered);
  // Anything that does not parse as eight 16-bit groups — a zone-qualified address
  // (`::ffff:a9fe:a9fe%eth0`), a bracketed literal (`[::ffff:a9fe:a9fe]`), a malformed
  // spelling — fails closed rather than being assumed benign.
  if (groups === undefined) return true;
  const wrapped = embeddedIpv4(groups);
  if (wrapped === null) return true;
  if (wrapped !== undefined) {
    // A loopback IPv4 address behind an IPv6 wrapper is not the honest `127.x` loopback
    // `preferredAddress` keeps as a last resort: inside NAT64/6to4/mapped form it would
    // masquerade as a global IPv6 gateway, so it is refused with the rest.
    return ipv4Unsafe(wrapped) || wrapped[0] === 127;
  }
  const first = groups[0] ?? 0;
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

/**
 * The address to reach a service on, mirroring flare-code: a non-loopback IPv4
 * address first, then a loopback IPv4 address, then a global (non-link-local)
 * IPv6 address, then any other IPv6 address. Unsafe addresses (link-local,
 * multicast, unspecified, broadcast) are never chosen.
 */
export function preferredAddress(addresses = []) {
  let ipv4Fallback;
  let ipv6Global;
  let ipv6Fallback;
  for (const address of addresses) {
    const text = String(address ?? '').trim();
    if (text.length === 0) continue;
    if (isUnsafeAddress(text)) continue;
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
      protocols = value.split(',')
        .map(part => sanitizeDisplay(part).toLowerCase())
        .filter(part => part.length > 0);
    } else if (key === 'product') {
      // TXT comes from an unauthenticated responder: scrub controls and bidi overrides.
      product = sanitizeDisplay(value).toLowerCase();
    } else if (key === 'id' || key === 'server_id') {
      // flare-code advertises `id`; older gateways used `server_id`.
      const cleaned = sanitizeDisplay(value);
      if (cleaned.length > 0) serverId = cleaned;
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
    // A browse reply is unauthenticated: keep at most `MAX_MDNS_CANDIDATES` assembled
    // instances so a flood of PTR/SRV records cannot grow the candidate list without bound.
    if (services.length >= MAX_MDNS_CANDIDATES) break;
    const srv = srvByInstance.get(instance.key);
    if (srv === undefined) continue;
    const addresses = addressesByHost.get(nameKey(srv.target)) ?? [];
    const txt = parseTxt(txtByInstance.get(instance.key));
    // DNS wire names are absolute; keep the trailing root dot like flare-code's
    // `ResolvedService::fullname` so instance labels strip predictably.
    const absolute = instance.fullname.endsWith('.') ? instance.fullname : `${instance.fullname}.`;
    const lowered = absolute.toLowerCase();
    const rawInstanceName = lowered.endsWith(suffix)
      ? absolute.slice(0, absolute.length - suffix.length)
      : instance.fullname;
    // The instance name is attacker-controlled: no control bytes or bidi overrides.
    const instanceName = sanitizeDisplay(rawInstanceName);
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
 *
 * Credentials are passed only for trusted candidates (`currentUrl` or explicitly saved
 * URLs, M3). A probe without credentials constructs its client with `noAuth: true`, so
 * an untrusted mDNS-only candidate never receives `apiKey`, `apiKeyEnv`, or a
 * `process.env.FLARE_API_KEY` fallback (H1).
 * @param {string} url candidate endpoint.
 * @param {object} [options] probe options.
 * @param {number} [options.timeoutMs] unary deadline.
 * @param {AbortSignal} [options.signal] cancel the probe.
 * @param {string} [options.apiKey] configured literal bearer token (trusted URLs only).
 * @param {string} [options.apiKeyEnv] env var name for the bearer token (trusted URLs only).
 */
async function defaultProbeCapabilities(url, { timeoutMs, signal, apiKey, apiKeyEnv } = {}) {
  const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 1500;
  const reachable = await tcpReachable(new URL(url), Math.min(budget, TCP_PRECHECK_MAX_MS), signal);
  if (!reachable) throw new Error(`endpoint did not accept a TCP connection: ${url}`);
  const hasLiteralKey = typeof apiKey === 'string' && apiKey.length > 0;
  const hasKeyEnv = typeof apiKeyEnv === 'string' && apiKeyEnv.length > 0;
  const client = hasLiteralKey || hasKeyEnv
    ? new FlareClient({
      baseURL: url,
      timeoutMs: budget,
      ...(hasLiteralKey ? { apiKey } : {}),
      ...(hasKeyEnv ? { apiKeyEnv } : {}),
    })
    : new FlareClient({ baseURL: url, timeoutMs: budget, noAuth: true });
  try {
    return await client.getCapabilities(signal);
  } finally {
    try { client.close(); } catch { /* closing a probe never fails a discovery */ }
  }
}

/**
 * Ranking: the active endpoint is ALWAYS first (so an mDNS responder can never
 * pre-select itself ahead of the server the user is on), then explicitly saved
 * endpoints before mDNS-advertised ones, then reachable before unreachable, gRPC
 * continuations, the flare product, then name and URL.
 */
function compareServers(left, right) {
  return Number(right.current) - Number(left.current)
    || Number(right.saved) - Number(left.saved)
    || Number(right.reachable) - Number(left.reachable)
    || Number(right.supportsContinuationsGrpc) - Number(left.supportsContinuationsGrpc)
    || Number(right.product === 'flare') - Number(left.product === 'flare')
    || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
    || (left.url < right.url ? -1 : left.url > right.url ? 1 : 0);
}

/**
 * Run `worker` over `items` with at most `limit` calls in flight: an unbounded
 * `Promise.all` would open one probe per advertised record at once.
 * @template T, R
 * @param {T[]} items inputs.
 * @param {number} limit maximum concurrent workers.
 * @param {(item: T, index: number) => Promise<R>} worker one call.
 * @returns {Promise<R[]>} results in input order.
 */
async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const run = async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  };
  const workers = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: workers }, run));
  return results;
}

/**
 * Discover every Flare endpoint this machine can reach: mDNS-advertised
 * gateways, previously saved URLs and the current URL, deduplicated by
 * normalized URL and enriched by bounded `GetCapabilities` probes. Only the
 * canonical `currentUrl` and explicitly saved URLs are trusted with the
 * configured `apiKey`/`apiKeyEnv`; mDNS-only candidates are probed with no
 * credentials at all (H1).
 *
 * `discoverMdns` and `probeCapabilities` are injectable for tests; the defaults
 * browse real mDNS and open a short-lived `FlareClient` per candidate. Returns
 * `{ currentUrl, servers }` with the active endpoint ranked first.
 * @param {object} [options] discovery inputs.
 * @param {string} [options.currentUrl] the endpoint the TUI is using now.
 * @param {Array<{ url?: string, name?: string }>} [options.saved] previously saved endpoints.
 * @param {number} [options.timeoutMs] mDNS browse window.
 * @param {number} [options.probeTimeoutMs] per-candidate capability probe deadline.
 * @param {AbortSignal} [options.signal] cancel discovery.
 * @param {string} [options.apiKey] configured literal bearer token for trusted URLs.
 * @param {string} [options.apiKeyEnv] env var name holding the bearer token for trusted URLs.
 * @param {(options: { timeoutMs: number, signal?: AbortSignal }) => any} [options.discoverMdns] injectable mDNS browse.
 * @param {(url: string, options: { timeoutMs: number, signal?: AbortSignal, apiKey?: string, apiKeyEnv?: string }) => Promise<any>} [options.probeCapabilities] injectable capability probe (credentials only for trusted URLs).
 * @returns {Promise<{ currentUrl: string, servers: any[] }>} ranked candidates.
 */
export async function discoverServers({
  currentUrl,
  saved = [],
  timeoutMs = DEFAULT_MDNS_DISCOVERY_TIMEOUT_MS,
  probeTimeoutMs = 1500,
  signal,
  discoverMdns,
  probeCapabilities,
  apiKey,
  apiKeyEnv,
} = {}) {
  let mdnsServices = [];
  try {
    const browse = typeof discoverMdns === 'function' ? discoverMdns : discoverMdnsServices;
    const result = await browse({ timeoutMs, signal });
    if (Array.isArray(result)) mdnsServices = result;
  } catch {
    mdnsServices = [];
  }

  const normalizeOrUndefined = (rawUrl) => {
    try {
      return normalizeServerUrl(rawUrl);
    } catch {
      return undefined;
    }
  };

  // Trusted URLs are the canonical current endpoint and explicitly saved endpoints.
  // Malformed URLs (including embedded userinfo) fail normalization and are never trusted.
  const normalizedCurrent = typeof currentUrl === 'string' && currentUrl.trim().length > 0
    ? (normalizeOrUndefined(currentUrl) ?? '')
    : '';
  const trustedUrls = new Set();
  if (normalizedCurrent.length > 0) trustedUrls.add(normalizedCurrent);
  for (const entry of Array.isArray(saved) ? saved : []) {
    if (entry === null || typeof entry !== 'object') continue;
    const normalized = normalizeOrUndefined(entry.url);
    if (normalized !== undefined) trustedUrls.add(normalized);
  }

  /** @type {Map<string, { url: string, name: string, current: boolean, saved: boolean, source: string, serverId: string, product: string, supportsContinuationsGrpc: boolean }>} */
  const byUrl = new Map();
  const merge = (rawUrl, patch) => {
    const url = normalizeOrUndefined(rawUrl);
    if (url === undefined) return;
    const name = sanitizeDisplay(patch.name ?? '');
    const serverId = sanitizeDisplay(patch.serverId ?? '');
    const product = sanitizeDisplay(patch.product ?? '');
    const existing = byUrl.get(url);
    if (existing === undefined) {
      byUrl.set(url, {
        url,
        name,
        current: patch.current === true,
        saved: patch.saved === true,
        source: patch.source,
        serverId,
        product,
        supportsContinuationsGrpc: patch.supportsContinuationsGrpc === true,
      });
      return;
    }
    // A saved name is a deliberate label, so it outranks an advertised instance name.
    if (name.length > 0 && (existing.name.length === 0 || patch.nameSource === 'saved')) {
      existing.name = name;
    }
    if (serverId.length > 0 && existing.serverId.length === 0) {
      existing.serverId = serverId;
    }
    if (product.length > 0 && existing.product.length === 0) {
      existing.product = product;
    }
    if (patch.supportsContinuationsGrpc === true) existing.supportsContinuationsGrpc = true;
    if (patch.current === true) existing.current = true;
    if (patch.saved === true) existing.saved = true;
    // Precedence for the primary source: current > mdns > saved.
    const rank = { current: 3, mdns: 2, saved: 1 };
    if ((rank[patch.source] ?? 0) > (rank[existing.source] ?? 0)) existing.source = patch.source;
  };

  // mDNS is the untrusted channel: cap the distinct candidates kept from one browse.
  const mdnsSeen = new Set();
  for (const service of Array.isArray(mdnsServices) ? mdnsServices : []) {
    if (service === null || typeof service !== 'object') continue;
    if (mdnsSeen.size >= MAX_MDNS_CANDIDATES) break;
    const url = normalizeOrUndefined(service.toUrl ?? service.url);
    if (url === undefined) continue;
    if (!mdnsSeen.has(url)) {
      if (mdnsSeen.size >= MAX_MDNS_CANDIDATES) break;
      mdnsSeen.add(url);
    }
    merge(url, {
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
      name: typeof entry.name === 'string' ? entry.name : '',
      nameSource: 'saved',
      source: 'saved',
      saved: true,
    });
  }
  if (normalizedCurrent.length > 0) merge(normalizedCurrent, { source: 'current', current: true });

  const probe = typeof probeCapabilities === 'function' ? probeCapabilities : defaultProbeCapabilities;
  const probeAuth = {};
  if (typeof apiKey === 'string' && apiKey.length > 0) probeAuth.apiKey = apiKey;
  if (typeof apiKeyEnv === 'string' && apiKeyEnv.length > 0) probeAuth.apiKeyEnv = apiKeyEnv;
  const hasProbeAuth = Object.keys(probeAuth).length > 0;
  const candidates = [...byUrl.values()];
  // Bounded fan-out: at most `MAX_PROBE_CONCURRENCY` probes are in flight at once.
  const ranked = await mapWithConcurrency(candidates, MAX_PROBE_CONCURRENCY, async (candidate) => {
    let capabilities;
    try {
      // Trusted current/saved endpoints may authenticate (M3); mDNS-only candidates
      // receive no credential configuration at all (H1).
      const probeOptions = trustedUrls.has(candidate.url) && hasProbeAuth
        ? { timeoutMs: probeTimeoutMs, signal, ...probeAuth }
        : { timeoutMs: probeTimeoutMs, signal };
      capabilities = await probe(candidate.url, probeOptions);
    } catch {
      capabilities = undefined;
    }
    const reachable = capabilities !== null && typeof capabilities === 'object';
    const caps = reachable ? capabilities : {};
    const serverId = candidate.serverId.length > 0
      ? candidate.serverId
      : (typeof caps.server_id === 'string' ? sanitizeDisplay(caps.server_id) : '');
    return {
      url: candidate.url,
      name: candidate.name,
      modelId: typeof caps.model_id === 'string' ? caps.model_id : '',
      servedNames: servedNames(caps),
      serverId,
      product: candidate.product,
      maxModelLen: integerField(caps.max_model_len),
      maxConcurrency: integerField(caps.max_concurrency),
      supportsVision: caps.supports_vision === true,
      strictTools: Boolean(caps.strict_tools && caps.speculative_grammar_delivery),
      // gRPC continuations only when the responder advertised them in TXT or the
      // endpoint actually answered `GetCapabilities` — never assumed for every candidate.
      supportsContinuationsGrpc: candidate.supportsContinuationsGrpc || reachable,
      reachable,
      current: candidate.current,
      source: candidate.source,
      saved: candidate.saved,
    };
  });
  ranked.sort(compareServers);
  const servers = ranked.map(({ saved: _saved, ...server }) => server);
  return { currentUrl: normalizedCurrent, servers };
}
