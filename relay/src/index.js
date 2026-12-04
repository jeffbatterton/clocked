// Clocked's relay between the Mac app and the phone remote.
//
// Each paired phone has a box, and so does the Mac's current pairing code. A box holds the
// Mac's latest state and the phone's commands waiting for the Mac, both sealed with a key only
// the Mac and the phone have: the relay can't read them or make them up. A box's id comes from
// that key too, so only they can find it.
//
//   GET    /box/:id          { state, commands, macOnline, macSeenAt }, or 410 once unpaired
//   PUT    /box/:id/state    the Mac's latest state
//   POST   /box/:id/commands a command from the phone, numbered in the order it arrived
//   POST   /box/:id/ack      { upTo }: the Mac has applied the commands up to this number
//   DELETE /box/:id          unpair: the box is emptied and answers 410 from then on
//   GET    /box/:id/ws?role=mac|phone   a socket that says when the box changes
//
// While the Mac's socket is open the Mac counts as online. The phones' sockets get the whole
// box whenever it changes; the Mac's gets a nudge when a command arrives.

const MAX_BLOB = 64 * 1024;
const MAX_COMMANDS = 500;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, PUT, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...cors } });

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const match = new URL(request.url).pathname.match(/^\/box\/([0-9a-f]{32})(\/.*)?$/);
    if (!match) return json({ error: "Not found" }, 404);
    const box = env.BOX.get(env.BOX.idFromName(match[1]));
    return box.fetch(request);
  },
};

export class Box {
  constructor(ctx) {
    this.ctx = ctx;
    this.storage = ctx.storage;
    // The Mac's keep-alive, answered without waking the box.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request) {
    const url = new URL(request.url);
    const action = url.pathname.split("/")[3] ?? "";
    const gone = await this.storage.get("gone");

    if (action === "ws") {
      if (request.headers.get("Upgrade") !== "websocket") return json({ error: "Expected a websocket" }, 426);
      if (gone) return json({ error: "Unpaired" }, 410);
      const role = url.searchParams.get("role") === "mac" ? "mac" : "phone";
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server, [role]);
      if (role === "mac") await this.broadcast();
      else server.send(JSON.stringify({ type: "box", ...(await this.read()) }));
      return new Response(null, { status: 101, webSocket: client });
    }

    if (gone) return json({ error: "Unpaired" }, 410);

    if (request.method === "GET" && action === "") return json(await this.read());

    if (request.method === "DELETE" && action === "") {
      await this.storage.deleteAll();
      await this.storage.put("gone", true);
      for (const ws of this.ctx.getWebSockets()) ws.close(4410, "Unpaired");
      return json({ ok: true });
    }

    const body = await request.json().catch(() => null);
    if (!body) return json({ error: "Expected JSON" }, 400);

    if (request.method === "PUT" && action === "state") {
      if (typeof body.blob !== "string" || body.blob.length > MAX_BLOB) return json({ error: "Bad state" }, 400);
      await this.storage.put({ state: body.blob, macSeenAt: Date.now() });
      await this.broadcast();
      return json({ ok: true });
    }

    if (request.method === "POST" && action === "commands") {
      if (typeof body.blob !== "string" || body.blob.length > MAX_BLOB) return json({ error: "Bad command" }, 400);
      const commands = (await this.storage.get("commands")) ?? [];
      if (commands.length >= MAX_COMMANDS) return json({ error: "Too many waiting commands" }, 429);
      const seq = ((await this.storage.get("seq")) ?? 0) + 1;
      commands.push({ seq, blob: body.blob });
      await this.storage.put({ commands, seq });
      for (const ws of this.ctx.getWebSockets("mac")) ws.send(JSON.stringify({ type: "commands" }));
      await this.broadcast();
      return json({ seq });
    }

    if (request.method === "POST" && action === "ack") {
      const commands = (await this.storage.get("commands")) ?? [];
      await this.storage.put("commands", commands.filter((c) => c.seq > body.upTo));
      await this.broadcast();
      return json({ ok: true });
    }

    return json({ error: "Not found" }, 404);
  }

  async read() {
    const values = await this.storage.get(["state", "commands", "macSeenAt"]);
    return {
      state: values.get("state") ?? null,
      commands: values.get("commands") ?? [],
      macOnline: this.ctx.getWebSockets("mac").some((ws) => ws.readyState === WebSocket.OPEN),
      macSeenAt: values.get("macSeenAt") ?? null,
    };
  }

  // Sends the whole box to every phone that's watching.
  async broadcast() {
    const phones = this.ctx.getWebSockets("phone");
    if (!phones.length) return;
    const message = JSON.stringify({ type: "box", ...(await this.read()) });
    for (const ws of phones) {
      try { ws.send(message); } catch {}
    }
  }

  async webSocketMessage() {}

  async webSocketClose(ws) {
    if (this.ctx.getTags(ws).includes("mac")) {
      // The socket closing still counts it among the open ones until this returns.
      await this.storage.put("macSeenAt", Date.now());
      const phones = this.ctx.getWebSockets("phone");
      const box = await this.read();
      box.macOnline = this.ctx.getWebSockets("mac").some((other) => other !== ws && other.readyState === WebSocket.OPEN);
      for (const phone of phones) {
        try { phone.send(JSON.stringify({ type: "box", ...box })); } catch {}
      }
    }
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }
}
