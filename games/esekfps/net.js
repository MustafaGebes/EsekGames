/* Eşek Arena FPS - istemci ağ katmanı, lobi arayüzü, uzak oyuncular, kalite kontrolü */
(function () {
    "use strict";

    const $ = (id) => document.getElementById(id);
    const WS_URL = (location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/games/esekfps/ws";
    const SHEETS = ["menu", "servers", "create", "loading", "pause", "settings", "result"];

    let ws = null;
    let wsReady = false;
    let stateTimer = 0;
    let banner = null;
    let resultUntil = 0;
    let chatting = false;
    let autoEnterTimer = 0;
    let hadLock = false;
    let outbox = [];

    const S = {
        me: null,
        lobby: null,
        list: [],
        remotes: new Map(),
        chat: [],
        joined: false,
        inGame: false,
        ctrl: "pc",
        quality: "auto",
        cfg: { max: 2, mode: "time", limit: 5 }
    };

    const ARENA = () => window.ARENA;

    function escapeHtml(s) {
        return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    }

    /* ---------- ekran yönetimi ---------- */

    function sheet(id) {
        for (const k of SHEETS) {
            const el = $(k);
            if (el) el.hidden = k !== id;
        }
    }

    function toast(txt) {
        const el = $("feed");
        if (!el) return;
        const d = document.createElement("div");
        d.textContent = txt;
        el.appendChild(d);
        setTimeout(() => d.remove(), 5000);
        while (el.children.length > 5) el.firstElementChild.remove();
    }

    function setBanner(title, ms, note) {
        banner = title ? { title, until: ms > 0 ? performance.now() + ms : 0, note: note || "" } : null;
        const el = $("banner");
        if (!el) return;
        el.hidden = !banner;
        if (banner) el.innerHTML = "<span>" + escapeHtml(title) + "</span><small></small>";
    }

    function updateBanner() {
        if (!banner) return;
        const el = $("banner");
        const sm = el.querySelector("small");
        if (!banner.until) {
            if (sm) sm.textContent = banner.note;
            return;
        }
        const left = Math.max(0, Math.ceil((banner.until - performance.now()) / 1000));
        if (sm) sm.textContent = (banner.note ? banner.note + " • " : "") + left + " saniye";
        if (left <= 0) setBanner(null);
    }

    /* ---------- bağlantı ---------- */

    function send(msg) {
        if (ws && ws.readyState === 1) {
            try {
                ws.send(JSON.stringify(msg));
            } catch (e) {}
            return;
        }
        // Bağlantı henüz kurulmadıysa isteği kaybetme: açılınca sırayla gönder.
        if (ws && ws.readyState === 0) {
            outbox.push(msg);
            if (outbox.length > 24) outbox.shift();
        }
    }

    function connect() {
        if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
        try {
            ws = new WebSocket(WS_URL);
        } catch (e) {
            wsReady = false;
            renderList();
            return;
        }
        ws.onopen = function () {
            wsReady = true;
            send({ t: "browse" });
            const q = outbox;
            outbox = [];
            for (const m of q) send(m);
            renderList();
        };
        ws.onmessage = function (ev) {
            let m;
            try {
                m = JSON.parse(ev.data);
            } catch (e) {
                return;
            }
            handle(m);
        };
        ws.onclose = function () {
            wsReady = false;
            outbox = [];
            if (S.joined) {
                leaveLobby(false);
                toast("Sunucu bağlantısı koptu");
            }
            renderList();
        };
        ws.onerror = function () {
            wsReady = false;
            renderList();
        };
    }

    /* ---------- gelen mesajlar ---------- */

    function handle(m) {
        switch (m.t) {
            case "lobbies":
                S.list = Array.isArray(m.list) ? m.list : [];
                if (!$("servers").hidden) renderList();
                break;
            case "joined":
                S.me = m.you;
                S.lobby = m.lobby;
                S.joined = true;
                showLoading();
                break;
            case "lobby":
                S.lobby = m.lobby;
                renderScoreboard();
                renderMatchbar();
                renderPauseInfo();
                if (S.lobby.state === "waiting" && S.joined) {
                    hideResult();
                    setBanner("RAKİP BEKLENİYOR", 0, "Lobi " + S.lobby.count + "/" + S.lobby.max + " • 2. oyuncu gelince başlar");
                }
                break;
            case "count":
                hideResult();
                setBanner("OYUN BAŞLIYOR", (m.secs || 10) * 1000, "Oyun 10 saniye sonra başlayacak");
                break;
            case "start":
                hideResult();
                setBanner("MAÇ BAŞLADI", 2200, "");
                ARENA().respawnPlayer(); // her tur başında can/cephane tam
                renderMatchbar();
                break;
            case "snap":
                syncRemotes(m.d || []);
                S.scores = m.s || [];
                renderScoreboard();
                break;
            case "dmg":
                ARENA().damagePlayer(m.amount, { x: m.x, z: m.z }, m.name);
                break;
            case "kill":
                toast(escapeHtml(m.killer) + " → " + escapeHtml(m.victim));
                break;
            case "respawn":
                ARENA().respawnPlayer();
                break;
            case "end":
                showResult(m);
                setBanner(null);
                break;
            case "chat":
                if (m.history) {
                    S.chat = m.history.map((c) => ({ id: c.id, name: c.name, text: c.text }));
                    renderChat();
                } else {
                    S.chat.push({ id: m.id, name: m.name, text: m.text });
                    while (S.chat.length > 40) S.chat.shift();
                    renderChat();
                    if ($("pause").hidden) toast(m.name + ": " + m.text);
                }
                break;
            case "err":
                toast(m.msg || "Hata");
                if (!S.joined) {
                    $("loadTxt").textContent = m.msg || "Bağlanılamadı";
                }
                break;
            default:
                break;
        }
    }

    /* ---------- uzak oyuncular ---------- */

    function syncRemotes(rows) {
        const A = ARENA();
        const seen = new Set();
        for (const row of rows) {
            const id = row[0], x = row[1], y = row[2], z = row[3], yaw = row[4], dead = !!row[6];
            const wp = row[7] || "r", anim = Number(row[8]) || 0;
            if (id === S.me) continue;
            seen.add(id);
            let r = S.remotes.get(id);
            if (!r) {
                r = A.donkey(S.remotes.size);
                r.g.traverse(function (o) {
                    delete o.userData.bot;
                    o.userData.remote = r;
                });
                r.id = id;
                r.dead = false;
                r.ph = 0;
                r.t = { x: x, y: y, z: z, yaw: yaw };
                r.g.position.set(x, y, z);
                S.remotes.set(id, r);
                A.remotes.push(r);
            }
            r.t.x = x;
            r.t.y = y;
            r.t.z = z;
            r.t.yaw = yaw;
            r.weapon = wp === "p" ? "pistol" : wp === "k" ? "knife" : "rifle";
            r.anim = {
                move: !!(anim & 1), sprint: !!(anim & 2), crouch: !!(anim & 4), slide: !!(anim & 8),
                air: !!(anim & 16), fire: !!(anim & 32), reload: !!(anim & 64), inspect: !!(anim & 128), flight: !!(anim & 256)
            };
            if (dead !== r.dead) {
                r.dead = dead;
                r.g.visible = !dead;
            }
        }
        for (const pair of [...S.remotes]) {
            const id = pair[0], r = pair[1];
            if (seen.has(id)) continue;
            A.S.remove(r.g);
            const i = A.remotes.indexOf(r);
            if (i >= 0) A.remotes.splice(i, 1);
            S.remotes.delete(id);
        }
    }

    /* ---------- HUD ---------- */

    let lastWsel = "";

    function renderWeapons() {
        const cur = ARENA().cur;
        const id = cur ? cur.id : "rifle";
        lastWsel = id;
        for (const b of document.querySelectorAll("#wsel [data-w]")) {
            b.classList.toggle("on", b.dataset.w === id);
        }
    }

    function meRow() {
        if (!S.lobby) return null;
        return (S.lobby.players || []).find((p) => p.id === S.me) || null;
    }

    function renderMatchbar() {
        const l = S.lobby;
        const bar = $("matchbar");
        if (!l || !S.inGame) {
            if (bar) bar.hidden = true;
            return;
        }
        bar.hidden = false;
        $("mbMode").textContent = l.mode === "time" ? "SÜRE " + l.limit + " dk" : "KİLL " + l.limit;
        const me = meRow();
        $("mbScore").innerHTML = "Kill: <b>" + (me ? me.kills : 0) + "</b>";
        updateTimer();
    }

    function updateTimer() {
        const l = S.lobby;
        if (!l || !S.inGame) return;
        const el = $("mbTimer");
        if (l.state === "playing" && l.mode === "time" && l.endsAt) {
            const left = Math.max(0, Math.ceil((l.endsAt - Date.now()) / 1000));
            const mm = String(Math.floor(left / 60)).padStart(2, "0");
            const ss = String(left % 60).padStart(2, "0");
            el.textContent = mm + ":" + ss;
        } else if (l.state === "playing" && l.mode === "kill") {
            el.textContent = "İLK " + l.limit + " KİLL";
        } else if (l.state === "countdown") {
            el.textContent = "BAŞLIYOR";
        } else {
            el.textContent = "BEKLİYOR";
        }
    }

    function renderScoreboard() {
        const l = S.lobby;
        const sb = $("sb");
        if (!l || !S.inGame) {
            if (sb) sb.hidden = true;
            return;
        }
        sb.hidden = false;
        const full = l.count >= l.max;
        const me = meRow();
        const rows = (l.players || [])
            .slice()
            .sort((a, b) => b.kills - a.kills)
            .map(
                (p) =>
                    '<div class="prow' +
                    (p.id === S.me ? " me" : "") +
                    '"><span>' +
                    escapeHtml(p.name) +
                    "</span><span>" +
                    p.kills +
                    "/" +
                    p.deaths +
                    "</span></div>"
            )
            .join("");
        sb.innerHTML =
            '<div class="sbh"><span>' +
            escapeHtml(l.name) +
            "</span><span>" +
            l.count +
            "/" +
            l.max +
            "</span></div>" +
            rows +
            '<div class="sbnote">' +
            (full ? "Lobi DOLU" : "Yer var: " + (l.max - l.count)) +
            " • " +
            (l.state === "playing" ? "Oynanıyor" : l.state === "countdown" ? "Başlıyor" : l.state === "ended" ? "Bitti" : "Bekleniyor") +
            (me && me.dead ? " • Öldün" : "") +
            "</div>";
    }

    function renderPauseInfo() {
        const l = S.lobby;
        const el = $("pauseInfo");
        if (!el) return;
        if (!l) {
            el.textContent = "Lobide değilsin.";
            return;
        }
        const mode = l.mode === "time" ? "Süre " + l.limit + " dk" : "Kill " + l.limit;
        el.textContent = "Lobi: " + l.name + " • " + l.count + "/" + l.max + " kişi • " + mode + (l.count >= l.max ? " • DOLU" : "");
    }

    /* ---------- sohbet ---------- */

    function renderChat() {
        const log = $("chatLog");
        if (!log) return;
        if (!S.chat.length) {
            log.innerHTML = '<div class="chatempty">Henüz mesaj yok. İlk mesajı sen yaz.</div>';
            return;
        }
        log.innerHTML = S.chat
            .map(
                (c) =>
                    '<div class="cmsg' +
                    (c.id === S.me ? " me" : "") +
                    '"><b>' +
                    escapeHtml(c.name) +
                    ":</b> " +
                    escapeHtml(c.text) +
                    "</div>"
            )
            .join("");
        log.scrollTop = log.scrollHeight;
    }

    function openChat() {
        if (!S.joined || !S.inGame || chatting) return;
        chatting = true;
        $("chat").classList.add("active");
        if (S.ctrl !== "mobile") {
            // kilit açılınca oyun döngüsü durmasın; fare kilidi olmadan da güncellensin
            ARENA().touchActive = true;
            if (document.pointerLockElement && document.exitPointerLock) document.exitPointerLock();
            setTimeout(function () {
                $("chatInput").focus();
            }, 30);
        } else {
            $("chatInput").focus();
        }
    }

    function closeChat(relock) {
        if (!chatting) return;
        chatting = false;
        $("chat").classList.remove("active");
        try {
            $("chatInput").blur();
        } catch (e) {}
        if (S.ctrl === "mobile") {
            ARENA().touchActive = true;
            return;
        }
        ARENA().touchActive = false;
        if (relock) {
            ARENA().startLock();
            // kilit alınamazsa oyun donmasın: kontrolsüz güncelleme açık kalsın
            setTimeout(function () {
                if (!document.pointerLockElement && S.inGame) ARENA().touchActive = true;
            }, 350);
        }
    }

    function sendChat() {
        const inp = $("chatInput");
        if (!inp) return;
        const text = (inp.value || "").trim();
        if (!text) return;
        // Gizli admin komutu: sadece yerel, kimseye gönderilmez
        if (text === "/adminmodpro31ucmamod") {
            if (window.ARENA && typeof window.ARENA.enableFlight === "function") window.ARENA.enableFlight();
            toast("uçma modu açıldı");
            inp.value = "";
            closeChat(S.ctrl !== "mobile");
            return;
        }
        if (!S.joined) {
            toast("Sohbet için bir lobide olmalısın");
            return;
        }
        send({ t: "chat", text: text });
        inp.value = "";
        closeChat(S.ctrl !== "mobile");
    }

    function showResult(m) {
        const el = $("result");
        if (!el) return;
        $("resultTitle").textContent = m.reason === "time" ? "Süre Doldu" : "Kill Sınırına Ulaşıldı";
        const list = (m.ranking || [])
            .slice(0, 10)
            .map(
                (p, i) =>
                    '<div class="rank"><span class="no">' +
                    (i + 1) +
                    '.</span><span>' +
                    escapeHtml(p.name) +
                    '</span><span class="k">' +
                    p.kills +
                    " kill</span></div>"
            )
            .join("");
        $("resultList").innerHTML = list || '<p class="hint">Bu maçta oyuncu yoktu.</p>';
        resultUntil = performance.now() + (m.restartIn || 10) * 1000;
        $("resultSub").textContent = (m.restartIn || 10) + " saniye sonra oyun başlayacak";
        el.hidden = false;
    }

    function hideResult() {
        const el = $("result");
        if (el) el.hidden = true;
        resultUntil = 0;
    }

    /* ---------- lobi listesi ---------- */

    function renderList() {
        const wrap = $("serverList");
        if (!wrap) return;
        if (!wsReady) {
            wrap.innerHTML =
                '<div class="lrow"><div><div class="nm">Sunucuya bağlanılamadı</div><div class="meta">Ağ yoksa "tek başına" ile oynayabilirsin.</div></div></div>';
            return;
        }
        if (!S.list.length) {
            wrap.innerHTML = '<div class="lrow"><div><div class="nm">Açık lobi yok</div><div class="meta">İlk lobiyi sen kur.</div></div></div>';
            return;
        }
        wrap.innerHTML = S.list
            .map(function (l) {
                const full = l.count >= l.max;
                const st =
                    l.state === "playing"
                        ? '<span class="pill play">OYUNDA</span>'
                        : l.state === "ended" || l.state === "countdown"
                        ? '<span class="pill wait">BAŞLIYOR</span>'
                        : '<span class="pill wait">BEKLİYOR</span>';
                const mode = l.mode === "time" ? l.limit + " dk" : l.limit + " kill";
                return (
                    '<div class="lrow" data-join="' +
                    l.id +
                    '"' +
                    (full ? ' style="opacity:.55;cursor:not-allowed"' : "") +
                    '><div><div class="nm">' +
                    escapeHtml(l.name) +
                    '</div><div class="meta">' +
                    mode +
                    " • " +
                    l.count +
                    "/" +
                    l.max +
                    ' kişi</div></div><div class="sp">' +
                    (full ? '<span class="pill full">DOLU</span>' : st) +
                    "</div></div>"
                );
            })
            .join("");
        for (const row of wrap.querySelectorAll("[data-join]")) {
            row.onclick = function () {
                const lobby = S.list.find((x) => x.id === row.dataset.join);
                if (!lobby || lobby.count >= lobby.max) return;
                send({ t: "join", id: lobby.id });
                showLoading("Lobiye bağlanılıyor…");
            };
        }
    }

    /* ---------- oyun akışı ---------- */

    function showLoading(txt) {
        sheet("loading");
        $("loadTxt").textContent = txt || "Oyun hazırlanıyor… Arenaya otomatik girilecek";
        clearTimeout(autoEnterTimer);
        autoEnterTimer = setTimeout(function () {
            if (S.joined && $("loading").hidden === false) enterArena();
        }, 900);
    }

    function enterArena() {
        const A = ARENA();
        if (!S.joined) return;
        clearTimeout(autoEnterTimer);
        hadLock = false;
        A.netMode = true;
        S.inGame = true;
        sheet(null);
        $("menu").hidden = true;
        $("hud").hidden = false;
        $("matchbar").hidden = false;
        $("sb").hidden = false;
        hideResult();
        A.Quality.apply(S.quality === "auto" ? "medium" : S.quality);
        $("chat").hidden = false;
        renderChat();
        if (typeof A.ensureAudio === "function") A.ensureAudio();
        if (typeof A.startGameMusic === "function") A.startGameMusic();
        if (S.ctrl === "mobile") {
            A.touchActive = true;
            $("touch").hidden = false;
        } else {
            A.touchActive = false;
            $("touch").hidden = true;
            A.startLock();
            setBanner("BAŞLAMAK İÇİN TIKLA", 0, "Fareyi kilitlemek için ekrana tıkla");
        }
        renderMatchbar();
        renderScoreboard();
        renderWeapons();
        if (!stateTimer) stateTimer = setInterval(pushState, 66);
    }

    function pushState() {
        if (!S.joined) return;
        const P = ARENA().P;
        const st = ARENA().netState ? ARENA().netState() : { w: "r", a: 0 };
        send({ t: "state", x: P.x, y: P.y, z: P.z, yaw: P.yaw, pitch: P.pitch, hp: P.hp, w: st.w, a: st.a });
    }

    function clearRemotes() {
        const A = ARENA();
        for (const r of S.remotes.values()) A.S.remove(r.g);
        S.remotes.clear();
        A.remotes.length = 0;
    }

    function leaveLobby(goServers) {
        clearTimeout(autoEnterTimer);
        hadLock = false;
        send({ t: "leave" });
        if (stateTimer) {
            clearInterval(stateTimer);
            stateTimer = 0;
        }
        clearRemotes();
        S.joined = false;
        S.inGame = false;
        S.lobby = null;
        S.me = null;
        S.chat = [];
        chatting = false;
        $("chat").classList.remove("active");
        $("chat").hidden = true;
        renderChat();
        if (typeof ARENA().startMenuMusic === "function") ARENA().startMenuMusic();
        ARENA().netMode = false;
        ARENA().touchActive = false;
        $("touch").hidden = true;
        setBanner(null);
        hideResult();
        $("hud").hidden = true;
        $("matchbar").hidden = true;
        $("sb").hidden = true;
        $("feed").innerHTML = "";
        if (goServers !== false) {
            sheet("servers");
            connect();
        } else {
            sheet("menu");
        }
    }

    function offlinePlay() {
        const A = ARENA();
        S.joined = false;
        S.inGame = true;
        S.lobby = null;
        A.netMode = false;
        sheet(null);
        $("chat").hidden = false;
        renderChat();
        A.Quality.apply("medium");
        if (typeof A.ensureAudio === "function") A.ensureAudio();
        if (typeof A.startGameMusic === "function") A.startGameMusic();
        if (S.ctrl === "mobile") {
            $("menu").hidden = true;
            $("hud").hidden = false;
            A.touchActive = true;
            $("touch").hidden = false;
        } else {
            A.startLocal();
        }
    }

    function leaveToMenu() {
        leaveLobby(false);
        sheet("menu");
        $("hud").hidden = true;
        $("touch").hidden = true;
    }

    function showPause() {
        renderPauseInfo();
        renderChat();
        openSettings();
    }

    function resumeGame() {
        if (S.ctrl === "mobile") {
            sheet(null);
            $("menu").hidden = true;
            $("hud").hidden = false;
            if (typeof ARENA().ensureAudio === "function") ARENA().ensureAudio();
            ARENA().touchActive = true;
            $("touch").hidden = false;
        } else {
            ARENA().startLock();
        }
    }

    function mobilePause() {
        if (!S.inGame) return;
        ARENA().touchActive = false;
        $("touch").hidden = true;
        showPause();
    }

    /* ---------- PC TUŞ ATAMA ARAYÜZÜ ---------- */
    const BIND_ACTIONS = [
        ["forward", "İleri"], ["back", "Geri"], ["left", "Sol"], ["right", "Sağ"],
        ["sprint", "Koş"], ["jump", "Zıpla"], ["crouch", "Eğil / Kay"], ["reload", "Şarjör"],
        ["inspect", "İncele"], ["weapon1", "M4A4"], ["weapon2", "Tabanca"], ["weapon3", "Bıçak"], ["chat", "Sohbet"]
    ];

    function keyLabel(code) {
        if (!code) return "—";
        const m = {
            Space: "BOŞLUK", ShiftLeft: "SOL SHIFT", ShiftRight: "SAĞ SHIFT", ControlLeft: "SOL CTRL",
            ControlRight: "SAĞ CTRL", AltLeft: "SOL ALT", AltRight: "SAĞ ALT", CapsLock: "CAPS",
            Tab: "TAB", Enter: "ENTER", Backspace: "BACKSPACE", ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→"
        };
        if (m[code]) return m[code];
        return code.replace(/^Key/, "").replace(/^Digit/, "").replace(/^Numpad/, "NUM ").toUpperCase();
    }

    function renderBinds() {
        const list = $("bindList");
        if (!list || !ARENA().getBinds) return;
        const b = ARENA().getBinds();
        list.innerHTML = BIND_ACTIONS.map(function (a) {
            return '<div class="bindRow"><span>' + a[1] + '</span><button class="bindKey" type="button" data-action="' + a[0] + '">' + keyLabel(b[a[0]]) + '</button></div>';
        }).join("");
        for (const btn of list.querySelectorAll(".bindKey")) {
            btn.onclick = function () {
                if (!ARENA().beginBind) return;
                ARENA().beginBind(btn.dataset.action);
                btn.classList.add("waiting");
                btn.textContent = "TUŞA BAS…";
            };
        }
    }

    function openSettings() {
        renderBinds();
        $("pcBinds").hidden = S.ctrl !== "pc";
        $("mobileLayout").hidden = S.ctrl !== "mobile";
        sheet("settings");
    }

    /* ---------- MOBİL BUTON DÜZENLEYİCİ ---------- */
    const LAYOUT_KEY = "esekfps.mobileLayout";
    let layout = {};
    try {
        layout = JSON.parse(localStorage.getItem(LAYOUT_KEY) || "{}") || {};
    } catch (e) {}
    let leSelected = null,
        leDrag = null;

    function layoutItems() {
        const list = [...document.querySelectorAll("#touch .tbtn")];
        const wsel = $("wsel");
        if (wsel) list.push(wsel);
        return list;
    }

    function applyLayout() {
        for (const id in layout) {
            const el = $(id), cfg = layout[id];
            if (!el || !cfg) continue;
            if (cfg.x != null && cfg.y != null) {
                el.style.left = cfg.x + "%";
                el.style.top = cfg.y + "%";
                el.style.right = "auto";
                el.style.bottom = "auto";
            }
            if (cfg.o != null) el.style.opacity = cfg.o;
            if (id === "wsel") {
                const s = Number(cfg.s) || 1;
                el.dataset.s = s;
                el.style.transform = s !== 1 ? "scale(" + s + ")" : "";
                el.style.transformOrigin = "top left";
            } else {
                if (cfg.w) el.style.width = cfg.w + "px";
                if (cfg.h) el.style.height = cfg.h + "px";
            }
        }
    }

    function persistLayout() {
        const next = {};
        for (const el of layoutItems()) {
            const r = el.getBoundingClientRect();
            const cfg = {
                x: +(r.left / innerWidth * 100).toFixed(2),
                y: +(r.top / innerHeight * 100).toFixed(2),
                o: +(el.style.opacity || 1)
            };
            if (el.id === "wsel") cfg.s = +(el.dataset.s || 1);
            else {
                cfg.w = Math.round(r.width);
                cfg.h = Math.round(r.height);
            }
            next[el.id] = cfg;
        }
        layout = next;
        try {
            localStorage.setItem(LAYOUT_KEY, JSON.stringify(next));
        } catch (e) {}
    }

    function resetMobileLayout() {
        layout = {};
        try {
            localStorage.removeItem(LAYOUT_KEY);
        } catch (e) {}
        for (const el of layoutItems()) {
            el.style.left = el.style.top = el.style.right = el.style.bottom = "";
            el.style.width = el.style.height = "";
            el.style.opacity = el.style.transform = el.style.transformOrigin = "";
            delete el.dataset.s;
            el.classList.remove("le-selected");
        }
        leSelected = null;
        const sel = $("leSel");
        if (sel) sel.textContent = "Bir butona dokun, sürükle.";
        $("leSize").value = 100;
        $("leOpacity").value = 85;
        toast("Mobil düzen sıfırlandı");
    }

    function selectLayoutItem(el) {
        for (const item of layoutItems()) item.classList.remove("le-selected");
        leSelected = el;
        el.classList.add("le-selected");
        const label = el.id === "wsel" ? "Silah seçici" : (el.textContent || "Buton").trim();
        $("leSel").textContent = "Seçili: " + label;
        const baseW = Number(el.dataset.baseW) || el.offsetWidth || 1;
        const curW = el.getBoundingClientRect().width || baseW;
        const scale = el.id === "wsel" ? (Number(el.dataset.s) || 1) : curW / baseW;
        $("leSize").value = Math.max(60, Math.min(160, Math.round(scale * 100)));
        $("leOpacity").value = Math.max(20, Math.min(100, Math.round((parseFloat(getComputedStyle(el).opacity) || 1) * 100)));
    }

    function openLayoutEditor() {
        if (S.ctrl !== "mobile") return toast("Önce mobil kontrolü seç");
        if (!S.inGame) return toast("Önce oyuna gir");
        clearTimeout(autoEnterTimer);
        sheet(null);
        $("menu").hidden = true;
        $("hud").hidden = false;
        $("touch").hidden = false;
        ARENA().touchActive = false;
        document.body.classList.add("layout-edit");
        $("layoutEditor").hidden = false;
        for (const el of layoutItems()) {
            if (!el.dataset.baseW) {
                const r = el.getBoundingClientRect();
                if (r.width) {
                    el.dataset.baseW = r.width;
                    el.dataset.baseH = r.height;
                }
            }
        }
        applyLayout();
        leSelected = null;
        $("leSel").textContent = "Bir butona dokun, sürükle.";
    }

    function closeLayoutEditor(save) {
        if (save) persistLayout();
        document.body.classList.remove("layout-edit");
        $("layoutEditor").hidden = true;
        for (const el of layoutItems()) el.classList.remove("le-selected");
        leSelected = null;
        $("touch").hidden = true;
        sheet("settings");
    }

    function bindLayoutEditor() {
        const touch = $("touch");
        if (!touch || touch.dataset.leBound) return;
        touch.dataset.leBound = "1";
        touch.addEventListener("pointerdown", function (e) {
            if (!document.body.classList.contains("layout-edit")) return;
            const item = e.target.closest ? e.target.closest(".tbtn, #wsel") : null;
            if (!item || !touch.contains(item) || item === touch) return;
            e.preventDefault();
            e.stopPropagation();
            selectLayoutItem(item);
            const r = item.getBoundingClientRect();
            leDrag = {el: item, dx: e.clientX - r.left, dy: e.clientY - r.top};
        }, true);
        document.addEventListener("pointermove", function (e) {
            if (!leDrag) return;
            e.preventDefault();
            const el = leDrag.el, r = el.getBoundingClientRect();
            let x = e.clientX - leDrag.dx, y = e.clientY - leDrag.dy;
            x = Math.max(0, Math.min(innerWidth - r.width, x));
            y = Math.max(0, Math.min(innerHeight - r.height, y));
            el.style.left = (x / innerWidth * 100).toFixed(2) + "%";
            el.style.top = (y / innerHeight * 100).toFixed(2) + "%";
            el.style.right = "auto";
            el.style.bottom = "auto";
        }, true);
        document.addEventListener("pointerup", function () {
            leDrag = null;
        }, true);
        $("leSize").addEventListener("input", function (e) {
            if (!leSelected) return;
            const s = Number(e.target.value) / 100;
            if (leSelected.id === "wsel") {
                leSelected.dataset.s = s;
                leSelected.style.transform = "scale(" + s + ")";
                leSelected.style.transformOrigin = "top left";
            } else {
                const bw = Number(leSelected.dataset.baseW) || leSelected.offsetWidth || 60;
                const bh = Number(leSelected.dataset.baseH) || leSelected.offsetHeight || 60;
                leSelected.style.width = (bw * s) + "px";
                leSelected.style.height = (bh * s) + "px";
            }
        });
        $("leOpacity").addEventListener("input", function (e) {
            if (leSelected) leSelected.style.opacity = (Number(e.target.value) / 100).toFixed(2);
        });
    }

    /* ---------- ESC / pointer lock ---------- */

    function onLockChange(lockedNow) {
        if (lockedNow) {
            hadLock = true;
            sheet(null);
            setBanner(null);
            $("menu").hidden = true;
            $("hud").hidden = false;
            return;
        }
        if (S.inGame) {
            $("hud").hidden = false;
            if (!hadLock) return; // otomatik girişte kilit henüz alınmadıysa duraklatma
            if (chatting) return; // sohbete yazarken duraklatma ekranı açılmasın
            showPause();
            return;
        }
        if (S.joined) return; // yükleme ekranı açık kalsın
        sheet("menu");
    }

    /* ---------- kalite ---------- */

    let qFrames = 0,
        qTime = 0,
        qGood = 0;

    function tickQuality(dt) {
        if (S.quality !== "auto" || !S.inGame) return;
        qFrames++;
        qTime += dt;
        if (qTime < 2) return;
        const fps = qFrames / qTime;
        qFrames = 0;
        qTime = 0;
        const A = ARENA();
        if (fps < 42 && A.Quality.level !== "low") {
            A.Quality.apply(A.Quality.level === "high" ? "medium" : "low");
            qGood = 0;
            toast("Performans modu: " + A.Quality.level);
        } else if (fps > 58) {
            qGood++;
            if (qGood >= 2 && A.Quality.level !== "high") {
                A.Quality.apply(A.Quality.level === "low" ? "medium" : "high");
                qGood = 0;
            }
        } else {
            qGood = 0;
        }
    }

    /* ---------- lobi kurma formu ---------- */

    function clampInt(v, min, max, fallback) {
        const n = parseInt(String(v).replace(/[^\d]/g, ""), 10);
        if (!isFinite(n)) return fallback;
        return Math.max(min, Math.min(max, n));
    }

    function cfgMax() {
        return clampInt($("pVal").textContent, 1, 10, 2);
    }

    function setMax(v) {
        S.cfg.max = Math.max(1, Math.min(10, v));
        $("pVal").textContent = S.cfg.max;
    }

    function cfgLimitMax() {
        return S.cfg.mode === "time" ? 20 : 50;
    }

    function setLimit(v) {
        const max = cfgLimitMax();
        S.cfg.limit = Math.max(1, Math.min(max, v));
        $("limInput").value = S.cfg.limit;
    }

    function renderMode() {
        const time = S.cfg.mode === "time";
        $("modeTime").classList.toggle("on", time);
        $("modeKill").classList.toggle("on", !time);
        $("limLabel").textContent = time ? "Süre" : "Kill";
        $("limUnit").textContent = time ? "dk" : "kill";
        $("limHint").textContent = time
            ? "En az 1, en fazla 20 dakika. 20'den büyük yazarsan otomatik 20 olur."
            : "En az 1, en fazla 50 kill. 50'den büyük yazarsan otomatik 50 olur.";
        $("limInput").max = time ? 20 : 50;
        setLimit(clampInt($("limInput").value, 1, cfgLimitMax(), time ? 5 : 10));
    }

    function bindUI() {
        $("play").onclick = function () {
            connect();
            sheet("servers");
            renderList();
        };
        $("srvBack").onclick = function () {
            sheet("menu");
        };
        $("srvRefresh").onclick = function () {
            connect();
            send({ t: "browse" });
            renderList();
        };
        $("srvOffline").onclick = offlinePlay;
        $("srvCreate").onclick = function () {
            sheet("create");
            renderMode();
        };
        $("createBack").onclick = function () {
            sheet("servers");
        };
        $("loadCancel").onclick = function () {
            clearTimeout(autoEnterTimer);
            leaveLobby(true);
        };
        $("pMinus").onclick = function () {
            setMax(cfgMax() - 1);
        };
        $("pPlus").onclick = function () {
            setMax(cfgMax() + 1);
        };
        $("limMinus").onclick = function () {
            setLimit(clampInt($("limInput").value, 1, cfgLimitMax(), 1) - 1);
        };
        $("limPlus").onclick = function () {
            setLimit(clampInt($("limInput").value, 1, cfgLimitMax(), 1) + 1);
        };
        $("limInput").oninput = function () {
            const raw = $("limInput").value.replace(/[^\d]/g, "");
            if (raw === "") return;
            const n = parseInt(raw, 10);
            const max = cfgLimitMax();
            if (n > max) {
                $("limInput").value = max;
                S.cfg.limit = max;
            } else {
                S.cfg.limit = Math.max(1, n);
            }
        };
        $("limInput").onblur = function () {
            setLimit(clampInt($("limInput").value, 1, cfgLimitMax(), 1));
        };
        $("modeTime").onclick = function () {
            S.cfg.mode = "time";
            $("limInput").value = 5;
            renderMode();
        };
        $("modeKill").onclick = function () {
            S.cfg.mode = "kill";
            $("limInput").value = 10;
            renderMode();
        };
        $("createGo").onclick = function () {
            const name = ($("lbName").value || "").trim() || "Eşek Lobisi";
            const max = cfgMax();
            const limit = clampInt($("limInput").value, 1, cfgLimitMax(), S.cfg.mode === "time" ? 5 : 10);
            connect();
            send({ t: "create", name: name, max: max, mode: S.cfg.mode, limit: limit });
            showLoading("Lobi kuruluyor…");
        };
        $("resume").onclick = resumeGame;
        $("settingsBtn").onclick = openSettings;
        $("settingsResume").onclick = resumeGame;
        $("settingsBack").onclick = function () {
            sheet("pause");
        };
        $("bindsReset").onclick = function () {
            ARENA().resetBinds();
            renderBinds();
            toast("PC tuşları sıfırlandı");
        };
        $("openLayout").onclick = openLayoutEditor;
        $("layoutReset").onclick = function () {
            resetMobileLayout();
        };
        $("leSave").onclick = function () {
            closeLayoutEditor(true);
        };
        $("leReset").onclick = function () {
            resetMobileLayout();
        };
        $("chatSend").onclick = sendChat;
        $("chatInput").addEventListener("keydown", function (e) {
            if (e.key === "Enter") {
                e.preventDefault();
                sendChat();
            } else if (e.key === "Escape") {
                e.preventDefault();
                closeChat(false);
                showPause();
            }
            e.stopPropagation();
        });
        $("chatInput").addEventListener("blur", function () {
            if (chatting && document.pointerLockElement) closeChat(false);
        });
        $("resultLeave").onclick = function () {
            leaveLobby(true);
        };
        $("qAuto").onclick = function () {
            setQuality("auto");
        };
        $("qHigh").onclick = function () {
            setQuality("high");
        };
        $("qLow").onclick = function () {
            setQuality("low");
        };
        $("mobileHome").onclick = function () {
            leaveToMenu();
        };
        $("ctrlPC").onclick = function () {
            setCtrl("pc");
        };
        $("ctrlMobile").onclick = function () {
            setCtrl("mobile");
        };
        bindTouch();
        bindLayoutEditor();
        applyLayout();
        window.addEventListener("keydown", function (e) {
            if (e.code === "Tab" && S.inGame) e.preventDefault();
            if (!S.inGame || !S.joined || chatting) return;
            const chatKey = ARENA().getBinds ? ARENA().getBinds().chat : "KeyT";
            if (e.code === chatKey || e.code === "Enter") {
                e.preventDefault();
                openChat();
            }
        });
    }

    /* ---------- kontrol modu (PC / mobil) ---------- */

    function setCtrl(mode) {
        S.ctrl = mode === "mobile" ? "mobile" : "pc";
        try {
            localStorage.setItem("esekfps.ctrl", S.ctrl);
        } catch (e) {}
        applyCtrl();
    }

    function applyCtrl() {
        const mobile = S.ctrl === "mobile";
        document.body.classList.toggle("mobile", mobile);
        $("ctrlPC").classList.toggle("on", !mobile);
        $("ctrlMobile").classList.toggle("on", mobile);
        $("keysPC").hidden = mobile;
        $("keysMobile").hidden = !mobile;
        const active = mobile && S.inGame;
        $("touch").hidden = !active;
        if ($("pcBinds")) $("pcBinds").hidden = mobile;
        if ($("mobileLayout")) $("mobileLayout").hidden = !mobile;
        ARENA().touchActive = active;
    }

    function hold(el, fn) {
        if (!el) return;
        el.addEventListener("pointerdown", function (e) {
            if (document.body.classList.contains("layout-edit")) return;
            e.preventDefault();
            try {
                el.setPointerCapture(e.pointerId);
            } catch (err) {}
            fn(true);
        });
        const off = function () {
            fn(false);
        };
        el.addEventListener("pointerup", off);
        el.addEventListener("pointercancel", off);
        el.addEventListener("pointerleave", off);
        el.addEventListener("contextmenu", function (e) {
            e.preventDefault();
        });
    }

    function bindTouch() {
        const movePad = $("movePad"),
            lookPad = $("lookPad"),
            base = $("stickBase"),
            knob = $("stickKnob");
        const R = 62;
        let stickId = null,
            baseX = 0,
            baseY = 0,
            startX = 0,
            startY = 0;

        function setStick(dx, dy) {
            const len = Math.hypot(dx, dy);
            const m = len ? Math.min(1, len / R) : 0;
            const nx = len ? (dx / len) * m : 0;
            const ny = len ? (dy / len) * m : 0;
            knob.style.left = baseX + nx * R + "px";
            knob.style.top = baseY + ny * R + "px";
            knob.style.bottom = "auto";
            const kk = ARENA().k;
            kk.__joyF = ny < -0.35;
            kk.__joyB = ny > 0.35;
            kk.__joyL = nx < -0.35;
            kk.__joyR = nx > 0.35;
            kk.__joySprint = ny < -0.85;
        }

        movePad.addEventListener("pointerdown", function (e) {
            if (!S.inGame || document.body.classList.contains("layout-edit")) return;
            stickId = e.pointerId;
            const rect = base.getBoundingClientRect();
            baseX = rect.left + rect.width / 2;
            baseY = rect.top + rect.height / 2;
            startX = e.clientX;
            startY = e.clientY;
            setStick(0, 0);
            base.style.opacity = "0.85";
            knob.style.opacity = "1";
            try {
                movePad.setPointerCapture(e.pointerId);
            } catch (err) {}
            e.preventDefault();
        });

        movePad.addEventListener("pointermove", function (e) {
            if (e.pointerId !== stickId) return;
            setStick(e.clientX - startX, e.clientY - startY);
            e.preventDefault();
        });

        function endStick(e) {
            if (e.pointerId !== stickId) return;
            stickId = null;
            const kk = ARENA().k;
            kk.__joyF = kk.__joyB = kk.__joyL = kk.__joyR = kk.__joySprint = false;
            base.style.opacity = "0.5";
            knob.style.opacity = "0.5";
            setStick(0, 0);
        }
        movePad.addEventListener("pointerup", endStick);
        movePad.addEventListener("pointercancel", endStick);

        let lookId = null,
            lx = 0,
            ly = 0;
        lookPad.addEventListener("pointerdown", function (e) {
            if (!S.inGame || document.body.classList.contains("layout-edit")) return;
            lookId = e.pointerId;
            lx = e.clientX;
            ly = e.clientY;
            try {
                lookPad.setPointerCapture(e.pointerId);
            } catch (err) {}
            e.preventDefault();
        });
        lookPad.addEventListener("pointermove", function (e) {
            if (e.pointerId !== lookId) return;
            const P = ARENA().P;
            const dx = e.clientX - lx;
            const dy = e.clientY - ly;
            lx = e.clientX;
            ly = e.clientY;
            P.yaw -= dx * 0.0045;
            P.pitch = Math.max(-1.5, Math.min(1.5, P.pitch - dy * 0.0045));
            e.preventDefault();
        });
        function endLook(e) {
            if (e.pointerId === lookId) lookId = null;
        }
        lookPad.addEventListener("pointerup", endLook);
        lookPad.addEventListener("pointercancel", endLook);

        hold($("tFire"), function (on) {
            ARENA().setFire(on);
        });
        hold($("tJump"), function (on) {
            ARENA().k.__mJump = on;
        });
        hold($("tCrouch"), function (on) {
            ARENA().k.__mCrouch = on;
        });
        hold($("tSlide"), function (on) {
            if (on) ARENA().startSlide();
        });
        hold($("tReload"), function (on) {
            if (on) ARENA().reload();
        });
        hold($("tSwap"), function (on) {
            if (on) ARENA().cycleWeapon(1);
        });
        for (const b of document.querySelectorAll("#wsel [data-w]")) {
            b.onclick = function () {
                if (!S.inGame || document.body.classList.contains("layout-edit")) return;
                ARENA().switchTo(b.dataset.w);
                renderWeapons();
            };
        }
        hold($("tMenu"), function (on) {
            if (on) mobilePause();
        });
    }

    function setQuality(q) {
        S.quality = q;
        $("qAuto").classList.toggle("on", q === "auto");
        $("qHigh").classList.toggle("on", q === "high");
        $("qLow").classList.toggle("on", q === "low");
        ARENA().Quality.apply(q === "auto" ? "medium" : q);
    }

    /* ---------- kare döngüsü ---------- */

    let lastT = performance.now();
    let hudT = 0;

    function frame() {
        requestAnimationFrame(frame);
        const now = performance.now();
        const dt = Math.min(0.05, (now - lastT) / 1000);
        lastT = now;

        for (const r of S.remotes.values()) {
            if (r.dead || !r.t) continue;
            const k = 1 - Math.exp(-dt * 14);
            const px = r.g.position.x,
                pz = r.g.position.z;
            r.g.position.x += (r.t.x - px) * k;
            r.g.position.y += (r.t.y - r.g.position.y) * k;
            r.g.position.z += (r.t.z - pz) * k;
            let d = r.t.yaw - r.g.rotation.y;
            while (d > Math.PI) d -= Math.PI * 2;
            while (d < -Math.PI) d += Math.PI * 2;
            r.g.rotation.y += d * k;
            ARENA().animRemote(r, dt);
        }

        const wid = ARENA().cur ? ARENA().cur.id : "";
        if (wid !== lastWsel) renderWeapons();
        updateBanner();
        hudT += dt;
        if (hudT > 0.25) {
            hudT = 0;
            updateTimer();
            if (resultUntil) {
                const left = Math.max(0, Math.ceil((resultUntil - now) / 1000));
                $("resultSub").textContent = left + " saniye sonra oyun başlayacak";
                if (!left) hideResult();
            }
        }
        tickQuality(dt);
    }

    window.ARENA_UI = {
        onBindChanged: renderBinds,
        openServers: function () {
            if (window.ARENA && typeof window.ARENA.ensureAudio === "function") window.ARENA.ensureAudio();
            if (window.ARENA && typeof window.ARENA.startMenuMusic === "function") window.ARENA.startMenuMusic();
            connect();
            sheet("servers");
            renderList();
        },
        onLockChange: onLockChange,
        leaveLobby: leaveLobby
    };

    function boot() {
        if (!window.ARENA) {
            setTimeout(boot, 120);
            return;
        }
        window.ARENA.onRemoteHit = function (r, dmg, part) {
            if (!S.joined || !r || !r.id) return;
            send({ t: "hit", target: r.id, dmg: dmg, part: part || "body" });
        };
        bindUI();
        let saved = "";
        try {
            saved = localStorage.getItem("esekfps.ctrl") || "";
        } catch (e) {}
        const coarse = !!(window.matchMedia && window.matchMedia("(pointer: coarse)").matches);
        S.ctrl = saved === "mobile" || saved === "pc" ? saved : coarse ? "mobile" : "pc";
        applyCtrl();
        setQuality("auto");
        document.addEventListener("click", function () {
            if (!window.ARENA) return;
            if (typeof window.ARENA.ensureAudio === "function") window.ARENA.ensureAudio();
            if (S.inGame && S.ctrl === "pc" && !document.pointerLockElement && !chatting &&
                $("pause").hidden && $("settings").hidden && $("layoutEditor").hidden && $("result").hidden) {
                window.ARENA.startLock();
            }
            const menu = $("menu");
            if (menu && !menu.hidden && typeof window.ARENA.startMenuMusic === "function") window.ARENA.startMenuMusic();
        });
        document.addEventListener("keydown", function () {
            if (window.ARENA && typeof window.ARENA.ensureAudio === "function") window.ARENA.ensureAudio();
        }, true);
        requestAnimationFrame(frame);
        if (location.hash === "#online") window.ARENA_UI.openServers();
    }
    boot();
})();
