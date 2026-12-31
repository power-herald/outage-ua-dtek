#!/usr/bin/env node

import net from 'node:net';
import { SocksClient } from 'socks';

function parseUpstream(value) {
  const normalized = value.includes('://') ? value : `socks5://${value}`;
  let url;
  try {
    url = new URL(normalized);
  } catch {
    throw new Error('SOCKS_PROXY_SERVER must be a SOCKS5 host and port, optionally prefixed with socks5://');
  }

  if (!['socks5:', 'socks5h:'].includes(url.protocol) || !url.hostname || !url.port) {
    throw new Error('SOCKS_PROXY_SERVER must use socks5://<host>:<port>');
  }
  if (url.username || url.password) {
    throw new Error('SOCKS proxy credentials must be provided with separate environment variables');
  }

  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('SOCKS_PROXY_SERVER has an invalid port');
  }
  const host = url.hostname.startsWith('[') && url.hostname.endsWith(']')
    ? url.hostname.slice(1, -1)
    : url.hostname;
  return { host, port };
}

function requireCredential(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  if (Buffer.byteLength(value, 'utf8') > 255) {
    throw new Error(`${name} exceeds the SOCKS5 limit of 255 bytes`);
  }
  return value;
}

const upstreamServer = process.env.SOCKS_PROXY_SERVER?.trim();
if (!upstreamServer) throw new Error('SOCKS_PROXY_SERVER is required');
const upstream = parseUpstream(upstreamServer);
const username = requireCredential('SOCKS_PROXY_USERNAME');
const password = requireCredential('SOCKS_PROXY_PASSWORD');
const listenHost = '127.0.0.1';
const listenPort = Number(process.env.LOCAL_SOCKS_PORT || 1080);

function safeErrorMessage(error) {
  let message = String(error?.message || error);
  for (const secret of [username, password]) {
    message = message.split(secret).join('[redacted]');
  }
  return message.replace(/[\r\n]/g, ' ');
}

if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65535) {
  throw new Error('LOCAL_SOCKS_PORT must be an integer from 0 to 65535');
}

const activeConnections = new Set();

function sendFailure(socket, code = 0x01) {
  if (!socket.destroyed && socket.writable) {
    socket.end(Buffer.from([0x05, code, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
  }
}

function mapFailure(error) {
  const message = String(error?.message || error);
  if (message.includes('ENETUNREACH')) return 0x03;
  if (message.includes('EHOSTUNREACH')) return 0x04;
  if (message.includes('ECONNREFUSED')) return 0x05;
  if (message.includes('ETIMEDOUT')) return 0x06;
  return 0x01;
}

function parseRequest(buffer) {
  if (buffer.length < 4) return null;
  if (buffer[0] !== 0x05) throw new Error('Unsupported SOCKS version');
  if (buffer[1] !== 0x01) throw new Error('Unsupported SOCKS command');
  if (buffer[2] !== 0x00) throw new Error('Invalid SOCKS request');

  const type = buffer[3];
  let addressOffset = 4;
  let addressLength;
  if (type === 0x01) {
    addressLength = 4;
  } else if (type === 0x04) {
    addressLength = 16;
  } else if (type === 0x03) {
    if (buffer.length < 5) return null;
    addressLength = buffer[4];
    addressOffset = 5;
  } else {
    throw new Error('Unsupported SOCKS address type');
  }

  const packetLength = addressOffset + addressLength + 2;
  if (buffer.length < packetLength) return null;

  let host;
  if (type === 0x01) {
    host = [...buffer.subarray(addressOffset, addressOffset + addressLength)].join('.');
  } else if (type === 0x04) {
    const address = buffer.subarray(addressOffset, addressOffset + addressLength);
    const groups = [];
    for (let index = 0; index < addressLength; index += 2) {
      groups.push(address.readUInt16BE(index).toString(16));
    }
    host = groups.join(':');
  } else {
    host = buffer.subarray(addressOffset, addressOffset + addressLength).toString();
  }

  const portOffset = addressOffset + addressLength;
  return {
    destination: { host, port: buffer.readUInt16BE(portOffset) },
    packetLength,
  };
}

const server = net.createServer(client => {
  activeConnections.add(client);
  let buffer = Buffer.alloc(0);
  let state = 'greeting';

  client.on('close', () => activeConnections.delete(client));
  client.on('error', () => client.destroy());

  client.on('data', async chunk => {
    if (state === 'tunnel') return;
    buffer = Buffer.concat([buffer, chunk]);
    if (buffer.length > 4096) {
      sendFailure(client);
      return;
    }

    try {
      if (state === 'greeting') {
        if (buffer.length < 2) return;
        const packetLength = 2 + buffer[1];
        if (buffer.length < packetLength) return;
        if (buffer[0] !== 0x05 || !buffer.subarray(2, packetLength).includes(0x00)) {
          client.end(Buffer.from([0x05, 0xff]));
          return;
        }
        client.write(Buffer.from([0x05, 0x00]));
        buffer = buffer.subarray(packetLength);
        state = 'request';
      }

      if (state !== 'request') return;
      const request = parseRequest(buffer);
      if (!request) return;

      const pendingData = buffer.subarray(request.packetLength);
      buffer = Buffer.alloc(0);
      state = 'connecting';
      client.pause();

      let tunnel;
      try {
        ({ socket: tunnel } = await SocksClient.createConnection({
          command: 'connect',
          destination: request.destination,
          proxy: {
            host: upstream.host,
            port: upstream.port,
            type: 5,
            userId: username,
            password,
          },
          timeout: 30_000,
        }));
      } catch (error) {
        console.error(`[ERROR] Upstream SOCKS connection failed: ${safeErrorMessage(error)}`);
        sendFailure(client, mapFailure(error));
        return;
      }

      if (client.destroyed) {
        tunnel.destroy();
        return;
      }

      state = 'tunnel';
      activeConnections.add(tunnel);
      tunnel.on('close', () => activeConnections.delete(tunnel));
      client.on('close', () => tunnel.destroy());
      tunnel.on('error', () => client.destroy());
      tunnel.on('close', () => client.destroy());

      client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      if (pendingData.length) tunnel.write(pendingData);
      client.pipe(tunnel);
      tunnel.pipe(client);
      client.resume();
    } catch (error) {
      console.error(`[ERROR] Invalid local SOCKS request: ${safeErrorMessage(error)}`);
      sendFailure(client);
    }
  });
});

server.on('error', error => {
  console.error(`[ERROR] Failed to start local SOCKS relay: ${error.message}`);
  process.exitCode = 1;
});

server.listen(listenPort, listenHost, () => {
  const address = server.address();
  console.log(`[OK] Local SOCKS relay ready on ${listenHost}:${address.port}`);
});

function shutdown() {
  for (const socket of activeConnections) socket.destroy();
  server.close(() => process.exit(0));
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
