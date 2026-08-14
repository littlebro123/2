// Full mass bot test client
const { pack, unpack } = require('msgpackr');
const WebSocket = require('ws');

const URL = process.argv[2] || 'ws://localhost:8082';
const TANK = process.argv[3] || 'tempest';
const COUNT = parseInt(process.argv[4] || '1');

const ws = new WebSocket(URL);
let challenge = 0;
let verified = false;

ws.on('open', () => {
    console.log('[client] connected, sending M with 72011');
    ws.send(pack(['M', 72011]));
});

ws.on('message', (raw) => {
    let data;
    try { data = unpack(raw); } catch (e) { return; }
    const type = data[0];
    const payload = data.slice(1);
    if (type === 'M') {
        challenge = payload[0];
        console.log('[client] got challenge', challenge, '-> sending C');
        ws.send(pack(['C', challenge ^ 845]));
    } else if (type === 'MB') {
        console.log('[client] MB status:', JSON.stringify(payload));
        // Once we get a "started" status, we know the worker spawned.
    }
});

ws.on('close', () => { console.log('[client] closed'); process.exit(0); });
ws.on('error', (e) => console.log('[client] error:', e.message));

// Send MB packet 1.5 seconds after open
setTimeout(() => {
    console.log('[client] sending MB: count=' + COUNT + ', hash=arras, tank=' + TANK);
    ws.send(pack(['MB', COUNT, 'arras', [TANK]]));
}, 1500);

// Keep alive for 60 seconds to allow mass bot to connect & upgrade
setTimeout(() => {
    console.log('[client] closing after 60s');
    ws.close();
    process.exit(0);
}, 60000);
