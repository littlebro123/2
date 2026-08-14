// OPTIMIZATION #1 + #35: Worker Thread Pool + Connection Reuse
// Pre-creates a pool of worker threads to avoid the 30-50ms overhead
// of creating new Worker instances per bot spawn.
// Workers receive "disconnect" messages instead of terminate() for B/N/P commands.
// Only terminate() on actual client disconnect.

import { Worker } from 'worker_threads';

const DEFAULT_POOL_SIZE = Number(process.env.WORKER_POOL_SIZE) || 200;

class WorkerPool {
    /**
     * @param {object} options
     * @param {number} options.poolSize - max idle workers (default 200)
     * @param {object} options.workerData - shared workerData for all workers
     * @param {string} options.workerPath - path to worker script (default ./index.js)
     */
    constructor(options = {}) {
        this.poolSize = options.poolSize || DEFAULT_POOL_SIZE;
        this.workerData = options.workerData || {};
        this.workerPath = options.workerPath || './index.js';

        /** @type {Worker[]} */
        this._idle = [];
        /** @type {Set<Worker>} */
        this._active = new Set();
        /** @type {Array<{resolve: function, reject: function}>} */
        this._waitQueue = [];

        this._totalCreated = 0;
        this._totalDestroyed = 0;

        // Pre-warm the pool
        this._preWarm();
    }

    /**
     * Pre-create some workers so spawn is instant.
     * @private
     */
    _preWarm() {
        const warmCount = Math.min(10, this.poolSize);
        for (let i = 0; i < warmCount; i++) {
            const worker = this._createWorker();
            this._idle.push(worker);
        }
        console.log(`Pre-warmed ${warmCount} workers in pool.`);
    }

    /**
     * Create a new worker thread.
     * @private
     */
    _createWorker() {
        const worker = new Worker(this.workerPath, {
            workerData: this.workerData,
        });

        worker._poolManaged = true;
        this._totalCreated++;

        worker.on('exit', (code) => {
            this._totalDestroyed++;
            // Remove from active set if present
            if (this._active.has(worker)) {
                this._active.delete(worker);
            }
            // Remove from idle list if present
            const idleIdx = this._idle.indexOf(worker);
            if (idleIdx !== -1) {
                this._idle.splice(idleIdx, 1);
            }
            // Replace with a new worker if code !== 0 (unexpected exit)
            if (code !== 0) {
                const replacement = this._createWorker();
                this._idle.push(replacement);
            }
        });

        worker.on('error', (err) => {
            console.error('Pool worker error:', err);
            // Worker will exit after error, the exit handler will replace it
        });

        return worker;
    }

    /**
     * Acquire a worker from the pool.
     * @returns {Promise<Worker>}
     */
    acquire() {
        return new Promise((resolve, reject) => {
            if (this._idle.length > 0) {
                const worker = this._idle.pop();
                this._active.add(worker);
                resolve(worker);
                return;
            }

            // If we're under pool size, create a new one
            if (this._totalCreated - this._totalDestroyed < this.poolSize * 2) {
                const worker = this._createWorker();
                this._active.add(worker);
                resolve(worker);
                return;
            }

            // No idle workers, queue the request
            this._waitQueue.push({ resolve, reject });
        });
    }

    /**
     * Release a worker back to the pool.
     * @param {Worker} worker
     */
    release(worker) {
        if (!worker._poolManaged) {
            worker.terminate();
            return;
        }

        this._active.delete(worker);

        // Check if there's a waiting request
        if (this._waitQueue.length > 0) {
            const { resolve } = this._waitQueue.shift();
            this._active.add(worker);
            resolve(worker);
            return;
        }

        // Return to idle pool
        if (this._idle.length < this.poolSize) {
            this._idle.push(worker);
        } else {
            // Pool full, terminate this worker
            worker.terminate();
            this._totalDestroyed++;
        }
    }

    /**
     * Terminate all workers in the pool.
     */
    async terminate() {
        const allWorkers = [...this._idle, ...this._active];
        this._idle = [];
        this._active.clear();
        this._waitQueue = [];

        await Promise.allSettled(allWorkers.map(w => w.terminate()));
    }

    /**
     * Get pool statistics.
     */
    getStats() {
        return {
            idle: this._idle.length,
            active: this._active.size,
            waiting: this._waitQueue.length,
            totalCreated: this._totalCreated,
            totalDestroyed: this._totalDestroyed,
            poolSize: this.poolSize,
        };
    }
}

export { WorkerPool };

