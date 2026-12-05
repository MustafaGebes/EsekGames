"use strict";

// Eşek Arena FPS - çok oyunculu lobi ve maç sunucusu
// Protokol (JSON, t = tür):
//   istemci -> sunucu : browse, create, join, leave, state, hit, chat, ping
//   sunucu -> istemci : hello, lobbies, joined, lobby, count, start, snap, dmg, kill, respawn, end, chat, err, pong

const WebSocket = require("ws");

const COUNTDOWN_MS = 10000;
const RESPAWN_MS = 3000;
const RESTART_MS = 10000;
const SHIELD_MS = 3000;
const TICK_MS = 100;
const SNAP_MS = 80;
const MAX_LOBBIES = 60;
const MAX_PLAYERS = 10;
const MAX_TIME_MIN = 20;
const MAX_KILL = 50;

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const cleanName = (s, n) =>
    String(s == null ? "" : s)
        .replace(/[<>&"'`\\\r\n\t]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, n || 22);

function createArena() {
    const wss = new WebSocket.Server({ noServer: true });
    const lobbies = new Map();
    const browsers = new Set();
    let lobbySeq = 0;
    let playerSeq = 0;

    /* ---------- yardımcılar ---------- */

    function sendJson(ws, msg) {
        if (ws && ws.readyState === 1) {
            try {
                ws.send(JSON.stringify(msg));
            } catch (e) {}
        }
    }
    function sendAll(players, msg) {
        const raw = JSON.stringify(msg);
        for (const p of players) {
            if (p.ws && p.ws.readyState === 1) {
                try {
                    p.ws.send(raw);
                } catch (e) {}
            }
        }
    }
    function broadcast(lobby, msg) {
        sendAll([...lobby.players.values()], msg);
    }
    function playersOf(lobby) {
        return [...lobby.players.values()];
    }
    function stateOf(lobby) {
        return {
            id: lobby.id,
            name: lobby.name,
            max: lobby.max,
            mode: lobby.mode,
            limit: lobby.limit,
            state: lobby.state,
            count: lobby.players.size,
            endsAt: lobby.endsAt,
            restartIn: lobby.state === "ended" ? Math.max(0, Math.ceil((lobby.restartAt - Date.now()) / 1000)) : 0,
            players: playersOf(lobby).map((p) => ({
                id: p.id,
                name: p.name,
                kills: p.kills,
                deaths: p.deaths,
                hp: p.hp,
                dead: p.dead
            }))
        };
    }
    function listRow(lobby) {
        return {
            id: lobby.id,
            name: lobby.name,
            max: lobby.max,
            count: lobby.players.size,
            state: lobby.state,
            mode: lobby.mode,
            limit: lobby.limit
        };
    }
    function broadcastList() {
        const msg = { t: "lobbies", list: [...lobbies.values()].map(listRow) };
        for (const ws of browsers) sendJson(ws, msg);
    }
    function needed(lobby) {
        return lobby.max === 1 ? 1 : 2;
    }

    /* ---------- maç akışı ---------- */

    function beginCountdown(lobby) {
        lobby.state = "countdown";
        lobby.countdownEnds = Date.now() + COUNTDOWN_MS;
        broadcast(lobby, { t: "lobby", lobby: stateOf(lobby) });
        broadcast(lobby, { t: "count", secs: COUNTDOWN_MS / 1000, endsAt: lobby.countdownEnds });
        broadcastList();
    }

    function startMatch(lobby) {
        const now = Date.now();
        lobby.state = "playing";
        lobby.startedAt = now;
        lobby.endsAt = lobby.mode === "time" ? now + lobby.limit * 60000 : 0;
        for (const p of lobby.players.values()) {
            p.kills = 0;
            p.deaths = 0;
            p.hp = 100;
            p.dead = false;
            p.respawnAt = 0;
            p.shieldUntil = now + SHIELD_MS;
            p.lastHit = 0;
        }
        broadcast(lobby, { t: "start", mode: lobby.mode, limit: lobby.limit, endsAt: lobby.endsAt });
        broadcast(lobby, { t: "lobby", lobby: stateOf(lobby) });
        broadcastList();
    }

    function endMatch(lobby, reason) {
        if (lobby.state === "ended") return;
        lobby.state = "ended";
        lobby.restartAt = Date.now() + RESTART_MS;
        const ranking = playersOf(lobby)
            .map((p) => ({ id: p.id, name: p.name, kills: p.kills, deaths: p.deaths }))
            .sort((a, b) => b.kills - a.kills || a.deaths - b.deaths || a.name.localeCompare(b.name));
        broadcast(lobby, { t: "end", reason, ranking, restartIn: RESTART_MS / 1000 });
        broadcast(lobby, { t: "lobby", lobby: stateOf(lobby) });
        broadcastList();
    }

    /* ---------- oyuncu ekleme / çıkarma ---------- */

    function addPlayer(lobby, ws) {
        const id = "p" + (++playerSeq).toString(36);
        const player = {
            id,
            name: "Eşek " + (lobby.players.size + 1),
            ws,
            kills: 0,
            deaths: 0,
            hp: 100,
            dead: false,
            respawnAt: 0,
            shieldUntil: Date.now() + SHIELD_MS,
            lastHit: 0,
            x: 0,
            y: 0,
            z: 0,
            yaw: 0,
            pitch: 0,
            wp: "r",
            anim: 0,
            lastState: 0
        };
        lobby.players.set(id, player);
        ws._arena = { lobbyId: lobby.id, playerId: id };
        browsers.delete(ws);
        return player;
    }

    function removePlayer(ws) {
        const meta = ws._arena;
        if (!meta) return;
        const lobby = lobbies.get(meta.lobbyId);
        ws._arena = null;
        if (!lobby) return;
        lobby.players.delete(meta.playerId);
        if (lobby.players.size === 0) {
            lobbies.delete(lobby.id);
            broadcastList();
            return;
        }
        if (lobby.state === "countdown" && lobby.players.size < needed(lobby)) {
            lobby.state = "waiting";
            lobby.countdownEnds = 0;
        }
        broadcast(lobby, { t: "lobby", lobby: stateOf(lobby) });
        broadcastList();
    }

    /* ---------- ağ olayları ---------- */

    function handleCreate(ws, m) {
        if (ws._arena) return sendJson(ws, { t: "err", msg: "Zaten bir lobidesin." });
        if (lobbies.size >= MAX_LOBBIES) return sendJson(ws, { t: "err", msg: "Sunucu dolu, biraz sonra dene." });
        const max = clamp(Math.round(Number(m.max) || 2), 1, MAX_PLAYERS);
        const mode = m.mode === "kill" ? "kill" : "time";
        const limit =
            mode === "time"
                ? clamp(Math.round(Number(m.limit) || 5), 1, MAX_TIME_MIN)
                : clamp(Math.round(Number(m.limit) || 10), 1, MAX_KILL);
        const lobby = {
            id: "l" + (++lobbySeq).toString(36),
            name: cleanName(m.name, 22) || "Eşek Lobisi",
            max,
            mode,
            limit,
            state: "waiting",
            players: new Map(),
            chat: [],
            countdownEnds: 0,
            startedAt: 0,
            endsAt: 0,
            restartAt: 0
        };
        lobbies.set(lobby.id, lobby);
        const player = addPlayer(lobby, ws);
        sendJson(ws, { t: "joined", you: player.id, lobby: stateOf(lobby) });
        sendJson(ws, { t: "chat", history: lobby.chat });
        broadcastList();
        if (max === 1) startMatch(lobby);
        else broadcast(lobby, { t: "lobby", lobby: stateOf(lobby) });
    }

    function handleJoin(ws, m) {
        if (ws._arena) return sendJson(ws, { t: "err", msg: "Zaten bir lobidesin." });
        const lobby = lobbies.get(String(m.id));
        if (!lobby) return sendJson(ws, { t: "err", msg: "Lobi bulunamadı (kapanmış olabilir)." });
        if (lobby.players.size >= lobby.max) return sendJson(ws, { t: "err", msg: "Lobi dolu." });
        const player = addPlayer(lobby, ws);
        player.kills = 0;
        player.deaths = 0;
        player.hp = 100;
        player.dead = false;
        player.shieldUntil = Date.now() + SHIELD_MS;
        sendJson(ws, { t: "joined", you: player.id, lobby: stateOf(lobby) });
        sendJson(ws, { t: "chat", history: lobby.chat });
        broadcast(lobby, { t: "lobby", lobby: stateOf(lobby) });
        broadcastList();
        if (lobby.state === "waiting" && lobby.players.size >= needed(lobby)) beginCountdown(lobby);
    }

    function handleState(ws, m) {
        const meta = ws._arena;
        if (!meta) return;
        const lobby = lobbies.get(meta.lobbyId);
        if (!lobby) return;
        const p = lobby.players.get(meta.playerId);
        if (!p) return;
        const now = Date.now();
        if (now - p.lastState < 40) return; // en fazla ~25 paket/sn
        p.lastState = now;
        p.x = Number(m.x) || 0;
        p.y = Number(m.y) || 0;
        p.z = Number(m.z) || 0;
        p.yaw = Number(m.yaw) || 0;
        p.pitch = Number(m.pitch) || 0;
        p.wp = m.w === "p" ? "p" : m.w === "k" ? "k" : "r";
        p.anim = clamp(Math.round(Number(m.a) || 0), 0, 511);
        // can sunucuda tutulur: istemcinin gönderdiği hp dikkate alınmaz
    }

    function handleHit(ws, m) {
        const meta = ws._arena;
        if (!meta) return;
        const lobby = lobbies.get(meta.lobbyId);
        if (!lobby || lobby.state !== "playing") return;
        const shooter = lobby.players.get(meta.playerId);
        const victim = lobby.players.get(String(m.target));
        if (!shooter || !victim || shooter === victim) return;
        const now = Date.now();
        if (shooter.dead || victim.dead) return;
        if (now < (victim.shieldUntil || 0)) return;
        if (now - (shooter.lastHit || 0) < 45) return; // saniyede en fazla ~22 vuruş
        shooter.lastHit = now;
        const dmg = clamp(Math.round(Number(m.dmg) || 0), 1, 150);
        victim.hp = Math.max(0, victim.hp - dmg);
        sendJson(victim.ws, { t: "dmg", amount: dmg, name: shooter.name, x: shooter.x, z: shooter.z });
        if (victim.hp <= 0) {
            victim.dead = true;
            victim.deaths++;
            victim.respawnAt = now + RESPAWN_MS;
            shooter.kills++;
            sendAll(playersOf(lobby), {
                t: "kill",
                killer: shooter.name,
                victim: victim.name,
                killerId: shooter.id,
                victimId: victim.id,
                kills: shooter.kills
            });
            broadcast(lobby, { t: "lobby", lobby: stateOf(lobby) });
            if (lobby.mode === "kill" && shooter.kills >= lobby.limit) endMatch(lobby, "kill");
        }
    }

    function handleChat(ws, m) {
        const meta = ws._arena;
        if (!meta) return;
        const lobby = lobbies.get(meta.lobbyId);
        if (!lobby) return;
        const p = lobby.players.get(meta.playerId);
        if (!p) return;
        const now = Date.now();
        if (now - (p.lastChat || 0) < 400) return; // spam koruması
        const text = cleanName(m.text, 140);
        if (!text) return;
        p.lastChat = now;
        const msg = { t: "chat", id: p.id, name: p.name, text };
        lobby.chat.push(msg);
        while (lobby.chat.length > 30) lobby.chat.shift();
        broadcast(lobby, msg);
    }

    /* ---------- döngüler ---------- */

    const tick = setInterval(() => {
        const now = Date.now();
        for (const lobby of [...lobbies.values()]) {
            if (lobby.state === "countdown") {
                if (lobby.players.size < needed(lobby)) {
                    lobby.state = "waiting";
                    lobby.countdownEnds = 0;
                    broadcast(lobby, { t: "lobby", lobby: stateOf(lobby) });
                } else if (now >= lobby.countdownEnds) {
                    startMatch(lobby);
                }
            } else if (lobby.state === "playing") {
                for (const p of lobby.players.values()) {
                    if (p.dead && p.respawnAt && now >= p.respawnAt) {
                        p.dead = false;
                        p.hp = 100;
                        p.respawnAt = 0;
                        p.shieldUntil = now + SHIELD_MS;
                        sendJson(p.ws, { t: "respawn" });
                        broadcast(lobby, { t: "lobby", lobby: stateOf(lobby) });
                    }
                }
                if (lobby.mode === "time" && lobby.endsAt && now >= lobby.endsAt) endMatch(lobby, "time");
                else if (lobby.mode === "kill" && playersOf(lobby).some((p) => p.kills >= lobby.limit)) endMatch(lobby, "kill");
            } else if (lobby.state === "ended") {
                if (now >= lobby.restartAt) {
                    if (lobby.players.size < needed(lobby)) {
                        lobby.state = "waiting";
                        broadcast(lobby, { t: "lobby", lobby: stateOf(lobby) });
                    } else {
                        startMatch(lobby);
                    }
                }
            }
        }
    }, TICK_MS);
    if (tick.unref) tick.unref();

    const snap = setInterval(() => {
        for (const lobby of lobbies.values()) {
            if (lobby.state !== "playing" && lobby.state !== "countdown") continue;
            const d = [];
            const s = [];
            for (const p of lobby.players.values()) {
                d.push([p.id, r2(p.x), r2(p.y), r2(p.z), r2(p.yaw), r2(p.pitch), p.dead ? 1 : 0, p.wp || "r", p.anim || 0]);
                s.push([p.id, p.kills, p.deaths]);
            }
            sendAll(playersOf(lobby), { t: "snap", d, s });
        }
    }, SNAP_MS);
    if (snap.unref) snap.unref();

    /* ---------- bağlantı ---------- */

    wss.on("connection", (ws) => {
        ws._arena = null;
        ws._alive = true;
        browsers.add(ws);
        sendJson(ws, { t: "hello", v: 1 });
        broadcastList();

        ws.on("message", (buf) => {
            let m;
            try {
                m = JSON.parse(String(buf));
            } catch (e) {
                return;
            }
            if (!m || typeof m !== "object") return;
            switch (m.t) {
                case "browse":
                    browsers.add(ws);
                    broadcastList();
                    break;
                case "create":
                    handleCreate(ws, m);
                    break;
                case "join":
                    handleJoin(ws, m);
                    break;
                case "leave":
                    removePlayer(ws);
                    browsers.add(ws);
                    broadcastList();
                    break;
                case "state":
                    handleState(ws, m);
                    break;
                case "hit":
                    handleHit(ws, m);
                    break;
                case "chat":
                    handleChat(ws, m);
                    break;
                case "ping":
                    sendJson(ws, { t: "pong", c: m.c });
                    break;
                default:
                    break;
            }
        });

        ws.on("close", () => {
            browsers.delete(ws);
            removePlayer(ws);
        });
        ws.on("error", () => {
            browsers.delete(ws);
            removePlayer(ws);
        });
    });

    return {
        mountPath: "/games/esekfps/ws",
        handleUpgrade(req, socket, head) {
            wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
        },
        handleClose() {
            clearInterval(tick);
            clearInterval(snap);
        }
    };
}

module.exports = { createArena };
