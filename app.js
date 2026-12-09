import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import { getAuth, signInAnonymously, GoogleAuthProvider, signInWithCredential, onAuthStateChanged, setPersistence, browserLocalPersistence, signOut } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  getDatabase, ref, push, set, get, onChildAdded, onValue,
  onDisconnect, serverTimestamp, query, limitToLast
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-database.js";

const $ = (id) => document.getElementById(id);
const cfg = window.RUANG_CHAT_FIREBASE || {};
const configured = cfg.apiKey && cfg.databaseURL && cfg.projectId;

const NAME_COLORS = ["#b45309", "#1d4ed8", "#be185d", "#047857", "#7c3aed", "#c2410c", "#0e7490", "#a21caf"];
const colorFor = (name) => {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return NAME_COLORS[h % NAME_COLORS.length];
};
const fmtTime = (ts) =>
  new Date(ts).toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" }).replace(":", ".");
const initials = (name) =>
  name.trim().split(/\s+/).slice(0, 2).map((w) => w[0].toUpperCase()).join("") || "RC";
const randomCode = () => {
  const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let s = "";
  const buf = new Uint8Array(10);
  crypto.getRandomValues(buf);
  for (const b of buf) s += chars[b % chars.length];
  return s;
};
const linkify = (s) => esc(s)
  .replace(/(https?:\/\/[^\s<]+|www\.[^\s<]+)/g, (m) => {
    const href = m.startsWith("www.") ? "https://" + m : m;
    return `<a href="${href}" target="_blank" rel="noopener noreferrer">${m}</a>`;
  })
  .replace(/\n/g, "<br>");
const esc = (s) => s.replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

let db, auth, uid;
let roomCode = null, myName = "", groupName = "";
let presenceRef = null, typingTimer = null, lastTypingSent = 0;
let onlineNames = [], typingNames = [];
let isAdmin = false;
let googleEmail = "";

function showError(msg) {
  const el = $("homeError");
  el.textContent = msg;
  el.hidden = !msg;
}
function toast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.hidden = false;
  setTimeout(() => (el.hidden = true), 2600);
}

async function ensureAuth() {
  if (uid) return uid;
  if (!configured) throw new Error("Aplikasi belum terhubung ke server chat. Coba lagi nanti.");
  const app = initializeApp(cfg);
  auth = getAuth(app);
  await setPersistence(auth, browserLocalPersistence).catch(() => {});
  db = getDatabase(app);
  if (auth.currentUser) { uid = auth.currentUser.uid; return uid; }
  const cred = await signInAnonymously(auth);
  uid = cred.user.uid;
  return uid;
}

function roomLink(code) {
  return location.origin + location.pathname + "?room=" + code;
}
function parseRoomInput(raw) {
  const s = (raw || "").trim();
  const m = s.match(/[?&]room=([A-Za-z0-9_-]+)/);
  if (m) return m[1].toUpperCase();
  if (/^[A-Za-z0-9_-]{4,32}$/.test(s)) return s.toUpperCase();
  return null;
}

function requireName() {
  const name = $("myName").value.trim().slice(0, 30);
  if (!name) { showError("Isi nama kamu dulu ya."); $("myName").focus(); return null; }
  localStorage.setItem("ruangchat_name", name);
  return name;
}

async function createRoom() {
  showError("");
  const name = requireName(); if (!name) return;
  const group = $("groupName").value.trim().slice(0, 50) || "Grup Chat";
  $("createBtn").disabled = true;
  try {
    await ensureAuth();
    const code = randomCode();
    await set(ref(db, `rooms/${code}/meta`), { name: group, owner: uid, createdAt: Date.now() });
    isAdmin = true;
    enterRoom(code, name, group);
    toast("Grup dibuat! Ketuk 🔗 untuk bagikan link.");
  } catch (e) {
    showError(e.message || "Gagal membuat grup.");
  } finally {
    $("createBtn").disabled = false;
  }
}

async function joinRoom(code) {
  showError("");
  const name = requireName(); if (!name) return;
  if (!code) { showError("Kode / link grup tidak dikenali."); return; }
  $("joinBtn").disabled = true;
  try {
    await ensureAuth();
    const snap = await get(ref(db, `rooms/${code}/meta`));
    if (!snap.exists()) { showError("Grup tidak ditemukan. Periksa lagi link/kodenya."); return; }
    isAdmin = snap.val().owner === uid;
    enterRoom(code, name, snap.val().name || "Grup Chat");
  } catch (e) {
    showError(e.message || "Gagal gabung grup.");
  } finally {
    $("joinBtn").disabled = false;
  }
}

function updateSub() {
  const others = typingNames.filter((n) => n !== myName);
  let sub = `${onlineNames.length} online`;
  if (others.length === 1) sub += ` · ${others[0]} sedang mengetik…`;
  else if (others.length > 1) sub += ` · ${others.length} orang sedang mengetik…`;
  $("groupSub").textContent = sub;
  const bar = $("typingBar");
  if (others.length) {
    bar.hidden = false;
    bar.innerHTML = `✍️ <b>${esc(others.join(", "))}</b> sedang mengetik<span class="dots"><span></span><span></span><span></span></span>`;
  } else bar.hidden = true;
}

function addBubble(msg, msgId) {
  const mine = msg.uid === uid;
  const div = document.createElement("div");
  div.className = "bubble " + (mine ? "mine" : "theirs");
  if (msgId) div.id = "msg-" + msgId;
  let body = "";
  if (msg.fileData && (msg.fileType || "").startsWith("image/")) {
    body += `<img class="chat-img" src="${msg.fileData}" alt="${esc(msg.fileName || "foto")}">`;
  } else if (msg.fileData) {
    body += `<a class="file-link" href="${msg.fileData}" download="${esc(msg.fileName || "file")}">📄 ${esc(msg.fileName || "Unduh file")}</a>`;
  }
  if (msg.text) body += `<div>${linkify(msg.text)}</div>`;
  div.innerHTML =
    (mine ? "" : `<div class="sender" style="color:${colorFor(msg.name)}">${esc(msg.name)}</div>`) +
    body +
    `<div class="meta">${fmtTime(msg.ts)}${mine ? " ✓✓" : ""}` +
    (isAdmin ? `<button class="pin-btn" title="Pin pesan ini di atas">📌</button>` : "") +
    `</div>`;
  const pinBtn = div.querySelector(".pin-btn");
  if (pinBtn) pinBtn.addEventListener("click", () => pinMessage(msg, msgId));
  $("messages").appendChild(div);
  $("messages").scrollTop = $("messages").scrollHeight;
}

async function pinMessage(msg, msgId) {
  try {
    await set(ref(db, `rooms/${roomCode}/pinned`), {
      msgId: msgId || "", name: msg.name,
      text: msg.text || ("📄 " + (msg.fileName || "file")),
      ts: msg.ts, by: myName
    });
    toast("Pesan dipin di atas 📌");
  } catch { toast("Gagal memin pesan."); }
}

function enterRoom(code, name, group) {
  roomCode = code; myName = name; groupName = group;
  localStorage.setItem("ruangchat_room", code);
  localStorage.setItem("ruangchat_name", name);
  try {
    const mine = JSON.parse(localStorage.getItem("ruangchat_groups") || "[]")
      .filter((g) => g.code !== code);
    mine.unshift({ code, name: group });
    localStorage.setItem("ruangchat_groups", JSON.stringify(mine.slice(0, 20)));
  } catch {}
  history.replaceState(null, "", "?room=" + code);
  $("home").hidden = true;
  $("chat").hidden = false;
  $("groupTitle").textContent = group;
  $("groupAvatar").textContent = initials(group);
  $("messages").innerHTML =
    `<div class="system-msg">Kamu masuk sebagai <b>${esc(name)}</b>. Bagikan link grup lewat tombol 🔗 di atas.</div>`;
  $("msgInput").focus();

  // Catat anggota (untuk admin: siapa yang gabung/chat)
  get(ref(db, `rooms/${code}/members/${uid}`)).then((snap) => {
    const prev = snap.val() || {};
    set(ref(db, `rooms/${code}/members/${uid}`), {
      name: myName, joinedAt: prev.joinedAt || Date.now(), lastSeen: Date.now()
    }).catch(() => {});
  }).catch(() => {});

  // Presence + mengetik
  presenceRef = ref(db, `rooms/${code}/presence/${uid}`);
  const presenceData = (typing) => ({ name: myName, online: true, typing, lastSeen: Date.now() });
  set(presenceRef, presenceData(false));
  onDisconnect(presenceRef).set({ name: myName, online: false, typing: false, lastSeen: Date.now() });
  onValue(ref(db, `rooms/${code}/presence`), (snap) => {
    const val = snap.val() || {};
    const people = Object.values(val).filter((p) => p.online);
    onlineNames = people.map((p) => p.name);
    typingNames = people.filter((p) => p.typing).map((p) => p.name);
    updateSub();
  });

  // Riwayat + pesan baru (200 terakhir)
  const msgs = query(ref(db, `rooms/${code}/messages`), limitToLast(200));
  onChildAdded(msgs, (snap) => addBubble(snap.val(), snap.key));
  onValue(ref(db, `rooms/${code}/pinned`), (snap) => {
    const bar = $("pinnedBar");
    const p = snap.val();
    if (!p) { bar.hidden = true; return; }
    bar.hidden = false;
    bar.innerHTML = `📌 <b>${esc(p.name)}:</b> ${esc(p.text)}` +
      (isAdmin ? ` <button class="pin-btn" id="unpinBtn" title="Lepas pin">✕</button>` : "");
    bar.onclick = () => {
      const el = document.getElementById("msg-" + p.msgId);
      if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
    };
    const unpin = document.getElementById("unpinBtn");
    if (unpin) unpin.onclick = async (e) => {
      e.stopPropagation();
      await set(ref(db, `rooms/${code}/pinned`), null).catch(() => {});
    };
  });
}

function leaveRoom() {
  if (presenceRef) set(presenceRef, { name: myName, online: false, typing: false, lastSeen: Date.now() });
  localStorage.removeItem("ruangchat_room");
  location.href = location.pathname;
}

async function shareLink() {
  const link = roomLink(roomCode);
  const text = `Gabung grup "${groupName}" di ChatGrup:`;
  if (navigator.share) {
    try { await navigator.share({ title: groupName, text, url: link }); return; }
    catch (e) { if (e.name === "AbortError") return; }
  }
  try {
    await navigator.clipboard.writeText(link);
    toast("Link grup disalin: " + link);
  } catch {
    prompt("Salin link grup ini:", link);
  }
}

$("membersBtn").addEventListener("click", () => {
  const panel = $("membersPanel");
  if (!panel.hidden) { panel.hidden = true; return; }
  panel.hidden = false;
  panel.innerHTML = "<h3>👥 Anggota grup</h3>Memuat…";
  Promise.all([
    get(ref(db, `rooms/${roomCode}/members`)),
    get(ref(db, `rooms/${roomCode}/presence`))
  ]).then(([mSnap, pSnap]) => {
    const members = mSnap.val() || {};
    const presence = pSnap.val() || {};
    const rows = Object.entries(members)
      .sort((a, b) => (a[1].joinedAt || 0) - (b[1].joinedAt || 0))
      .map(([id, m]) => {
        const online = presence[id] && presence[id].online;
        const when = m.lastSeen ? new Date(m.lastSeen).toLocaleString("id-ID") : "-";
        return `<div class="member"><span><span class="${online ? "dot" : "off"}">●</span> ${esc(m.name)}</span><span class="off">${online ? "online" : "terakhir " + when}</span></div>`;
      }).join("");
    panel.innerHTML = `<h3>👥 Anggota grup (${Object.keys(members).length})</h3>` + (rows || "Belum ada anggota tercatat.");
  }).catch(() => { panel.innerHTML = "Gagal memuat anggota."; });
});

$("googleBtn").addEventListener("click", async () => {
  try {
    if (!configured) throw new Error("Server belum terhubung.");
    if (location.protocol !== "https:") {
      showError("Login Google butuh HTTPS. Sertifikat chatgrup.my.id masih diterbitkan, coba lagi nanti.");
      return;
    }
    if (!auth) { const app = initializeApp(cfg); auth = getAuth(app); db = getDatabase(app); }
    if (!window.google || !google.accounts) throw new Error("Tombol Google belum termuat, coba lagi.");
    google.accounts.id.initialize({
      client_id: "657693373316-h542pdjjlmu0agql4l95bmsb8sfnijf4.apps.googleusercontent.com",
      callback: async (resp) => {
        try {
          const cred = await signInWithCredential(auth, GoogleAuthProvider.credential(resp.credential));
          uid = cred.user.uid;
          googleEmail = cred.user.email || "";
          const st = $("googleStatus");
          st.hidden = false;
          st.textContent = "✅ Masuk sebagai admin: " + (cred.user.email || cred.user.displayName || "");
          if (cred.user.displayName && !$("myName").value) $("myName").value = cred.user.displayName.slice(0, 30);
          toast("Login Google berhasil, sesi admin tersimpan.");
        } catch (e) { showError("Login Google gagal: " + (e.message || e.code || "")); }
      }
    });
    google.accounts.id.prompt((n) => {
      if (n.isNotDisplayed() || n.isSkippedMoment()) {
        showError("Pilihan akun Google tidak tampil. Coba lagi, atau izinkan popup/cookie pihak ketiga.");
      }
    });
  } catch (e) {
    showError("Login Google gagal: " + (e.message || e.code || ""));
  }
});

// Sesi Google yang tersimpan: admin tidak hilang walau keluar/masuk lagi
if (configured) {
  const app = initializeApp(cfg);
  auth = getAuth(app); db = getDatabase(app);
  setPersistence(auth, browserLocalPersistence).catch(() => {});
  onAuthStateChanged(auth, (user) => {
    if (user && !user.isAnonymous) {
      uid = user.uid;
      googleEmail = user.email || "";
      const st = $("googleStatus");
      st.hidden = false;
      st.textContent = "✅ Admin: " + (user.email || user.displayName || "");
      $("googleBtn").textContent = "🔐 Admin sudah masuk Google";
    }
  });
}

$("createBtn").addEventListener("click", createRoom);
$("joinBtn").addEventListener("click", () => joinRoom(parseRoomInput($("joinCode").value)));
$("backBtn").addEventListener("click", leaveRoom);
$("shareBtn").addEventListener("click", shareLink);
// ---------- Pengaturan (gerigi) ----------
function openSettings() {
  const name = myName || $("myName").value.trim() || localStorage.getItem("ruangchat_name") || "";
  $("settingsName").textContent = name || "Pengguna ChatGrup";
  $("settingsAvatar").textContent = initials(name || "ChatGrup");
  $("settingsSub").textContent = googleEmail
    ? "Admin · " + googleEmail
    : (roomCode ? "Anggota grup " + (groupName || "") : "Chat grup lewat link");
  $("logoutBtn").textContent = roomCode ? "Keluar dari Grup" : "Keluar";
  $("settingsOverlay").hidden = false;
}
function closeSettings() { $("settingsOverlay").hidden = true; }
$("settingsBtn").addEventListener("click", openSettings);
$("homeSettingsBtn").addEventListener("click", openSettings);
$("settingsCloseBtn").addEventListener("click", closeSettings);
$("settingsOverlay").addEventListener("click", (e) => {
  if (e.target === $("settingsOverlay")) closeSettings();
});
$("logoutBtn").addEventListener("click", async () => {
  if (roomCode) { leaveRoom(); return; }
  try { if (auth && auth.currentUser && !auth.currentUser.isAnonymous) await signOut(auth); } catch {}
  googleEmail = "";
  location.href = location.pathname;
});


$("attachBtn").addEventListener("click", () => $("fileInput").click());
$("fileInput").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file || !roomCode) return;
  if (file.size > 2 * 1024 * 1024) { toast("File maksimal 2 MB."); return; }
  toast("Mengunggah file…");
  const dataUrl = await new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = rej;
    r.readAsDataURL(file);
  }).catch(() => null);
  if (!dataUrl) { toast("File gagal dibaca."); return; }
  try {
    await push(ref(db, `rooms/${roomCode}/messages`), {
      name: myName, text: "", uid, ts: Date.now(),
      fileName: file.name.slice(0, 100), fileType: file.type.slice(0, 60),
      fileData: dataUrl
    });
  } catch { toast("Unggah file gagal, coba lagi."); }
});

$("sendForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = $("msgInput").value.trim().slice(0, 1000);
  if (!text || !roomCode) return;
  $("msgInput").value = "";
  setTyping(false);
  try {
    await push(ref(db, `rooms/${roomCode}/messages`),
      { name: myName, text, uid, ts: Date.now() });
  } catch {
    toast("Pesan gagal terkirim, coba lagi.");
    $("msgInput").value = text;
  }
  $("msgInput").focus();
});

function setTyping(typing) {
  if (!presenceRef) return;
  const now = Date.now();
  if (typing && now - lastTypingSent < 800) return;
  lastTypingSent = now;
  set(presenceRef, { name: myName, online: true, typing, lastSeen: now });
}
$("msgInput").addEventListener("input", () => {
  setTyping(true);
  clearTimeout(typingTimer);
  typingTimer = setTimeout(() => setTyping(false), 1800);
});

// Daftar grup saya di halaman depan
try {
  const mine = JSON.parse(localStorage.getItem("ruangchat_groups") || "[]");
  if (mine.length) {
    $("myGroups").innerHTML = '<label>Grup saya — ketuk untuk masuk lagi</label>' +
      mine.map((g) =>
        `<button class="my-group" data-code="${esc(g.code)}"><span class="avatar">${initials(g.name)}</span>${esc(g.name)}</button>`
      ).join("");
    $("myGroups").querySelectorAll(".my-group").forEach((btn) =>
      btn.addEventListener("click", () => joinRoom(btn.dataset.code)));
  }
} catch {}

// Nama tersimpan + link room langsung
$("myName").value = localStorage.getItem("ruangchat_name") || "";
const urlRoom = parseRoomInput(location.search) || localStorage.getItem("ruangchat_room");
if (urlRoom) {
  $("home").style.visibility = "hidden";
  $("joinCode").value = urlRoom;
  if (!$("myName").value) {
    $("myName").value = "Anggota " + Math.floor(1000 + Math.random() * 9000);
  }
  joinRoom(urlRoom).then(() => { $("home").style.visibility = ""; });
}

// PWA: service worker + tombol instal
if ("serviceWorker" in navigator) {
  window.addEventListener("load", async () => {
    try {
      const reg = await navigator.serviceWorker.register("sw.js");
      reg.update();
      setInterval(() => reg.update(), 60000);
    } catch {}
  });
  let refreshing = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (refreshing) return;
    refreshing = true;
    location.reload();
  });
}
let deferredInstall = null;
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredInstall = e;
  const btn = document.getElementById("installBtn");
  if (btn) btn.hidden = false;
});
document.addEventListener("click", async (e) => {
  if (e.target && e.target.id === "installBtn" && deferredInstall) {
    deferredInstall.prompt();
    await deferredInstall.userChoice;
    deferredInstall = null;
    e.target.hidden = true;
  }
});
