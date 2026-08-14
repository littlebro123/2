const fs = require('fs').promises;
const path = require('path');
const { WebSocket, ProxyAgent, fetch } = require('undici');
const { socksDispatcher } = require('fetch-socks');
const { parentPort, workerData } = require('worker_threads');

// ── CRITICAL: global error handlers ──────────────────────────────────────────
// Without these, any unhandled rejection inside create_bot's async IIFE would
// silently kill the bot — no log, no dead event, parent never knows. This was
// a major source of "bots aren't spawning" reports: the bot died at line N
// inside the IIFE and the worker just sat there with 0 active bots, ready for
// the next spawn but looking totally dead from the parent's perspective.
process.on('unhandledRejection', (reason, p) => {
    console.error(`[pool worker] UNHANDLED REJECTION:`, reason?.stack || reason?.message || reason);
});
process.on('uncaughtException', (err) => {
    console.error(`[pool worker] UNCAUGHT EXCEPTION:`, err?.stack || err?.message || err);
    // Don't crash — let the worker keep running so other bots survive.
    // The affected bot's closure is dead, but the worker can still accept
    // new spawn messages.
});

// ─────────────────────────────────────────────────────────────────────────────
// Worker pool support (multi-bot per worker).
//
// Two modes:
//   1. Legacy mode: workerData is a 13-element array. One bot per worker.
//      Used by ghost workers (spawnOneGhost). Backward-compatible.
//   2. Pool mode: workerData is { pool_mode: true, compiled_module }.
//      MULTI-BOT: the worker compiles WASM once, then accepts multiple
//      "spawn" messages over its lifetime. Each spawn creates a NEW bot
//      inside the same process — all bots share the compiled WASM module
//      (compile cost amortized) but each has its own WebAssembly.Instance
//      and its own per-bot state (closures inside create_bot). The worker
//      stays alive forever; bot death does NOT terminate the worker.
//
// Why multi-bot? With 1 Worker = 1 Bot, spawning 100 bots means 100 V8
// isolates (~30MB each = 3GB). With multi-bot, 1-2 Workers handle all
// 100 bots — V8 isolate cost is amortized across all bots in that Worker.
// ─────────────────────────────────────────────────────────────────────────────
const POOL_MODE = workerData && typeof workerData === 'object'
    && !Array.isArray(workerData) && workerData.pool_mode === true;

// Legacy-mode config: built ONCE from workerData at module load. Pool mode
// builds a fresh cfg per spawn inside processSpawnMessage().
let LEGACY_CFG = null;
let LEGACY_PROXY = null;
let LEGACY_URL = null;
if (!POOL_MODE) {
    const [_user_agent, _proxy, _server_code, _upgrade_data, _bot_name, _bot_pathfind,
     _build, _time, _bot_messages, _target_x, _target_y, _followbot_config,
     _first_packet_msg_verify] = workerData;
    LEGACY_CFG = {
        user_agent: _user_agent,
        server_code: _server_code,
        upgrade_data: _upgrade_data,
        bot_name: _bot_name,
        bot_pathfind: _bot_pathfind,
        build: _build,
        time: _time,
        bot_messages: _bot_messages,
        target_x: _target_x,
        target_y: _target_y,
        followbot_config: _followbot_config,
        first_packet_msg_verify: _first_packet_msg_verify,
    };
    LEGACY_PROXY = _proxy;
    LEGACY_URL = _server_code;
}

// In pool mode, the parent passes a pre-compiled WebAssembly.Module so the
// worker doesn't re-read bot.wasm from disk + re-compile. Saves ~50ms per
// spawn. WebAssembly.Module is structured-cloneable so this is safe.
const PARENT_COMPILED_MODULE = POOL_MODE ? workerData.compiled_module : null;

if (!POOL_MODE) {
    // Legacy path: log proxy immediately so old behavior is preserved.
    console.log(`Bot initializing with proxy: ${LEGACY_PROXY}`);
} else {
    console.log(`[pool worker] starting, will reuse parent's compiled WASM module`);
}

// MASSDBG: set env var MASSDBG=1 to enable verbose diagnostic logging on stderr.
const MASSDBG = process.env.MASSDBG === "1" || process.env.MASSDBG === "true";
function dbg(...args) {
    if (MASSDBG) console.error(`[MASSDBG]`, ...args);
}

// Generate a random ASCII bot name (5-24 chars from printable ASCII).
// Called per-spawn in pool mode (so each bot gets its own name).
function generate_bot_name() {
    // ═══════════════════════════════════════════════════════════════
    // 🎯 CUSTOM BOT NAMES - Edit this list to customize your bot names!
    // ═══════════════════════════════════════════════════════════════
    const customNames = [
        "dsc.gg/prontop",
        "Pr owns this game",
        "BT owns this game",
        "dsc.gg/prontop",
        "this server has been fucked",
        "RedHydraX on top",
        "I own arras",
        "Harras is skidded",
        "Harras is a scam",
        "Hydra owns this server",
        "dsc.gg/prontop join"
    ];
    
    // Pick a random name from the list
    const randomIndex = Math.floor(Math.random() * customNames.length);
    return customNames[randomIndex];
    
    // ═══════════════════════════════════════════════════════════════
    // Original random character generator (commented out):
    /*
    let name = "";
    const chars = ` !"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\]^_abcdefghijklmnopqrstuvwxyz{|}~`;
    const min_name_len = 5;
    const max_name_len = 24;
    const name_len = Math.floor(Math.random() * (max_name_len - min_name_len + 1)) + min_name_len;
    for (let i = 0; i < name_len; i++) name += chars[Math.floor(Math.random() * chars.length)];
    return name;
    */
}

// Multi-bot tracking (pool mode only). Maps botId -> true while the bot is
// alive. Used by the parent to track per-worker bot count via dead events.
const activeBots = new Map();
// Registry of per-bot target objects. Updated when a bot is created and
// cleared when it dies. Used by the position message handler to
// broadcast mouse positions to follow-mouse bots in this worker.
const activeBotTargets = new Map();
// Last position broadcast from the userscript — re-applied on every respawn
// so bots never wander with a stale/zero target after death.
let lastPositionUpdate = null;

function applyPositionToTarget(t, msg) {
    if (!t || !msg || msg.x == null || msg.y == null) return;
    if (t.follow_mouse) {
        t.x = msg.x + (msg.mouseX || 0);
        t.y = msg.y + (msg.mouseY || 0);
        t.mouseX = msg.mouseX || 0;
        t.mouseY = msg.mouseY || 0;
    }
    t.needs_position_refresh = true;
}

function reapplyLastPosition(target) {
    if (lastPositionUpdate && target) {
        applyPositionToTarget(target, lastPositionUpdate);
    }
}
let nextBotId = 1;  // fallback if parent doesn't assign an id

// Normal fetch was having some errors if it failed, so figured I'd do this to prevent the process from crashing.
function safe_fetch(url, agent, options = {}) {
    options.dispatcher = agent;
    return fetch(url, options).catch(err => {
        return {
            ok: false,
            status: 0,
            json: async () => ({}),
            text: async () => "",
        };
    });
}

function create_bot(url, proxy, connection_count, cfg, botId) {
    // Wrap the entire async IIFE in a try/catch so any error (WASM init
    // failure, eval throw in protocol_utils, network setup crash, etc.)
    // is logged AND reported to the parent via a "dead" message. Without
    // this, the IIFE rejection is silent — the bot just vanishes and the
    // parent never decrements its botCount, leading to "bots aren't
    // spawning" symptoms where the worker is alive but stuck.
    (async () => {
      try {
        // ── Per-bot config (locals — NOT module-level) ────────────────────
        // In pool mode, cfg is passed by processSpawnMessage. In legacy mode,
        // cfg is LEGACY_CFG (built once from workerData). These local consts
        // are captured by the closure below, so each bot has its own config
        // unaffected by subsequent spawns in the same worker.
        const user_agent = cfg.user_agent;
        const server_code = cfg.server_code;
        const upgrade_data = cfg.upgrade_data;
        const bot_name = cfg.bot_name;
        const bot_pathfind = cfg.bot_pathfind;
        const build = cfg.build;
        const time = cfg.time;
        const bot_messages = cfg.bot_messages;
        const target_x = cfg.target_x;
        const target_y = cfg.target_y;
        const followbot_config = cfg.followbot_config;
        const first_packet_msg_verify = cfg.first_packet_msg_verify;

        // Per-bot state — was module-level (which would race between bots
        // in multi-bot mode). Now safely scoped to this bot's closure.
        let bot_can_deinvuln = true;  // always true after spawn (was set by parentPort.onmessage in old code)

        // Per-bot dbg() that includes the bot's server_code + botId in the prefix.
        // Shadows the module-level dbg() so all existing dbg(...) calls inside
        // create_bot automatically get the per-bot prefix.
        const _bot_tag = botId != null ? `#${botId}` : "?";
        function dbg(...args) {
            if (MASSDBG) console.error(`[MASSDBG ${server_code || "?"}${_bot_tag}]`, ...args);
        }

        // Per-bot postDeath — includes botId so the parent knows which bot died.
        // In pool mode, also removes the bot from activeBots. The worker itself
        // keeps running and can accept new spawn messages.
        function postDeath(code) {
            try { activeBots.delete(botId); } catch (_) {}
            try { activeBotTargets.delete(botId); } catch (_) {}
            if (POOL_MODE) {
                parentPort.postMessage({ type: "dead", code, id: botId });
            } else {
                parentPort.postMessage(code);
            }
        }

        let [decode_packet, update_parser, broadcast_parser, mockup_parser, player_tab_parser, room_parser, maze_map_manager, yield_control_comps_from_angle, packet_constructors] = eval(await fs.readFile(path.resolve(__dirname, './protocol_utils.js'), "utf8"));
        // use this if you're using socks proxies
        /*let [host, port, user, pass] = proxy.split(':');
        let agent_options = {
            type: 5,
            host: host,
            port: parseInt(port, 10) || 1080
        };
        if (user && pass) {
            agent_options.userId = user;
            agent_options.password = pass;
        };
        let agent = socksDispatcher(agent_options);*/
        // DEBUG: if MASS_BOT_NO_PROXY env is set, skip the proxy entirely
        // (used for local testing when the datacenter proxy is unreachable).
        let agent = process.env.MASS_BOT_NO_PROXY ? undefined : new ProxyAgent("http://" + proxy);
        if (process.env.MASS_BOT_NO_PROXY) console.log(`[MASSDBG] NO_PROXY mode: connecting directly (no proxy)`);
        let e = [],
            t = (t, r) => {
                e[t] = r
            },
            r = null,
            a = () => ((null == r || 0 === r.byteLength) && (r = u8 = new Uint8Array(f.e.buffer)),
                r),
            n = null,
            o = () => ((null == n || 0 === n.byteLength) && (n = new Int32Array(f.e.buffer)),
                n),
            s = null,
            i = () => ((null == s || 0 === s.byteLength) && (s = new Float64Array(f.e.buffer)),
                s),
            d = new TextEncoder("utf-8"),
            l = new TextDecoder("utf-8", {
                ignoreBOM: !0
            });
        l.decode();
        let c = /^[\x00-\x7f]*$/,
            u = (e, t) => {
                if (c.test(t)) {
                    let len = t ? (t.length ? t.length : 0) : 0;
                    let r = f.d(len, 1),
                        n = a();
                    for (let e = 0; e < len; e++)
                        n[r + e] = t.charCodeAt(e);
                    o().set([r, len], e >> 2)
                } else
                    y(e, d.encode(t))
            },
            p = (e, t) => {
                null != t && u(e, t)
            },
            y = (e, t) => {
                let r = f.d(t.length, 1);
                a().set(t, r),
                o().set([r, t.length], e >> 2)
            },
            h = (e, t) => {
                let r = f.d(t.length << 3, 8);
                i().set(t, r >> 3),
                    o().set([r, t.length], e >> 2)
            },
            m = [
                [(e, r, n) => {
                        // r = l.decode(a().subarray(r, r + n)),
                        t(e,
                            /* ( () => {
                                                let e = document.createElement("div");
                                                return e.id = r,
                                                document.body.appendChild(e),
                                                e
                                            }
                                            )() */
                            {})
                    }, (t, r) => {
                        y(t, (r = e[r]).shift())
                    }, (t, r) => {
                        //t = e[t],
                        //r >>>= 0,
                        //t.strokeStyle = `rgb(${r >> 16},${r >> 8 & 255},${255 & r})`
                    }, (t, r, a) => {
                        //(t = e[t]).moveTo(r, a)
                    }, () => {
                        /*let e = document.createElement("script");
                        e.defer = !0,
                        e.src = "https://static.cloudflareinsights.com/beacon.min.js",
                        e.setAttribute("data-cf-beacon", JSON.stringify({
                            token: "arras.io" === location.hostname.slice(-8) ? "ff5561cea47c47eaafe62003a2bb80fe" : "arrax.io" === location.hostname.slice(-8) ? "7ce137179299421288a5a93c26f71e2c" : "arras.netlify.app" === location.hostname.slice(-17) ? "73db2851ba12432c968cae9c6b385f3a" : "arras.cx" === location.hostname.slice(-8) ? "a5ebfa0ea9364b2ca5cddf829c28095e" : "1a3464390f784a2a800f401f1bfa6a30"
                        })),
                        document.body.appendChild(e)*/
                    }, t => /* (t = e[t]).readyState */ 1, () => true, (t, r, a, n, o, s) => {
                        /*t = e[t],
                        r = e[r],
                        t.drawImage(r, a, n, o, s)*/
                    }, t => {
                        //(t = e[t]).clip()
                    }, (e, r, n) => {
                        // r = l.decode(a().subarray(r, r + n)),
                        t(e,
                            /*( () => {
                                                let e = new Image;
                                                return e.src = r,
                                                e
                                            }
                                            )()*/
                            {})
                    }, t => /*!!((t = e[t]).captureStream && MediaRecorder && MediaRecorder.isTypeSupported("video/webm"))*/ true, (t, r, a, n) => {
                        //t = e[t],
                        //r >>>= 0,
                        //a >>>= 0,
                        //t.texParameteri(r, a, n)
                    }, e => {
                        /*t(e, e => {
                            (async () => navigator.clipboard.write([new ClipboardItem({
                                [e.type]: e
                            })]))().catch(e => alert("Failed to copy!"))
                        }
                        )*/
                    }, t => {
                        //(t = e[t]).id = "canvas",
                        //document.body.appendChild(t)
                    }, (t, r) => {
                        //(t = e[t]).lineWidth = r
                    }, (e, t, r, n) => {
                        // console.log(e = l.decode(a().subarray(e, e + t)), r = l.decode(a().subarray(r, r + n)))
                    }, e => {
                        t(e,
                            /*( () => {
                                                let e = [];
                                                try {
                                                    navigator.keyboard.getLayoutMap().then(t => {
                                                        e.push(Array.from(t).join("\n"))
                                                    }
                                                    ).catch(t => {
                                                        e.push("")
                                                    }
                                                    )
                                                } catch (t) {
                                                    e.push("")
                                                }
                                                return e
                                            }
                                            )()*/
                            [])
                    }, (t, r, a) => {
                        //t = e[t],
                        //r >>>= 0,
                        //a = e[a],
                        //t.bindTexture(r, a)
                    }, () => false, (t, r, n, o, s) => {
                        //t = e[t],
                        //r >>>= 0,
                        //n = a().subarray(n, n + o),
                        //s >>>= 0,
                        //t.bufferData(r, n, s)
                    }, (t, r, a, n, o) => {
                        //(t = e[t]).viewport(r, a, n, o)
                    }, (t, r, a) => {
                        //t = e[t],
                        //r = e[r],
                        //a = e[a],
                        //t.attachShader(r, a)
                    }, (t, r, n, o, s) => {
                        /*(t = e[t])(new Blob([r = a().subarray(r, r + n)],{
                            type: o = l.decode(a().subarray(o, o + s))
                        }))*/
                    }, t => 0 === (t = e[t]).length ? 0 : t[0].status ? 1 : t[0].signature ? 2 : 3, (t, r, a) => {
                        u(t, (r = e[r])[a].name)
                    }, (t, r, n, o) =>
                    /*(t = e[t],
                                r = e[r],
                                n = l.decode(a().subarray(n, n + o)),
                                t.getAttribLocation(r, n))*/
                    {}, (t, r, a, n, o) => {
                        //t = e[t],
                        //r = e[r],
                        //t.uniform3f(r, a, n, o)
                    },
                    t => "boolean" == typeof(t = e[t]), t => (t = e[t]).shift() ?? -1, e => {
                        t(e, /*window*/ {})
                    },
                    e => {
                        u(e,
                            /*( () => {
                                                let e;
                                                try {
                                                    e = localStorage.getItem("arras.io")
                                                } catch (e) {}
                                                return e || ""
                                            }
                                            )()*/
                        "")
                    },
                    e => {
                        u(e, "#" + url)
                    }, (t, r, n, o, s, i) => {
                        /*t = e[t],
                        r = e[r],
                        n = l.decode(a().subarray(n, n + o)),
                        s = l.decode(a().subarray(s, s + i)),
                        t(new Blob([r],{
                            type: n
                        }), s)*/
                    }, (t, r, n, o) => {
                        // t = l.decode(a().subarray(t, t + r)),
                        // n = e[n],
                        // o >>>= 0,
                        // fetch(t).then(e => e.arrayBuffer()).then(e => e.byteLength).catch( () => -1).then(e => n.push(o, e))
                    }, (t, r, a) => {
                        //t = e[t],
                        //r = e[r],
                        //t.uniform1i(r, a)
                    }, (e, t) => {
                        /*e = l.decode(a().subarray(e, e + t));
                        let r = document.createElement("canvas");
                        try {
                            return r.getContext(e, {
                                failIfMajorPerformanceCaveat: !0
                            }) ? 3 : r.getContext(e) ? 2 : 1
                        } catch (e) {}
                        return 0*/
                    }, (t, r) => {
                        //r = e[r],
                        h(t, (() => {
                            /*r.style.position = "absolute",
                            r.style.display = "inline-block",
                            r.style.width = "auto",
                            r.style.height = "auto",
                            r.style.overflow = "hidden",
                            r.style.transformOrigin = "top left",
                            r.style.transform = "";
                            let e = r.getBoundingClientRect();
                            return [e.width, e.height]*/
                            [0, 0]
                        })())
                    },
                    t => {
                        //(t = e[t]).focus()
                    }, () => /*"ontouchstart"in document.body && /android|mobi/i.test(navigator.userAgent)*/ "", (t, r) => {
                        u(t, r = e[r])
                    },
                    t => (t = e[t]).shift(), t => "number" == typeof(t = e[t]), (t, r) => {
                        //t = e[t],
                        //r >>>= 0,
                        //t.clear(r)
                    }, () =>
                    /*!document.createElement("canvas").getContext("webgl", {
                                    failIfMajorPerformanceCaveat: !0
                                })*/
                    false, (t, r, n, o, s) => {
                        //t = e[t],
                        //r = l.decode(a().subarray(r, r + n)),
                        //t.fillText(r, o, s)
                    }, (r, a, n) => {
                        //a = e[a],
                        //n >>>= 0,
                        t(r, /*a.getParameter(n)*/ [])
                    }, (t, r) => {
                        //t = e[t],
                        //r >>>= 0,
                        //t.disable(r)
                    }, (t, r) => {
                        //(t = e[t]).font = `${r}px Ubuntu`
                    },
                    t => {
                        let r = (t = e[t])[0];
                        return t[0] = !1,
                            r
                    }, (t, r, n) => {
                        t = e[t];
                        r = a().subarray(r, r + n);
                        if (first_msg) {
                            r = new Uint8Array(first_packet_msg_verify);
                            first_msg = false;
                        };
                        1 === t.readyState && t.send(r); 
                    }, (t, r) => (t = e[t])[r].clients, (t, r, a, n, o) => {
                        //(t = e[t]).strokeRect(r, a, n, o)
                    }, (t, r) => {
                        //t = e[t],
                        //r = e[r],
                        //t.compileShader(r)
                    }, () => performance.now() + 1000000, t => {
                        //(t = e[t]).remove()
                    }, (t, r, n, o) => {
                        //t = e[t],
                        //r = e[r],
                        //n = l.decode(a().subarray(n, n + o)),
                        //t.shaderSource(r, n)
                    }, () => /*Date.now()*/ 0, t => t = e[t], () => {
                        /*try {
                            document.body.requestFullscreen()
                        } catch (e) {}*/
                    }, (t, r, n) => {
                        t = l.decode(a().subarray(t, t + r)),
                        t = t.replace(".uvwx.xyz:2222", "-c.uvwx.xyz:8443/2222"),
                        n = e[n];
                        if (!t.includes("clientCount")) {
                            if (!t.includes("/status")) {
                                if (!t.includes("signature")) {
                                    safe_fetch(t, agent).then(e => e.json()).then(e => {
                                        n.push(e),
                                        g()
                                    });
                                } else {
                                    n.push({}),
                                    g()
                                } 
                            } else {
                                // Replace the real fetch (reduce traffic)
                                (async () => {
                                    n.push(JSON.parse(await fs.readFile(path.resolve(__dirname, './servers.txt')))),
                                    g()
                                })();
                            }
                        } else {
                            n.push({"ok": true, "clients": 500});
                            g()
                        }
                    }, (t, r) => {
                        //(t = e[t]).globalAlpha = r
                    },
                    t => /*(t = e[t]).complete*/ true, t => (t = e[t]).shift(), () => /*navigator.hardwareConcurrency || -1*/ 16, (e, t) => {
                        //e = l.decode(a().subarray(e, e + t)),
                        //location.hash = `#${e}`
                    }, () => /*crypto.getRandomValues(new Uint32Array(1))[0]*/ 0, (t, r) => {
                        u(t, (r = e[r]).shift() ?? "")
                    }, (e, t) => {
                        /*e = l.decode(a().subarray(e, e + t)),
                        location.hash = e;*/
                    }, (t, r, a) => {
                        //(t = e[t]).width = r,
                        //t.height = a
                    }, () => true, () => {
                        /*try {
                            location.reload()
                        } catch (e) {}*/
                    }, (t, r) => {
                        //t = e[t],
                        //r = e[r],
                        //t.linkProgram(r)
                    }, (t, r, a, n) => {
                        //t = e[t],
                        //r >>>= 0,
                        //t.drawArrays(r, a, n)
                    }, (t, r) => {
                        u(t, /*(r = e[r]).shift().signature*/ "")
                    },
                    t => (t = e[t]).shift().clients, (r, a) => {
                        key_press("Enter", 13);
                        t(r, Object.values((a = e[a]).shift().status))
                    }, (r, n, o, s) => {
                        //n = e[n],
                        //o = l.decode(a().subarray(o, o + s)),
                        t(r,
                            /*( () => {
                                                try {
                                                    return n[o]
                                                } catch (e) {
                                                    return n
                                                }
                                            }
                                            )()*/
                            0)
                    },
                    e => {
                        u(e,
                            /* ( () => {
                                                let e = document.createElement("canvas").getContext("webgl");
                                                if (!e)
                                                    return "";
                                                let t = [e.RENDERER, e.VENDOR]
                                                    , r = e.getExtension("WEBGL_debug_renderer_info");
                                                return null != r && t.push(r.UNMASKED_RENDERER_WEBGL, r.UNMASKED_VENDOR_WEBGL),
                                                t.map(t => e.getParameter(t)).join("\n")
                                            }
                                            )()*/
                            [])
                    },
                    e => {
                        u(e, "")
                    }, () => true, (e, t) => {
                        /*
                        e = a().subarray(e, e + t);
                        try {
                            return new WebAssembly.Instance(new WebAssembly.Module(e)).exports.b(BigInt(0)) === BigInt(0)
                        } catch (e) {}
                        return !1 */
                    },
                    e => {
                        t(e,
                            /*e => (e.preventDefault(),
                                            e.returnValue = "",
                                            "")*/
                            function() {})
                    }, () => true, (t, r, n) => {
                        //t = e[t],
                        //r = l.decode(a().subarray(r, r + n)),
                        //console.log(r, t),
                        //t.value = r
                    },
                    e => {
                        t(e, /*document.createElement("canvas")*/ {})
                    },
                    e => {
                        t(e,
                            (() => {
                                let e = [!1, !1],
                                    t = () => {
                                        e[0] = true;
                                        g();
                                        setTimeout(t, 0);
                                    };
                                setTimeout(t, 0);
                                return e;
                            })())
                    },
                    e => {
                        u(e, "arras.io")
                    },
                    t => (t = e[t]).shift() || 0, t => {
                        //(t = e[t]).addEventListener("focus", () => t.select())
                    },
                    t => {
                        //(t = e[t]).stroke()
                    }, (t, r, a, n, o, s, i, d, l) => {
                        //r >>>= 0,
                        //a = e[a],
                        //d >>>= 0,
                        //l >>>= 0,
                        y(t,
                            /*( () => {
                                                let e = new Uint8Array(r);
                                                return a.readPixels(n, o, s, i, d, l, e),
                                                e
                                            }
                                            )()*/
                            [])
                    },
                    t => {
                        //(t = e[t]).lineJoin = "round",
                        //t.lineCap = "round",
                        //t.textAlign = "left",
                        //t.textBaseline = "middle"
                    }, () => {
                        /*let e = !1;
                        addEventListener("error", t => {
                            if (e)
                                return;
                            e = !0;
                            let {message: r, filename: a, lineno: n, colno: o, error: s} = t;
                            s && (s = s.toString()),
                            (null != s || 0 != n || 0 != o) && prompt("The game may have crashed, refresh the page to recover from error.\n\nError information:", JSON.stringify({
                                message: r,
                                filename: a,
                                lineno: n,
                                colno: o,
                                error: s
                            }))
                        }
                        )*/
                    }, (t, r, a) => {
                        //t = e[t],
                        //r >>>= 0,
                        //a >>>= 0,
                        //t.blendFunc(r, a)
                    },
                    t => {
                        //(t = e[t]).lineCap = "round"
                    },
                    t => (t = e[t]).pop(), (t, r) => {
                        //(t = e[t]).font = `bold ${r}px Ubuntu`
                    },
                    t => {
                        //(t = e[t]).fill()
                    }, (t, r, a, n) => {
                        /*t = e[t],
                        r = e[r],
                        t.drawImage(r, a, n)*/
                    }, (t, r, a, n, o) => {
                        //t = e[t],
                        //r >>>= 0,
                        //n >>>= 0,
                        //t.drawElements(r, a, n, o)
                    }, (t, r, a) => {
                        //t = e[t],
                        //r >>>= 0,
                        //t.strokeStyle = `rgba(${r >> 16},${r >> 8 & 255},${255 & r},${a})`
                    },
                    t => {
                        /*((t = e[t]).videoRecorder || (t.videoRecorder = new MediaRecorder(t.captureStream(30),{
                                            mimeType: MediaRecorder.isTypeSupported("video/webm;codecs=vp8") ? "video/webm;codecs=vp8" : "video/webm",
                                            videoBitsPerSecond: 2097152,
                                            audioBitsPerSecond: 0
                                        })),
                                        "inactive" === t.videoRecorder.state) ? (t.videoRecorder.start(),
                                        !1) : (t.videoRecorder.stop(),
                                        !0)*/
                    }, (t, r, a) => {
                        //t = e[t],
                        //r >>>= 0,
                        //t.pixelStorei(r, a)
                    }, (t, r) => {
                        //t = e[t],
                        //r >>>= 0,
                        //t.depthFunc(r)
                    }, (t, r) => {
                        //t = e[t],
                        //r >>>= 0,
                        //t.enableVertexAttribArray(r)
                    },
                    t => {
                        //(t = e[t]).style.clipPath = "none"
                    }, (t, r, a) => {
                        //(t = e[t]).translate(r, a)
                    }, (t, r) => {
                        u(t, "127.0.0.1")
                    }, () => true, t => {
                        //t = e[t],
                        //addEventListener("beforeunload", t)
                    }, (r, a) => {
                        a = e[a],
                            t(r,
                                /*( () => {
                                                    let e = atob(a.toDataURL().split(",")[1])
                                                        , t = new Uint8Array(e.length);
                                                    for (let r = 0; r < e.length; r++)
                                                        t[r] = e.charCodeAt(r);
                                                    return t
                                                }
                                                )()*/
                                [])
                    }, (t, r) => {
                        //t = e[t],
                        //r >>>= 0,
                        //t.activeTexture(r)
                    }, (r, n, o, s, i) => {
                        //n = e[n],
                        //o = e[o],
                        //s = l.decode(a().subarray(s, s + i)),
                        t(r, {})
                    },
                    t => {
                        // (t = e[t]).lineCap = "butt"
                    },
                    t => "string" == typeof(t = e[t]), (e, t) => {
                        // open(e = l.decode(a().subarray(e, e + t)), "_blank", "noopener")
                    }, (e, t) => (e = a().subarray(e, e + t),
                        WebAssembly.validate(e)), (t, r) => {
                        //t = e[t],
                        //r = e[r],
                        //t.replaceWith(r)
                    }, (t, r, a, n, o, s) => {
                        //(t = e[t]).style.left = `${r}px`,
                        //t.style.top = `${a}px`,
                        //t.style.width = `${n}px`,
                        //t.style.height = `${o}px`,
                        //t.style.transform = `scale(${s}, ${s})`
                    }, () => {
                        /*let e = ramp = ramp || {};
                        e.que = e.que || [],
                        e.passiveMode = !0,
                        _pwGA4PageviewId = Date.now().toString();
                        let t = dataLayer = dataLayer || []
                        , r = gtag = gtag || function() {
                            t.push(arguments)
                        }
                        ;
                        r("js", new Date),
                        r("config", "UA-120544149-1"),
                        r("event", "ramp_js", {
                            send_to: "UA-120544149-1",
                            pageview_id: _pwGA4PageviewId
                        })*/
                    },
                    t => {
                        e[t >>>= 0] = null
                    }, (t, r) => false, e => {
                        t(e, null)
                    },
                    t =>
                    /*(t = e[t],
                                document.activeElement === t)*/
                    {
                        false
                    }, (r, a) => {
                        t(r, (() => {
                            let e = [];
                            return e
                            /*addEventListener("mousedown", t => {
                                                        (e.push(1, t.clientX, t.clientY, t.button),
                                                        g())
                                                    }
                                                    ),
                                                    addEventListener("mousemove", t => {
                                                        (e.push(2, t.clientX, t.clientY),
                                                        g())
                                                    }
                                                    ),
                                                    addEventListener("mouseup", t => {
                                                        (e.push(3, t.clientX, t.clientY, t.button),
                                                        g())
                                                    }
                                                    ),
                                                    addEventListener("wheel", t => {
                                                        (t.preventDefault(),
                                                        e.push(4, t.clientX, t.clientY, t.deltaY * (1 === t.deltaMode ? 40 : 2 === t.deltaMode ? 320 : 1)),
                                                        g())
                                                    }
                                                    ),*/
                        })())
                    }, (t, r) => {
                        //(t = e[t]).font = `${r}px Trebuchet MS`
                    }, (t, r) => (t = e[t])[r].uptime, () => /*new Date(new Date().getFullYear(),0,1).getTimezoneOffset()*/ 0, e => {
                        t(e, [])
                    }, (t, r, a, n, o, s, i) => {
                        //t = e[t],
                        //r >>>= 0,
                        //n >>>= 0,
                        //o = o > 0,
                        //t.vertexAttribPointer(r, a, n, o, s, i)
                    }, (t, r) => {
                        u(t, (r = e[r]).protocol)
                    }, (t, r, a, n, o) => {
                        //(t = e[t]).scissor(r, a, n, o)
                    }, () => /*innerWidth*/ 0, t => (t = e[t]).length || 0, () => /*devicePixelRatio*/ 1, (t, r) => {
                        //t = e[t],
                        //r = e[r],
                        //t.appendChild(r)
                    }, (t, r, a) => {
                        u(t, (r = e[r])[a].host)
                    }, (r, a, n) => {
                        //a = e[a],
                        //n = n > 0,
                        t(r,
                            /*a.getContext("2d", {
                                                alpha: n
                                            })*/
                            {})
                    },
                    t => !(t = e[t]), (r, a) => {
                        t(r, /*(a = e[a]).createTexture()*/ {})
                    }, (t, r, a, n, o) => {
                        //t = e[t],
                        //r >>>= 0,
                        //a >>>= 0,
                        //n >>>= 0,
                        //o >>>= 0,
                        //t.blendFuncSeparate(r, a, n, o)
                    }, (t, r, n, o, s) => {
                        //t = e[t],
                        //r = l.decode(a().subarray(r, r + n)),
                        //t.strokeText(r, o, s)
                    }, (t, r, a, n) => {
                        //t = e[t],
                        //r = e[r],
                        //t.uniform2f(r, a, n)
                    }, (r, a) => {
                        // a = e[a],
                        t(r, /*new Promise(e => a.toBlob(e))*/ {})
                    }, (t, r, n, o) => {
                        //t = e[t],
                        //r = e[r],
                        //n = l.decode(a().subarray(n, n + o)),
                        //t.then(e => r(e, n))
                    }, () => {
                        /*let e = () => arrasAdDone = true
                        , t = document.createElement("script");
                        t.async = !0,
                        t.src = "https://cdn.intergient.com/1024850/73985/ramp.js",
                        t.onload = () => {
                            ramp.que.push(e),
                            setTimeout(e, 2e4)
                        }
                        ,
                        t.onerror = e,
                        document.body.appendChild(t)*/
                    }, (r, a) => {
                        t(r, (a = e[a])[1])
                    }, (t, r, n, o) => {
                        /*(t = e[t])(new Blob([r = e[r]],{
                            type: n = l.decode(a().subarray(n, n + o))
                        }))*/
                    },
                    e => {
                        /*t(e, (e, t) => {
                            let r = URL.createObjectURL(e)
                            , a = document.createElement("a");
                            a.style.display = "none",
                            a.setAttribute("download", t),
                            a.setAttribute("href", r),
                            document.body.appendChild(a),
                            a.click(),
                            a.remove(),
                            URL.revokeObjectURL(r)
                        }
                        )*/
                    },
                    t => /*(t = e[t])[0].timestamp*/ 0, (r, a, n) => {
                        //a = e[a],
                        //n >>>= 0,
                        t(r, /*a.createShader(n)*/ {})
                    },
                    e => {
                        u(e, 'Error\n    at <anonymous>:4:33\n    at <anonymous>:8:22')
                    }, () => {
                        //let e = document.activeElement;
                        //null != e && e.blur()
                    }, (t, r) => {
                        u(t, (r = e[r]).shift())
                    },
                    e => {
                        t(e,
                            /*( () => {
                                                let e = [];
                                                return fetch("./CHANGELOG.md").then(e => e.text()).catch( () => "").then(t => e.push(t)),
                                                e
                                            }
                                            )()*/
                            [])
                    },
                    e => {
                        t(e, (() => {
                            // Promise font thing
                            let e = [];
                            return e.push(!0),
                                e
                        })())
                    }, (t, r) => {
                        y(t, r = e[r])
                    }, (t, r, a) => {
                        //t = e[t],
                        //r >>>= 0,
                        //a = e[a],
                        //t.bindBuffer(r, a)
                    }, (t, r) => {
                        u(t, /*(r = e[r]).lastValue*/ 0)
                    }, (t, r, a, n, o, s) => {
                        //(t = e[t]).arc(r, a, n, o, s)
                    }, (r, a, n) => {
                        //a = e[a],
                        //n = n > 0,
                        t(r,
                            /*a.getContext("webgl", {
                                                antialias: n,
                                                premultipliedAlpha: !0,
                                                failIfMajorPerformanceCaveat: !0
                                            })*/
                            {})
                    }, (t, r, n) => {
                        //t = e[t],
                        //r = l.decode(a().subarray(r, r + n)),
                        //t.lastValue = r
                    }, (t, r, a) => {
                        //t = e[t],
                        //r >>>= 0,
                        //t.fillStyle = `rgba(${r >> 16},${r >> 8 & 255},${255 & r},${a})`
                    },
                    t => {
                        //(t = e[t]).style.textAlign = "center"
                    },
                    t => {
                        //(t = e[t]).save()
                    }, (t, r) => {
                        // r = e[r],
                        u(t,
                            /*( () => {
                                                try {
                                                    return `${r}`
                                                } catch (e) {
                                                    return ""
                                                }
                                            }
                                            )()*/
                            "")
                    },
                    t => {
                        //(t = e[t]).closePath()
                    },
                    t => /*(t = e[t]).isContextLost()*/ false, (t, r, a, n, o, s, i, d, l, c, u) => {
                        /*t = e[t],
                        i >>>= 0,
                        c = c > 0,
                        u = u > 0,
                        t.style.position = "absolute",
                        t.style.left = `${r}px`,
                        t.style.top = `${a}px`,
                        t.style.width = `${n}px`,
                        t.style.height = `${o}px`,
                        t.style.font = `bold ${s}px/${o}px Ubuntu`,
                        t.style.border = "none",
                        t.style.outline = "none",
                        t.style.padding = "0",
                        t.style.margin = "0",
                        t.style.backgroundColor = "transparent",
                        t.style.setProperty("color", `rgba(${i >> 16},${i >> 8 & 255},${255 & i},${d})`, "important"),
                        t.maxLength = l,
                        t.type = c ? "password" : "text",
                        t.readOnly = u*/
                    }, (t, r) => {
                        //t = e[t],
                        //r >>>= 0,
                        //t.enable(r)
                    }, (t, r, a, n, o, s, i, d, l, c) => {
                        /*t = e[t],
                        r = e[r],
                        t.drawImage(r, a, n, o, s, i, d, l, c)*/
                    },
                    t => {
                        //(t = e[t]).restore()
                    },
                    t => {
                        //(t = e[t]).beginPath()
                    }, (t, r, n) => {
                        //t = e[t],
                        //r = l.decode(a().subarray(r, r + n)),
                        //t.style.cursor = r
                    }, (t, r) => {
                        r = e[r],
                            h(t,
                                /* ( () => {
                                                    let e = r.getBoundingClientRect();
                                                    return [e.top, e.right, e.bottom, e.left]
                                                }
                                                )()*/
                                [0, 0, 0, 0])
                    },
                    e => {
                        t(e, /*document.createElement("div")*/ {})
                    }, (e, t, r) => {
                        t = l.decode(a().subarray(t, t + r)),
                            u(e,
                                /*( () => {
                                                    let e = ""
                                                        , r = document.createElement("span");
                                                    for (let a of (r.style.visibility = "hidden",
                                                    r.style.font = "initial",
                                                    r.style.fontSize = "1920px",
                                                    document.body.appendChild(r),
                                                    ["initial", "sans-serif", "serif", "monospace", "cursive", "fantasy"]))
                                                        for (let n of (r.style.fontFamily = a,
                                                        t))
                                                            r.textContent = n,
                                                            e += `${r.offsetWidth} ${r.offsetHeight}`;
                                                            r.remove();
                                                            console.log(e.slice(0, -1));
                                                        return e.slice(0, -1);
                                                }
                                                )()*/
                                "960 21261068 21261461 2126585 21260 21261015 21260 21261154 21261493 21261141 21262324 21261348 21261920 21261141 21261037 21261173 21260 21261370 2126960 21261173 2126960 2126960 2126960 21260 21261656 21262358 21261532 21261275 21261734 21261049 2126853 21261780 21261920 21261920 21261187 2126465 21261493 21261493 21261225 21261493 21261865 21261493 21261344 2126960 21451281 21451395 2145677 21450 21451015 21450 21451154 21451440 21451141 21452324 21451348 21451920 21451141 21451037 21451173 21450 21451349 21451000 21451173 21451068 21451068 21451068 21450 21451656 21452358 21451532 21451275 21451734 21451049 2145940 21451780 21451920 21451920 21451410 2145465 21451440 21451440 21451225 21451440 21451865 21451440 21451344 2145960 21261068 21261461 2126585 21260 21261015 21260 21261154 21261493 21261141 21262324 21261348 21261920 21261141 21261037 21261173 21260 21261370 2126960 21261173 2126960 2126960 2126960 21260 21261656 21262358 21261532 21261275 21261734 21261049 2126853 21261780 21261920 21261920 21261187 2126465 21261493 21261493 21261225 21261493 21261865 21261493 21261344 2126960 22481056 22481056 2248585 22480 22481015 22480 22481154 22481056 22481141 22482324 22481348 22481920 22481141 22481037 22481173 22480 22481056 22481056 22481056 22481056 22481056 22481056 22480 22481656 22482358 22481532 22481275 22481734 22481049 22481056 22481780 22481920 22481920 22481187 2248465 22481056 22481056 22481225 22481056 22481865 22481056 22481344 2248960 26761331 26761461 2676585 26760 26761015 26760 26761154 2676960 26761141 26762324 26761348 26761920 26761141 26761037 26761173 26760 26761370 2676960 26761172 26761172 26761172 26761194 26760 26761656 26762358 26761532 26761275 26761734 26761049 2676853 26761780 26761920 26761920 26761187 2676465 2676960 2676960 26761225 2676960 26761865 2676960 26761344 2676960 2342993 23421461 2342585 23420 23421015 23420 23421154 23421440 23421141 23422324 23421348 23421920 23421141 23421037 23421173 23420 23421370 2342960 23421173 2342960 2342960 2342960 23420 23421656 23422358 23421532 23421275 23421734 23421049 2342853 23421780 23421920 23421920 23421187 2342465 2342323 23421440 23421225 23421440 23421865 23421440 23421344 234")
                    }, (e, t) => {
                        /*e = l.decode(a().subarray(e, e + t));
                        try {
                            localStorage.setItem("arras.io", e)
                        } catch (e) {}*/
                    },
                    e => {
                        // Figure out how to get rid of
                        t(e,
                            /*( () => {
                                                let e = document.createElement("input");
                                                e.spellcheck = !1,
                                                e.autocomplete = "off",
                                                e.tabIndex = -1,
                                                e.lastValue = e.value;
                                                return e;
                                            }
                                            )()*/
                            [])
                    }, (t, r) => (t = e[t])[r].mspt, (t, r) => {
                        //t = e[t],
                        //r >>>= 0,
                        //t.fillStyle = `rgb(${r >> 16},${r >> 8 & 255},${255 & r})`
                    }, (r, a, n, o) => {
                        //a = e[a],
                        //n = e[n],
                        //o >>>= 0,
                        t(r, /*a.getProgramParameter(n, o)*/ 0)
                    }, (t, r, a, n, o) => {
                        // (t = e[t]).rect(r, a, n, o)
                    }, (r, a) => {
                        /*a = e[a],
                        t(r, new Promise(e => {
                            let t = r => {
                                e(r.data),
                                a.videoRecorder.removeEventListener("dataavailable", t)
                            }
                            ;
                            a.videoRecorder.addEventListener("dataavailable", t)
                        }
                        ))*/
                    }, (t, r, n) => {
                        /*(t = e[t],
                                        r = l.decode(a().subarray(r, r + n)),
                                        t.measureText(r).width)*/
                    }, (t, r, n, o, s, i, d) => {
                        /*t = e[t],
                        r = a().subarray(r, r + n),
                        o = l.decode(a().subarray(o, o + s)),
                        i = l.decode(a().subarray(i, i + d)),
                        t(new Blob([r],{
                            type: o
                        }), i)*/
                    }, (t, r, a, n, o) => {
                        // (t = e[t]).style.clipPath = `xywh(${r}px ${a}px ${n}px ${o}px)`
                    }, (t, r, a, n, o, s, i) => {
                        /*t = e[t],
                        r >>>= 0,
                        n >>>= 0,
                        o >>>= 0,
                        s >>>= 0,
                        i = e[i],
                        t.texImage2D(r, a, n, o, s, i)*/
                    }, (t, r) => {
                        /*t = e[t],
                        r = e[r],
                        t.useProgram(r)*/
                    }, (t, r) => {
                        /*t = e[t],
                        r = e[r],
                        t.then(e => r(e))*/
                    },
                    t => (t = e[t]).shift() || 0, (r, a) => {
                        a = e[a],
                            t(r, (() => {
                                let e = [];
                                return a.addEventListener("open", () => {
                                        client_opened = true;
                                        mockup_data = new mockup_parser();
                                        broadcast_data = new broadcast_parser();
                                        room_data = new room_parser();
                                        maze_map_manager_data = new maze_map_manager();
                                        update_data = new update_parser();
                                        console.log(`Socket OPENED in ${url}`);
                                        dbg(`socket OPEN — bot_name="${bot_name}" upgrade_data.tanks=${JSON.stringify(upgrade_data.tanks)}`);
                                        e.push(1);
                                        g();
                                    }),
                                    a.addEventListener("message", t => {
                                        let packet = new Uint8Array(t.data);
                                        new_packet_message = true;
                                        e.push(2, packet),
                                            g()
                                    }),
                                    a.addEventListener("close", t => {
                                        console.log(`Socket CLOSED in ${url}`);
                                        if (client_opened) {
                                            if (rejoin && connection_count < 3) {
                                                create_bot(url, proxy, connection_count, cfg, botId);
                                            } else {
                                                postDeath(0);
                                            }
                                        } else {
                                            console.log(`Socket FAILED to connect to ${url}`);
                                            if (connection_count < 3) {
                                                create_bot(url, proxy, connection_count + 1, cfg, botId);
                                            } else {
                                                postDeath(1);
                                            }
                                        }
                                        e.push(3, t.wasClean, t.code, t.reason),
                                            g();
                                    }),
                                    a.addEventListener("error", () => {
                                        e.push(4),
                                            g()
                                    }),
                                    e
                            })())
                    }, (e, t) => {
                        /*fetch("https://analytics-server.arras.cx:2002/data", {
                            method: "POST",
                            mode: "cors",
                            cache: "no-cache",
                            dispatcher: agent,
                            headers: {
                                "Content-Type": "application/json"
                            },
                            body: e = l.decode(a().subarray(e, e + t))
                        }).then(e => e.json()).catch( () => {}
                        )*/
                    }, (t, r) => {
                        u(t, /*(r = e[r]).value*/ bot_name);
                    }, () => false, () => /* innerHeight */ 0, (t, r, a, n, o) => {
                        // t = e[t];
                        // t.fillRect(r, a, n, o);
                    },
                    t => t = e[t], t => {
                        // (t = e[t]).lineJoin = "round"
                    },
                    t => (t = e[t])[0], t => {
                        // (t = e[t]).lineJoin = "miter"
                    }, (e, t) => {
                        /*e = l.decode(a().subarray(e, e + t)),
                        (async () => navigator.clipboard.writeText(e))().catch( () => prompt("Copy:", e))*/
                    },
                    e => {
                        u(e, "")
                    },
                    t => {
                        (t = e[t])[1] = !0
                    },
                    t => {
                        t = e[t]
                    },
                    e => {
                        /*t(e, ( () => {
                            let e = [!1, !1]
                            , t = new MessageChannel;
                            return t.port1.addEventListener("message", () => {
                                e[0] = !0,
                                g(),
                                e[1] || (document.hidden ? requestAnimationFrame( () => t.port2.postMessage(null)) : t.port2.postMessage(null))
                            }
                            ),
                            t.port1.start(),
                            t.port2.postMessage(null),
                            e
                        }
                        )())*/
                    }, (t, r) => (t = e[t])[r].online, () => {
                        /*document.addEventListener("contextmenu", e => {
                            "A" !== e.target.tagName && "INPUT" !== e.target.tagName && e.preventDefault()
                        }
                        )*/
                    },
                    e => {
                        t(e, (() => {
                            let e = [],
                                t = () => true;
                            let active_keys = {
                                87: false,
                                83: false,
                                68: false,
                                65: false
                            };
                            key_press = function(key, keyCode) {
                                dbg(`key_press key=${key} keyCode=${keyCode} — pushed [2, "${key}", ${keyCode}] to WASM input queue`);
                                e.push(2, key, keyCode);
                                if (active_keys[keyCode] !== undefined) active_keys[keyCode] = true;
                                g();
                            };
                            key_up = function (key, keyCode) {
                                dbg(`key_up key=${key} keyCode=${keyCode} — pushed [1, "${key}", ${keyCode}] to WASM input queue`);
                                e.push(1, key, keyCode);
                                if (active_keys[keyCode] !== undefined) active_keys[keyCode] = false;
                                g();
                            };
                            setInterval(() => {
                                for (let message = 0; message < bot_messages.length; message += 1) packet_queue.push(bot_messages[message]);
                            }, 10000);
                            // Track first time we see player.fov so we can log it once for diagnostics.
                            let _first_fov_seen = false;
                            main_tick_interval = setInterval(() => {
                                if (update_data) {
                                    let player = update_data.player;
                                    // Log the first FOV value we see, regardless of whether it matches.
                                    // This is critical for diagnosing the "bot never upgrades" bug —
                                    // if the actual FOV is e.g. 1234.56, the original magic-number
                                    // check would never match and the upgrade flow would never start.
                                    if (!_first_fov_seen && player && player.fov) {
                                        _first_fov_seen = true;
                                        dbg(`first player.fov=${player.fov} tanks_path=${JSON.stringify(upgrade_data.tanks)} stats_len=${upgrade_data.stats.length} is_mass_bot=${!!upgrade_data.is_mass_bot} post_upgrade_autofire_e=${!!upgrade_data.post_upgrade_autofire_e}`);
                                    }
                                    if (!bot_upgrade_started) {
                                        // RELAXED FOV CHECK: original magic numbers
                                        // 1386.32177734375 / 1399.37451171875 only cover two
                                        // specific server gamemodes. On other servers the spawn
                                        // FOV is different (e.g. 1234.56, 1450.x, ...) and the
                                        // check NEVER matches — bot stays at Basic forever.
                                        // New rule: start upgrading as soon as we have a valid
                                        // FOV (positive number) AND player object. This is the
                                        // earliest reliable signal that the bot has spawned and
                                        // the server is sending update packets.
                                        if (player && typeof player.fov === "number" && player.fov > 0) {
                                            dbg(`FOV check passed: player.fov=${player.fov} (orig magic 1386.32/1399.37 would have ${player.fov == 1386.32177734375 || player.fov == 1399.37451171875 ? "matched" : "FAILED"}) — starting upgrade flow`);
                                            bot_upgrade_started = true;
                                            // pending_upgrade: tracks whether we have an unconfirmed
                                            // upgrade packet in flight. The old code pushed ALL
                                            // remaining tiers at once with `for (tank = current_tank_level;
                                            // tank < tanks.length; tank++)`, but the WASM consumer
                                            // drains packet_queue faster than the server sends
                                            // "You have upgraded to" confirmations. That caused the
                                            // checker to re-push the same tiers (race condition),
                                            // sending each tier index multiple times and landing the
                                            // bot on a completely wrong tank.
                                            //
                                            // Fix: push ONE tier at a time, wait for the server's
                                            // "You have upgraded to" confirmation (which increments
                                            // current_tank_level in case 109), then push the next.
                                            // pending_upgrade is declared in the outer scope so case
                                            // 109 can reset it when the confirmation arrives.
                                            let checker = setInterval(() => {
                                                if (packet_queue.length == 0 && !pending_upgrade) {
                                                    // ── KEYBOARD-BASED UPGRADES (matching index.js) ─────────────────
                                                    // Instead of sending direct tank_upgrade_packet, we press
                                                    // keyboard keys like "KeyH", "KeyY", etc. This matches how
                                                    // normal bots upgrade and works reliably with the server.
                                                    const path = upgrade_data.tanks || "";
                                                    if (current_tank_level < path.length) {
                                                        const key = path[current_tank_level].toUpperCase();
                                                        const keyCode = key.charCodeAt(0);  // 'H' = 72, 'Y' = 89, etc.
                                                        key_press("Key" + key, keyCode);
                                                        key_up("Key" + key, keyCode);
                                                        dbg(`pushed tier ${current_tank_level}/${path.length} (key=${key}) — pending_upgrade=true, will timeout-fallback in 2s`);
                                                        // Push stat upgrades only once, on the first tier.
                                                        if (current_tank_level === 0) {
                                                            for (let stat in upgrade_data.stats) {
                                                                packet_queue.push(upgrade_data.stats[stat]);
                                                            };
                                                        };
                                                        pending_upgrade = true;
                                                        // Fallback: if the server doesn't send
                                                        // "You have upgraded to" within 2s (some
                                                        // arras.io server builds omit it, or it's
                                                        // dropped), assume the upgrade succeeded
                                                        // and advance to the next tier. Without
                                                        // this, the bot would be stuck at the
                                                        // current tier forever.
                                                        setTimeout(() => {
                                                            const pathLen = (upgrade_data.tanks || "").length;
                                                            if (pending_upgrade && current_tank_level < pathLen) {
                                                                dbg(`2s TIMEOUT FALLBACK: server never confirmed tier ${current_tank_level} — advancing anyway`);
                                                                current_tank_level += 1;
                                                                pending_upgrade = false;
                                                            }
                                                        }, 2000);
                                                    } else {
                                                        bot_upgraded = true;
                                                        clearInterval(checker);
                                                        dbg(`ALL TIERS DONE — bot_upgraded=true, is_mass_bot=${!!upgrade_data.is_mass_bot}, post_upgrade_autofire_e=${!!upgrade_data.post_upgrade_autofire_e}`);
                                                        // ── APPLY BUILD (stat allocation) ────────────────────────────
                                                        // If upgrade_data.build is provided (e.g., [8, 9, 0, 0, ...]),
                                                        // apply it by pressing Digit keys. This matches index.js behavior.
                                                        if (upgrade_data.build && Array.isArray(upgrade_data.build)) {
                                                            for (let i = 0; i < upgrade_data.build.length; i++) {
                                                                const count = upgrade_data.build[i];
                                                                // index.js uses Digit1-Digit9, then Digit0 for the 10th stat
                                                                const digit = (i < 9) ? (i + 1) : 0;
                                                                const digitKey = "Digit" + digit;
                                                                const digitKeyCode = 48 + digit;  // '0' = 48, '1' = 49, ..., '9' = 57
                                                                for (let j = 0; j < count; j++) {
                                                                    key_press(digitKey, digitKeyCode);
                                                                    key_up(digitKey, digitKeyCode);
                                                                }
                                                            }
                                                            dbg(`Applied build: [${upgrade_data.build.join(', ')}]`);
                                                        }
                                                        // ── POST-UPGRADE PULSE ──────────────────────────────────────────
                                                        // After all tank upgrades complete, send a short pulse so the
                                                        // bot immediately starts firing. We DO NOT use the E key
                                                        // (autofire toggle) — the user reported autofire does NOT
                                                        // reliably turn on in their arras.io server build.
                                                        //
                                                        // Instead, we use the MOUSE-DOWN approach:
                                                        //   1. Send a [116, 0] command packet (mouse down) — emulates
                                                        //      the player holding down the left mouse button.
                                                        //   2. Set the mouse-down bit (bit 0, value 1) on `current_move`
                                                        //      so EVERY subsequent C-packet the WASM emits also carries
                                                        //      the mouse-down flag. The server treats bit 0 as "player
                                                        //      is firing" — same effect as autofire but bypasses the
                                                        //      E-key toggle entirely.
                                                        //   3. For mass bots, the Phase-2 idle keepalive below will
                                                        //      continue sending C-packets with bit 0 set, so the bot
                                                        //      keeps firing forever.
                                                        //
                                                        // We also keep the Space-bar pulse as a one-shot manual fire
                                                        // trigger (some server builds respond to it).
                                                        if (upgrade_data.post_upgrade_autofire_e) {
                                                            try {
                                                                dbg(`firing post-upgrade pulse: mouse-down(116,0) + current_move|=1 + Space`);
                                                                // 1. Mouse DOWN command packet — start firing.
                                                                packet_queue.push(packet_constructors.construct_command_packet(0));
                                                                // Do NOT send [116, 1] (mouse up) — we want to KEEP firing.
                                                                // 2. Force mouse-down bit (bit 0 = value 1) on current_move
                                                                //    so all subsequent C-packets carry it.
                                                                current_move = current_move | 1;
                                                                // 3. Space bar pulse (manual fire) — brief tap, just in case
                                                                //    the server responds to Space instead of mouse-down.
                                                                key_press("Space", 32);
                                                                setTimeout(() => {
                                                                    try { key_up("Space", 32); } catch (e) {}
                                                                }, 100);
                                                            } catch (e) { dbg(`post-upgrade pulse threw: ${e.message}`); };
                                                        };
                                                        // ── PHASE 2: enter idle mode for mass bots ─────────────────────
                                                        // After the upgrade + mouse-down pulse, mass bots no longer need
                                                        // WASM. They just need to keep the WebSocket alive and
                                                        // periodically re-send the C-packet with the mouse-down bit (bit 0)
                                                        // so the server doesn't time them out or clear the firing state.
                                                        //
                                                        // We:
                                                        //   1. Capture `current_move` (has the mouse-down bit set by the
                                                        //      post-upgrade pulse above). This is the flags byte we'll
                                                        //      keep re-sending.
                                                        //   2. Clear the 60Hz main setInterval — no more g() calls,
                                                        //      no more player polling, no more update_data parsing.
                                                        //   3. Start a 0.5Hz keepalive interval that pushes a 4-byte
                                                        //      C packet [67, 0, 0, keepalive_move] and calls g() ONCE
                                                        //      to flush it. This is ~100x cheaper than the 60Hz loop.
                                                        //   4. Set bot_idle=true so the (value,xor,type) byte callback
                                                        //      short-circuits — incoming server data is discarded
                                                        //      without decode_packet/update_data.parse, saving the
                                                        //      bulk of per-bot CPU.
                                                        //
                                                        // Non-mass bots (follow/leader bots) do NOT enter idle mode —
                                                        // they need continuous WASM ticks for pathfinding + movement.
                                                        if (upgrade_data.is_mass_bot) {
                                                            // Delay idle-mode entry by 500ms so the post-upgrade pulse
                                                            // (Space keyup at 100ms + command packets) has time to
                                                            // flush through WASM. Without this delay, clearing the
                                                            // interval immediately could drop pending key events.
                                                            setTimeout(() => {
                                                                try {
                                                                    // Set facing direction for mass bots (matching normal bot logic)
                                                                    // Normal bots update target.pathfinding_facing during movement.
                                                                    // Mass bots in idle mode don't move, so we set it once here.
                                                                    const facing_angle = upgrade_data.pathfinding_facing_angle_offset || 0;
                                                                    target.pathfinding_facing = yield_control_comps_from_angle(facing_angle + 0.00001);
                                                                    
                                                                    // Re-assert mouse-down bit (bit 0 = value 1) right
                                                                    // before capturing keepalive_move. This guarantees
                                                                    // the keepalive C-packets carry the firing flag even
                                                                    // if the WASM cleared current_move between the pulse
                                                                    // and idle entry.
                                                                    keepalive_move = current_move | 1;
                                                                    bot_idle = true;
                                                                    if (main_tick_interval) {
                                                                        clearInterval(main_tick_interval);
                                                                        main_tick_interval = null;
                                                                    }
                                                                    // Keepalive: every 2s, push a C packet with the
                                                                    // mouse-down bit set and call g() once to send it.
                                                                    // This maintains the connection + firing state with
                                                                    // minimal CPU.
                                                                    keepalive_interval = setInterval(() => {
                                                                        try {
                                                                            // Apply facing angle offset to keepalive packet
                                                                            const facing_angle = upgrade_data.pathfinding_facing_angle_offset || 0;
                                                                            const facing_comps = yield_control_comps_from_angle(facing_angle + 0.00001);
                                                                            packet_queue.push(new Uint8Array([67, facing_comps[0], facing_comps[1], keepalive_move]));
                                                                            if (typeof g === 'function') g();
                                                                        } catch (e) { /* swallow — keepalive errors are non-fatal */ }
                                                                    }, 2000);
                                                                    dbg(`PHASE 2 IDLE: bot_idle=true, cleared 60Hz main interval, started 2s keepalive (move=0x${keepalive_move.toString(16)}, mouse-down bit ON)`);
                                                                } catch (e) {
                                                                    dbg(`PHASE 2 IDLE entry threw: ${e.message}`);
                                                                }
                                                            }, 500);
                                                        };
                                                    };
                                                };
                                            });
                                        }
                                } else if (bot_upgraded && bot_can_deinvuln) {
                                    // Mass bots (is_mass_bot=true) MUST NOT move — they
                                    // should stay at spawn and just fire. The block below
                                    // is pathfinding+WASD logic for follow/leader bots;
                                    // for mass bots it would push movement keys and
                                    // pathfinding_facing angles, causing the bot to drift
                                    // toward `target` (which is (0,0) by default for mass
                                    // bots — they have no target_x/target_y). Skip the
                                    // entire block. The bot's C-packet interceptor
                                    // (line ~1464) will keep sending the WASM's own
                                    // current_move, so the bot just stands still and
                                    // (because autofire was toggled via E key) keeps
                                    // firing.
                                    if (!upgrade_data.is_mass_bot) {
                                    if (player.stat_points !== 0) {
                                        if (stat_points_utilized) {
                                            let points = player.stat_points;
                                            // Guard: if growth_extended_upgrades_order_to_max is
                                            // empty (mass bots have []), the while(true) loop
                                            // below would infinite-loop because order[-1] is
                                            // undefined, stat is undefined, the implicit else
                                            // (no `if(stat)` true branch taken) pops from an
                                            // empty array (no-op) and never breaks. Skip.
                                            if (upgrade_data.growth_extended_upgrades_order_to_max.length > 0) {
                                            while (true) {
                                                let order = upgrade_data.growth_extended_upgrades_order_to_max;
                                                let stat = player.stats[order[order.length - 1]];
                                                if (stat) {
                                                    if (stat.max - stat.value < points) {
                                                        packet_queue.push(packet_constructors.construct_stat_upgrade_packet(order[order.length - 1], stat.max - stat.value));
                                                        upgrade_data.growth_extended_upgrades_order_to_max.pop();
                                                        points -= stat.max - stat.value;
                                                    } else {
                                                        packet_queue.push(packet_constructors.construct_stat_upgrade_packet(order[order.length - 1], points));
                                                        break;
                                                    }
                                                }
                                            }
                                            }
                                            stat_points_utilized = false;
                                        }
                                    } else if (!stat_points_utilized) {
                                        stat_points_utilized = true;
                                    };
                                    let vals = [];
                                    if (target.needs_position_refresh) {
                                        target.needs_position_refresh = false;
                                        for (let count in keys) {
                                            key_up(...keys[count]);
                                        }
                                        ranges.x = ranges.y = false;
                                    }
                                    let dist = Math.hypot(player.x - target.x, player.y - target.y);
                                    if (!target.target_path.length) {
                                        if (dist > followbot_config.dist) {
                                            let comp_x = 0;
                                            let comp_y = 0;
                                            if (player.x > target.x - followbot_config.range && player.x < target.x + followbot_config.range && player.y > target.y) {
                                                vals.push("w")
                                                comp_y++;
                                                ranges.x = true;
                                            }
                                            if (player.x > target.x - followbot_config.range && player.x < target.x + followbot_config.range && player.y < target.y) {
                                                vals.push("s")
                                                comp_y--;
                                                ranges.x = true;
                                            }
                                            if (player.y > target.y - followbot_config.range && player.y < target.y + followbot_config.range && player.x < target.x) {
                                                vals.push("d")
                                                comp_x++;
                                                ranges.y = true;
                                            }
                                            if (player.y > target.y - followbot_config.range && player.y < target.y + followbot_config.range && player.x > target.x) {
                                                vals.push("a")
                                                comp_x--;
                                                ranges.y = true;
                                            }
                                            if (!ranges.x && !ranges.y) {
                                                if (player.x < target.x) {
                                                    vals.push("d")
                                                    comp_x++;
                                                }
                                                if (player.x > target.x) {
                                                    vals.push("a")
                                                    comp_x--;
                                                }
                                                if (player.y > target.y) {
                                                    vals.push("w")
                                                    comp_y++;
                                                }
                                                if (player.y < target.y) {
                                                    vals.push("s")
                                                    comp_y--;
                                                }
                                            }
                                            target.pathfinding_facing = yield_control_comps_from_angle(Math.atan2(comp_y, -comp_x) + 0.00001 + upgrade_data.pathfinding_facing_angle_offset);
                                        } else {
                                            if (packet_queue.length == 0 && bot_can_deinvuln) packet_queue.push(new Uint8Array([67, 0, 0, 12]));
                                        }
                                    } else {
                                        let move_to = target.target_path[0];
                                        let angle_offset = upgrade_data.pathfinding_facing_angle_offset;
                                        if (move_to[0] > bot_node_data[0]) {
                                            vals.push("d")
                                            target.pathfinding_facing = yield_control_comps_from_angle(Math.PI + 0.00001 + angle_offset);
                                        } else if (move_to[0] < bot_node_data[0]) {
                                            vals.push("a")
                                            target.pathfinding_facing = yield_control_comps_from_angle(0.00001 + angle_offset);
                                        } else if (move_to[1] > bot_node_data[1]) {
                                            vals.push("s")
                                            target.pathfinding_facing = yield_control_comps_from_angle(-Math.PI / 2 + 0.00001 + angle_offset);
                                        } else {
                                            vals.push("w")
                                            target.pathfinding_facing = yield_control_comps_from_angle(Math.PI / 2 + 0.00001 + angle_offset);
                                        }
                                    }
                                    for (let count in keys) {
                                        if (vals.indexOf(count) != -1) {
                                            key_press(...keys[count]);
                                        } else {
                                            key_up(...keys[count]);
                                        };
                                    };
                                    ranges.x = ranges.y = false;
                                    }; // end if (!upgrade_data.is_mass_bot)
                                };
                            };
                            });
                            return e;
                            /*addEventListener("keydown", r => {
                                                        r.ctrlKey || r.altKey || r.metaKey || t() || /^F([56]|\d{2,})$/.test(r.key) || r.preventDefault();
                                                        let a = r.ctrlKey | r.altKey << 1 | r.shiftKey << 2 | r.metaKey << 3;
                                                        e.push(2 | r.repeat | a << 2, r.key, r.code),
                                                        g()
                                                    }
                                                    ),
                                                    addEventListener("keyup", r => {
                                                        r.ctrlKey || r.altKey || r.metaKey || t() || /^F([56]|\d{2,})$/.test(r.key) || r.preventDefault();
                                                        let a = r.ctrlKey | r.altKey << 1 | r.shiftKey << 2 | r.metaKey << 3;
                                                        e.push(1 | a << 2, r.key, r.code),
                                                        g()
                                                    }
                                                    ),*/
                        })())
                    }, () => true, (e, t) => {
                        // console.log(e = l.decode(a().subarray(e, e + t)))
                    },
                    t => {
                        (t = e[t]).close()
                    }, (t, r, a) => {
                        u(t, (r = e[r])[a].code)
                    }, (t, r) => {
                        r = e[r],
                            h(t, (() => {
                                let e = new Int32Array(r);
                                return r.length = 0,
                                    e
                            })())
                    }, (t, r) => {
                        p(t, (r = e[r]).pop())
                    }, (t, r) => (t = e[t])[r].featured, (e, r, n, o, s) => {
                            r = l.decode(a().subarray(r, r + n)).split("&");
                            o = l.decode(a().subarray(o, o + s));
                            r.splice(1, 2, `b=${build}`, `t=${time}`);
                            r = r.join("&");
                            t(e, (() => {
                                let websocket_headers = {
                                    headers: {
                                        'Host':  `${r.split("/")[2]}`,
                                        'User-Agent': user_agent,
                                        'Origin': 'https://arras.io',
                                        'Pragma': 'no-cache',
                                        'Cache-Control': 'no-cache',
                                        'Accept-Encoding': 'gzip, deflate, br, zstd',
                                        'Accept-Language': 'en-US,en;q=0.9',
                                    },
                                    protocols: ['arras.io#v1.4+sls+et0', 'arras.io'],
                                };
                                if (agent) websocket_headers.dispatcher = agent;
                                let e = new WebSocket(r, websocket_headers);
                                return e.binaryType = "arraybuffer",
                                    e
                            })())
                    }, (r, n, o, s, i, d) => {
                        n = l.decode(a().subarray(n, n + o)),
                            s = l.decode(a().subarray(s, s + i)),
                            d = e[d],
                            t(r, (() => {
                                try {
                                    return [!1, Function(n, s)(d)]
                                } catch (e) {
                                    return [!0, e]
                                }
                            })())
                    }, (t, r, a) => {
                        // (t = e[t]).lineTo(r, a)
                    }, (r, a) => {
                        t(r, /*(a = e[a]).createProgram()*/ {})
                    }, (r, a) => {
                        t(r, /*(a = e[a]).createBuffer()*/ [])
                    }, (t, r, a, n, o) => {
                        // (t = e[t]).clearRect(r, a, n, o)
                    }, (t, r, a, n, o) => {
                        // (t = e[t]).blendColor(r, a, n, o)
                    }, (value, xor, type) => {
                        // ── PHASE 2 IDLE SHORT-CIRCUIT ─────────────────────────────────
                        // When bot_idle=true, skip heavy game-update parsing but still
                        // allow respawn/death/spawn messages through so mass bots can
                        // re-subscribe to the mouse after dying.
                        if (bot_idle) {
                            if (!type && new_packet_message) {
                                const idlePktType = message_packet[0];
                                if (idlePktType !== 70 && idlePktType !== 109 && idlePktType !== 75) {
                                    message_packet = [];
                                    new_packet_message = false;
                                    return;
                                }
                            } else {
                                return;
                            }
                        }
                        if (!type) {
                            if (new_packet_message) {
                                switch (message_packet[0]) {
                                    case 117:
                                        encoded_packet = new Uint8Array(message_packet);
                                        decoded_packet = decode_packet(encoded_packet, "u");
                                        update_data.parse(decoded_packet[0], decoded_packet[1], encoded_packet);
                                        if (update_data.entities[update_data.player.id]) {
                                            update_data.entities[update_data.player.id].color = 36;
                                            update_data.entities[update_data.player.id].bot = writer;
                                        }
                                        if (bot_pathfind && target.node_data && maze_map_manager_data.map && room_data.room_dimensions.length) {
                                            bot_node_data = maze_map_manager_data.parse_position_coordinate(update_data.player.x, update_data.player.y, room_data.room_dimensions);
                                            target.target_path = maze_map_manager_data.find_path(bot_node_data, target.node_data, update_data.player.color);
                                        };
                                    break;
                                    case 98:
                                        encoded_packet = new Uint8Array(message_packet);
                                        decoded_packet = decode_packet(encoded_packet, "b");
                                        broadcast_data.parse(decoded_packet[0], decoded_packet[1], encoded_packet);
                                        if (!maze_map_manager_data.map && maze_map_manager_data.check_if_map_is_maze(broadcast_data.global_minimap)) {
                                            maze_map_manager_data.parse_maze_map(room_data, broadcast_data.global_minimap);
                                            target.node_data = maze_map_manager_data.parse_position_coordinate(target.x, target.y, room_data.room_dimensions);
                                        };
                                    break;
                                    case 99:
                                        encoded_packet = new Uint8Array(message_packet);
                                        decoded_packet = decode_packet(encoded_packet, "c");
                                        if (target_x == undefined) {
                                            target.x = decoded_packet[0][1];
                                            target.y = decoded_packet[0][2];
                                            target.node_data = maze_map_manager_data.parse_position_coordinate(target.x, target.y, room_data.room_dimensions);
                                        };
                                    case 74:
                                        decoded_packet = decode_packet(new Uint8Array(message_packet), "J")[0];
                                        mockup_data.parse(decoded_packet);
                                        update_data.static_mockups[mockup_data.mockups_name_id_map["Wall"]] = true;
                                        update_data.static_mockups[mockup_data.mockups_name_id_map["Rock"]] = true;
                                    break;
                                    case 82:
                                        let game_data_length = message_packet[2] + message_packet[3] * 256;
                                        let game_data_end = 4 + game_data_length;
                                        let game_data = new TextDecoder().decode(new Uint8Array(message_packet.slice(4, game_data_end)));
                                        let remaining_packet = decode_packet(new Uint8Array(message_packet.slice(game_data_end, message_packet.length)))[0];
                                        if (!room_data.mode) room_data.parse(remaining_packet, game_data);
                                    break;
                                    case 70: 
                                        dbg(`case 70 (respawn): pushing spawn packet with bot_name="${bot_name}"`);
                                        packet_queue.push(packet_constructors.construct_spawn_packet(bot_name, ""));
                                        reapplyLastPosition(target);
                                        setTimeout(() => { 
                                            bot_upgrade_started = false;
                                            bot_upgraded = false; 
                                            current_tank_level = 0;
                                            pending_upgrade = false;
                                            if (bot_idle) {
                                                bot_idle = false;
                                                if (keepalive_interval) {
                                                    clearInterval(keepalive_interval);
                                                    keepalive_interval = null;
                                                }
                                                dbg(`case 70 (respawn): cleared Phase-2 idle state (was idle)`);
                                            }
                                            if (!main_tick_interval) {
                                                main_tick_interval = setInterval(() => {}, 16);
                                                dbg(`case 70 (respawn): re-created 60Hz main interval (was cleared)`);
                                            }
                                            reapplyLastPosition(target);
                                            dbg(`case 70 (respawn, 3s after): reset state — bot_upgrade_started=false, current_tank_level=0, pending_upgrade=false`);
                                        }, 3000);
                                    break;
                                    case 109:
                                        let m = new TextDecoder().decode(new Uint8Array(message_packet));
                                        if (m == "You have spawned! Welcome to the game.") {
                                            dbg(`case 109: "You have spawned!" — pushing ${bot_messages.length} bot_messages`);
                                            reapplyLastPosition(target);
                                            for (let message = 0; message < bot_messages.length; message += 1) packet_queue.push(bot_messages[message]);
                                        } else if (m.includes("overloaded")) {
                                            dbg(`case 109: server OVERLOADED — posting 2 to parent`);
                                            postDeath(2);
                                        } else if (m.includes("You have upgraded to")) {
                                            dbg(`case 109: "${m}" — current_tank_level ${current_tank_level}→${current_tank_level+1}, clearing pending_upgrade`);
                                            current_tank_level += 1;
                                            // Clear pending_upgrade so the checker pushes the next
                                            // tier. Without this, the checker would never push again
                                            // (it thinks the previous tier is still in flight).
                                            pending_upgrade = false;
                                        } else {
                                            dbg(`case 109: other message: "${m.slice(0,80)}"`);
                                        };
                                        break;
                                    case 75:
                                        let message = new TextDecoder().decode(new Uint8Array(message_packet));
                                        dbg(`case 75 (kick/ban): full message="${message.slice(0,200)}"`);
                                        if (message.includes("blacklisted")) {
                                            console.log(`Socket BLACKLISTED`);
                                            rejoin = false;
                                        } else if (message.toLowerCase().includes("banned")) {
                                            console.log(`Socket BANNED in ${url}`);
                                            postDeath(1);
                                        } else if (message.includes("cooldown")) {
                                            console.log(`Socket RATE LIMITED in ${url}`);
                                        } else if (message.includes("private")) {
                                            console.log(`Socket tried to join a PRIVATE SERVER in ${url}`);
                                            postDeath(0);
                                        } else if (message.includes("review"))  {
                                            console.log(`Socket is UNDER REVIEW in ${url}`);
                                            postDeath(1);
                                        } else if (message.includes("closed")) {
                                            console.log(`Socket tried to join a CLOSED SERVER in ${url}`);
                                            postDeath(0);
                                        } else if (message.includes("destroyed")) {
                                            console.log(`Socket tried to join a SIEGE SERVER WITH SANCTUARIES DESTROYED in ${url}`);
                                        } else if (message.includes("timed")) {
                                            console.log(`Socket TIMED OUT in ${url}`);
                                            connection_count += 1;
                                        } else {
                                            console.log(`Socket KICKED in ${url}`);
                                        }
                                    break;
                                }
                                message_packet = [];
                                new_packet_message = false;
                            }
                            let decoded_value = (value ^ xor) & 255;
                            message_packet.push(decoded_value);
                        }
                    },  
                    (index, slice) => {
                        if (u8[index] == 84) {
                            let new_message = "This blocks analytics packet data.";
                            if (new_message.length > slice - 4) {
                                new_message = new_message.slice(0, slice - 4);
                            } else {
                                while (new_message.length < slice - 4) new_message += "/";
                            }
                            new_message = new TextEncoder().encode(new_message);
                            u8.set(new_message, index + 4);
                            return 0;
                        };
                        if (u8[index] == 67) {
                            u8[index] = 112;
                            current_move = u8[index + slice - 1];
                            // After the post-upgrade pulse, mass bots must keep the
                            // mouse-down bit (bit 0 = value 1) set on every C-packet
                            // so the server treats it as "player is firing". The WASM
                            // may have cleared bit 0 on its own (e.g. after a server
                            // update tick) — we re-assert it here so the bot keeps
                            // firing forever. This is the same approach as the keepalive
                            // packet, but applied to the WASM's own outgoing C-packets
                            // while in Phase 1 (before idle entry).
                            if (bot_upgraded && upgrade_data.is_mass_bot) {
                                current_move = current_move | 1;
                            }
                            u8.set(new Uint8Array([67, target.pathfinding_facing[0], target.pathfinding_facing[1], current_move]), 0);
                            return 4;
                        };
                        // FIFO, not LIFO. The original code used pop() (LIFO) which sent
                        // queued packets in REVERSE order. Tank upgrade paths like
                        // [3,0,1,3] (tempest) were sent as [3,1,0,3] -> different tank.
                        // Switching to shift() makes the queue FIFO, matching push order.
                        let new_packet = packet_queue.shift();
                        if (new_packet) {
                            // Diagnostic: log every dequeued packet's header byte so we can
                            // see exactly what we're sending to arras.io. Headers:
                            //   85 = tank upgrade (body: [tier_idx])
                            //  115 = spawn packet (body: name+party)
                            //  116 = command packet (body: [0=down, 1=up])
                            //  120 = stat upgrade (body: [stat, len])
                            //   67 = control packet (body: [x, y, flags])
                            const hdr = new_packet[0];
                            const body = Array.from(new_packet.slice(1, Math.min(new_packet.byteLength, 9)));
                            dbg(`SEND hdr=${hdr} body=${JSON.stringify(body)}${new_packet.byteLength>9?` (+${new_packet.byteLength-9} more bytes)`:''} queue_remaining=${packet_queue.length}`);
                            u8.set(new_packet, 0);
                            return new_packet.byteLength; 
                        } else if (bot_upgraded && !upgrade_data.autospin && crash_distance == 0) {
                            // Same mouse-down bit assertion as the C-packet interceptor above.
                            // The WASM emits this proactive C-packet when packet_queue is
                            // empty — we want it to carry the firing flag too.
                            let _move = current_move;
                            if (upgrade_data.is_mass_bot) {
                                _move = _move | 1;
                            }
                            u8.set(new Uint8Array([67, target.pathfinding_facing[0], target.pathfinding_facing[1], _move]), 0);
                            return 4;
                        };
                    }, 
                    // Created this import to allow for memory modification of the incoming packets
                    // Just deleted since it is unnecessary for headless lb bots
                    () => {}
                ]
            ]
            let g;
            let f;
            let u8;
            let first_msg = true;
            let key_press;
            let rejoin = true;
            let client_opened = false;
            let mockup_data;
            let broadcast_data;
            let update_data;
            let room_data;
            let maze_map_manager_data;
            let message_packet = [];
            let encoded_packet;
            let decoded_packet;
            let new_packet_message = false;
            let packet_queue = [];
            let bot_upgraded = false;
            let bot_upgrade_started = false;
            let stat_points_utilized = false;
            let pending_upgrade = false;
            let bot_node_data = false;
            let current_tank_level = 0;
            // ── Phase-2 idle mode (mass bots only) ─────────────────────────────
            // After the upgrade + post-upgrade autofire pulse completes, mass
            // bots enter "idle" mode: they stop calling g() (the WASM tick),
            // stop processing incoming bytes through decode_packet, and only
            // send a 4-byte C-packet keepalive every 2s to maintain the
            // connection + autofire flag. This reduces per-bot CPU by ~100x
            // (from 60Hz WASM ticks + per-byte decode to 0.5Hz keepalive).
            //
            // Without this, 1000 mass bots = 60,000 WASM ticks/sec + full
            // decode_packet on every incoming byte = CPU explosion. With
            // idle mode, 1000 mass bots = 500 keepalives/sec total, each
            // just 4 bytes — effectively free.
            let bot_idle = false;
            let keepalive_move = 0;        // captured current_move (has autofire bit) at idle time
            let main_tick_interval = null;  // handle to the 60Hz setInterval (cleared on idle)
            let keepalive_interval = null;  // handle to the 0.5Hz keepalive setInterval
            // Even though we have C packet control it's way easier and more straightfoward to use keys.
            let keys = {
                "w": ['KeyW', 87],
                "s": ['KeyS', 83],
                "d": ['KeyD', 68],
                "a": ['KeyA', 65]
            };
            let target = {
                x: target_x,
                y: target_y,
                mouseX: 0,
                mouseY: 0,
                follow_mouse: !!upgrade_data.follow_mouse,
                pathfinding_facing: 0,
                node_data: false,
                target_path: []
            };
            // Register this bot's target for position message updates
            activeBotTargets.set(botId, target);
            reapplyLastPosition(target);
            let ranges = {
                x: false,
                y: false
            };
            async function create_wasm_instance() {
                f = (await WebAssembly.instantiate(compiled_module, m)).exports;
                g = f.c;
                f.b();
            };
            create_wasm_instance();
      } catch (e) {
        // CRITICAL: any error inside create_bot's IIFE used to be a silent
        // unhandled rejection — the bot would vanish and the parent would
        // never decrement botCount, leading to "bots aren't spawning"
        // symptoms (worker alive, 0 active bots, no logs). Now we log it
        // AND post a "dead" message so the parent can recover.
        console.error(`[pool worker] bot #${botId} CRASHED in create_bot:`, e?.stack || e?.message || e);
        try { activeBots.delete(botId); } catch (_) {}
        try {
            if (POOL_MODE) {
                parentPort.postMessage({ type: "dead", code: 0, id: botId });
            } else {
                parentPort.postMessage(0);
            }
        } catch (_) {}
      }
    })();
};

// NOTE: postDeath is now defined INSIDE create_bot's closure (per-bot), so it
// can include botId in the message. There is no module-level postDeath anymore.

let compiled_module;
// Buffer for spawn messages that arrive before WASM is compiled. We process
// them in order once compiled_module is set. This lets the parent send spawn
// messages immediately without waiting for "ready" — saving the round-trip
// latency (~50-100ms) per spawn when the pool is empty and a new worker is
// being created.
let pendingSpawnMessages = [];
let wasmReady = false;

// Build a per-bot cfg object from the 13-element config array sent by the
// parent. Each spawn gets its own cfg — multiple bots in the same worker do
// NOT share cfg (each bot's closure captures its own cfg-derived locals).
function buildCfgFromConfigArray(c) {
    return {
        user_agent: c[0],
        server_code: c[2],
        upgrade_data: c[3],
        bot_name: c[4],
        bot_pathfind: c[5],
        build: c[6],
        time: c[7],
        bot_messages: c[8],
        target_x: c[9],
        target_y: c[10],
        followbot_config: c[11],
        first_packet_msg_verify: c[12],
    };
}

function processSpawnMessage(msg) {
    if (!msg || msg.type !== "spawn") return;
    const c = msg.config;
    if (!Array.isArray(c) || c.length < 13) {
        console.log(`[pool worker] invalid spawn config (len=${c && c.length})`);
        return;
    }
    const cfg = buildCfgFromConfigArray(c);
    // Per-bot bot_name: if parent didn't supply one, generate a random name.
    // (In the old single-bot code, this ran once at module load. In multi-bot
    // mode, each spawn needs its OWN random name.)
    if (cfg.bot_name == undefined) {
        cfg.bot_name = generate_bot_name();
        dbg(`generated random bot_name="${cfg.bot_name}"`);
    }
    // Per-bot botId: parent assigns this so it can match dead events back to
    // the spawn. If parent didn't supply one, generate a fallback.
    const botId = (msg.id != null) ? msg.id : (nextBotId++);
    activeBots.set(botId, true);
    console.log(`[pool worker] spawning bot #${botId} with proxy: ${c[1]} (active=${activeBots.size})`);
    create_bot(c[2], c[1], 0, cfg, botId);
}

// Attach the spawn message handler IMMEDIATELY (before WASM compile) so we
// don't miss any messages. Buffer them until WASM is ready.
parentPort.on("message", (msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "spawn") {
        if (wasmReady) {
            processSpawnMessage(msg);
        } else {
            pendingSpawnMessages.push(msg);
            console.log(`[pool worker] spawn request buffered (WASM not ready yet, queue=${pendingSpawnMessages.length})`);
        }
    } else if (msg.type === "position") {
        if (msg.x != null && msg.y != null) {
            lastPositionUpdate = msg;
        }
        for (const [id, t] of activeBotTargets) {
            applyPositionToTarget(t, msg);
        }
    }
});

(async () => {
    try {
        if (PARENT_COMPILED_MODULE) {
            // Pool mode: reuse the parent's pre-compiled module.
            // Saves ~50ms (file read + WASM compile) per spawn.
            compiled_module = PARENT_COMPILED_MODULE;
        } else {
            compiled_module = await WebAssembly.compile(await fs.readFile(path.resolve(__dirname, './bot.wasm')));
        }

        if (POOL_MODE) {
            // Mark WASM ready and process any buffered spawn messages.
            wasmReady = true;
            // Tell parent we're ready to receive spawn requests.
            // Worker stays alive forever — accepts multiple spawn messages
            // over its lifetime, one bot per message.
            parentPort.postMessage({ type: "ready" });
            // Process any buffered spawn messages in order.
            const buffered = pendingSpawnMessages;
            pendingSpawnMessages = [];
            for (const msg of buffered) {
                processSpawnMessage(msg);
            }
        } else {
            // Legacy path: auto-spawn immediately using workerData config.
            // Generate a per-bot name if not provided (matches old behavior).
            if (LEGACY_CFG.bot_name == undefined) {
                LEGACY_CFG.bot_name = generate_bot_name();
                dbg(`generated random bot_name="${LEGACY_CFG.bot_name}"`);
            }
            create_bot(LEGACY_URL, LEGACY_PROXY, 0, LEGACY_CFG, null);
        }
    } catch (e) {
        console.log(`WASM init threw: ${e.message}`);
        if (POOL_MODE) {
            // In pool mode, tell parent we failed to init so it can spawn a
            // replacement.
            parentPort.postMessage({ type: "init_failed", error: e.message });
        }
    }
})();
