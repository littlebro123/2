process.env.WS_NO_BUFFER_UTIL = '1';
process.env.WS_NO_UTF_8_VALIDATE = '1';
(async () => {
  const { WebSocket } = await import('ws');
  const { HttpsProxyAgent } = await import('https-proxy-agent');
  const { SocksProxyAgent } = await import('socks-proxy-agent');
  const { parentPort, workerData } = await import('worker_threads');
  const url = await import('url');
  const fs = await import('fs');
  const path = await import('path');
  const fetchModule = await import('node-fetch');
  const realFetch = fetchModule.default || fetchModule;

  // OPTIMIZATION #6: Proxy Connection Pool integration
  let proxyPool = null;
  try {
    const { ProxyConnectionPool } = await import('./proxy-pool.js');
    proxyPool = new ProxyConnectionPool({ poolSize: 10, idleTimeout: 60000 });
  } catch (e) {
    // proxy pool not available, will create agents directly
  }

  // OPTIMIZATION: Removed keep-alive interval, WebSocket event loops keep it alive.
  process.on('uncaughtException', function (e) { });

  let isPaused = false;
  let currentBotInterface = {};
  let devastate = () => {};
  let target = {};
  let activeFollow = false;

  // [FIX] position and reconnectCount moved OUT of run() scope.
  let position = [0, 0, 5];
  let reconnectCount = 0;
  let lastMessageTime = Date.now();

  // OPTIMIZATION #8: SharedArrayBuffer for position data
  let positionF64 = null;
  let positionU32 = null;
  let lastSeq = -1;

  // OPTIMIZATION #34: Nagle tuning — setNoDelay on WebSocket socket
  function enableNoDelay(ws) {
    try {
      if (ws._socket && typeof ws._socket.setNoDelay === 'function') {
        ws._socket.setNoDelay(true);
      }
    } catch (e) { /* ignore */ }
  }
  const builds = {
    basic: "0/4/6/7/7/7/7/4",
    triangle: "0/2/3/7/7/7/7/7",
    smasher: "9/12/0/0/0/0/0/12/3/6"
  };

  const upgrade_map = {
    1: 50, 2: 90, 3: 120, 4: 180
  };

  // [FIX F] Case-insensitive, hyphen-insensitive tank name lookup.
  // server.js sends tank name as "Auto-6" (capital + hyphen) by default,
  // but the tanks table key is "auto6" (lowercase, no hyphen). Without this
  // normalization, tanks["Auto-6"] returned undefined → empty upgrade path →
  // bot stayed as slow "basic" tank → couldn't keep up with player → looked
  // like "only follows with certain tanks".
  function lookupTank(name) {
    if (!name) return null;
    const normalized = String(name).toLowerCase().replace(/[-\s_]/g, '');
    for (const key of Object.keys(tanks)) {
      if (key.toLowerCase().replace(/[-\s_]/g, '') === normalized) return tanks[key];
    }
    return null;
  }

  const tanks = {
    basic: { path: "", build: "" },
    pursuer: { path: "uyiy", build: "8/9/0/0/0/0/0/9/8/8" },
    duststorm: { path: "hyuyu ", build: "3/2/2/9/8/7/7/4/0/0" },
    decatank: { path: "hyyyc ", build: "3/2/2/9/8/7/7/4/0/0" },
    temppest: { path: "hyyuc ", build: "3/2/2/9/8/7/7/4/0/0" },
    tornado: { path: "hyuyc ", build: "3/2/2/9/8/7/7/4/0/0" },
    autoocto: { path: "hyjic ", build: "3/2/2/9/8/7/7/4/0/0" },
    autodeath: { path: "hyjjc ", build: "3/2/2/9/8/7/7/4/0/0" },
    autoclcone: { path: "hyjhc ", build: "3/2/2/9/8/7/7/4/0/0" },
    tripleautohexa: { path: "hyjuc ", build: "3/2/2/9/8/7/7/4/0/0" },
    automingler: { path: "hykjc", build: "3/2/2/9/8/7/7/4/0/0" },
    redistributor: { path: "ihy", build: "0/0/9/0/0/0/9/0/0/0" },
    bulwark: { path: "hhj", build: "0/0/9/0/0/0/9/0/0/0" },
    spreadshot: { path: "yuu", build: "0/0/9/0/0/0/9/0/0/0" },
    barricade: { path: "ihy", build: "0/0/0/0/0/0/9/0/0/0" },
    fortress: { path: "hjy", build: "0/0/0/0/0/0/9/0/0/0" },
    facto: { path: "jhy", build: "0/0/1/0/0/0/9/0/0/0" },
    waarrk: { path: "yjuu", build: "0/0/1/0/0/0/9/0/0/0" },
    waarrkark: { path: "yjuy", build: "0/0/1/0/0/0/9/0/0/0" },
    jalopy: { path: "ijyy", build: "0/0/1/0/0/0/9/0/0/0" },
    Art: { path: "ijyj", build: "0/0/1/0/0/0/9/0/0/0" },
    Landau: { path: "ijyi", build: "0/0/1/0/0/0/9/0/0/0" },
    tridiesal: { path: "ijyuc", build: "0/0/1/0/0/0/9/0/0/0" },
    anni: { path: "kyu", build: builds.basic },
    shotgun: { path: "kj", build: builds.basic },
    penta: { path: "yuy", build: builds.basic },
    spread: { path: "yuu", build: builds.basic },
    octo: { path: "hyyc", build: builds.basic },
    autogunner: { path: "iiy", build: builds.basic },
    triplet: { path: "yuj", build: builds.basic },
    predator: { path: "uuy", build: builds.basic },
    triplex: { path: "yjy", build: builds.basic },
    quadruplex: { path: "yju", build: builds.basic },
    machinegunner: { path: "iih", build: builds.basic },
    cyclone: { path: "hyuc", build: builds.basic },
    factory: { path: "jhy", build: builds.basic },
    septatrap: { path: "hjic", build: "0/6/0/9/9/9/9" },
    hexatrapper: { path: "hju", build: "0/6/0/9/9/9/9" },
    obliterator: { path: "vkyuy", build: builds.basic },
    compound: { path: "kyui", build: builds.basic },
    wiper: { path: "kyuj", build: builds.basic },
    stomper: { path: ["k", "y", "u", [1, 3]], build: builds.basic },
    autoanni: { path: ["k", "y", "u", [2, 3]], build: builds.basic },
    shaver: { path: ["k", "y", "u", [2, 4]], build: builds.basic },
    eradicator: { path: ["k", "y", "u", [1, 4]], build: builds.basic },
    whirlwind: { path: "chyuk", build: "9/9/0/0/0/0/9" },
    tempest: { path: "chyuh", build: "9/9/0/0/0/0/9" },
    septamech: { path: "chjkh", build: "9/9/0/0/0/0/9" },
    doubleequalizer: { path: "yjyk", build: "9/9/0/0/0/0/9" },
    rigger: { path: "yjkk", build: "9/9/0/0/0/0/9" },
    doublespread: { path: "yuuy", build: "9/9/0/0/0/0/9" },
    palisade: { path: ["h", "j", "y", [3, 3]], build: "9/9/0/0/0/0/9" },
    megasmasher: { path: ["r", [3, 3], "y"], build: builds.smasher },
    spike: { path: ["r", [3, 3], "u"], build: builds.smasher },
    autoshasher: { path: ["r", [3, 3], "i"], build: builds.smasher },
    landmine: { path: ["r", [3, 3], "h"], build: builds.smasher },
    thorn: { path: ["r", [2, 3], "u", "y"], build: builds.smasher },
    megaspike: { path: ["r", [2, 3], "u", "u"], build: "12/12/0/0/0/0/0/7/3/8" },
    claymore: { path: ["r", [2, 3], "u", "i"], build: builds.smasher },
    spear: { path: ["r", [2, 3], "u", "j"], build: builds.smasher },
    prick: { path: ["r", [2, 3], "u", "k"], build: builds.smasher },
    slammer: { path: [[2, 3], "k", "y"], build: "8/10/12/0/0/0/0/12" },
    basher: { path: [[2, 3], "j", "j"], build: "8/10/12/0/0/0/0/12" },
    phys: { path: [[2, 3], [3, 3]], build: builds.smasher },
    toppler: { path: "uijh", build: builds.basic },
    crack: { path: "yuyj", build: builds.basic },
    autooperator: { path: [[1, 3], "j", "j", [2, 3]], build: builds.basic },
    lorry: { path: "ihyy", build: builds.basic },
    engineer: { path: "kui", build: builds.basic },
    assembler: { path: "kuj", build: builds.basic },
    architect: { path: "kuk", build: builds.basic },
    auto5: { path: "hiy", build: builds.basic },
    mega3: { path: "hiu", build: builds.basic },
    auto6: { path: "hiiy", build: builds.basic },
    auto7: { path: "hiyy", build: builds.basic },
    mega5: { path: "hiyu", build: builds.basic },
    autoauto4: { path: "hiii", build: builds.basic },
    hurler3: { path: "hiui", build: builds.basic },
    batter4: { path: "hiiu", build: builds.basic },
    skimmer: { path: "khy", build: builds.basic },
    twister: { path: "khu", build: builds.basic },
    swarmer: { path: "khi", build: builds.basic },
    sidewinder: { path: "khh", build: builds.basic },
    fieldgun: { path: "khj", build: builds.basic },
    spinner: { path: "khju", build: builds.basic },
    helix_ar: { path: "khuh", build: builds.basic },
    hypertwister: { path: "khui", build: builds.basic },
    gyro: { path: "khuk", build: builds.basic },
    coli: { path: ["k", "h", "u", [3, 3]], build: builds.basic },
    hyperskimmer: { path: "khyi", build: builds.basic },
    skidder: { path: "khjy", build: builds.basic },
    ream: { path: "khyh", build: builds.basic },
    hyperswarmer: { path: "khih", build: builds.basic },
    molotov: { path: "khij", build: builds.basic },
    firework: { path: "khky", build: builds.basic },
    levi: { path: "khkh", build: builds.basic },
    hypercluster: { path: ["k", "h", [4, 2], "h"], build: builds.basic },
    neutron: { path: ["k", "h", [4, 2], [1, 4]], build: builds.basic },
    overczar: { path: "jyyy", build: builds.basic },
    tyrant: { path: "jyyk", build: builds.basic },
    autooverlord: { path: "jyyj", build: builds.basic },
    megaautooverseer: { path: "jyiy", build: builds.basic },
    tripleautooverseer: { path: "jyiu", build: builds.basic },
    autooverdrive: { path: "jyhh", build: builds.basic },
    headman: { path: "jkyy", build: builds.basic },
    overcheese: { path: "jkyu", build: builds.basic },
    overstorm: { path: "jjyu", build: builds.basic },
    diviner: { path: "jiyy", build: builds.basic },
    autonecro: { path: "jiyi", build: builds.basic },
    necrodrive: { path: "jiyh", build: builds.basic },
    megaautounderdrive: { path: "jiiy", build: builds.basic },
    tripleautounderdrive: { path: "jiiu", build: builds.basic },
    pentamancer: { path: "jiky", build: builds.basic },
    pentadrive: { path: "jikh", build: builds.basic },
    warlock: { path: "jikj", build: builds.basic },
    autopentaseer: { path: "jiki", build: builds.basic },
    warship: { path: "juuy", build: builds.basic },
    battlerdrive: { path: "jjiu", build: builds.basic },
    bismarck: { path: "juku", build: builds.basic },
    proddrive: { path: "jjjj", build: builds.basic },
    manufacture: { path: "jukj", build: builds.basic },
    dirigible: { path: "jukk", build: builds.basic },
    autobattleship: { path: "juhh", build: builds.basic },
    autoprod: { path: "juki", build: builds.basic },
    autocruiserdrive: { path: "jjih", build: builds.basic },
    rocket: { path: "huuy", build: "8/8/0/0/0/0/8/8/2/8" },
    fighter: { path: "huy", build: builds.triangle },
    bomber: { path: "huh", build: builds.triangle },
    autotriangle: { path: "huj", build: builds.triangle },
    surfer: { path: "huk", build: builds.triangle },
    eagle: { path: "kk", build: builds.triangle },
    phoenix: { path: "ihu", build: builds.triangle },
    vulture: { path: "uij", build: builds.triangle },
    browser: { path: "huky", build: builds.triangle },
    surferdrive: { path: "huki", build: builds.triangle },
    roller: { path: "hukh", build: builds.triangle },
    strider: { path: "hukk", build: builds.triangle },
    megaautotriangle: { path: "hujy", build: builds.triangle },
    tripleautotriangle: { path: "huju", build: builds.triangle },
    autofighter: { path: "huji", build: builds.triangle },
    autobomber: { path: "hujk", build: builds.triangle },
    kicker: { path: "uikj", build: builds.triangle },
    electrocutor: { path: "uiki", build: builds.triangle },
    autoeagle: { path: "kkk", build: builds.triangle },
    griffin: { path: "kkh", build: builds.triangle },
    // Feed preset tanks
    sniper: { path: "u", build: builds.basic },
    machinegun: { path: "i", build: builds.basic },
    twin: { path: "y", build: builds.basic },
    flankguard: { path: "h", build: builds.basic },
    director: { path: "j", build: builds.basic },
    pounder: { path: "k", build: builds.basic },
    assassin: { path: "uy", build: builds.basic },
    hunter: { path: "uu", build: builds.basic },
    minigun: { path: "ui", build: builds.basic },
    rifle: { path: "uh", build: builds.basic },
    marksman: { path: "uj", build: builds.basic },
    bushwhacker: { path: "uk", build: builds.basic },
    ranger: { path: "uyy", build: builds.basic },
    falcon: { path: "uyu", build: builds.basic },
    stalker: { path: "uyi", build: builds.basic },
    autoassassin: { path: "uyh", build: builds.basic },
    single: { path: "uyj", build: builds.basic },
    deadeye: { path: "uyk", build: builds.basic },
    artillery: { path: "iy", build: builds.basic },
    gunner: { path: "ii", build: builds.basic },
    sprayer: { path: "ih", build: builds.basic },
    nailgun: { path: "iiu", build: builds.basic },
    autogunner: { path: "iiy", build: builds.basic },
    auto4: { path: "iii", build: builds.basic },
    gunnertrapper: { path: "iij", build: builds.basic },
    tritrapper: { path: "hj", build: builds.basic },
    tripletwin: { path: "hk", build: builds.basic },
    triangle: { path: "hu", build: builds.triangle },
    auto3: { path: "hi", build: builds.basic },
    hexatank: { path: "hy", build: builds.basic },
    booster: { path: "huu", build: builds.triangle },
    doubletwin: { path: "yy", build: builds.basic },
    tripleshot: { path: "yu", build: builds.basic },
    helix: { path: "yj", build: builds.basic },
    dual: { path: "yk", build: builds.basic },
    hewndouble: { path: "yyu", build: builds.basic },
    autodouble: { path: "yyi", build: builds.basic },
    bentdouble: { path: "yyh", build: builds.basic },
  };

  // OPTIMIZATION #5: Lazy WASM initialization + OPTIMIZATION #3: Use pre-compiled Module
  let wasmInstance = null;
  let wasmModuleInitialized = false;

  async function ensureWasm() {
    if (wasmInstance) return wasmInstance;
    
    // Use pre-compiled module if provided
    if (workerData && workerData.wasmModule) {
      wasmInstance = await WebAssembly.instantiate(workerData.wasmModule, b);
    } else {
      // Fallback: compile from SharedArrayBuffer
      if (workerData && workerData.sharedWasmBuffer) {
        const bytes = new Uint8Array(workerData.sharedWasmBuffer);
        const module = await WebAssembly.compile(bytes);
        wasmInstance = await WebAssembly.instantiate(module, b);
      } else {
        const wasmPath = path.join(process.cwd(), 'app.wasm');
        const bytes = fs.readFileSync(wasmPath);
        const module = await WebAssembly.compile(bytes);
        wasmInstance = await WebAssembly.instantiate(module, b);
      }
    }
    
    wasmModuleInitialized = true;
    return wasmInstance;
  }

  const options = { start: () => { } };

  WebAssembly.instantiateStreaming = false;
  const arras = (function () {
    const log = function () {
      // OPTIMIZATION: Disabled worker logs to save I/O and CPU
    }

    let app = false;
    const wasm = function () {
      return { arrayBuffer: function () { return app } }
    }

    let ready = false, script = false, o = [], then = function (f) {
      if (ready) { f(); } else { o.push(f); }
    };

    const initializeAndRunQueue = function () {
      ready = true;
      for (let i = 0, l = o.length; i < l; i++) { o[i](); }
      o = [];
      then = function (f) { f(); };
    }

    let prerequisites = 0;
    const onPrerequisiteLoaded = function () {
      prerequisites++;
      console.log("onPrerequisiteLoaded: ", prerequisites);
      if (prerequisites === 2) { initializeAndRunQueue(); }
    }

    const loadPrerequisites = function () {
      try {
        if (workerData && workerData.sharedWasmBuffer) {
          app = Buffer.from(workerData.sharedWasmBuffer);
        } else {
          const wasmPath = path.join(process.cwd(), 'app.wasm');
          app = fs.readFileSync(wasmPath);
        }
        onPrerequisiteLoaded();
      } catch (e) {
        console.error("Failed to read app.wasm", e);
      }

      try {
        if (workerData && workerData.scriptContent) {
          script = workerData.scriptContent;
        } else {
          const scriptPath = path.join(process.cwd(), 'script.js');
          script = fs.readFileSync(scriptPath, 'utf8');
        }
        onPrerequisiteLoaded();
      } catch (e) {
        console.error("Failed to read script.js", e);
      }
    }

    let trigger = {};
    const run = function (x, config, oa) {
      const log = function () {
        // OPTIMIZATION: Disabled logger
      }

      const internalBotInterface = {
        log: log,
        simulateKey: (code) => {
          if (trigger.keydown && trigger.keyup) {
            trigger.keydown(code);
            setTimeout(() => trigger.keyup(code), 50);
          }
        }
      };

      let destroy = function () {
        if (destroyed) { return }
        if (gameSocket && gameSocket.readyState < 3) {
          gameSocket.close()
          gameSocket = false
        }
        clearInterval(mainInterval)
        destroyed = true
      }, destroyed = false
      devastate = destroy;

      const setInterval = new Proxy(global.setInterval, {
        apply: function (a, b, c) {
          if (destroyed) { return }
          return Reflect.apply(a, b, c)
        }
      }), setTimeout = new Proxy(global.setTimeout, {
        apply: function (a, b, c) {
          if (destroyed) { return }
          return Reflect.apply(a, b, c)
        }
      })

      const handleListener = function (type, f) { listeners[type] = f }
      const listeners = {}
      trigger = {
        mousemove: function (clientX, clientY) {
          if (listeners.mousemove) { listeners.mousemove({ isTrusted: true, clientX, clientY }) }
        },
        mousedown: function (clientX, clientY, button) {
          if (listeners.mousedown) { listeners.mousedown({ isTrusted: true, clientX, clientY, button }) }
        },
        mouseup: function (clientX, clientY, button) {
          if (listeners.mouseup) { listeners.mouseup({ isTrusted: true, clientX, clientY, button }) }
        },
        keydown: function (code, repeat) {
          if (listeners.keydown) {
            listeners.keydown({ isTrusted: true, code, key: code, repeat: repeat || false, preventDefault: function () { } })
          }
        },
        keyup: function (code, repeat) {
          if (listeners.keyup) {
            listeners.keyup({ isTrusted: true, code, key: code, repeat: repeat || false, preventDefault: function () { } })
          }
        }
      }

      global.window = global.parent = global.top = {
        WebAssembly,
        googletag: {
          cmd: { push: function (f) { try { f(); } catch (e) { } } },
          defineSlot: function () { return this; },
          addService: function () { return this; },
          display: function () { return this; },
          pubads: function () { return this; },
          enableSingleRequest: function () { return this; },
          collapseEmptyDivs: function () { return this; },
          enableServices: function () { return this; }
        },
        arrasAdDone: true
      };

      Object.defineProperty(global, 'crypto', { value: { getRandomValues: function (a) { return a } }, writable: true, configurable: true });
      global.window.crypto = global.crypto;
      global.addEventListener = global.window.addEventListener = function (type, f) { handleListener(type, f, global.window) };
      global.removeEventListener = global.window.removeEventListener = function (type, f) { };
      global.Image = global.window.Image = function () { return {} };

      let inputs = [], setValue = function (str) {
        for (let i = 0, l = inputs.length; i < l; i++) { inputs[i].value = str }
      }
      // [FIX] position and reconnectCount removed from here — now declared in
      // the outer scope so they survive reconnects. See [FIX] comment above.
      let died = false, died2 = false, ignore = false, disconnected = false, connected = false, inGame = false;
      let joinCompleted = false;
      let needsFollowRefresh = false;
      let lastMoveKeyState = {};
      let lastLKeyState = false;
      let pressedKeys = new Set();
      let lastTarget = null;
      let lastFollowTick = 0;
      const PATHFIND_DEADZONE = 0.6;  // Very tight tracking - bots get right on top of mouse position
      // Persistent chat spam text — re-sent on every spawn/respawn.
      let chatSpamText = (config && config.chatSpam) ? config.chatSpam : "";
      let innerWidth = global.window.innerWidth = 500;
      let innerHeight = global.window.innerHeight = 500;
      let st = 2, lx = 0, gd = 1, canvasRef = {}, sr = 1, s = 1;

      const g = function () {
        let w = innerWidth, h = innerHeight;
        if (!canvasRef.width) canvasRef.width = w;
        if (w * 0.5625 > h) { s = 888.888888888 / w; } else { s = 500 / h; }
        sr = canvasRef.width / w;
      };
      g();

      global.document = global.window.document = (function () {
        const emptyFunc = () => { };
        const emptyStyle = { setProperty: emptyFunc };

        const simulatedContext2D = {
          isContextLost: () => false,
          fillText: function () {
            if (ignore) { return }
            let a = Array.from(arguments)
            const text = a[0];
            if (typeof text !== 'string') return;

            const isWhite = this.fillStyle === 'rgb(255,255,255)';
            const isPeach = this.fillStyle === 'rgb(231,137,109)';

            if (isWhite) {
              if (text === 'You have spawned! Welcome to the game.' || text === 'You have traveled through a portal!') {
                // [FIX] Always trigger hasJoined so bots upgrade after every spawn (including after death)
                hasJoined = true;
                if (joinCompleted) {
                  inGame = true;
                  needsFollowRefresh = true;
                }
              }
              if (!died && (
                text.startsWith('The server was ') && text.endsWith('% active')
                || text.startsWith('Survived for ')
                || text.startsWith('Succumbed to ')
                || text === 'You have self-destructed.'
                || text === 'Vanished into thin air'
                || text.startsWith('You have been killed by ')
              )) {
                died = true;
              }
              if (text.startsWith("You have been killed by ") || text === "You have died a stupid death.") {
                died = true;
              }
              if (text.startsWith('Coordinates: (')) {
                // If coordinates are drawing, the bot is alive on the field
                inGame = true;
                died2 = false;
                needsFollowRefresh = true;

                let b = text.slice(14), l = b.length
                if (b[l - 1] === ')') {
                  b = b.slice(0, l - 1).split(', ')
                  if (b.length === 2) {
                    position[0] = parseFloat(b[0])
                    position[1] = parseFloat(b[1])
                  }
                }
              }
            } else if (isPeach) {
              if (text === 'You have been temporarily banned from the game.' || text === 'Your IP address have been blacklisted due to suspicious activities.') {
                disconnected = true; destroy();
              } else if (text.startsWith('The connection closed due to ') || text.includes('socket closed') || text.includes('disconnect') || text.includes('Socket error')) {
                disconnected = true
                if (!destroyed) {
                  destroy()
                  // OPTIMIZATION #10: Exponential backoff with jitter
                  if (reconnectCount < config.reconnectAttempts) {
                    reconnectCount++;
                    const baseDelay = config.reconnectBaseDelay || 500;
                    const maxDelay = 30000;
                    let delay = Math.min(baseDelay * Math.pow(2, reconnectCount - 1), maxDelay);
                    // Add jitter: random 0-200ms to prevent thunder herd
                    delay += Math.random() * 200;
                    global.setTimeout(function () { run(x, config, arras); }, delay);
                  } else {
                    // All reconnect attempts exhausted, notify server
                    parentPort.postMessage({
                      type: "reconnect_failed",
                      proxyUrl: config.proxy ? config.proxy.url : null
                    });
                  }
                }
              }
            }
          },
          measureText: (text) => ({ width: text.length }),
          clearRect: emptyFunc, strokeRect: emptyFunc, fillRect: emptyFunc,
          save: emptyFunc, translate: emptyFunc, clip: emptyFunc, restore: emptyFunc,
          beginPath: emptyFunc,
          moveTo: function () {
            canvasRef = this.canvas;
            if (st > 0) {
              st--;
              if (st === 1) { lx = arguments[0]; }
              else { const diff = arguments[0] - lx; if (diff !== 0) { gd = sr / diff; } }
            }
          },
          lineTo: emptyFunc, rect: emptyFunc,
          arc: emptyFunc, ellipse: emptyFunc, roundRect: emptyFunc, closePath: emptyFunc,
          fill: emptyFunc, stroke: emptyFunc, strokeText: emptyFunc, drawImage: emptyFunc,
        };

        const createElement = function (tag, options) {
          const element = {
            tag: tag ? tag.toLowerCase() : '',
            appended: false, value: '', style: emptyStyle,
            addEventListener: (type, f) => handleListener(type, f, element),
            setAttribute: emptyFunc,
            appendChild: (e) => { e.appended = true },
            focus: emptyFunc, blur: emptyFunc, remove: emptyFunc,
            getBoundingClientRect: () => ({ width: innerWidth, height: innerHeight, top: 0, left: 0, bottom: innerHeight, right: innerWidth }),
          };
          if (element.tag === 'canvas') {
            element.toDataURL = () => 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAUAAAAFCAYAAACNbyblAAAADElEQVQImWNgoBMAAABpAAFEI8ARAAAAAElFTkSuQmCC';
            element.getContext = (type) => {
              if (type === '2d') { simulatedContext2D.canvas = element; return simulatedContext2D; }
              return null;
            };
          }
          if (element.tag === 'input') { inputs.push(element); }
          if (options) { Object.assign(element, options); }
          return element;
        };

        const doc = createElement('document', { createElement, body: null, fonts: { load: () => true }, referrer: '' });
        doc.body = createElement('body');
        return doc;
      })();

      Object.defineProperty(global, 'location', { value: { hostname: 'arras.io', hash: config.hash, query: '' }, writable: true, configurable: true });
      global.window.location = global.location;
      let lastHash = global.location.hash
      global.prompt = global.window.prompt = function () { }
      let devicePixelRatio = global.window.devicePixelRatio = 1
      let a = false
      global.requestAnimationFrame = global.window.requestAnimationFrame = function (f) { st = 2; g(); a = f }
      Object.defineProperty(global, 'performance', { value: { time: 0, now: function () { return this.time } }, writable: true, configurable: true });
      global.window.performance = global.performance;
      const console = {
        log: new Proxy(global.console.log, {
          apply: function (a, b, args) {
            if (args[0] === '%cStop!' || (args[0] && args[0].startsWith && args[0].startsWith('%cHackers have been known'))) { return }
            return Reflect.apply(a, b, args)
          }
        })
      }

      let proxyAgent = null;
      if (config.proxy) {
        // OPTIMIZATION #6: Use proxy connection pool if available
        if (proxyPool) {
          proxyAgent = proxyPool.acquire(config.proxy.url, config.proxy.type);
        } else {
          if (config.proxy.type === 'socks') { proxyAgent = new SocksProxyAgent(config.proxy.url, { keepAlive: true }); }
          else if (config.proxy.type === 'http') { proxyAgent = new HttpsProxyAgent(config.proxy.url, { keepAlive: true }); }
        }
      }

      let i = 0, controller = {
        x: 250, y: 250,
        mouseDown: function (button) { trigger.mousedown(controller.x, controller.y, button) },
        mouseUp: function (button) { trigger.mouseup(controller.x, controller.y, button) },
        click: function (x, y) { trigger.mousedown(x, y, 0); trigger.mouseup(x, y, 0) },
        press: function (code) { trigger.keydown(code); trigger.keyup(code) },
        chat: function (str) {
          controller.press('Enter'); global.performance.time += 90; a()
          controller.press('Enter'); global.performance.time += 90; a()
          setValue(str); controller.press('Enter'); global.performance.time += 90; a()
          setValue(str); controller.press('Enter')
        },
        moveDirection: function (x, y) {
          trigger[x < 0 ? 'keydown' : 'keyup']('KeyA')
          trigger[y < 0 ? 'keydown' : 'keyup']('KeyW')
          trigger[x > 0 ? 'keydown' : 'keyup']('KeyD')
          trigger[y > 0 ? 'keydown' : 'keyup']('KeyS')
        },
        iv: 4 / Math.PI, dv: Math.PI / 4,
        ix: [1, 1, 0, -1, -1, -1, 0, 1], iy: [0, 1, 1, 1, 0, -1, -1, -1],
        moveVector: function (x, y, i) {
          let d = Math.atan2(y, x)
          let h = (Math.round(d * controller.iv) % 8 + 8) % 8
          controller.moveDirection(controller.ix[h], controller.iy[h])
          return h * controller.dv
        }
      }, statusRecieved = false, hasJoined = false, timeouts = {}, timeout = function (f, t) {
        if (!(t >= 1)) { t = 1 }
        let n = i + t, a = timeouts[n]
        if (!a) { a = timeouts[n] = [] }
        a.push(f)
      }, block = false

      async function waitTime(timeout) { await new Promise(resolve => setTimeout(resolve, timeout)); }
      function getDir(x1, y1, x2, y2) { return Math.atan2(y2 - y1, x2 - x1); }
      function randint(a, b) { return Math.floor(Math.random() * (b - a + 1)) + a; }
      function choice(array) { return array[randint(0, array.length - 1)]; }
      function stopMoving() {
        for (const key of "WASD") {
          const keyName = "Key" + key;
          if (lastMoveKeyState[keyName]) {
            lastMoveKeyState[keyName] = false;
            trigger.keyup(keyName);
          }
        }
      }

      function syncHoldKey(keyName, shouldPress, stateRef) {
        if (stateRef[keyName] !== shouldPress) {
          stateRef[keyName] = shouldPress;
          if (shouldPress) {
            pressedKeys.add(keyName);
          } else {
            pressedKeys.delete(keyName);
          }
          trigger[shouldPress ? "keydown" : "keyup"](keyName);
        }
      }

      function syncFollowKey(shouldPress) {
        if (lastLKeyState !== shouldPress) {
          lastLKeyState = shouldPress;
          if (shouldPress) {
            pressedKeys.add('KeyL');
          } else {
            pressedKeys.delete('KeyL');
          }
          trigger[shouldPress ? "keydown" : "keyup"]('KeyL');
        }
      }

      function replayPressedKeys() {
        for (const keyName of pressedKeys) {
          trigger.keydown(keyName, true);
        }
      }

      function pathfind(x, y) {
        const dx = x - position[0];
        const dy = y - position[1];
        const hold = {};
        const dist = Math.hypot(dx, dy);

        if (dist > PATHFIND_DEADZONE) {
          hold["KeyD"] = dx > 0;
          hold["KeyA"] = dx < 0;
          hold["KeyS"] = dy > 0;
          hold["KeyW"] = dy < 0;
        }

        for (let key of "WASD") {
          const keyName = "Key" + key;
          const shouldPress = Boolean(hold[keyName]);
          const prevState = lastMoveKeyState[keyName];
          if (prevState !== shouldPress) {
            lastMoveKeyState[keyName] = shouldPress;
            trigger[shouldPress ? "keydown" : "keyup"](keyName);
          }
        }
      }

      async function onJoin() {
        reconnectCount = 0;
        // [FIX F] was: tanks[target.tank] — failed for "Auto-6" vs "auto6"
        const tankDef = lookupTank(target.tank);
        const targetPath = tankDef && tankDef.path ? tankDef.path : "";
        for (const key of targetPath) {
          if (key === "wait") { await waitTime(1000); }
          else if (key instanceof Array) { await waitTime(500); controller.click(upgrade_map[key[0]], upgrade_map[key[1]]); await waitTime(500); }
          else { controller.press("Key" + key.toUpperCase()); }
        }
        let build;
        if (target.feed) { build = [0, 0, 12, 0, 0, 0, 0, 8]; controller.press("KeyR"); }
        // [FIX F] use tankDef instead of tanks[target.tank]
        else { build = (tankDef && tankDef.build) ? tankDef.build.split("/") : []; }
        
        let i2 = 0;
        for (let i = 1; i <= build.length; i++) {
          const stat = parseInt(build[i2]);
          if (i == 10) { i = 0; }
          for (let i3 = 0; i3 < stat; i3++) { controller.press("Digit" + i); }
          if (i == 0) break;
          i2++;
        }
        for (const key of config.keysHold) { trigger.keydown("Key" + key.toUpperCase()); }
        joinCompleted = true;
        inGame = true; died2 = false;
        needsFollowRefresh = true;
        // Persistent chat spam — send on every spawn/respawn
        if (chatSpamText) {
          global.setTimeout(() => {
            try { controller.chat(chatSpamText); } catch (_) {}
          }, 1500);
        }
      }

      function applyFollowLogic() {
        // [FIX MSPT/DEATH] Always read target position, even if not confirmed spawned yet
        if (config.type !== 'follow') return;

        readSharedPosition();

        const botName = (config.name || '').toLowerCase();
        const isProtectBot = Boolean(
          config.isProtect ||
          botName.includes('#prot') ||
          botName.includes('#protect')
        );
        const now = global.performance?.now ? global.performance.now() : 0;
        const hasTarget = Boolean(target && target.x != null && target.y != null);
        activeFollow = hasTarget;

        if (needsFollowRefresh && hasTarget) {
          needsFollowRefresh = false;
          lastMoveKeyState = {};
          stopMoving();
        }

        syncFollowKey(hasTarget && inGame);  // Only hold L when confirmed in game

        if (!hasTarget) return;

        let t = { x: target.x, y: target.y };

        if (isProtectBot) {
          const dx = position[0] - target.x;
          const dy = position[1] - target.y;
          const dist = Math.sqrt(dx * dx + dy * dy);
          const orbitDist = 180;
          if (dist > orbitDist + 30) {
            t = { x: target.x, y: target.y };
          } else if (dist < orbitDist - 30) {
            t = { x: target.x - dx, y: target.y - dy };
          } else {
            const perpX = -dy / (dist || 1);
            const perpY = dx / (dist || 1);
            t = { x: position[0] + perpX * 50, y: position[1] + perpY * 50 };
          }
        } else {
          t = { x: target.x, y: target.y };
          if (target.followMouse) {
            t.x += target.mouseX;
            t.y += target.mouseY;
          }
        }

        lastFollowTick = now;
        pathfind(t.x, t.y);

        let angle;
        if (isProtectBot) {
          angle = getDir(position[0], position[1], target.x + (target.mouseX || 0), target.y + (target.mouseY || 0));
        } else if (target.shift) {
          angle = Math.atan2(target.mouseY, target.mouseX);
        } else {
          angle = getDir(position[0], position[1], target.x + (target.mouseX || 0), target.y + (target.mouseY || 0));
        }
        controller.x = (innerWidth / 2) + Math.cos(angle) * 200;
        controller.y = (innerHeight / 2) + Math.sin(angle) * 200;
        trigger.mousemove(controller.x, controller.y);

        const shouldFire = isProtectBot || (target.mouseDown && !target.feed);
        controller[shouldFire ? "mouseDown" : "mouseUp"]();
        controller[target.rMouseDown && !target.feed ? "mouseDown" : "mouseUp"](2);
      }

      const mainInterval = setInterval(function () {
        if (block || isPaused) { return }

        // Run follow/mouse every tick — not tied to game rAF — so high MSPT
        // on the bot sim doesn't leave bots wandering with stale movement keys.
        applyFollowLogic();

        if (a) {
          switch (i) {
            case 1: {
              setValue(config.name)
              controller.press("Enter")
              break
            }
          }
          if (lastHash !== global.location.hash) { lastHash = global.location.hash }
          let at = timeouts[i]
          if (at) { delete timeouts[i]; for (let i = 0, l = at.length; i < l; i++) { at[i]() } }
          replayPressedKeys();
          if (hasJoined) {
            hasJoined = false;
            // [FIX] Always run upgrade sequence, even after death/respawn
            const _tankDef = lookupTank(target.tank);
            if (_tankDef && _tankDef.path instanceof Array && _tankDef.path.find(key => key instanceof Array)) { setTimeout(onJoin, 500); }
            else { onJoin(); }
          }
          if (died) {
            inGame = false; syncFollowKey(false); stopMoving(); block = true; ignore = true;
            let index = 0
            let interval = setInterval(function () {
              if (destroyed) { clearInterval(interval); return }
              for (let i = 0; i < 3; i++) {
                let r = 100 + 900 * Math.random(), q = 100 + 900 * Math.random(), p = 0.5 + Math.random()
                innerWidth = global.window.innerWidth = r; innerHeight = global.window.innerHeight = q
                devicePixelRatio = global.window.devicePixelRatio = p
                global.performance.time += 9000; a()
              }
              index++
              if (index >= 2) { clearInterval(interval); end() }
            }, 30), end = function () {
              innerWidth = global.window.innerWidth = 500; innerHeight = global.window.innerHeight = 500
              devicePixelRatio = global.window.devicePixelRatio = 1
              if (config.autoRespawn) {
                const interv = setInterval(() => {
                  died2 = true; controller.press('Enter'); controller.press('Escape')
                  if (!died2) { clearInterval(interv); }
                }, 4000);
              }
              block = false; ignore = false;
              needsFollowRefresh = true;
              lastMoveKeyState = {};
              if (target && target.x != null && target.y != null) {
                syncFollowKey(true);
              }
              global.performance.time += 9000; a()
              if (statusRecieved) { i++ }
            }
            died = false; return
          }
          global.performance.time += 9000; a()
          if (statusRecieved) { i++ }
        }
      }, 100)

      global.localStorage = global.window.localStorage = {
        setItem: function (i, v) { this[i] = v },
        getItem: function (i) { return this[i] }
      }

      Object.defineProperty(global, 'fetch', { value: new Proxy(realFetch, {
        apply: function (a, b, args) {
          let url = args[0];
          if (url.startsWith('./')) { url = args[0] = 'https://arras.io' + url.slice(1) }
          else if (url.startsWith('/')) { url = args[0] = 'https://arras.io' + url }
          let options = args[1] || {};
          if (proxyAgent) { options.agent = proxyAgent; }
          args[1] = options;
          if (url.includes('app.wasm')) { return wasm() }
          if (url.endsWith('/clientCount')) {
            return new Promise(resolve => resolve({ json: async () => { return { "ok": true, "clients": 7777 } } }));
          }
          const fetchPromise = Reflect.apply(a, b, args);
          if (url.endsWith('/status')) {
            fetchPromise.then(response => response.clone().json()).then(i => {
              if (i.ok && i.status) { statusRecieved = true; status = Object.values(i.status); }
            }).catch(err => {
              return new Promise(resolve => resolve({ json: async () => { return { "ok": false } } }));
            });
          }
          return fetchPromise;
        }
      }), writable: true, configurable: true });
      global.window.fetch = global.fetch;

      Object.defineProperty(global, 'navigator', { value: {}, writable: true, configurable: true });
      global.window.navigator = global.navigator;
      let gameSocket = false, host = false

      Object.defineProperty(global, 'WebSocket', { value: new Proxy(WebSocket, {
        construct: function (a, b, c) {
          const fullUrl = b[0];
          host = new url.URL(fullUrl).host
          let h = {
            headers: {
              'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Safari/537.36',
              'accept-encoding': 'gzip, deflate, br',
              'accept-language': 'en-US,en;q=0.9',
              'cache-control': 'no-cache',
              'connection': 'Upgrade',
              'origin': 'https://arras.io',
              'pragma': 'no-cache',
              'upgrade': 'websocket',
              'Sec-WebSocket-Protocol': b[1] ? b[1].join(', ') : '',
              'host': host
            },
            followRedirects: true,
            origin: 'https://arras.io',
            // OPTIMIZATION #29: perMessageDeflate for game server connection
            perMessageDeflate: {
              zlibDeflateOptions: { level: 6 },
              zlibInflateOptions: { chunkSize: 1024 },
              threshold: 256,
            },
          }
          if (proxyAgent) { h.agent = proxyAgent; }
          const newArgs = [fullUrl, b[1], h];
          const d = Reflect.construct(a, newArgs, c)
          d.addEventListener('open', function () {
            connected = true;
            // OPTIMIZATION #34: Disable Nagle algorithm for lower latency
            enableNoDelay(d);
          })
          // OPTIMIZATION #31: Track last message time for connection health
          d.addEventListener('message', function (e) {
            lastMessageTime = Date.now();
            let u = Array.from(new Uint8Array(e.data))
          })
          d.addEventListener('close', function (e) { 
            if (gameSocket === d) { gameSocket = false; }
            if (!destroyed) {
                disconnected = true;
                destroy();
                // OPTIMIZATION #10: Exponential backoff with jitter
                if (reconnectCount < config.reconnectAttempts) {
                    reconnectCount++;
                    const baseDelay = config.reconnectBaseDelay || 500;
                    const maxDelay = 30000;
                    let delay = Math.min(baseDelay * Math.pow(2, reconnectCount - 1), maxDelay);
                    delay += Math.random() * 200;
                    global.setTimeout(function () { run(x, config, arras); }, delay);
                } else {
                    parentPort.postMessage({
                      type: "reconnect_failed",
                      proxyUrl: config.proxy ? config.proxy.url : null
                    });
                }
            }
          })
          d.addEventListener('error', function (e) {
            console.error("Socket error on proxy:", config.proxy.url, "error:", e.message);
            if (gameSocket === d) { gameSocket = false; }
            if (!destroyed) {
                disconnected = true;
                destroy();
                // OPTIMIZATION #10: Exponential backoff with jitter
                if (reconnectCount < config.reconnectAttempts) {
                    reconnectCount++;
                    const baseDelay = config.reconnectBaseDelay || 500;
                    const maxDelay = 30000;
                    let delay = Math.min(baseDelay * Math.pow(2, reconnectCount - 1), maxDelay);
                    delay += Math.random() * 200;
                    global.setTimeout(function () { run(x, config, arras); }, delay);
                } else {
                    parentPort.postMessage({
                      type: "reconnect_failed",
                      proxyUrl: config.proxy ? config.proxy.url : null
                    });
                }
            }
          })
          // OPTIMIZATION #31: Periodic connection health check (every 30s)
          let healthInterval = setInterval(() => {
            if (destroyed || d.readyState > 1) {
              clearInterval(healthInterval);
              return;
            }
            if (Date.now() - lastMessageTime > 45000) {
              d.terminate();
            }
          }, 30000);
          let closed = false
          d.send = new Proxy(d.send, { apply: function (f, g, h) { return Reflect.apply(f, g, h) } })
          d.close = new Proxy(d.close, {
            apply: function (f, g, h) {
              if (closed) { return }
              closed = true; Reflect.apply(f, g, h)
            }
          })
          d.addEventListener = new Proxy(d.addEventListener, { apply: function (a, b, c) { return Reflect.apply(a, b, c) } })
          gameSocket = d; return d
        }
      }), writable: true, configurable: true });
      global.window.WebSocket = global.WebSocket;
      eval(x)
      let ca = oa || {}
      ca.window = global.window; ca.destroy = destroy; ca.controller = controller; ca.trigger = trigger
      return Object.assign(ca, internalBotInterface);
    }

    return {
      then: (cb) => { then(() => cb(arras)); },
      init: function(proxyAgent) {
        loadPrerequisites(proxyAgent);
      },
      create: function (o) {
        o.id = o.id !== undefined ? o.id : 0;
        return run(script, o)
      }
    }
  })()

  // OPTIMIZATION #8: Read position from SharedArrayBuffer every frame
  function readSharedPosition() {
    if (!positionF64 || !positionU32) return false;
    
    target.x = positionF64[0];
    target.y = positionF64[1];
    target.mouseX = positionF64[2];
    target.mouseY = positionF64[3];
    target.mouseDown = positionF64[4] > 0.5;
    target.rMouseDown = positionF64[5] > 0.5;
    target.followMouse = positionF64[6] > 0.5;
    target.feed = positionF64[7] > 0.5;
    target.shift = positionF64[8] > 0.5;
    activeFollow = true;
    return true;
  }

  // Initialize SharedArrayBuffer position reader if available
  if (workerData && workerData.positionBuffer) {
    positionF64 = new Float64Array(workerData.positionBuffer);
    positionU32 = new Uint32Array(workerData.positionBuffer);
  }

  parentPort.on('message', (message) => {
    if (message.type === 'start') {
      console.log("Worker received start message");
      const config = message.config;
      options.token = config.token;
      options.loadFromCache = config.loadFromCache;
      options.cache = config.cache;
      options.arrasCache = config.arrasCache;

      let initProxyAgent = null;
      if (config.proxy) {
        if (config.proxy.type === 'socks') { initProxyAgent = new SocksProxyAgent(config.proxy.url, { keepAlive: true }); }
        else if (config.proxy.type === 'http') { initProxyAgent = new HttpsProxyAgent(config.proxy.url, { keepAlive: true }); }
      }

      console.log("Calling arras.init");
      arras.init(initProxyAgent);

      arras.then(function () {
        console.log("arras.init finished, creating bot interface");
        currentBotInterface = arras.create(config);
      });
    } else if (message.type === 'pause') {
      isPaused = message.paused;
    } else if (message.type === 'key_command') {
      if (currentBotInterface.simulateKey) { currentBotInterface.simulateKey(message.key); }
    } else if (message.type === 'press_key') {
      if (currentBotInterface.simulateKey) {
        currentBotInterface.simulateKey(message.key);
      }
    } else if (message.type === 'chat_spam') {
      if (currentBotInterface.controller && typeof currentBotInterface.controller.chat === 'function') {
          currentBotInterface.controller.chat(message.text);
      }
    } else if (message.type === 'chat_spam_set') {
      // Update persistent spam text — will be re-sent on next spawn/respawn
      chatSpamText = message.text || "";
      // Send immediately if already in game
      if (chatSpamText && currentBotInterface.controller && typeof currentBotInterface.controller.chat === 'function') {
        try { currentBotInterface.controller.chat(chatSpamText); } catch (_) {}
      }
    } else if (message.type === 'position') {
      // OPTIMIZATION #8: Fallback if SharedArrayBuffer not available
      target.x = message.x; target.y = message.y;
      target.mouseX = message.mouseX; target.mouseY = message.mouseY;
      target.mouseDown = message.mouseDown; target.rMouseDown = message.rMouseDown;
      target.followMouse = message.mouse; target.feed = message.feeding;
      target.shift = message.shift;
      activeFollow = true;
    } else if (message.type == 'tankselect') {
      target.tank = message.tank;
    } else if (message.type === 'kill_all' || message.type === 'disconnect') {
      // OPTIMIZATION #35: Disconnect from game but keep worker alive
      if (typeof devastate === 'function') {
        devastate();
      }
      // Reset for reuse
      isPaused = false;
      reconnectCount = 0;
    } else if (message.type === 'kill_normal') {
      if (currentBotInterface && currentBotInterface.config && !currentBotInterface.config.isProtect) {
        if (typeof devastate === 'function') devastate();
        isPaused = false;
        reconnectCount = 0;
      }
    } else if (message.type === 'kill_protect') {
      if (currentBotInterface && currentBotInterface.config && currentBotInterface.config.isProtect) {
        if (typeof devastate === 'function') devastate();
        isPaused = false;
        reconnectCount = 0;
      }
    } else if (message.type === 'new_proxy') {
      // OPTIMIZATION #10: Server assigned a new proxy after reconnect_failed
      console.log("Worker received new proxy:", message.proxy.url);
      // The new proxy will be used on next start
      if (currentBotInterface && currentBotInterface.config) {
        currentBotInterface.config.proxy = message.proxy;
      }
    } else if (message.type === 'set_position_buffer') {
      // OPTIMIZATION #1: Worker pool — set SharedArrayBuffer from server message
      if (message.positionBuffer) {
        positionF64 = new Float64Array(message.positionBuffer);
        positionU32 = new Uint32Array(message.positionBuffer);
      }
    } else if (message.type == 'destroy') {
      devastate();
      process.exit(0);
    }
  });
})();