// Clocked Remote: start and stop the Mac app's timers from a phone.
//
// Scanning the code in the Mac's Preferences opens this page with a pairing code after the #.
// Pairing makes this phone its own key and hands it to the Mac through the pairing code's box
// on the relay. From then on the Mac seals its timers into this phone's box with that key, and
// this phone seals its starts and stops into the same box for the Mac. The key stays after the
// # (never sent to a server), so the page added to the Home Screen keeps it too.
//
// A start or stop carries the time it was tapped. When the Mac is asleep it waits in the box,
// and the Mac applies it at that time once it wakes.

// On localhost, ?relay= points at a relay from `npm run dev` in relay/.
const RELAY = (location.hostname === "localhost" && new URLSearchParams(location.search).get("relay")) || window.CLOCKED_RELAY;
const STORAGE_KEY = "clocked.device";

// The Mac app's company colours (Theme.swift), each brightened a little for dark mode.
const PALETTE = [
  ["#5b5bd6", "#6e6ef0"], ["#30a46c", "#3dbd7d"], ["#f76b15", "#ff8a3d"], ["#d6409f", "#e85cb0"],
  ["#0d9488", "#2bb5a8"], ["#e5484d", "#ff5a5f"], ["#0090ff", "#3aa7ff"], ["#ffc53d", "#ffd060"],
  ["#8e4ec6", "#a76ae0"], ["#a18072", "#b8978a"], ["#3e63dd", "#5b7ff0"], ["#8e8e93", "#a0a0a6"],
];
const darkMode = matchMedia("(prefers-color-scheme: dark)");
const colour = (index) => PALETTE[((index % 12) + 12) % 12][darkMode.matches ? 1 : 0];

const app = document.getElementById("app");

// MARK: Keys and sealing (matches RemoteCrypto.swift)

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const base64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromBase64url = (text) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const base64 = (bytes) => {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(out);
};
const fromBase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

async function derive(secret, info, length) {
  const material = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: encoder.encode(info) }, material, length * 8);
  return new Uint8Array(bits);
}

// A box on the relay and the key its contents are sealed with, both made from one secret.
async function openBox(secret) {
  const id = hex(await derive(secret, "clocked box", 16));
  const raw = await derive(secret, "clocked key", 32);
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  return {
    id,
    url: `${RELAY}/box/${id}`,
    async seal(value) {
      const nonce = crypto.getRandomValues(new Uint8Array(12));
      const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, encoder.encode(JSON.stringify(value))));
      const out = new Uint8Array(12 + sealed.length);
      out.set(nonce);
      out.set(sealed, 12);
      return base64(out);
    },
    async open(blob) {
      const bytes = fromBase64(blob);
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, 12) }, key, bytes.subarray(12));
      return JSON.parse(decoder.decode(plain));
    },
  };
}

// MARK: Relay

class Gone extends Error {}

async function relay(url, method = "GET", body) {
  const response = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
  });
  if (response.status === 410) throw new Gone();
  if (!response.ok) throw new Error(`The relay answered ${response.status}`);
  return response.json();
}

// Reads a box and opens what's in it. Commands that don't open (sealed with another key) are skipped.
async function readBox(box, raw) {
  const state = raw.state ? await box.open(raw.state).catch(() => null) : null;
  const commands = [];
  for (const c of raw.commands ?? []) {
    const command = await box.open(c.blob).catch(() => null);
    if (command) commands.push({ ...command, seq: c.seq });
  }
  return { state, commands, macOnline: raw.macOnline, macSeenAt: raw.macSeenAt };
}

// MARK: Formatting

const clock = (seconds) => {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}`;
};
const longClock = (seconds) => `${clock(seconds)}:${String(Math.max(0, Math.floor(seconds)) % 60).padStart(2, "0")}`;
const timeOfDay = (ms) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const dayKey = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
const escape = (text) => String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const ICON = `<div class="icon"><img src="icon.svg" alt=""></div>`;
const MOON = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>`;
const OFFLINE = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>`;
const HOURGLASS = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 2h12M6 22h12M7 2c0 6 10 6 10 10S7 16 7 22M17 2c0 6-10 6-10 10s10 4 10 10"/></svg>`;
const SHARE = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12M7 8l5-5 5 5M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6"/></svg>`;

// MARK: Not paired

function showNotPaired({ title = "Clocked Remote", message = "Start and stop your timers from your phone." } = {}) {
  stopWatching();
  app.innerHTML = `
    <div class="intro">
      ${ICON}
      <h1>${escape(title)}</h1>
      <p>${escape(message)}</p>
      <ol>
        <li>Open Clocked on your Mac.</li>
        <li>Go to Preferences → Remote.</li>
        <li>Scan the code with your iPhone camera.</li>
      </ol>
    </div>`;
}

// MARK: Pairing

function phoneName() {
  const ua = navigator.userAgent;
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return "iPad";
  if (/iPhone/.test(ua)) return "iPhone";
  if (/Android/.test(ua)) return "Android phone";
  return "Browser";
}

async function startPairing(code) {
  let pairing, mac;
  try {
    pairing = await openBox(fromBase64url(code));
    const raw = await relay(pairing.url);
    mac = raw.state ? await pairing.open(raw.state) : null;
  } catch (error) {
    if (!(error instanceof Gone)) {
      showNotPaired({ title: "Couldn’t reach your Mac", message: "Check your connection, then scan the code again." });
      return;
    }
  }
  if (!mac) {
    showNotPaired({ title: "This code has expired", message: "Show a new one in Clocked on your Mac, then scan it." });
    return;
  }

  app.innerHTML = `
    <div class="intro">
      ${ICON}
      <h1>Pair with your Mac?</h1>
      <p>This phone will be able to start and stop Clocked’s timers on this Mac.</p>
      <div class="card">
        <div>Mac<span>${escape(mac.mac)}</span></div>
        <div>Companies<span>${mac.companies}</span></div>
      </div>
      <p class="problem" hidden></p>
    </div>
    <div class="actions">
      <button class="primary" id="pair">Pair</button><br>
      <button class="secondary" id="cancel">Cancel</button>
    </div>`;

  app.querySelector("#cancel").onclick = () => {
    history.replaceState(null, "", location.pathname + location.search + (savedSecret() ? `#d=${savedSecret()}` : ""));
    route();
  };
  app.querySelector("#pair").onclick = async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    button.textContent = "Pairing…";
    const secret = crypto.getRandomValues(new Uint8Array(32));
    try {
      await relay(`${pairing.url}/commands`, "POST", { blob: await pairing.seal({ type: "pair", key: base64(secret), name: phoneName() }) });
      const device = await openBox(secret);
      // Wait for the Mac to take the key and fill this phone's box.
      for (let i = 0; i < 30; i++) {
        const raw = await relay(device.url);
        if (raw.state) break;
        if (i === 29) throw new Error("Your Mac didn’t answer. Make sure Clocked is open, then try again.");
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      saveSecret(base64url(secret));
      showPaired();
    } catch (error) {
      button.disabled = false;
      button.textContent = "Pair";
      const problem = app.querySelector(".problem");
      problem.hidden = false;
      problem.textContent = error instanceof Gone ? "This code has expired. Show a new one on your Mac." : error.message;
    }
  };
}

function showPaired() {
  const standalone = navigator.standalone || matchMedia("(display-mode: standalone)").matches;
  app.innerHTML = `
    <div class="intro">
      ${ICON}
      <h1>Paired</h1>
      <p>Your timers are ready on this phone.</p>
      ${standalone ? "" : `<div class="tip">${SHARE}<span>To keep Clocked a tap away, tap Share, then <b>Add to Home Screen</b>.</span></div>`}
    </div>
    <div class="actions"><button class="primary" id="show">Show timers</button></div>`;
  app.querySelector("#show").onclick = route;
}

// MARK: Timers

let watch = null;

function stopWatching() {
  if (!watch) return;
  watch.stopped = true;
  clearInterval(watch.ticker);
  if (watch.onVisible) document.removeEventListener("visibilitychange", watch.onVisible);
  watch.socket?.close();
  watch = null;
}

async function showTimers(secret) {
  stopWatching();
  const box = await openBox(fromBase64url(secret));
  const current = (watch = { box, stopped: false, data: null, sending: [], retry: 1000 });

  const refresh = async () => {
    try {
      apply(await relay(box.url));
    } catch (error) {
      if (error instanceof Gone) unpaired();
    }
  };
  const apply = async (raw) => {
    if (current.stopped) return;
    current.data = await readBox(box, raw);
    render();
  };
  const unpaired = () => {
    localStorage.removeItem(STORAGE_KEY);
    history.replaceState(null, "", location.pathname + location.search);
    showNotPaired({ title: "This phone was unpaired", message: "To use it again, pair it from your Mac." });
  };
  const connect = () => {
    if (current.stopped) return;
    const socket = new WebSocket(`${box.url.replace(/^http/, "ws")}/ws?role=phone`);
    current.socket = socket;
    socket.onopen = () => (current.retry = 1000);
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.type === "box") apply(message);
    };
    socket.onclose = (event) => {
      if (current.stopped || current.socket !== socket) return;
      if (event.code === 4410) return unpaired();
      setTimeout(connect, current.retry);
      current.retry = Math.min(current.retry * 2, 30000);
    };
  };

  // iOS pauses the page in the background and drops its socket; catch up when it's back.
  current.onVisible = () => {
    if (document.visibilityState !== "visible" || current.stopped) return;
    refresh();
    if (!current.socket || current.socket.readyState > 1) connect();
  };
  document.addEventListener("visibilitychange", current.onVisible);

  current.ticker = setInterval(render, 1000);
  app.innerHTML = `<p class="empty">Loading…</p>`;
  await refresh();
  connect();

  // The Mac's companies with the starts and stops it hasn't applied yet laid over them.
  function companies() {
    const { state, commands } = current.data;
    const today = dayKey(new Date());
    const list = state.companies.map((c) => ({
      ...c,
      today: state.day === today ? c.today : 0,
      waiting: null,
    }));
    const pending = [...commands.filter((c) => c.seq > (state.applied ?? 0)), ...current.sending];
    for (const command of pending) {
      const company = list.find((c) => c.id === command.company);
      if (!company) continue;
      if (command.type === "start" && !company.running) {
        company.running = { session: null, start: command.at };
        company.waiting = `Started at ${timeOfDay(command.at)}`;
      } else if (command.type === "stop" && company.running) {
        company.today += Math.max(0, (command.at - Math.max(company.running.start, startOfToday())) / 1000);
        company.running = null;
        company.waiting = `Stopped at ${timeOfDay(command.at)}`;
      }
    }
    return list;
  }

  function render() {
    if (current.stopped || watch !== current) return;
    const data = current.data;
    if (!data) return;
    if (!data.state) {
      app.innerHTML = `<p class="empty">Waiting for your Mac…</p>`;
      return;
    }
    const { state, macOnline, macSeenAt } = data;
    const now = Date.now();
    const asleep = state.away === "asleep";
    const away = macSeenAt ? ` since ${timeOfDay(macSeenAt)}` : "";
    const list = companies();

    const rows = list.map((c) => {
      const running = c.running ? (now - c.running.start) / 1000 : 0;
      const total = c.today + (c.running ? (now - Math.max(c.running.start, startOfToday())) / 1000 : 0);
      const sub = c.waiting && !macOnline
        ? `<div class="sub waiting">${HOURGLASS}${c.waiting} · waiting for Mac</div>`
        : c.running
          ? `<div class="sub">Running ${longClock(running)} · since ${timeOfDay(c.running.start)}</div>`
          : `<div class="sub">${total ? "Stopped" : "Not started today"}</div>`;
      return `
        <div class="row${c.running ? " on" : ""}">
          <span class="dot" style="background:${colour(c.color)}"></span>
          <div class="text"><div class="name">${escape(c.name)}</div>${sub}</div>
          <span class="time">${clock(total)}</span>
          <button class="toggle" data-company="${c.id}">${c.running ? "Stop" : "Start"}</button>
        </div>`;
    }).join("");

    app.innerHTML = `
      ${macOnline ? "" : `
        <div class="banner">${asleep ? MOON : OFFLINE}
          <div>${asleep ? "Your Mac is asleep." : "Your Mac is offline."}<br>
          <span>Starts and stops still work. They’re applied at the time you tap, once your Mac is back.</span></div>
        </div>`}
      ${list.length ? `<div class="list">${rows}</div>` : `<p class="empty">Add a company in Clocked on your Mac.</p>`}
      <div class="mac"><span class="led${macOnline ? "" : " off"}"></span>${escape(state.mac)} · ${macOnline ? "online" : (asleep ? "asleep" : "offline") + away}</div>`;
  }

  app.onclick = async (event) => {
    const button = event.target.closest(".toggle");
    if (!button || current.stopped) return;
    const company = companies().find((c) => c.id === button.dataset.company);
    if (!company) return;
    const command = {
      id: crypto.randomUUID(),
      type: company.running ? "stop" : "start",
      company: company.id,
      session: company.running?.session ?? null,
      at: Date.now(),
    };
    // Shown straight away; the box's copy takes over once the relay has it.
    current.sending.push(command);
    render();
    try {
      await relay(`${box.url}/commands`, "POST", { blob: await box.seal(command) });
      await refresh();
    } catch (error) {
      if (error instanceof Gone) return unpaired();
      alert("Couldn’t reach Clocked’s relay. Check your connection and try again.");
    } finally {
      current.sending = current.sending.filter((c) => c !== command);
      render();
    }
  };
}

function startOfToday() {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

// MARK: Routing

function savedSecret() {
  return localStorage.getItem(STORAGE_KEY);
}

function saveSecret(secret) {
  localStorage.setItem(STORAGE_KEY, secret);
  // Kept after the # too: a page added to the Home Screen doesn't always share Safari's storage.
  history.replaceState(null, "", `${location.pathname}${location.search}#d=${secret}`);
}

function route() {
  stopWatching();
  app.onclick = null;
  const params = new URLSearchParams(location.hash.slice(1));
  if (params.get("p")) return startPairing(params.get("p"));
  const secret = params.get("d") ?? savedSecret();
  if (!secret) return showNotPaired();
  if (params.get("d") !== secret || savedSecret() !== secret) saveSecret(secret);
  showTimers(secret);
}

if (!crypto.subtle) {
  showNotPaired({ title: "Open this in Safari", message: "Clocked Remote needs a secure page to keep your timers private." });
} else {
  window.addEventListener("hashchange", route);
  route();
}
