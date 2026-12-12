import http from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "public");
const port = Number(process.env.PORT ?? 3001);
const target = new URL(process.env.GPS_URL ?? "http://127.0.0.1:21701");
if (target.protocol !== "http:") throw new Error("GPS_URL must use http://");
const files = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/gps-core.js", ["gps-core.js", "text/javascript; charset=utf-8"]],
]);

function sendJson(response, status, message) {
  if (response.headersSent || response.destroyed) return;
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify({ error: message }));
}

async function proxyConfig(request, response) {
  if (request.method !== "GET") return sendJson(response, 405, "Дозволено лише GET");
  let length = 0;
  const chunks = [];
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 16384) return sendJson(response, 413, "Завеликий запит");
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks);
  const upstream = http.request(new URL("/config", target), {
    method: request.method,
    headers: { "Content-Type": "application/json", "Content-Length": body.length },
  }, (incoming) => {
    response.writeHead(incoming.statusCode ?? 502, {
      "Content-Type": incoming.headers["content-type"] ?? "application/json",
      "Cache-Control": "no-store",
    });
    incoming.pipe(response);
    incoming.on("error", () => response.destroy());
  });
  upstream.setTimeout(5000, () => upstream.destroy(new Error("timeout")));
  upstream.on("error", () => sendJson(response, 502, "Емулятор недоступний. Перевірте Docker і порт 21701."));
  upstream.end(body);
}

const server = http.createServer(async (request, response) => {
  try {
    const pathname = new URL(request.url, "http://localhost").pathname;
    if (pathname === "/gps/config") return await proxyConfig(request, response);
    if (!["GET", "HEAD"].includes(request.method)) return sendJson(response, 405, "Метод не підтримується");
    const file = files.get(pathname);
    if (!file) return sendJson(response, 404, "Сторінку не знайдено");
    const content = await readFile(path.join(root, file[0]));
    response.writeHead(200, {
      "Content-Type": file[1], "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
    });
    response.end(request.method === "HEAD" ? undefined : content);
  } catch {
    sendJson(response, 500, "Не вдалося виконати запит");
  }
});

server.on("upgrade", (request, socket, head) => {
  if (new URL(request.url, "http://localhost").pathname !== "/gps") {
    socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    return;
  }
  const headers = {
    Connection: "Upgrade", Upgrade: "websocket",
    "Sec-WebSocket-Key": request.headers["sec-websocket-key"],
    "Sec-WebSocket-Version": request.headers["sec-websocket-version"] ?? "13",
  };
  const upstream = http.request(new URL("/", target), { headers });
  upstream.setTimeout(5000, () => upstream.destroy());
  upstream.on("upgrade", (response, remote, remoteHead) => {
    upstream.setTimeout(0);
    socket.write(`HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\n`);
    for (let index = 0; index < response.rawHeaders.length; index += 2) {
      socket.write(`${response.rawHeaders[index]}: ${response.rawHeaders[index + 1]}\r\n`);
    }
    socket.write("\r\n");
    if (remoteHead.length) socket.write(remoteHead);
    if (head.length) remote.write(head);
    remote.on("error", () => socket.destroy());
    socket.on("error", () => remote.destroy());
    remote.on("close", () => socket.destroy());
    socket.on("close", () => remote.destroy());
    socket.pipe(remote).pipe(socket);
  });
  upstream.on("response", (response) => {
    response.resume();
    socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
  });
  upstream.on("error", () => {
    if (!socket.destroyed) socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
  });
  socket.on("error", () => upstream.destroy());
  upstream.end();
});

const sockets = new Set();
server.on("connection", (socket) => {
  sockets.add(socket);
  socket.on("close", () => sockets.delete(socket));
});
server.on("error", (error) => {
  console.error(error.code === "EADDRINUSE" ? `Port ${port} is already in use.` : error.message);
  process.exitCode = 1;
});
server.listen(port, "127.0.0.1", () => console.log(`GPS: http://127.0.0.1:${port}\nEmulator: ${target.origin}`));
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
}
