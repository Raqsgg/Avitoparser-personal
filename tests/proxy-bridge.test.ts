import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";

import {
  resolveTelegramRouteConfig,
  setTelegramTransportConfig,
  telegramFetchWithRetry,
} from "../src/bot/telegram-fetch.js";
import { LocalProxyBridge, parseProxySpec } from "../src/transport/proxy-bridge.js";

test("parseProxySpec parses URL and raw credential formats", () => {
  const p1 = parseProxySpec("198.51.100.10:10000:user1:pass:with:colon");
  assert.deepEqual(
    { protocol: p1.protocol, host: p1.host, port: p1.port, username: p1.username, password: p1.password },
    { protocol: "socks5", host: "198.51.100.10", port: 10000, username: "user1", password: "pass:with:colon" },
  );
  const p2 = parseProxySpec("http://u:p@127.0.0.1:8080");
  assert.equal(p2.protocol, "http");
  assert.equal(p2.port, 8080);
});

test("LocalProxyBridge authenticates RFC 1929 SOCKS5 upstream and forwards large stream", async () => {
  const echoServer = net.createServer((sock) => {
    sock.on("data", (chunk) => sock.write(chunk));
  });
  await new Promise<void>((r) => echoServer.listen(0, "127.0.0.1", r));
  const echoPort = (echoServer.address() as net.AddressInfo).port;

  let authedUser = "";
  const upstreamSocks = net.createServer((sock) => {
    let stage = 0;
    sock.on("data", (chunk) => {
      if (stage === 0) {
        stage = 1;
        sock.write(Buffer.from([0x05, 0x02]));
      } else if (stage === 1) {
        stage = 2;
        const ulen = chunk[1]!;
        authedUser = chunk.subarray(2, 2 + ulen).toString("utf8");
        sock.write(Buffer.from([0x01, 0x00]));
      } else if (stage === 2) {
        stage = 3;
        const target = net.createConnection({ host: "127.0.0.1", port: echoPort }, () => {
          sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, (echoPort >> 8) & 0xff, echoPort & 0xff]));
          sock.pipe(target);
          target.pipe(sock);
        });
      }
    });
  });
  await new Promise<void>((r) => upstreamSocks.listen(0, "127.0.0.1", r));
  const upstreamPort = (upstreamSocks.address() as net.AddressInfo).port;

  const bridge = new LocalProxyBridge(parseProxySpec(`socks5://alice:secret@127.0.0.1:${upstreamPort}`));
  await bridge.start();

  try {
    const client = net.createConnection({ host: "127.0.0.1", port: bridge.localPort });
    await new Promise<void>((r) => client.once("connect", r));

    const readReply = () =>
      new Promise<Buffer>((resolve) => {
        client.once("data", (d) => resolve(d));
      });

    client.write(Buffer.from([0x05, 0x01, 0x00]));
    const greet = await readReply();
    assert.deepEqual([...greet], [0x05, 0x00]);

    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(echoPort, 0);
    client.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1]), portBuf]));
    const connReply = await readReply();
    assert.equal(connReply[1], 0x00);

    const payload = Buffer.alloc(64 * 1024, 0x41);
    const echoed = await new Promise<Buffer>((resolve) => {
      const parts: Buffer[] = [];
      let total = 0;
      client.on("data", (d) => {
        parts.push(d);
        total += d.length;
        if (total >= payload.length) resolve(Buffer.concat(parts));
      });
      client.write(payload);
    });
    assert.equal(echoed.length, payload.length);
    assert.equal(authedUser, "alice");
    client.destroy();
  } finally {
    await bridge.close();
    await new Promise<void>((r) => upstreamSocks.close(() => r()));
    await new Promise<void>((r) => echoServer.close(() => r()));
  }
});

test("resolveTelegramRouteConfig and telegramFetchWithRetry support auto failover", async () => {
  assert.deepEqual(resolveTelegramRouteConfig("", ["socks5://1.2.3.4:1080"]), {
    mode: "auto",
    proxies: ["socks5://1.2.3.4:1080"],
  });
  assert.deepEqual(resolveTelegramRouteConfig("direct", ["socks5://1.2.3.4:1080"]), {
    mode: "direct",
    proxies: [],
  });

  const targetSrv = net.createServer((sock) => {
    sock.once("data", () => {
      sock.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
    });
  });
  await new Promise<void>((r) => targetSrv.listen(0, "127.0.0.1", r));
  const targetPort = (targetSrv.address() as net.AddressInfo).port;

  const httpProxySrv = net.createServer((clientSock) => {
    clientSock.once("data", () => {
      const upstream = net.createConnection({ host: "127.0.0.1", port: targetPort }, () => {
        clientSock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        clientSock.pipe(upstream);
        upstream.pipe(clientSock);
      });
    });
  });
  await new Promise<void>((r) => httpProxySrv.listen(0, "127.0.0.1", r));
  const proxyPort = (httpProxySrv.address() as net.AddressInfo).port;

  setTelegramTransportConfig({ mode: "proxy", proxies: [`http://127.0.0.1:${proxyPort}`] });
  try {
    const res = await telegramFetchWithRetry(`http://127.0.0.1:${targetPort}/ping`, { method: "GET" });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "ok");
  } finally {
    setTelegramTransportConfig({ mode: "direct", proxies: [] });
    await new Promise<void>((r) => httpProxySrv.close(() => r()));
    await new Promise<void>((r) => targetSrv.close(() => r()));
  }
});

test("telegramFetchWithRetry auto mode falls back to direct immediately when proxies reject with SOCKS5 code 2", async () => {
  let reqCount = 0;
  const targetSrv = net.createServer((sock) => {
    reqCount += 1;
    sock.once("data", () => {
      if (reqCount === 1) {
        // Simulate transient ECONNRESET on first direct attempt.
        sock.destroy();
      } else {
        sock.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
      }
    });
  });
  await new Promise<void>((r) => targetSrv.listen(0, "127.0.0.1", r));
  const targetPort = (targetSrv.address() as net.AddressInfo).port;

  const socksRejectSrv = net.createServer((sock) => {
    let stage = 0;
    sock.on("data", () => {
      if (stage === 0) {
        stage = 1;
        sock.write(Buffer.from([0x05, 0x00]));
      } else {
        // Reply code 2 = connection not allowed by ruleset.
        sock.end(Buffer.from([0x05, 0x02, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      }
    });
  });
  await new Promise<void>((r) => socksRejectSrv.listen(0, "127.0.0.1", r));
  const socksPort = (socksRejectSrv.address() as net.AddressInfo).port;

  setTelegramTransportConfig({ mode: "auto", proxies: [`socks5://127.0.0.1:${socksPort}`] });
  try {
    const res = await telegramFetchWithRetry(`http://127.0.0.1:${targetPort}/ping`, { method: "GET" }, { maxAttempts: 3, retryDelayMs: 5 });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "ok");
  } finally {
    setTelegramTransportConfig({ mode: "direct", proxies: [] });
    await new Promise<void>((r) => socksRejectSrv.close(() => r()));
    await new Promise<void>((r) => targetSrv.close(() => r()));
  }
});
