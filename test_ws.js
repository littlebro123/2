import WebSocket from 'ws';
import { pack, unpack } from 'msgpackr';

const ws = new WebSocket('ws://localhost:3000');
ws.on('open', () => {
    console.log('Connected');
    ws.send(pack(['M', 72011]));
});
ws.on('message', (data) => {
    try {
        const msg = unpack(data);
        console.log('Received:', msg);
        if (msg[0] === 'M') {
            ws.send(pack(['C', msg[1] ^ 845]));
            setTimeout(() => {
                console.log('Sending spawn packet');
                ws.send(pack(['F', 'test_hash', 'Bot', false]));
            }, 1000);
        }
    } catch(e) {
        console.error(e);
    }
});
ws.on('error', console.error);
ws.on('close', () => console.log('Closed'));
