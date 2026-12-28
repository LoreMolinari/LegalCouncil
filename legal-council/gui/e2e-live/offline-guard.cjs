const net = require('node:net');
const dgram = require('node:dgram');
const dns = require('node:dns');
const dnsPromises = require('node:dns/promises');
const fs = require('node:fs');

function deny(message) {
  if (process.env.LC_LIVE_NETWORK_ATTEMPTS) {
    fs.appendFileSync(process.env.LC_LIVE_NETWORK_ATTEMPTS, `${message}\n`);
  }
  throw new Error(message);
}

const originalConnect = net.Socket.prototype.connect;
const isLoopback = (host) => host === '127.0.0.1' || host === '::1' || host === 'localhost';
const guardMarker = Symbol.for('legal-council.live-e2e.offline-guard');

for (const name of ['connect', 'send']) {
  dgram.Socket.prototype[name] = function () {
    deny('UDP network access is forbidden during live mock tests');
  };
}

net.Socket.prototype.connect = function (...args) {
  const first = args[0];
  const options = Array.isArray(first) ? first[0] : first;
  const host =
    typeof options === 'object' && options !== null
      ? options.host
      : typeof args[1] === 'string'
        ? args[1]
        : undefined;
  const path =
    typeof options === 'object' && options !== null
      ? options.path
      : typeof options === 'string'
        ? options
        : undefined;
  if (
    (!path || (typeof options === 'object' && options?.port !== undefined)) &&
    !isLoopback(host ?? 'localhost')
  ) {
    deny('External network access is forbidden during live mock tests');
  }
  return originalConnect.apply(this, args);
};
net.Socket.prototype.connect[guardMarker] = true;

const originalLookup = dns.lookup;
dns.lookup = function (hostname, ...args) {
  if (!isLoopback(hostname)) {
    deny('External DNS lookup is forbidden during live mock tests');
  }
  return originalLookup.call(this, hostname, ...args);
};

const originalPromiseLookup = dnsPromises.lookup;
dnsPromises.lookup = function (hostname, ...args) {
  if (!isLoopback(hostname)) {
    deny('External DNS lookup is forbidden during live mock tests');
  }
  return originalPromiseLookup.call(this, hostname, ...args);
};

for (const target of [dns, dns.Resolver.prototype, dnsPromises, dnsPromises.Resolver.prototype]) {
  for (const name of Object.getOwnPropertyNames(target)) {
    if (name === 'reverse' || name === 'lookupService' || name.startsWith('resolve')) {
      target[name] = function () {
        deny('DNS resolver access is forbidden during live mock tests');
      };
    }
  }
}
