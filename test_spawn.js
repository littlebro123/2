import WebSocket from 'ws';
import { pack, unpack } from 'msgpackr';

const ws = new WebSocket('ws://localhost:3000');
ws.on('open', () => {
    ws.send(pack(['M', 72011]));
});
ws.on('message', (data) => {
    const msg = unpack(data);
    if (msg[0] === 'M') {
        ws.send(pack(['C', msg[1] ^ 845]));
        
        // Spawn 5 bots
        for(let i=0; i<5; i++) {
            ws.send(pack(['F', 'testhash123', 'TestBot', false]));
        }
        
        setTimeout(() => {
            console.log('Sending kill all');
            ws.send(pack(['B']));
        }, 3000);
        
        setTimeout(() => {
            console.log('Closing');
            process.exit(0);
        }, 5000);
    }
});
