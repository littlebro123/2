const { pack, unpack } = require('msgpackr');
const WebSocket = require('ws');
const COUNT = parseInt(process.argv[2] || '16');
const URL = process.argv[3] || 'ws://localhost:8082';
const TANK = process.argv[4] || 'tempest';

const ws = new WebSocket(URL);
let challenge = 0;
let spawnCount = 0;
let firstSpawnTime = 0;
let lastSpawnTime = 0;
const startTime = Date.now();

ws.on('open', () => {
    ws.send(pack(['M', 72011]));
});
ws.on('message', (raw) => {
    let data;
    try { data = unpack(raw); } catch (e) { return; }
    const type = data[0];
    const payload = data.slice(1);
    if (type === 'M') {
        challenge = payload[0];
        ws.send(pack(['C', challenge ^ 845]));
    } else if (type === 'MB') {
        if (payload[0] === 'started') {
            spawnCount++;
            if (spawnCount === 1) firstSpawnTime = Date.now();
            lastSpawnTime = Date.now();
            if (spawnCount >= COUNT) {
                const totalElapsed = (lastSpawnTime - startTime) / 1000;
                const spawnElapsed = (lastSpawnTime - firstSpawnTime) / 1000;
                console.log(`All ${COUNT} bots dispatched.`);
                console.log(`  Dispatch time: ${spawnElapsed.toFixed(2)}s (first→last "started" message)`);
                console.log(`  Dispatch rate: ${(COUNT / Math.max(spawnElapsed, 0.001)).toFixed(1)} spawns/sec`);
                console.log(`  Total time: ${totalElapsed.toFixed(2)}s (from connect to last dispatch)`);
                console.log(`  Staying connected 10s to let bots actually connect to arras.io...`);
                setTimeout(() => {
                    console.log(`Done. Disconnecting.`);
                    ws.close();
                    process.exit(0);
                }, 10000);
            }
        }
    }
});
ws.on('close', () => process.exit(0));
ws.on('error', (e) => { console.log('error:', e.message); process.exit(1); });

setTimeout(() => {
    console.log(`Timeout: only ${spawnCount}/${COUNT} dispatched`);
    process.exit(1);
}, 30000);

setTimeout(() => {
    console.log(`Sending MB request for ${COUNT} bots...`);
    ws.send(pack(['MB', COUNT, 'arras', [TANK]]));
}, 1500);
