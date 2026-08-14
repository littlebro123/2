import WebSocket from 'ws';
import { pack, unpack } from 'msgpackr';
const ws = new WebSocket('ws://localhost:8080');
ws.on('open', () => {
    ws.send(pack(['M', 72011]));
});
ws.on('message', (data) => {
    const msg = unpack(data);
    if (msg[0] === 'M') {
        ws.send(pack(['C', msg[1] ^ 845]));
        setTimeout(() => {
            ws.send(pack(['F', 'test_hash', 'Bot', false]));
        }, 1000);
    }
});
