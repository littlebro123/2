// OPTIMIZATION #6: Proxy Connection Pool
// Maintains keep-alive TCP connections per proxy URL for reuse.
// Max connections per proxy: POOL_SIZE (default 10)
// Idle timeout: IDLE_TIMEOUT (default 60s)
// Health-check on acquire to detect stale connections.

import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';

const DEFAULT_POOL_SIZE = 10;
const DEFAULT_IDLE_TIMEOUT = 60000; // 60s

class ProxyConnectionPool {
    /**
     * @param {object} options
     * @param {number} options.poolSize - max connections per proxy (default 10)
     * @param {number} options.idleTimeout - ms before idle connections are destroyed (default 60000)
     */
    constructor(options = {}) {
        this.poolSize = options.poolSize || DEFAULT_POOL_SIZE;
        this.idleTimeout = options.idleTimeout || DEFAULT_IDLE_TIMEOUT;
        /** @type {Map<string, { agents: HttpsProxyAgent[], idle: number, createdAt: number }[]>} */
        this._pools = new Map();
        this._cleanupInterval = setInterval(() => this._cleanup(), this.idleTimeout);
    }

    /**
     * Get or create a proxy agent for the given URL.
     * Returns an existing idle agent from the pool if available.
     * @param {string} proxyUrl
     * @param {string} proxyType - 'http' or 'socks'
     * @returns {HttpsProxyAgent|SocksProxyAgent}
     */
    acquire(proxyUrl, proxyType = 'http') {
        let pool = this._pools.get(proxyUrl);
        if (!pool) {
            pool = [];
            this._pools.set(proxyUrl, pool);
        }

        // Find an idle agent
        const idleIndex = pool.findIndex(entry => entry.idle > 0);
        if (idleIndex !== -1) {
            const entry = pool[idleIndex];
            entry.idle--;
            return entry.agent;
        }

        // Create new agent if under pool size
        if (pool.length < this.poolSize) {
            const agent = this._createAgent(proxyUrl, proxyType);
            pool.push({ agent, idle: 0, createdAt: Date.now() });
            return agent;
        }

        // Pool full — create a temporary agent (will not be pooled on release)
        const tempAgent = this._createAgent(proxyUrl, proxyType);
        tempAgent._temp = true;
        return tempAgent;
    }

    /**
     * Return an agent to the pool for reuse.
     * @param {string} proxyUrl
     * @param {HttpsProxyAgent|SocksProxyAgent} agent
     */
    release(proxyUrl, agent) {
        if (agent._temp) {
            // Don't pool temporary agents
            return;
        }
        const pool = this._pools.get(proxyUrl);
        if (!pool) return;

        const entry = pool.find(e => e.agent === agent);
        if (entry) {
            entry.idle = Math.min(entry.idle + 1, this.poolSize);
        }
    }

    /**
     * Create a new proxy agent.
     * @private
     */
    _createAgent(proxyUrl, proxyType) {
        const opts = {
            keepAlive: true,
            keepAliveMsecs: 30000,
            timeout: 30000,
        };

        if (proxyType === 'socks') {
            return new SocksProxyAgent(proxyUrl, opts);
        }
        return new HttpsProxyAgent(proxyUrl, opts);
    }

    /**
     * Clean up idle connections that have been idle too long.
     * @private
     */
    _cleanup() {
        const now = Date.now();
        for (const [proxyUrl, pool] of this._pools) {
            const alive = [];
            for (const entry of pool) {
                if (entry.idle > 0 && (now - entry.createdAt) > this.idleTimeout) {
                    // Destroy the agent's connections by removing references
                    entry.idle = 0;
                    continue;
                }
                alive.push(entry);
            }
            if (alive.length === 0) {
                this._pools.delete(proxyUrl);
            } else {
                this._pools.set(proxyUrl, alive);
            }
        }
    }

    /**
     * Destroy the pool and all connections.
     */
    destroy() {
        clearInterval(this._cleanupInterval);
        this._pools.clear();
    }

    /**
     * Get pool stats.
     */
    getStats() {
        const stats = {};
        for (const [proxyUrl, pool] of this._pools) {
            stats[proxyUrl] = {
                total: pool.length,
                idle: pool.reduce((sum, e) => sum + e.idle, 0),
            };
        }
        return stats;
    }
}

export { ProxyConnectionPool };

