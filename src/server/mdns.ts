import * as dgram from 'node:dgram';
import * as os from 'node:os';

/**
 * Minimal zero-dependency RFC 6762 mDNS / Bonjour DNS-SD helper for `_relay._tcp.local`.
 * Allows headless `relay-server` to advertise itself on the LAN (opt-in) and allows Electron
 * `Relay.app` to auto-discover local Relay servers with zero native dependencies.
 */

const MDNS_ADDR = '224.0.0.251';
const MDNS_PORT = 5353;
export const RELAY_MDNS_SERVICE = '_relay._tcp.local';

export interface DiscoveredRelayServer {
  name: string;
  host: string;
  port: number;
  url: string;
  version?: string;
}

const TYPE_A = 1;
const TYPE_PTR = 12;
const TYPE_TXT = 16;
const TYPE_SRV = 33;
const CLASS_IN = 1;

export function encodeDnsName(name: string): Buffer {
  const labels = name.replace(/\.$/, '').split('.').filter(Boolean);
  const parts: Buffer[] = [];
  for (const label of labels) {
    const b = Buffer.from(label, 'utf8');
    parts.push(Buffer.from([b.length]), b);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

export function decodeDnsName(buf: Buffer, offset: number): { name: string; nextOffset: number } | null {
  const labels: string[] = [];
  let pos = offset;
  let jumped = false;
  let nextOffset = offset;
  let guard = 0;
  while (pos < buf.length && guard++ < 64) {
    const len = buf[pos];
    if (len === 0) {
      if (!jumped) {
        nextOffset = pos + 1;
      }
      return { name: labels.join('.'), nextOffset };
    }
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length) {
        return null;
      }
      const ptr = ((len & 0x3f) << 8) | buf[pos + 1];
      if (!jumped) {
        nextOffset = pos + 2;
      }
      pos = ptr;
      jumped = true;
      continue;
    }
    pos += 1;
    if (pos + len > buf.length) {
      return null;
    }
    labels.push(buf.subarray(pos, pos + len).toString('utf8'));
    pos += len;
  }
  return null;
}

export function buildMdnsQueryPacket(service = RELAY_MDNS_SERVICE): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0); // ID
  header.writeUInt16BE(0, 2); // Standard query
  header.writeUInt16BE(1, 4); // QDCOUNT = 1
  const qname = encodeDnsName(service);
  const qtail = Buffer.alloc(4);
  qtail.writeUInt16BE(TYPE_PTR, 0);
  qtail.writeUInt16BE(CLASS_IN, 2);
  return Buffer.concat([header, qname, qtail]);
}

function encodeRecord(name: string, type: number, ttl: number, rdata: Buffer): Buffer {
  const n = encodeDnsName(name);
  const meta = Buffer.alloc(10);
  meta.writeUInt16BE(type, 0);
  meta.writeUInt16BE(CLASS_IN, 2);
  meta.writeUInt32BE(ttl, 4);
  meta.writeUInt16BE(rdata.length, 8);
  return Buffer.concat([n, meta, rdata]);
}

export function buildMdnsResponsePacket(opts: {
  instanceName: string;
  hostname: string;
  ipv4: string;
  port: number;
  version: string;
}): Buffer {
  const cleanHost = `${opts.hostname.replace(/\.local$/i, '').replace(/[^a-zA-Z0-9-]/g, '-')}.local`;
  const fqInstance = `${opts.instanceName.replace(/\./g, '-')}.${RELAY_MDNS_SERVICE}`;

  const ptrData = encodeDnsName(fqInstance);
  const srvHead = Buffer.alloc(6);
  srvHead.writeUInt16BE(0, 0); // priority
  srvHead.writeUInt16BE(0, 2); // weight
  srvHead.writeUInt16BE(opts.port, 4);
  const srvData = Buffer.concat([srvHead, encodeDnsName(cleanHost)]);

  const txtItems = [`version=${opts.version}`, `path=/`].map((s) => {
    const b = Buffer.from(s, 'utf8');
    return Buffer.concat([Buffer.from([b.length]), b]);
  });
  const txtData = Buffer.concat(txtItems);

  const octets = opts.ipv4.split('.').map((n) => Number(n));
  const aData = octets.length === 4 && octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? Buffer.from(octets) : Buffer.from([127, 0, 0, 1]);

  const records = [
    encodeRecord(RELAY_MDNS_SERVICE, TYPE_PTR, 120, ptrData),
    encodeRecord(fqInstance, TYPE_SRV, 120, srvData),
    encodeRecord(fqInstance, TYPE_TXT, 120, txtData),
    encodeRecord(cleanHost, TYPE_A, 120, aData),
  ];

  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0);
  header.writeUInt16BE(0x8400, 2); // QR=1, AA=1
  header.writeUInt16BE(records.length, 6); // ANCOUNT
  return Buffer.concat([header, ...records]);
}

export function parseMdnsResponsePacket(buf: Buffer): DiscoveredRelayServer | null {
  if (buf.length < 12) {
    return null;
  }
  const flags = buf.readUInt16BE(2);
  if ((flags & 0x8000) === 0) {
    return null;
  }
  const qdCount = buf.readUInt16BE(4);
  const anCount = buf.readUInt16BE(6);
  const nsCount = buf.readUInt16BE(8);
  const arCount = buf.readUInt16BE(10);
  let offset = 12;

  for (let i = 0; i < qdCount; i++) {
    const decoded = decodeDnsName(buf, offset);
    if (!decoded || decoded.nextOffset + 4 > buf.length) {
      return null;
    }
    offset = decoded.nextOffset + 4;
  }

  let instance: string | null = null;
  let srvTarget: string | null = null;
  let port = 0;
  let ipv4: string | null = null;
  let version: string | undefined;

  const totalAnswers = anCount + nsCount + arCount;
  for (let i = 0; i < totalAnswers && offset < buf.length; i++) {
    const decoded = decodeDnsName(buf, offset);
    if (!decoded || decoded.nextOffset + 10 > buf.length) {
      break;
    }
    const rname = decoded.name.toLowerCase();
    const rtype = buf.readUInt16BE(decoded.nextOffset);
    const rdlen = buf.readUInt16BE(decoded.nextOffset + 8);
    const rdataStart = decoded.nextOffset + 10;
    const rdataEnd = rdataStart + rdlen;
    if (rdataEnd > buf.length) {
      break;
    }

    if (rtype === TYPE_PTR && rname === RELAY_MDNS_SERVICE) {
      const ptr = decodeDnsName(buf, rdataStart);
      if (ptr) {
        instance = ptr.name;
      }
    } else if (rtype === TYPE_SRV && rname.endsWith(RELAY_MDNS_SERVICE) && rdlen >= 6) {
      port = buf.readUInt16BE(rdataStart + 4);
      const target = decodeDnsName(buf, rdataStart + 6);
      if (target) {
        srvTarget = target.name;
      }
      if (!instance) {
        instance = decoded.name;
      }
    } else if (rtype === TYPE_A && rdlen === 4) {
      ipv4 = `${buf[rdataStart]}.${buf[rdataStart + 1]}.${buf[rdataStart + 2]}.${buf[rdataStart + 3]}`;
    } else if (rtype === TYPE_TXT && rname.endsWith(RELAY_MDNS_SERVICE)) {
      let p = rdataStart;
      while (p < rdataEnd) {
        const l = buf[p++];
        if (p + l > rdataEnd) {
          break;
        }
        const entry = buf.subarray(p, p + l).toString('utf8');
        if (entry.startsWith('version=')) {
          version = entry.slice('version='.length);
        }
        p += l;
      }
    }
    offset = rdataEnd;
  }

  if (!port || (!ipv4 && !srvTarget)) {
    return null;
  }
  const host = ipv4 ?? srvTarget!;
  const name = instance ? instance.replace(new RegExp(`\\.${RELAY_MDNS_SERVICE.replace(/\./g, '\\.')}$`, 'i'), '') : host;
  return { name, host, port, url: `http://${host}:${port}`, ...(version ? { version } : {}) };
}

function firstLanIpv4(): string {
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    for (const info of entries ?? []) {
      if (info.family === 'IPv4' && !info.internal) {
        return info.address;
      }
    }
  }
  return '127.0.0.1';
}

/** Advertises a Relay server over LAN mDNS (`_relay._tcp.local`). Silently degrades to a no-op if multicast fails. */
export function startMdnsAdvertiser(opts: { instanceName?: string; port: number; version: string }): { close(): void } {
  let socket: dgram.Socket | null = null;
  try {
    socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const packet = buildMdnsResponsePacket({
      instanceName: opts.instanceName || `Relay on ${os.hostname()}`,
      hostname: os.hostname(),
      ipv4: firstLanIpv4(),
      port: opts.port,
      version: opts.version,
    });
    socket.on('error', () => {
      // multicast optional
    });
    socket.on('message', (msg) => {
      if (msg.length >= 12 && (msg.readUInt16BE(2) & 0x8000) === 0 && msg.includes(Buffer.from('_relay'))) {
        try {
          socket?.send(packet, MDNS_PORT, MDNS_ADDR);
        } catch {
          // ignore send errors
        }
      }
    });
    socket.bind(MDNS_PORT, () => {
      try {
        socket?.addMembership(MDNS_ADDR);
        socket?.send(packet, MDNS_PORT, MDNS_ADDR);
      } catch {
        // ignore multicast join errors in container/sandbox
      }
    });
  } catch {
    return { close: () => undefined };
  }
  return {
    close() {
      try {
        socket?.close();
      } catch {
        // ignore
      }
      socket = null;
    },
  };
}

/** Queries the LAN for `_relay._tcp.local` servers via mDNS within `timeoutMs`. */
export function discoverRelayServers(timeoutMs = 1500): Promise<DiscoveredRelayServer[]> {
  return new Promise((resolve) => {
    const found = new Map<string, DiscoveredRelayServer>();
    let socket: dgram.Socket | null = null;
    const finish = () => {
      try {
        socket?.close();
      } catch {
        // ignore
      }
      resolve([...found.values()]);
    };
    try {
      socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      const timer = setTimeout(finish, timeoutMs);
      timer.unref();
      socket.on('error', () => {
        clearTimeout(timer);
        finish();
      });
      socket.on('message', (msg) => {
        const parsed = parseMdnsResponsePacket(msg);
        if (parsed) {
          found.set(parsed.url, parsed);
        }
      });
      socket.bind(0, () => {
        try {
          const query = buildMdnsQueryPacket();
          socket?.send(query, MDNS_PORT, MDNS_ADDR);
        } catch {
          clearTimeout(timer);
          finish();
        }
      });
    } catch {
      resolve([]);
    }
  });
}
