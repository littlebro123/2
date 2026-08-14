import fs from 'fs';
let code = fs.readFileSync('server.js', 'utf8');

const oldSpawn = `
                            if (proxyIdx >= PROXIES.length) proxyIdx = 0;
                            
                            const currentProxyUrl = PROXIES[proxyIdx];
                            const currentProxyType = currentProxyUrl.startsWith("socks") ? "socks" : "http";
                            
                            if (workers.length % 10 === 0) {
                                console.log(\`Spawning bots... Current count: \${workers.length}\`);
                            }

                            const worker = new Worker("./index.js");
                            workers.push(worker);

                            worker.on("exit", (code) => {
                                console.log("Worker exited with code", code);
                                workerTypes.delete(worker);
                                workers = workers.filter(w => w !== worker);
                            });
                            worker.on("error", (err) => {
                                console.error("Worker error:", err);
                                workerTypes.delete(worker);
                                workers = workers.filter(w => w !== worker);
                            });

                            if (tanks.length) {
                                sendToWorker(worker, { type: "tankselect", tank: tanks[tankIdx] });
                                tankIdx++;
                                if (tankIdx >= tanks.length) tankIdx = 0;
                            } else {
                                sendToWorker(worker, { type: "tankselect", tank });
                            }

                            const isProtect = data[2] === true;
                            workerTypes.set(worker, isProtect ? 'protect' : 'normal');

                            sendToWorker(worker, { type: "start", config: {
                                id: workers.length,
                                proxy: { type: currentProxyType, url: currentProxyUrl },
                                hash: "#" + data[0],
                                name: customBotName,
                                stats: [2,2,4,9,3,9,9,4,0,0],
                                type: "follow",
                                token: "follow-8fe6ca",
                                autoFire: false,
                                autoRespawn: true,
                                keys: [],
                                keysHold: [],
                                tank: "Auto4",
                                chatSpam: "",
                                squadId: data[0],
                                reconnectAttempts: 0,
                                reconnectDelay: 1000,
                            }});

                            proxyIdx++;`;

const newSpawn = `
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
                            
                            const botId = workers.length; // placeholder
                            
                            // Queue bot creation to avoid blocking main thread
                            spawnQueue.push({
                                currentProxyType,
                                currentProxyUrl,
                                customBotName,
                                squadId: data[0],
                                isProtect,
                                tIdx
                            });
                            processSpawnQueue();`;

code = code.replace(oldSpawn, newSpawn);

const queueDef = `
let spawnQueue = [];
let isSpawning = false;

function processSpawnQueue() {
    if (isSpawning || spawnQueue.length === 0) return;
    isSpawning = true;
    
    setTimeout(() => {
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

        if (workers.length % 10 === 0) {
            console.log(\`Spawning bots... Current count: \${workers.length}, Queue length: \${spawnQueue.length}\`);
        }

        const worker = new Worker("./index.js");
        workers.push(worker);

        worker.on("exit", (code) => {
            workerTypes.delete(worker);
            workers = workers.filter(w => w !== worker);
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
            stats: [2,2,4,9,3,9,9,4,0,0],
            type: "follow",
            token: "follow-8fe6ca",
            autoFire: false,
            autoRespawn: true,
            keys: [],
            keysHold: [],
            tank: "Auto4",
            chatSpam: "",
            squadId: job.squadId,
            reconnectAttempts: 0,
            reconnectDelay: 1000,
        }});
        
        isSpawning = false;
        processSpawnQueue();
    }, 50); // 50ms delay between workers to keep event loop unblocked
}
`;

code = code.replace('let proxyIdx = 0;', 'let proxyIdx = 0;\n' + queueDef);

fs.writeFileSync('server.js', code);
