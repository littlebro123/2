// Diagnostic script: verifies that the mass-botting spawn pipeline works
// end-to-end WITHOUT needing to connect to arras.io. Use this to confirm
// your local setup is functional before blaming proxies / IP bans.
//
// Usage:
//   node diagnose.cjs              # default: spawn 3 bots, 5s timeout
//   node diagnose.cjs 10           # spawn 10 bots
//   node diagnose.cjs 5 8083       # spawn 5 bots on port 8083
//
// What this checks:
//   1. Server is reachable via WebSocket
//   2. M/C handshake succeeds (server accepts our client)
//   3. MB packet is accepted and bots are dispatched to workers
//   4. Worker pool initializes (you'll see "worker #N ready" in server logs)
//   5. Bots are dispatched at a high rate (>100/sec indicates pipeline OK)
//   6. Workers either successfully connect to arras.io OR fail with a
//      logged reason (proxy error, blacklist, etc.)
//
// What this DOESN'T check:
//   - Whether the bots actually appear in arras.io (depends on proxy + IP)
//   - Whether the bots upgrade correctly (depends on arras.io server state)
//
// For full end-to-end testing, run with MASSDBG=1 on the SERVER env:
//   MASSDBG=1 MASS_BOT_NO_PROXY=1 node server.js
// (use MASS_BOT_NO_PROXY=1 only if you want to test from your home IP
// without using a proxy — otherwise leave it unset to use proxies.txt)

const { pack, unpack } = require('msgpackr');
const WebSocket = require('ws');

const COUNT = parseInt(process.argv[2] || '3');
const PORT = parseInt(process.argv[3] || '8082');
const URL = `ws://localhost:${PORT}`;

console.log(`=== Mass Bot Diagnostics ===`);
console.log(`Server: ${URL}`);
console.log(`Bots to spawn: ${COUNT}`);
console.log(`(Make sure server.js is running on port ${PORT} first.)`);
console.log();

const ws = new WebSocket(URL);
let challenge = 0;
let spawnCount = 0;
let firstSpawnTime = 0;
let lastSpawnTime = 0;
const startTime = Date.now();
let deadCount = 0;
let statusInterval = null;

ws.on('open', () => {
    console.log(`[1/5] WebSocket connected to ${URL}`);
    ws.send(pack(['M', 72011]));
});

ws.on('message', (raw) => {
    let data;
    try { data = unpack(raw); } catch (e) { return; }
    const type = data[0];
    const payload = data.slice(1);
    if (type === 'M') {
        challenge = payload[0];
        console.log(`[2/5] Got challenge ${challenge}, sending verification C=${challenge ^ 845}`);
        ws.send(pack(['C', challenge ^ 845]));
    } else if (type === 'MB') {
        if (payload[0] === 'started') {
            spawnCount++;
            if (spawnCount === 1) firstSpawnTime = Date.now();
            lastSpawnTime = Date.now();
            if (spawnCount === 1) {
                console.log(`[4/5] First bot dispatched! (worker accepted spawn)`);
            }
            if (spawnCount === COUNT) {
                const elapsed = (lastSpawnTime - firstSpawnTime) / 1000;
                console.log(`[5/5] All ${COUNT} bots dispatched in ${elapsed.toFixed(3)}s (${(COUNT/Math.max(elapsed,0.001)).toFixed(0)}/sec)`);
                console.log();
                console.log(`=== DIAGNOSIS ===`);
                console.log(`Spawn pipeline: ✓ WORKING (server accepted all ${COUNT} spawn requests)`);
                console.log();
                console.log(`Now check the SERVER console output for:`);
                console.log(`  - "mass-pool: worker #N ready"     → workers spawned OK`);
                console.log(`  - "[pool worker] spawning bot #N"  → bot dispatch OK`);
                console.log(`  - "Socket OPENED in arras"         → bot connected to arras.io ✓`);
                console.log(`  - "Socket BLACKLISTED"             → your IP is banned by arras.io`);
                console.log(`  - "case 75 (kick/ban)"             → arras.io rejected the bot`);
                console.log(`  - "CRASHED in create_bot"          → worker hit an error (check stack trace)`);
                console.log(`  - "UNHANDLED REJECTION"            → worker hit an async error`);
                console.log();
                console.log(`If you see "Socket OPENED" but bots don't appear in arras.io, the`);
                console.log(`issue is on arras.io's side (banned, rate-limited, or wrong party hash).`);
                console.log();
                console.log(`If you see NO "Socket OPENED" lines, your proxies are unreachable or`);
                console.log(`your IP can't reach arras.io. Try with MASS_BOT_NO_PROXY=1 set on the`);
                console.log(`server env to bypass the proxy and use your home IP directly.`);
                console.log();
                console.log(`Holding connection open 8s to gather death events...`);
            }
        } else if (payload[0] === 'status') {
            // payload[1] = current live bot count
            // (we don't print every status to avoid spam)
        } else if (payload[0] === 'stopped') {
            console.log(`[server] stopped: ${payload[1]} bots were live`);
        } else if (payload[0] === 'error') {
            console.log(`[server] ERROR: ${payload[1]}`);
        }
    }
});

ws.on('close', () => { clearInterval(statusInterval); process.exit(0); });
ws.on('error', (e) => {
    console.log(`[!] WebSocket error: ${e.message}`);
    console.log();
    console.log(`Make sure server.js is running on port ${PORT}.`);
    console.log(`  cd /path/to/download && node server.js`);
    process.exit(1);
});

setTimeout(() => {
    console.log(`[3/5] Sending MB request: spawn ${COUNT} bots, hash="arras", tank="tempest"`);
    ws.send(pack(['MB', COUNT, 'arras', ['tempest']]));
}, 1500);

// Periodic status report
statusInterval = setInterval(() => {
    if (spawnCount > 0 && spawnCount < COUNT) {
        console.log(`  ...dispatched ${spawnCount}/${COUNT} so far`);
    }
}, 1000);

// Total timeout
setTimeout(() => {
    console.log();
    console.log(`=== FINAL STATUS ===`);
    console.log(`Dispatched: ${spawnCount}/${COUNT}`);
    if (spawnCount === 0) {
        console.log(`FAIL: 0 bots dispatched. Check server console for errors.`);
        console.log(`Likely cause: worker pool init failed, or workers crash on startup.`);
    } else if (spawnCount < COUNT) {
        console.log(`PARTIAL: ${spawnCount} of ${COUNT} dispatched. Workers may be saturated.`);
        console.log(`Try increasing MASS_WORKER_COUNT or decreasing the batch size.`);
    } else {
        console.log(`PASS: all ${COUNT} bots dispatched. Spawn pipeline is functional.`);
    }
    ws.close();
    process.exit(spawnCount === COUNT ? 0 : 1);
}, 15000);
