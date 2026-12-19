#!/usr/bin/env node
/**
 * 3DPACK.ING as a hosted MCP server, over streamable HTTP.
 *
 * Why this exists: the npm package is an install most agent users never run, and the
 * directory that matters will not take a listing without it. Smithery's publish form
 * asks for "the HTTP URL where your MCP server is accessible" and offers no other
 * route -- so stdio alone means no listing, on the one directory where the competing
 * container-loading servers already sit with hundreds of uses.
 *
 * Sessions are stateful on purpose. Stateless would scale better and would also reset
 * the demo notice on every call, which is the exact noise server.js goes out of its
 * way to avoid; the notice is meant to be said once to a caller, and "a caller" only
 * exists if sessions do. That costs an in-memory map, so this runs as one replica and
 * sweeps idle sessions rather than growing forever.
 *
 * No dependencies beyond the SDK. An express import to route four paths would be the
 * only thing in this package that is not the SDK or Node.
 */

import { createServer as createHttpServer } from "node:http";
import { randomUUID } from "node:crypto";

import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";

import { credentialsFromConfig } from "./api.js";
import { createServer, KEY_SETUP_HOSTED, SERVER_INFO } from "./server.js";

const PORT = Number(process.env.PORT || 8080);
const PATH = process.env.MCP_PATH || "/mcp";

/** Idle sessions are swept rather than trusted to close. A client that goes away
 *  without a DELETE is the normal case, not the exception. */
const SESSION_TTL_MS = 30 * 60 * 1000;
const SWEEP_EVERY_MS = 5 * 60 * 1000;
const MAX_BODY_BYTES = 1 * 1024 * 1024;

/** Where a client learns how to sign in (RFC 9728), named in every 401. */
const RESOURCE_METADATA =
  process.env.MCP_RESOURCE_METADATA_URL?.trim() || "https://3dpack.ing/.well-known/oauth-protected-resource/mcp";

/**
 * Browser origins allowed to call the MCP path. A request with no Origin is a
 * server-to-server call -- Claude's and ChatGPT's connectors both come from their
 * clouds without one -- and always passes; only a browser names an origin.
 *
 * The MCP transport spec asks servers to validate Origin, and Claude's directory review
 * checks for a 403 on a foreign one. CORS stays `*` so a refused page still gets a
 * readable error instead of an opaque network failure. Localhost is in for the MCP
 * Inspector; MCP_ALLOWED_ORIGINS adds hosts (comma-separated) without a rebuild, for the
 * day a browser-based client we never heard of turns up in the log as `origin=`.
 */
const ALLOWED_ORIGIN_HOSTS = [
  "3dpack.ing",
  "claude.ai",
  "claude.com",
  "anthropic.com",
  "chatgpt.com",
  "openai.com",
  ...(process.env.MCP_ALLOWED_ORIGINS || "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean),
];

function originAllowed(origin) {
  if (origin === undefined) return true;
  let u;
  try {
    u = new URL(origin);
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "[::1]") return true;
  return u.protocol === "https:" && ALLOWED_ORIGIN_HOSTS.some((h) => host === h || host.endsWith("." + h));
}

/** sessionId -> { transport, lastSeen, who } */
const sessions = new Map();

/**
 * One line per request to the MCP path: what was asked, how it ended, and who asked.
 *
 * Without it this process printed nothing after startup, and "an assistant signed in
 * and then never used it" could not be told apart from "it called and got refused" --
 * the site sees a key minted at sign-in and then only the packs, never the connect
 * and tool-list traffic in between. Keys never go in the line; the account name does,
 * because which account is the whole question.
 */
function rpcSummary(body) {
  const one = (m) => {
    if (!m || typeof m.method !== "string") return "response";
    return m.method === "tools/call" && m.params?.name ? `tools/call:${m.params.name}` : m.method;
  };
  if (Array.isArray(body)) return body.map(one).join(",") || "-";
  return body === undefined ? "-" : one(body);
}

function whoFrom(credentials, clientInfo) {
  const client = clientInfo?.name ? `${clientInfo.name}/${clientInfo.version ?? "?"}` : undefined;
  return { auth: credentials.auth, user: credentials.isDemo ? "demo" : credentials.username, client };
}

function logRequest(req, res) {
  const line = {
    rpc: "-",
    auth: "none",
    user: "-",
    client: (req.headers["user-agent"] || "-").toString().slice(0, 60),
    session: (req.headers["mcp-session-id"] || "-").toString().slice(0, 8),
  };
  let done = false;
  const write = () => {
    if (done) return;
    done = true;
    console.log(
      `mcp ${req.method} ${line.rpc} ${res.statusCode} auth=${line.auth} user=${line.user} client=${JSON.stringify(line.client)} session=${line.session}`,
    );
  };
  res.on("finish", write);
  res.on("close", write);
  return line;
}

function noteWho(line, who) {
  if (!who) return;
  line.auth = who.auth;
  line.user = who.user;
  if (who.client) line.client = who.client;
}

function touch(sessionId) {
  const entry = sessions.get(sessionId);
  if (entry) entry.lastSeen = Date.now();
}

setInterval(() => {
  const cutoff = Date.now() - SESSION_TTL_MS;
  for (const [id, entry] of sessions) {
    if (entry.lastSeen < cutoff) {
      sessions.delete(id);
      try {
        entry.transport.close();
      } catch {
        // A transport whose socket is already gone throws on close. Losing the
        // reference is the point; the throw is not interesting.
      }
    }
  }
}, SWEEP_EVERY_MS).unref();

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/**
 * CORS wide open, and `Mcp-Session-Id` exposed.
 *
 * Browser-based MCP clients cannot read the session header without the expose list,
 * and a client that cannot read it cannot make a second call. The endpoint is not made
 * more abusable by this than it already is: with no credentials it runs on the shared
 * demo account, which the upstream rate-limits per key.
 */
function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Authorization, X-API-Key, X-3dpacking-Api-Key, X-3dpacking-Username");
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate");
  res.setHeader("Access-Control-Max-Age", "86400");
}

function jsonRpcError(res, status, code, message, id = null) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id }));
}

const http = createHttpServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  cors(res);

  if (req.method === "OPTIONS") {
    res.writeHead(204).end();
    return;
  }

  // Liveness for the cluster, and a cheap way for a human to see what is running.
  if (url.pathname === "/healthz" || url.pathname === "/") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, server: SERVER_INFO, sessions: sessions.size, endpoint: PATH }));
    return;
  }

  if (url.pathname !== PATH) {
    jsonRpcError(res, 404, -32601, `No MCP endpoint at ${url.pathname}. Use ${PATH}.`);
    return;
  }

  const sessionId = req.headers["mcp-session-id"];
  const line = logRequest(req, res);

  if (!originAllowed(req.headers.origin)) {
    line.client = `origin=${req.headers.origin}`.slice(0, 80);
    jsonRpcError(res, 403, -32000, `Origin ${req.headers.origin} is not allowed to call this server.`);
    return;
  }

  try {
    if (req.method === "POST") {
      const raw = await readBody(req);
      let body;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        jsonRpcError(res, 400, -32700, "Parse error: body is not valid JSON");
        return;
      }
      line.rpc = rpcSummary(body);

      if (sessionId && sessions.has(sessionId)) {
        touch(sessionId);
        noteWho(line, sessions.get(sessionId).who);
        await sessions.get(sessionId).transport.handleRequest(req, res, body);
        return;
      }

      if (isInitializeRequest(body)) {
        // Credentials are read once, at initialize, from whatever the client passed.
        // Every later call on this session uses them, which is what makes the session
        // worth having: a hosted endpoint otherwise has no idea who is calling.
        const credentials = credentialsFromConfig(url.searchParams, req.headers);
        const who = credentials.anonymous ? undefined : whoFrom(credentials, body.params?.clientInfo);
        noteWho(line, who);

        // Nothing to say who is calling: ask the client to sign in. The 401 with
        // `resource_metadata` is the MCP authorization spec's cue -- Claude and
        // ChatGPT follow it to 3dpack.ing's login and come back with a token. An
        // explicit key, the published demo pair included, still connects directly.
        if (credentials.anonymous) {
          res.writeHead(401, {
            "Content-Type": "application/json",
            "WWW-Authenticate": `Bearer resource_metadata="${RESOURCE_METADATA}"`,
          });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              error: {
                code: -32001,
                message:
                  "Sign in with your 3DPACK.ING account to use this server, or pass an API key -- see https://3dpack.ing/api-docs.html#mcp",
              },
              id: body?.id ?? null,
            }),
          );
          return;
        }

        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id) => {
            sessions.set(id, { transport, lastSeen: Date.now(), who });
            line.session = id.slice(0, 8);
          },
        });

        transport.onclose = () => {
          if (transport.sessionId) sessions.delete(transport.sessionId);
        };

        const writeToolOutcome = (event) => console.log(JSON.stringify(event));
        await createServer(credentials, KEY_SETUP_HOSTED, "mcp-hosted", writeToolOutcome).connect(transport);
        await transport.handleRequest(req, res, body);
        return;
      }

      // 404 for a session this process does not hold, 400 only for none at all. The
      // streamable-HTTP spec makes 404 the signal to re-initialize, and clients act on
      // it; a 400 they do not, so Claude kept resending a dead id and the connector
      // stayed broken until it was removed and re-added. Sessions die here routinely --
      // every deploy restarts the process, and the sweep drops them after 30 idle
      // minutes -- so this is the normal path, not an edge case.
      if (sessionId) {
        jsonRpcError(res, 404, -32001, "Unknown or expired session. Send an initialize request to start a new one.", body?.id ?? null);
      } else {
        jsonRpcError(res, 400, -32000, "Missing Mcp-Session-Id. Send an initialize request first.", body?.id ?? null);
      }
      return;
    }

    // GET opens the server-to-client stream; DELETE ends the session. Both need a
    // session that exists -- there is nothing to stream or tear down otherwise.
    if (req.method === "GET" || req.method === "DELETE") {
      if (!sessionId) {
        jsonRpcError(res, 400, -32000, "Missing Mcp-Session-Id.");
        return;
      }
      if (!sessions.has(sessionId)) {
        jsonRpcError(res, 404, -32001, "Unknown or expired session. Send an initialize request to start a new one.");
        return;
      }
      touch(sessionId);
      noteWho(line, sessions.get(sessionId).who);
      await sessions.get(sessionId).transport.handleRequest(req, res);
      return;
    }

    jsonRpcError(res, 405, -32601, `Method ${req.method} not allowed on ${PATH}.`);
  } catch (error) {
    if (res.headersSent) {
      res.end();
      return;
    }
    jsonRpcError(res, 500, -32603, `Internal error: ${error.message}`);
  }
});

http.listen(PORT, () => {
  console.log(`3dpacking MCP (streamable HTTP) listening on :${PORT}${PATH}`);
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    http.close(() => process.exit(0));
  });
}
