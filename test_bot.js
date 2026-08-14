import { HttpsProxyAgent } from 'https-proxy-agent';
import fs from 'fs';
import WebSocket from 'ws';

const proxyUrl = fs.readFileSync('proxies.txt', 'utf8').trim();
console.log("Testing WS with proxy:", proxyUrl);

async function test() {
    try {
        const agent = new HttpsProxyAgent(proxyUrl, { keepAlive: true });
        console.log("Agent created.");
        
        // Use a known wss server or wss://arras.io/ if we can
        const ws = new WebSocket('wss://eu1.arras.io/', {
            agent,
            headers: {
                'origin': 'https://arras.io'
            }
        });
        ws.on('open', () => {
            console.log('WS Connected');
            ws.close();
        });
        ws.on('error', (e) => console.log('WS Error:', e.message));
        
    } catch(e) {
        console.error("Failed", e.message);
    }
}
test();
