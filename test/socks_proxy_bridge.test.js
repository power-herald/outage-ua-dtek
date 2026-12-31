const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const net = require('node:net');
const { once } = require('node:events');
const path = require('node:path');
const test = require('node:test');
const { SocksClient } = require('socks');

const projectRoot = path.resolve(__dirname, '..');

function readRequest(buffer) {
  if (buffer.length < 5 || buffer[3] !== 0x03) return null;
  const hostLength = buffer[4];
  const length = 5 + hostLength + 2;
  if (buffer.length < length) return null;
  return {
    destination: {
      host: buffer.subarray(5, 5 + hostLength).toString(),
      port: buffer.readUInt16BE(5 + hostLength),
    },
    length,
  };
}

test('authenticates to the upstream SOCKS server and relays traffic', async t => {
  const expectedUser = 'relay-user';
  const expectedPassword = 'relay-pass';
  let authenticated = false;
  let destination;

  const upstream = net.createServer(socket => {
    let state = 'greeting';
    let buffer = Buffer.alloc(0);
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);

      if (state === 'greeting' && buffer.length >= 2 + buffer[1]) {
        const packetLength = 2 + buffer[1];
        assert.equal(buffer[0], 0x05);
        assert.ok(buffer.subarray(2, packetLength).includes(0x02));
        buffer = buffer.subarray(packetLength);
        state = 'auth';
        socket.write(Buffer.from([0x05, 0x02]));
      }

      if (state === 'auth' && buffer.length >= 3) {
        const userLength = buffer[1];
        const passwordOffset = 2 + userLength;
        if (buffer.length < passwordOffset + 1) return;
        const passwordLength = buffer[passwordOffset];
        const packetLength = passwordOffset + 1 + passwordLength;
        if (buffer.length < packetLength) return;
        authenticated = buffer.subarray(2, passwordOffset).toString() === expectedUser
          && buffer.subarray(passwordOffset + 1, packetLength).toString() === expectedPassword;
        buffer = buffer.subarray(packetLength);
        state = 'request';
        socket.write(Buffer.from([0x01, authenticated ? 0x00 : 0x01]));
      }

      if (state === 'request') {
        const request = readRequest(buffer);
        if (!request) return;
        destination = request.destination;
        buffer = buffer.subarray(request.length);
        state = 'tunnel';
        socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
      }

      if (state === 'tunnel' && buffer.length) {
        socket.write(buffer);
        buffer = Buffer.alloc(0);
      }
    });
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => upstream.close());

  const upstreamPort = upstream.address().port;
  const bridge = spawn(process.execPath, ['scripts/socks_proxy_bridge.mjs'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      SOCKS_PROXY_SERVER: `socks5://127.0.0.1:${upstreamPort}`,
      SOCKS_PROXY_USERNAME: expectedUser,
      SOCKS_PROXY_PASSWORD: expectedPassword,
      LOCAL_SOCKS_PORT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => bridge.kill('SIGTERM'));

  let output = '';
  bridge.stdout.on('data', chunk => { output += chunk; });
  bridge.stderr.on('data', chunk => { output += chunk; });
  const ready = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`relay startup timed out: ${output}`)), 5000);
    const onData = chunk => {
      output += chunk;
      const match = output.match(/ready on 127\.0\.0\.1:(\d+)/);
      if (!match) return;
      clearTimeout(timeout);
      bridge.stdout.off('data', onData);
      resolve(Number(match[1]));
    };
    bridge.stdout.on('data', onData);
    bridge.once('exit', code => {
      clearTimeout(timeout);
      reject(new Error(`relay exited with code ${code}: ${output}`));
    });
  });

  const relayPort = await ready;
  const { socket } = await SocksClient.createConnection({
    command: 'connect',
    destination: { host: 'source.example', port: 8443 },
    proxy: { host: '127.0.0.1', port: relayPort, type: 5 },
    timeout: 5000,
  });
  t.after(() => socket.destroy());

  const echoed = once(socket, 'data');
  socket.write('relay-ok');
  const [payload] = await echoed;

  assert.equal(authenticated, true);
  assert.deepEqual(destination, { host: 'source.example', port: 8443 });
  assert.equal(payload.toString(), 'relay-ok');
});
