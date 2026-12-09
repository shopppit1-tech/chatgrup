import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getAuth, signInAnonymously, GoogleAuthProvider, signInWithCredential,
  linkWithCredential, getRedirectResult, onAuthStateChanged, setPersistence,
  browserLocalPersistence, signOut
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  getDatabase, ref, push, set, get, onChildAdded, onValue,
  onDisconnect, query, limitToLast
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-database.js";

const $ = (id) => document.getElementById(id);
const cfg = window.RUANG_CHAT_FIREBASE || {};
const configured = cfg.apiKey && cfg.databaseURL && cfg.projectId;
const APP_VERSION = "1.1.4";

/* 1.1.4: tinggi aplikasi mengikuti visualViewport. Saat keyboard HP
   terbuka, area pesan menyusut tetapi header tetap di atas dan pesan
   terakhir tetap terlihat di atas kolom ketik — halaman tidak lagi
   melompat/tergeser ke bawah sendiri sampai chat tidak kelihatan. */
function scrollMessagesToBottom(smooth) {
  const box = $("messages");
  if (!box) return;
  box.scrollTo({ top: box.scrollHeight, behavior: smooth ? "smooth" : "auto" });
}
function fitViewport() {
  const vv = window.visualViewport;
  const h = vv ? vv.height : window.innerHeight;
  document.documentElement.style.setProperty("--app-height", h + "px");
  // Bila browser sempat menggeser visual viewport (pan ke kolom ketik),
  // ikuti offset-nya agar header tetap menempel di atas layar terlihat.
  document.body.style.top = (vv ? vv.offsetTop : 0) + "px";
  if (!$("chat").hidden && document.activeElement === $("msgInput")) {
    scrollMessagesToBottom(false);
  }
}
if (window.visualViewport) {
  window.visualViewport.addEventListener("resize", fitViewport);
  window.visualViewport.addEventListener("scroll", fitViewport);
}
window.addEventListener("resize", fitViewport);
window.addEventListener("orientationchange", () => setTimeout(fitViewport, 50));
fitViewport();

const NAME_COLORS = ["#b45309", "#1d4ed8", "#be185d", "#047857", "#7c3aed", "#c2410c", "#0e7490", "#a21caf"];
const colorFor = (name) => {
  let h = 0;
  for (const c of String(name || "?")) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return NAME_COLORS[h % NAME_COLORS.length];
};
const fmtTime = (ts) =>
  new Date(ts).toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" }).replace(":", ".");
const initials = (name) =>
  String(name || "CG").trim().split(/\s+/).slice(0, 2).map((w) => (w[0] || "").toUpperCase()).join("") || "CG";
const randomCode = () => {
  const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let s = "";
  const buf = new Uint8Array(10);
  crypto.getRandomValues(buf);
  for (const b of buf) s += chars[b % chars.length];
  return s;
};
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const linkify = (s) => esc(s)
  .replace(/(https?:\/\/[^\s<]+|www\.[^\s<]+)/g, (m) => {
    const href = m.startsWith("www.") ? "https://" + m : m;
    return `<a href="${href}" target="_blank" rel="noopener noreferrer">${m}</a>`;
  })
  .replace(/\n/g, "<br>");

// Nama tamu otomatis versi lama ("Anggota 1234") bukan identitas sungguhan.
const isAutoGuestName = (n) => /^Anggota \d{4}$/.test(String(n || "").trim());

/* ---------------- Identitas: satu sumber kebenaran ----------------
   - Masuk Google  -> nama, foto, email dari akun Google. Selalu menang.
   - Belum Google  -> nama tamu yang diisi sendiri.
   Tidak ada label ganda: seseorang adalah Admin grup ini, Anggota, atau Tamu. */
let db = null, auth = null, uid = null;
let googleUser = null; // { name, email, photo }
let roomCode = null, groupName = "", ownerUid = null, ownerEmail = "";
let presenceRef = null, typingTimer = null, lastTypingSent = 0;
let onlineCount = 0, typingNames = [];
let roomListeners = [];
let deletingRoom = false; // true saat admin sendiri sedang menghapus grup

const guestName = () => {
  const n = ($("myName").value || localStorage.getItem("ruangchat_name") || "").trim().slice(0, 30);
  if (isAutoGuestName(n)) return "";
  // Nama akun Google yang tersimpan versi lama bukan nama tamu:
  // jangan tampil "Nama Google · Tamu" setelah sesi Google berakhir.
  if (!googleUser && n && n === localStorage.getItem("ruangchat_google_name")) return "";
  return n;
};
const myName = () => (googleUser ? googleUser.name : guestName());
const isAdmin = () => (!!uid && !!ownerUid && uid === ownerUid) ||
  (!!googleUser && !!ownerEmail && googleUser.email === ownerEmail);
// Grup tersimpan WAJIB terikat identitas. Simpanan lama
// "ruangchat_groups" tidak terikat akun sehingga bocor antar-akun di
// HP yang sama; entri lama hanya jadi kandidat dan tidak pernah
// ditampilkan sebelum server membuktikan akun saat ini pemilik atau
// anggota tercatat grup itu (lihat renderMyGroups).
const identityKey = () => googleUser && googleUser.email
  ? "google:" + googleUser.email.toLowerCase()
  : uid ? "guest:" + uid : null;
let verifiedGroups = []; // hasil verifikasi server, hanya untuk identitas saat ini
let verifiedIdentityKey = null;
let myGroupsSeq = 0;
let lastIdentityKey = null, lastUid = null;
function readGroupStore() {
  try {
    const v = JSON.parse(localStorage.getItem("ruangchat_groups_v2") || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}
function boundGroups(key = identityKey()) {
  if (!key) return [];
  const list = readGroupStore()[key];
  return Array.isArray(list) ? list.filter((g) => g && g.code) : [];
}
function saveBoundGroups(list, key = identityKey()) {
  if (!key) return;
  const store = readGroupStore();
  store[key] = list.slice(0, 20);
  localStorage.setItem("ruangchat_groups_v2", JSON.stringify(store));
}
function legacyGroups() {
  try {
    const v = JSON.parse(localStorage.getItem("ruangchat_groups") || "[]");
    return Array.isArray(v) ? v.filter((g) => g && g.code) : [];
  } catch { return []; }
}
function saveLegacyGroups(list) {
  if (list.length) localStorage.setItem("ruangchat_groups", JSON.stringify(list.slice(0, 20)));
  else localStorage.removeItem("ruangchat_groups");
}
// Grup terakhir juga terikat identitas: ganti akun tidak boleh
// otomatis masuk grup akun sebelumnya.
function boundRoom() {
  const key = identityKey();
  if (!key) return null;
  try {
    const v = JSON.parse(localStorage.getItem("ruangchat_room_v2") || "{}");
    return v && v.key === key && v.code ? v.code : null;
  } catch { return null; }
}
function saveBoundRoom(code) {
  const key = identityKey();
  if (key && code) localStorage.setItem("ruangchat_room_v2", JSON.stringify({ key, code }));
}
function clearBoundRoom(code) {
  try {
    const v = JSON.parse(localStorage.getItem("ruangchat_room_v2") || "{}");
    if (!code || v.code === code) localStorage.removeItem("ruangchat_room_v2");
  } catch { localStorage.removeItem("ruangchat_room_v2"); }
  localStorage.removeItem("ruangchat_room"); // simpanan lama tak terikat akun
}
const canDeleteRoom = () => isAdmin();
const roleLabel = () => {
  if (!roomCode) return googleUser ? "Masuk dengan Google" : "Tamu";
  if (isAdmin()) return "Admin grup ini";
  return googleUser ? "Anggota grup" : "Tamu di grup ini";
};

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

/* ---------------- Loading berputar, posisi pas di tengah ---------------- */
let loadingCount = 0;
function showLoading(text = "Memuat…") {
  loadingCount++;
  $("loadingText").textContent = text;
  $("loadingOverlay").hidden = false;
}
function hideLoading() {
  loadingCount = Math.max(0, loadingCount - 1);
  if (!loadingCount) $("loadingOverlay").hidden = true;
}
let googleLoading = false;
function setGoogleLoading(on) {
  googleLoading = on;
  for (const id of ["googleBtn", "settingsGoogleBtn"]) {
    const btn = $(id);
    if (!btn) continue;
    if (on) {
      if (!btn.dataset.label) btn.dataset.label = btn.innerHTML;
      btn.disabled = true;
      btn.classList.add("is-loading");
      btn.innerHTML = '<span class="spinner" aria-hidden="true"></span><span>Membuka pilihan akun…</span>';
    } else {
      btn.disabled = false;
      btn.classList.remove("is-loading");
      if (btn.dataset.label) btn.innerHTML = btn.dataset.label;
    }
  }
}

/* ---------------- Auth: tunggu sesi tersimpan selesai dimuat ----------------
   Bug lama: masuk grup otomatis berjalan sebelum sesi Google termuat,
   lalu signInAnonymously menimpa sesi Google dan pengguna jadi "tamu". */
let authReadyResolve;
const authReady = new Promise((res) => (authReadyResolve = res));
let authSettled = false;

// Terapkan pengguna auth ke state + UI SEKARANG juga. Dipakai listener
// onAuthStateChanged DAN hasil login Google secara eksplisit, supaya
// login langsung tampil berhasil di layar yang sama tanpa tutup-buka
// aplikasi (bug 1.0.9: finishGoogleSignIn/mergeGuestIntoGoogle yang
// dipanggil callback login tidak pernah didefinisikan, jadi setelah
// sesi Google sebenarnya tersimpan, callback melempar ReferenceError,
// tampil "belum berhasil", dan identitas baru berubah saat dibuka lagi).
function applyAuthUser(user) {
  uid = user ? user.uid : null;
  googleUser = user && !user.isAnonymous
    ? {
        name: (user.displayName || (user.email || "Pengguna Google").split("@")[0]).slice(0, 30),
        email: user.email || "",
        photo: user.photoURL || ""
      }
    : null;
  if (googleUser) {
    localStorage.setItem("ruangchat_google_name", googleUser.name);
    if (localStorage.getItem("ruangchat_name") === googleUser.name) {
      localStorage.removeItem("ruangchat_name");
    }
    if ($("myName").value.trim() === googleUser.name) $("myName").value = "";
  }
  const key = identityKey();
  if (key !== lastIdentityKey) {
    // Tamu yang ditautkan ke Google (uid sama): daftar grup tamu itu
    // pindah ke identitas Google-nya. Akun lain tidak mewarisi apa pun.
    if (lastIdentityKey && lastUid && uid === lastUid && key && key.startsWith("google:")) {
      const prev = boundGroups(lastIdentityKey);
      if (prev.length) {
        const merged = [...boundGroups(key)];
        for (const g of prev) if (!merged.some((x) => x.code === g.code)) merged.push(g);
        saveBoundGroups(merged, key);
        const store = readGroupStore(); delete store[lastIdentityKey];
        localStorage.setItem("ruangchat_groups_v2", JSON.stringify(store));
      }
    }
    verifiedGroups = []; verifiedIdentityKey = null;
    lastIdentityKey = key; lastUid = uid;
    renderMyGroups();
  }
  renderIdentity(); // kartu profil, tombol Google, Buat Grup, header, pengaturan
  if (roomCode && uid) syncMemberAndPresence();
  return googleUser;
}

if (configured) {
  const app = initializeApp(cfg);
  auth = getAuth(app);
  db = getDatabase(app);
  setPersistence(auth, browserLocalPersistence).catch(() => {});
  onAuthStateChanged(auth, (user) => {
    applyAuthUser(user);
    if (!authSettled) { authSettled = true; authReadyResolve(user); }
  });
} else {
  authReadyResolve(null);
}

async function ensureAuth() {
  if (!configured) throw new Error("Aplikasi belum terhubung ke server chat. Coba lagi nanti.");
  await authReady; // jangan pernah membuat sesi tamu sebelum sesi tersimpan diketahui
  if (auth.currentUser) { uid = auth.currentUser.uid; return uid; }
  const cred = await signInAnonymously(auth);
  uid = cred.user.uid;
  return uid;
}

/* ---------------- Tampilan identitas (layar awal, header, pengaturan) ---------------- */
function avatarHTML(name, photo, cls = "avatar") {
  return photo
    ? `<img class="${cls} avatar-img" src="${esc(photo)}" alt="" referrerpolicy="no-referrer">`
    : `<div class="${cls}">${esc(initials(name))}</div>`;
}

function renderIdentity() {
  const name = myName();
  // Layar awal: kartu identitas bila sudah masuk Google, tombol masuk bila belum.
  const card = $("identityCard");
  if (googleUser) {
    card.hidden = false;
    card.innerHTML =
      avatarHTML(googleUser.name, googleUser.photo) +
      `<span class="header-text"><span class="identity-name">${esc(googleUser.name)}</span>` +
      `<span class="identity-sub">${esc(googleUser.email || "Masuk dengan Google")}</span>` +
      `<span class="identity-hint">Ketuk untuk profil &amp; grup saya</span></span>` +
      `<span class="identity-chevron">›</span>`;
    $("googleBtn").hidden = true;
    $("nameField").hidden = true;
  } else if (guestName()) {
    card.hidden = false;
    card.innerHTML =
      avatarHTML(guestName(), "") +
      `<span class="header-text"><span class="identity-name">${esc(guestName())}</span>` +
      `<span class="identity-sub">Tamu</span>` +
      `<span class="identity-hint">Ketuk untuk profil &amp; grup saya</span></span>` +
      `<span class="identity-chevron">›</span>`;
    $("googleBtn").hidden = false;
    $("nameField").hidden = true;
  } else {
    card.hidden = true;
    card.innerHTML = "";
    $("googleBtn").hidden = false;
    $("nameField").hidden = false;
    if (isAutoGuestName($("myName").value)) $("myName").value = "";
  }
  // Tamu tidak bisa membuat grup: kolom buat grup hanya untuk akun Google.
  $("createBox").hidden = !googleUser;
  $("createDivider").hidden = !googleUser;
  $("guestCreateBox").hidden = !!googleUser;
  updateHeaderSub();
  if (!$("settingsOverlay").hidden) renderSettings();
}

function updateHeaderSub() {
  if (!roomCode) return;
  const name = myName();
  $("groupSub").textContent =
    `${name ? name + " · " : ""}${roleLabel()} · ${onlineCount} online`;
  const bar = $("typingBar");
  const others = typingNames.filter((n) => n !== name);
  if (others.length) {
    bar.hidden = false;
    bar.innerHTML = `✍️ <b>${esc(others.join(", "))}</b> sedang mengetik<span class="dots"><span></span><span></span><span></span></span>`;
  } else bar.hidden = true;
}

/* ---------------- Anggota & kehadiran ---------------- */
async function syncMemberAndPresence() {
  if (!roomCode || !uid || !db) return;
  const name = myName();
  if (!name) return;
  try {
    const snap = await get(ref(db, `rooms/${roomCode}/members/${uid}`));
    const prev = snap.val() || {};
    await set(ref(db, `rooms/${roomCode}/members/${uid}`), {
      name, joinedAt: prev.joinedAt || Date.now(), lastSeen: Date.now()
    });
  } catch {}
  presenceRef = ref(db, `rooms/${roomCode}/presence/${uid}`);
  set(presenceRef, { name, online: true, typing: false, lastSeen: Date.now() }).catch(() => {});
  onDisconnect(presenceRef)
    .set({ name, online: false, typing: false, lastSeen: Date.now() })
    .catch(() => {});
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

// Pengunjung link grup langsung masuk chat: bila belum punya nama dan
// belum masuk Google, beri nama tamu otomatis (bisa diganti di Profil).
function ensureGuestName() {
  let name = guestName();
  if (!name) {
    name = "Tamu " + Math.floor(1000 + Math.random() * 9000);
    localStorage.setItem("ruangchat_name", name);
    $("myName").value = name;
  }
  return name;
}

function requireName() {
  if (googleUser) return googleUser.name;
  const name = ensureGuestName();
  localStorage.setItem("ruangchat_name", name);
  return name;
}

// Hapus grup dari simpanan identitas saat ini (+ kandidat lama).
function forgetGroup(code) {
  const key = identityKey();
  if (key) saveBoundGroups(boundGroups(key).filter((g) => g.code !== code), key);
  saveLegacyGroups(legacyGroups().filter((g) => g.code !== code));
  verifiedGroups = verifiedGroups.filter((g) => g.code !== code);
  clearBoundRoom(code);
  document.querySelectorAll(`#myGroups .my-group-row[data-code="${code}"]`)
    .forEach((el) => el.remove());
}

// Kembali ke layar awal dengan pemberitahuan yang tampil setelah muat ulang.
function goHomeWithNotice(msg) {
  try { sessionStorage.setItem("ruangchat_notice", msg); } catch {}
  location.href = location.pathname;
}

async function createRoom() {
  showError("");
  if (!googleUser) {
    showError("Tamu tidak bisa membuat grup. Masuk dengan Google dulu untuk membuat grup.");
    startGoogleSignIn();
    return;
  }
  const name = requireName(); if (!name) return;
  const group = $("groupName").value.trim().slice(0, 50) || "Grup Chat";
  $("createBtn").disabled = true;
  showLoading("Membuat grup…");
  try {
    await ensureAuth();
    const code = randomCode();
    const meta = { name: group, owner: uid, createdAt: Date.now() };
    if (googleUser && googleUser.email) meta.ownerEmail = googleUser.email;
    await set(ref(db, `rooms/${code}/meta`), meta);
    ownerUid = uid; ownerEmail = meta.ownerEmail || "";
    enterRoom(code, group);
    toast("Grup dibuat! Ketuk 🔗 untuk bagikan link.");
  } catch (e) {
    showError(e.message || "Gagal membuat grup.");
  } finally {
    $("createBtn").disabled = false;
    hideLoading();
  }
}

async function joinRoom(code) {
  showError("");
  const name = requireName(); if (!name) return false;
  if (!code) { showError("Kode / link grup tidak dikenali."); return false; }
  $("joinBtn").disabled = true;
  showLoading("Masuk grup…");
  try {
    await ensureAuth();
    const snap = await get(ref(db, `rooms/${code}/meta`));
    if (!snap.exists()) {
      // Grup sudah dihapus admin atau link salah: bersihkan simpanan lokal
      // agar grup yang sudah hilang tidak muncul lagi di "Grup saya".
      forgetGroup(code);
      showError("Grup tidak ditemukan atau sudah dihapus oleh admin.");
      return "missing";
    }
    ownerUid = snap.val().owner || null;
    ownerEmail = snap.val().ownerEmail || "";
    enterRoom(code, snap.val().name || "Grup Chat");
    claimLegacyGroup(code, snap.val()).catch(() => {});
    return true;
  } catch (e) {
    showError(e.message || "Gagal gabung grup.");
    return false;
  } finally {
    $("joinBtn").disabled = false;
    hideLoading();
  }
}

// Lengkapi ownerEmail hanya bila server membuktikan uid saat ini
// memang pemilik grup. Grup lama tanpa ownerEmail TIDAK boleh diklaim
// hanya karena tersimpan di HP ini — itu yang membuat akun lain bisa
// melihat/menghapus grup orang.
async function claimLegacyGroup(code, meta) {
  if (!googleUser || !googleUser.email || !uid) return false;
  if (meta && meta.ownerEmail) return meta.ownerEmail.toLowerCase() === googleUser.email.toLowerCase();
  if (meta && meta.owner === uid) {
    await set(ref(db, `rooms/${code}/meta/ownerEmail`), googleUser.email).catch(() => {});
    if (code === roomCode) ownerEmail = googleUser.email;
    return true;
  }
  return false;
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
  const adminBadge = msg.uid && msg.uid === ownerUid ? ` <span class="badge">Admin</span>` : "";
  div.innerHTML =
    (mine ? "" : `<div class="sender" style="color:${colorFor(msg.name)}">${esc(msg.name)}${adminBadge}</div>`) +
    body +
    `<div class="meta">${fmtTime(msg.ts)}${mine ? " ✓✓" : ""}` +
    (isAdmin() ? `<button class="pin-btn" title="Pin pesan ini di atas">📌</button>` : "") +
    `</div>`;
  const pinBtn = div.querySelector(".pin-btn");
  if (pinBtn) pinBtn.addEventListener("click", () => pinMessage(msg, msgId));
  const box = $("messages");
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 160;
  box.appendChild(div);
  // Pesan sendiri / sedang di bawah: gulir halus di dalam area pesan
  // saja agar pesan terakhir terlihat; halaman tidak ikut melompat.
  if (mine || nearBottom) scrollMessagesToBottom(true);
  const img = div.querySelector("img.chat-img");
  if (img && (mine || nearBottom)) img.addEventListener("load", () => scrollMessagesToBottom(false));
}

async function pinMessage(msg, msgId) {
  try {
    await set(ref(db, `rooms/${roomCode}/pinned`), {
      msgId: msgId || "", name: msg.name,
      text: msg.text || ("📄 " + (msg.fileName || "file")),
      ts: msg.ts, by: myName()
    });
    toast("Pesan dipin di atas 📌");
  } catch { toast("Gagal memin pesan."); }
}

function enterRoom(code, group) {
  if (roomCode === code) { updateHeaderSub(); return; }
  roomListeners.forEach((off) => { try { off(); } catch {} });
  roomListeners = [];
  roomCode = code; groupName = group;
  saveBoundRoom(code);
  localStorage.removeItem("ruangchat_room");
  try {
    const key = identityKey();
    if (key) {
      const mine = boundGroups(key).filter((g) => g.code !== code);
      mine.unshift({ code, name: group, owner: isAdmin(), lastActive: Date.now() });
      saveBoundGroups(mine, key);
    }
  } catch {}
  history.replaceState(null, "", "?room=" + code);
  $("home").hidden = true;
  $("chat").hidden = false;
  $("membersPanel").hidden = true;
  $("groupTitle").textContent = group;
  $("groupAvatar").textContent = initials(group);
  $("messages").innerHTML =
    `<div class="system-msg">Kamu masuk sebagai <b>${esc(myName())}</b> (${esc(roleLabel().toLowerCase())}). Bagikan link grup lewat tombol 🔗 di atas.</div>`;
  updateHeaderSub();
  syncMemberAndPresence();

  roomListeners.push(onValue(ref(db, `rooms/${code}/presence`), (snap) => {
    const val = snap.val() || {};
    const people = Object.values(val).filter((p) => p.online);
    onlineCount = people.length;
    typingNames = people.filter((p) => p.typing).map((p) => p.name);
    updateHeaderSub();
  }));

  // Bila admin menghapus grup, anggota yang sedang di dalam ikut keluar
  // dengan pemberitahuan jelas, bukan layar kosong.
  roomListeners.push(onValue(ref(db, `rooms/${code}/meta`), (snap) => {
    if (snap.exists() || deletingRoom || roomCode !== code) return;
    forgetGroup(code);
    goHomeWithNotice(`Grup "${group}" sudah dihapus oleh admin.`);
  }));

  const msgs = query(ref(db, `rooms/${code}/messages`), limitToLast(200));
  roomListeners.push(onChildAdded(msgs, (snap) => addBubble(snap.val(), snap.key)));

  roomListeners.push(onValue(ref(db, `rooms/${code}/pinned`), (snap) => {
    const bar = $("pinnedBar");
    const p = snap.val();
    if (!p) { bar.hidden = true; return; }
    bar.hidden = false;
    bar.innerHTML = `📌 <b>${esc(p.name)}:</b> ${esc(p.text)}` +
      (isAdmin() ? ` <button class="pin-btn" id="unpinBtn" title="Lepas pin">✕</button>` : "");
    bar.onclick = () => {
      const el = document.getElementById("msg-" + p.msgId);
      if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
    };
    const unpin = document.getElementById("unpinBtn");
    if (unpin) unpin.onclick = async (e) => {
      e.stopPropagation();
      await set(ref(db, `rooms/${code}/pinned`), null).catch(() => {});
    };
  }));
  // Tidak autofocus: keyboard tidak langsung terbuka/menggeser tampilan
  // saat masuk grup; header dan pesan terlihat dulu di atas.
  fitViewport();
  scrollMessagesToBottom(false);
}

// Keluar grup TIDAK mengeluarkan akun Google.
function leaveRoom() {
  if (presenceRef && uid) {
    set(presenceRef, { name: myName(), online: false, typing: false, lastSeen: Date.now() }).catch(() => {});
  }
  clearBoundRoom(roomCode);
  location.href = location.pathname;
}

async function signOutGoogle() {
  if (presenceRef && uid && roomCode) {
    await set(presenceRef, { name: myName(), online: false, typing: false, lastSeen: Date.now() }).catch(() => {});
  }
  const googleName = googleUser ? googleUser.name : "";
  try { window.google?.accounts?.id?.disableAutoSelect(); } catch {}
  try { await signOut(auth); } catch {}
  googleUser = null;
  localStorage.removeItem("ruangchat_google_name");
  if (googleName && localStorage.getItem("ruangchat_name") === googleName) {
    localStorage.removeItem("ruangchat_name");
  }
  clearBoundRoom(roomCode);
  verifiedGroups = []; verifiedIdentityKey = null;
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

/* ---------------- Daftar anggota ---------------- */
$("membersBtn").addEventListener("click", () => {
  const panel = $("membersPanel");
  if (!panel.hidden) { panel.hidden = true; return; }
  panel.hidden = false;
  panel.innerHTML = "<h3>👥 Anggota grup</h3><p class='members-note'>Memuat…</p>";
  Promise.all([
    get(ref(db, `rooms/${roomCode}/members`)),
    get(ref(db, `rooms/${roomCode}/presence`))
  ]).then(([mSnap, pSnap]) => {
    const members = mSnap.val() || {};
    const presence = pSnap.val() || {};
    // Identitas sendiri selalu tampil dengan nama terbaru, bukan catatan lama.
    if (uid && myName()) {
      members[uid] = { ...(members[uid] || {}), name: myName(), lastSeen: Date.now() };
    }
    const rows = Object.entries(members)
      .sort((a, b) => {
        const rank = ([id]) => (id === ownerUid ? 0 : presence[id]?.online ? 1 : 2);
        return rank(a) - rank(b) || (a[1].joinedAt || 0) - (b[1].joinedAt || 0);
      })
      .map(([id, m]) => {
        const online = !!(presence[id] && presence[id].online);
        const when = m.lastSeen
          ? new Date(m.lastSeen).toLocaleString("id-ID", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
          : "-";
        const badges =
          (id === ownerUid ? `<span class="badge">Admin</span>` : "") +
          (id === uid ? `<span class="badge badge-you">Kamu</span>` : "");
        return `<div class="member">${avatarHTML(m.name, id === uid && googleUser ? googleUser.photo : "", "avatar avatar-sm")}` +
          `<div class="header-text"><div class="member-name">${esc(m.name)} ${badges}</div>` +
          `<div class="member-sub">${online ? "Online" : "Terakhir terlihat " + esc(when)}</div></div>` +
          `<span class="${online ? "dot" : "off"}">●</span></div>`;
      }).join("");
    panel.innerHTML = `<h3>👥 Anggota grup (${Object.keys(members).length})</h3>` +
      (rows || "<p class='members-note'>Belum ada anggota tercatat.</p>") +
      (canDeleteRoom()
        ? `<button id="membersDeleteBtn" class="members-delete" type="button">🗑️ Hapus Grup Ini</button>`
        : "");
    const delBtn = document.getElementById("membersDeleteBtn");
    if (delBtn) delBtn.addEventListener("click", () => openDeleteConfirm());
  }).catch(() => { panel.innerHTML = "<h3>👥 Anggota grup</h3><p class='members-note'>Gagal memuat anggota.</p>"; });
});

/* ---------------- Masuk dengan Google ----------------
   Popup Google langsung dari chatgrup.my.id (lihat startGoogleSignIn),
   tanpa halaman firebaseapp.com. */
// Popup pilihan akun dibuka LANGSUNG oleh Google dari chatgrup.my.id
// (Google Identity Services), bukan lewat halaman authDomain Firebase,
// sehingga layar masuk menampilkan ChatGrup/chatgrup.my.id — bukan
// alamat firebaseapp.com. Token Google lalu ditukar jadi sesi Firebase;
// tamu ditautkan (linkWithCredential) agar uid/status admin tetap sama.
// Akun Google sudah pernah dipakai di perangkat lain sehingga sesi tamu
// tidak bisa ditautkan: masuk sebagai akun Google itu, lalu bersihkan
// catatan tamu lama di grup yang sedang dibuka (sebisanya).
async function mergeGuestIntoGoogle(credential, oldUid) {
  const cred = await signInWithCredential(auth, credential);
  applyAuthUser(cred.user);
  if (oldUid && oldUid !== cred.user.uid && roomCode) {
    await set(ref(db, `rooms/${roomCode}/presence/${oldUid}`), null).catch(() => {});
    await set(ref(db, `rooms/${roomCode}/members/${oldUid}`), null).catch(() => {});
  }
  return cred.user;
}

// Selesai login Google: identitas langsung berubah di layar yang sama —
// kartu profil nama+email, tombol Masuk Google hilang, Buat Grup tampil,
// header/daftar anggota/pengaturan diperbarui, spinner berhenti.
async function finishGoogleSignIn() {
  const user = auth.currentUser;
  if (!user || user.isAnonymous) throw new Error("no-google-user");
  applyAuthUser(user);
  if (roomCode) {
    try {
      const snap = await get(ref(db, `rooms/${roomCode}/meta`));
      if (snap.exists()) {
        ownerUid = snap.val().owner || ownerUid;
        ownerEmail = snap.val().ownerEmail || ownerEmail;
        await claimLegacyGroup(roomCode, snap.val()).catch(() => {});
      }
    } catch {}
    await syncMemberAndPresence().catch(() => {});
    updateHeaderSub();
    // Daftar anggota yang sedang terbuka dimuat ulang dengan nama/badge baru.
    if (!$("membersPanel").hidden) {
      $("membersPanel").hidden = true;
      $("membersBtn").click();
    }
  }
  renderIdentity();
  renderMyGroups();
  if (!$("settingsOverlay").hidden) renderSettings();
  setGoogleLoading(false);
  toast("Masuk dengan Google berhasil.");
}

// Tukar kredensial Google (ID token One Tap atau access token popup
// cadangan) jadi sesi Firebase; tamu ditautkan agar uid/admin tetap.
async function handleGoogleCredential(credential, current, oldUid) {
  try {
    if (oldUid) await linkWithCredential(current, credential);
    else await signInWithCredential(auth, credential);
  } catch (e) {
    const code = e && e.code || "";
    if (code === "auth/credential-already-in-use" || code === "auth/email-already-in-use") {
      await mergeGuestIntoGoogle(credential, oldUid);
    } else throw e;
  }
  await finishGoogleSignIn();
}

// Jalur cadangan: popup pilihan akun Google dari chatgrup.my.id.
// Hanya dipakai bila One Tap/FedCM benar-benar tidak tampil di
// perangkat ini. Di TWA popup ini membuka Custom Tab sehingga alamat
// accounts.google.com terlihat — karena itu bukan jalur utama lagi.
function startGooglePopupFallback(current, oldUid, done) {
  if (!window.google?.accounts?.oauth2) {
    done();
    toast("Tombol Google belum termuat, coba ketuk lagi sebentar.");
    return;
  }
  const client = google.accounts.oauth2.initTokenClient({
    client_id: cfg.googleClientId,
    scope: "openid email profile",
    prompt: "select_account",
    callback: async (resp) => {
      try {
        if (!resp || !resp.access_token) throw new Error("no-token");
        await handleGoogleCredential(
          GoogleAuthProvider.credential(null, resp.access_token), current, oldUid);
      } catch (e) {
        toast("Login Google belum berhasil. Coba ketuk lagi.");
      } finally { done(); }
    },
    error_callback: (err) => {
      done();
      const type = err && err.type || "";
      if (type === "popup_closed") toast("Login dibatalkan. Ketuk lagi bila mau masuk.");
      else if (type === "popup_failed_to_open") toast("Popup Google terblokir browser. Izinkan popup lalu ketuk lagi.");
      else toast("Login Google belum berhasil. Coba ketuk lagi.");
    }
  });
  client.requestAccessToken({ prompt: "select_account" });
}

function startGoogleSignIn() {
  showError("");
  if (googleLoading) return;
  if (!configured) { toast("Server belum terhubung, coba lagi sebentar."); return; }
  if (location.protocol !== "https:" && location.hostname !== "localhost") {
    toast("Masuk dengan Google butuh koneksi aman (HTTPS).");
    return;
  }
  if (!window.google || !google.accounts) {
    toast("Tombol Google belum termuat, coba ketuk lagi sebentar.");
    return;
  }
  setGoogleLoading(true);
  const current = auth.currentUser;
  const oldUid = current && current.isAnonymous ? current.uid : null;
  let settled = false;
  const done = () => { if (!settled) { settled = true; setGoogleLoading(false); } };

  // Jalur utama: One Tap / FedCM — lembar pilihan akun tampil di dalam
  // aplikasi, tanpa bilah alamat web. ID token ditukar jadi sesi
  // Firebase lewat handleGoogleCredential.
  if (google.accounts.id) {
    let fellBack = false;
    const fallback = () => {
      if (fellBack || settled) return;
      fellBack = true;
      startGooglePopupFallback(current, oldUid, done);
    };
    try {
      google.accounts.id.initialize({
        client_id: cfg.googleClientId,
        callback: async (resp) => {
          try {
            if (!resp || !resp.credential) throw new Error("no-credential");
            await handleGoogleCredential(
              GoogleAuthProvider.credential(resp.credential), current, oldUid);
          } catch (e) {
            toast("Login Google belum berhasil. Coba ketuk lagi.");
          } finally { done(); }
        },
        // Akun yang sudah pernah masuk di perangkat ini dipilih otomatis
        // bila cocok; keluar akun menonaktifkannya (disableAutoSelect).
        auto_select: true,
        cancel_on_tap_outside: false,
        use_fedcm_for_prompt: true,
        itp_support: true
      });
      google.accounts.id.prompt((notification) => {
        if (!notification) return;
        // Prompt tidak bisa tampil (perangkat/browser tidak mendukung,
        // cooldown, tidak ada sesi Google): pakai popup cadangan.
        if (notification.isNotDisplayed() || notification.isSkippedMoment()) {
          fallback();
        } else if (notification.isDismissedMoment()) {
          const reason = notification.getDismissedReason && notification.getDismissedReason();
          // credential_returned = login berhasil, callback yang menangani.
          if (reason !== "credential_returned" && !settled) {
            done();
            toast("Login dibatalkan. Ketuk lagi bila mau masuk.");
          }
        }
      });
      return;
    } catch (e) {
      fallback();
      return;
    }
  }
  startGooglePopupFallback(current, oldUid, done);
}
$("googleBtn").addEventListener("click", startGoogleSignIn);
$("identityCard").addEventListener("click", openSettings);

/* ---------------- Pengaturan (gerigi) ---------------- */
function renderSettings() {
  const name = myName() || "Pengguna ChatGrup";
  $("settingsAvatarWrap").innerHTML =
    avatarHTML(name, googleUser ? googleUser.photo : "");
  $("settingsName").textContent = name;
  $("settingsSub").textContent = googleUser
    ? `${roleLabel()} · ${googleUser.email || "Masuk dengan Google"}`
    : roomCode
      ? "Tamu di grup ini · masuk Google agar nama & foto tersimpan"
      : "Tamu · masuk Google agar nama & foto tersimpan";
  $("settingsGoogleBtn").hidden = !!googleUser;
  $("renameBox").hidden = !!googleUser;
  if (!googleUser && document.activeElement !== $("settingsNameInput")) {
    $("settingsNameInput").value = guestName();
  }
  $("leaveGroupBtn").hidden = !roomCode;
  // Hapus Grup hanya untuk admin/pembuat grup; anggota biasa tidak melihatnya.
  $("deleteGroupBox").hidden = !(roomCode && canDeleteRoom());
  $("signOutBtn").hidden = !googleUser;
  $("settingsVersion").textContent = "ChatGrup versi " + APP_VERSION;
}
function openSettings() { renderSettings(); renderMyGroups(); $("settingsOverlay").hidden = false; }
function closeSettings() { $("settingsOverlay").hidden = true; }
$("settingsBtn").addEventListener("click", openSettings);
$("homeSettingsBtn").addEventListener("click", openSettings);
$("settingsCloseBtn").addEventListener("click", closeSettings);
$("settingsOverlay").addEventListener("click", (e) => {
  if (e.target === $("settingsOverlay")) closeSettings();
});
$("settingsGoogleBtn").addEventListener("click", () => { closeSettings(); startGoogleSignIn(); });
$("saveNameBtn").addEventListener("click", () => {
  const name = $("settingsNameInput").value.trim().slice(0, 30);
  if (!name) { toast("Nama tidak boleh kosong."); return; }
  localStorage.setItem("ruangchat_name", name);
  $("myName").value = name;
  renderIdentity();
  if (roomCode) syncMemberAndPresence();
  toast("Nama diganti jadi " + name);
});
$("leaveGroupBtn").addEventListener("click", leaveRoom);
$("signOutBtn").addEventListener("click", signOutGoogle);

/* ---------------- Hapus grup (khusus admin/pembuat grup) ---------------- */
let pendingDelete = null; // { code, name } grup yang akan dihapus
function openDeleteConfirm(code, name) {
  // Tanpa argumen = grup yang sedang dibuka (harus admin);
  // dengan kode = dari daftar "Grup saya" (kepemilikan dicek ulang ke server).
  const verified = code
    ? verifiedGroups.find((g) => g.code === code && g.owner)
    : null;
  const target = code
    ? verified ? { code, name: verified.name || name || "Grup Chat" } : null
    : roomCode && canDeleteRoom()
      ? { code: roomCode, name: groupName }
      : null;
  if (!target) return;
  pendingDelete = target;
  closeSettings();
  $("deleteError").hidden = true;
  $("deleteText").innerHTML =
    `Grup <b>${esc(target.name)}</b> (kode ${esc(target.code)}) akan dihapus <b>permanen</b>. ` +
    `Semua pesan, foto/file, anggota, dan link grup ini akan hilang ` +
    `dan tidak bisa dikembalikan. Anggota lain tidak bisa masuk lagi.`;
  $("deleteConfirmBtn").disabled = false;
  $("deleteConfirmBtn").textContent = "Hapus Permanen";
  $("deleteOverlay").hidden = false;
}
function closeDeleteConfirm() { $("deleteOverlay").hidden = true; pendingDelete = null; openSettings(); }
$("deleteGroupBtn").addEventListener("click", () => openDeleteConfirm());
$("deleteCancelBtn").addEventListener("click", closeDeleteConfirm);
$("deleteOverlay").addEventListener("click", (e) => {
  if (e.target === $("deleteOverlay")) closeDeleteConfirm();
});
$("deleteConfirmBtn").addEventListener("click", deleteGroup);

async function deleteGroup() {
  if (!pendingDelete || deletingRoom) return;
  const { code, name } = pendingDelete;
  const inThisRoom = code === roomCode;
  const btn = $("deleteConfirmBtn");
  btn.disabled = true;
  btn.textContent = "Menghapus…";
  deletingRoom = true;
  try {
    await ensureAuth();
    // Cek ulang ke server: hanya pemilik grup yang boleh menghapus.
    const snap = await get(ref(db, `rooms/${code}/meta`));
    if (!snap.exists()) throw new Error("Grup sudah tidak ada.");
    const meta = snap.val();
    const mineByEmail = googleUser && meta.ownerEmail &&
      meta.ownerEmail.toLowerCase() === googleUser.email.toLowerCase();
    if (meta.owner !== uid && !mineByEmail) {
      throw new Error("Grup ini dibuat dengan akun lain, jadi hanya admin pembuatnya yang bisa menghapus. Masuk dengan akun Google pembuat grup, lalu coba lagi.");
    }
    try {
      // Cara utama: hapus seluruh node grup sekaligus (meta, pesan,
      // anggota, kehadiran, pin, metadata file) — diizinkan aturan
      // database hanya untuk pemilik grup.
      await set(ref(db, `rooms/${code}`), null);
    } catch (e) {
      if (!/permission/i.test(e.message || e.code || "")) throw e;
      // Cadangan bila aturan lama masih terpasang di server: hapus
      // bagian yang boleh dihapus pemilik, meta paling akhir agar
      // link grup langsung mati dan anggota mendapat pesan jelas.
      await set(ref(db, `rooms/${code}/pinned`), null).catch(() => {});
      await set(ref(db, `rooms/${code}/presence/${uid}`), null).catch(() => {});
      await set(ref(db, `rooms/${code}/members/${uid}`), null).catch(() => {});
      await set(ref(db, `rooms/${code}/meta`), null);
    }
    forgetGroup(code);
    pendingDelete = null;
    if (inThisRoom) {
      goHomeWithNotice(`Grup "${name}" sudah dihapus permanen.`);
    } else {
      deletingRoom = false;
      $("deleteOverlay").hidden = true;
      openSettings();
      showError(`Grup "${name}" sudah dihapus permanen.`);
      toast(`Grup "${name}" sudah dihapus.`);
    }
  } catch (e) {
    deletingRoom = false;
    btn.disabled = false;
    btn.textContent = "Hapus Permanen";
    // Dialog tetap terbuka dan alasan gagal tampil di dalamnya,
    // bukan toast yang bisa tertutup layar lain.
    const err = $("deleteError");
    err.textContent = e.message || "Gagal menghapus grup, coba lagi.";
    err.hidden = false;
  }
}

/* ---------------- Kirim pesan & file ---------------- */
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
    await ensureAuth();
    await push(ref(db, `rooms/${roomCode}/messages`), {
      name: myName(), text: "", uid, ts: Date.now(),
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
    await ensureAuth();
    await push(ref(db, `rooms/${roomCode}/messages`),
      { name: myName(), text, uid, ts: Date.now() });
  } catch {
    toast("Pesan gagal terkirim, coba lagi.");
    $("msgInput").value = text;
  }
  // Tetap di kolom ketik tanpa menggeser halaman; pesan baru terlihat
  // di area chat di atas kolom ketik.
  $("msgInput").focus({ preventScroll: true });
  fitViewport();
  scrollMessagesToBottom(true);
});

function setTyping(typing) {
  if (!presenceRef || !myName()) return;
  const now = Date.now();
  if (typing && now - lastTypingSent < 800) return;
  lastTypingSent = now;
  set(presenceRef, { name: myName(), online: true, typing, lastSeen: now }).catch(() => {});
}
$("msgInput").addEventListener("focus", () => {
  fitViewport();
  setTimeout(() => { fitViewport(); scrollMessagesToBottom(false); }, 120);
  setTimeout(() => { fitViewport(); scrollMessagesToBottom(false); }, 350);
});
$("msgInput").addEventListener("input", () => {
  setTyping(true);
  clearTimeout(typingTimer);
  typingTimer = setTimeout(() => setTyping(false), 1800);
});

$("createBtn").addEventListener("click", createRoom);
$("joinBtn").addEventListener("click", () => joinRoom(parseRoomInput($("joinCode").value)));
$("backBtn").addEventListener("click", leaveRoom);
$("shareBtn").addEventListener("click", shareLink);
$("myName").addEventListener("input", () => {
  const n = guestName();
  if (n) localStorage.setItem("ruangchat_name", n);
});
$("myName").addEventListener("change", renderIdentity);

/* ---------------- Daftar "Grup saya" ----------------
   Privasi: daftar hanya berisi grup yang server buktikan dibuat akun
   yang sedang masuk (meta.owner/ownerEmail) atau yang ia gabung
   sebagai anggota tercatat (members/<uid>). Kandidat dari simpanan
   lokal — terikat identitas maupun simpanan lama tak terikat — tidak
   pernah ditampilkan sebelum lolos verifikasi itu. Ganti akun =
   daftar ikut ganti; akun baru tidak mewarisi daftar akun sebelumnya.
   Tombol Hapus hanya untuk pemilik sebenarnya. */
async function renderMyGroups() {
  const box = $("myGroups");
  if (!box) return;
  const seq = ++myGroupsSeq;
  if (!configured) { box.innerHTML = ""; return; }
  box.innerHTML = '<p class="my-groups-empty">Memeriksa grup saya…</p>';
  let key, snapUid, snapEmail;
  try {
    await ensureAuth();
    key = identityKey(); snapUid = uid;
    snapEmail = googleUser && googleUser.email ? googleUser.email.toLowerCase() : "";
  } catch {
    if (seq === myGroupsSeq) box.innerHTML = '<p class="my-groups-empty">Belum ada grup tersimpan untuk akun ini.</p>';
    return;
  }
  if (seq !== myGroupsSeq || !key) return;
  // Anggota yang sedang di dalam grup tercatat dulu sebelum diverifikasi.
  if (roomCode) await syncMemberAndPresence().catch(() => {});
  if (seq !== myGroupsSeq || identityKey() !== key) return;

  const bound = boundGroups(key);
  const legacy = legacyGroups();
  const candidates = [];
  const seen = new Set();
  for (const g of bound) if (!seen.has(g.code)) { seen.add(g.code); candidates.push({ ...g, origin: "bound" }); }
  for (const g of legacy) if (!seen.has(g.code)) { seen.add(g.code); candidates.push({ ...g, origin: "legacy" }); }

  const results = await Promise.all(candidates.map(async (g) => {
    try {
      const [metaSnap, memSnap] = await Promise.all([
        get(ref(db, `rooms/${g.code}/meta`)),
        get(ref(db, `rooms/${g.code}/members`))
      ]);
      if (!metaSnap.exists()) return { code: g.code, origin: g.origin, status: "missing" };
      const meta = metaSnap.val() || {};
      const members = memSnap.val() || {};
      const owner = (!!snapUid && meta.owner === snapUid) ||
        (!!snapEmail && !!meta.ownerEmail && meta.ownerEmail.toLowerCase() === snapEmail);
      const member = !!members[snapUid];
      if (!owner && !member) return { code: g.code, origin: g.origin, status: "hidden" };
      return {
        code: g.code, origin: g.origin, status: "verified",
        name: meta.name || g.name || "Grup Chat", owner,
        count: Object.keys(members).length, lastActive: g.lastActive || 0
      };
    } catch {
      return { code: g.code, origin: g.origin, status: "error", name: g.name, owner: false, lastActive: g.lastActive || 0 };
    }
  }));
  if (seq !== myGroupsSeq || identityKey() !== key) return; // akun berganti di tengah jalan

  const verified = results.filter((r) => r.status === "verified");
  verifiedGroups = verified;
  verifiedIdentityKey = key;
  // Simpan hanya yang terbukti untuk akun ini. Kandidat terikat yang
  // gagal jaringan dipertahankan untuk dicoba lagi (tetap tidak
  // ditampilkan); yang terbukti bukan milik/anggota dibersihkan.
  saveBoundGroups([
    ...verified.map(({ code, name, owner, lastActive }) => ({ code, name, owner, lastActive })),
    ...results.filter((r) => r.status === "error" && r.origin === "bound")
      .map(({ code, name, lastActive }) => ({ code, name, owner: false, lastActive }))
  ], key);
  // Kandidat lama yang terbukti milik akun ini sudah pindah ke simpanan
  // terikat; yang grupnya hilang dibersihkan. Yang belum terbukti
  // dibiarkan sebagai kandidat tak terlihat — bisa jadi milik akun
  // lain di HP ini dan baru tampil bila akun itu masuk dan terbukti.
  saveLegacyGroups(legacy.filter((g) => {
    const r = results.find((x) => x.code === g.code);
    return r && r.origin === "legacy" && (r.status === "hidden" || r.status === "error");
  }));

  if (!verified.length) {
    box.innerHTML = '<p class="my-groups-empty">Belum ada grup untuk akun ini. Buat grup atau gabung lewat link yang diberikan kepadamu.</p>';
    return;
  }
  box.innerHTML = verified.map((g) =>
    `<div class="my-group-row" data-code="${esc(g.code)}">` +
    `<button class="my-group" data-code="${esc(g.code)}" type="button">` +
    `<span class="avatar">${esc(initials(g.name))}</span>` +
    `<span class="my-group-text"><span class="my-group-name">${esc(g.name)}</span>` +
    `<span class="my-group-sub">Kode ${esc(g.code)} · ${g.owner ? "Admin" : "Anggota"} · ${g.count} anggota</span></span>` +
    `</button>` +
    (g.owner
      ? `<button class="my-group-menu" data-del="${esc(g.code)}" data-name="${esc(g.name)}" type="button" title="Hapus grup ini" aria-label="Hapus grup ${esc(g.name)}">🗑️ Hapus</button>`
      : "") +
    `</div>`
  ).join("");
}

// Delegasi klik daftar "Grup saya": tombol ⋮ hapus dan entri masuk grup.
$("myGroups").addEventListener("click", (e) => {
  const del = e.target.closest("[data-del]");
  if (del) {
    e.preventDefault(); e.stopPropagation();
    openDeleteConfirm(del.dataset.del, del.dataset.name);
    return;
  }
  const entry = e.target.closest(".my-group");
  if (entry && verifiedGroups.some((g) => g.code === entry.dataset.code)) {
    closeSettings(); joinRoom(entry.dataset.code);
  }
});

/* ---------------- Mulai: tunggu sesi, baru masuk grup ---------------- */
(async function init() {
  // Pemberitahuan setelah grup dihapus (oleh sendiri atau oleh admin).
  try {
    const notice = sessionStorage.getItem("ruangchat_notice");
    if (notice) {
      sessionStorage.removeItem("ruangchat_notice");
      showError(notice);
    }
  } catch {}
  const saved = localStorage.getItem("ruangchat_name") || "";
  const savedIsGoogleName = saved && saved === localStorage.getItem("ruangchat_google_name");
  $("myName").value = isAutoGuestName(saved) || savedIsGoogleName ? "" : saved;
  if (isAutoGuestName(saved) || savedIsGoogleName) localStorage.removeItem("ruangchat_name");

  const urlRoom = parseRoomInput(location.search);
  // Layar awal disembunyikan sampai sesi tersimpan selesai dimuat,
  // supaya akun Google tidak berkedip tampil sebagai Tamu dulu.
  $("home").style.visibility = "hidden";
  showLoading(urlRoom ? "Masuk grup…" : "Memuat…");
  try {
    // Hasil login Google cara redirect (cadangan bila popup diblokir).
    if (configured) {
      const result = await getRedirectResult(auth).catch(() => null);
      if (result && result.user && !result.user.isAnonymous) {
        setTimeout(() => toast("Masuk dengan Google berhasil."), 300);
      }
    }
    await authReady;
    renderIdentity();
    renderMyGroups();
    const targetRoom = urlRoom || boundRoom();
    if (!targetRoom) { $("home").style.visibility = ""; return; }
  $("joinCode").value = targetRoom;
  // Klik link grup = langsung masuk ruang chat, tanpa halaman utama
  // dan tanpa form nama. Tamu baru diberi nama otomatis.
    const ok = await joinRoom(targetRoom);
    if (ok !== true) $("home").style.visibility = "";
  } finally {
    hideLoading();
  }
})();

/* ---------------- PWA ---------------- */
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
