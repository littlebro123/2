// OPTIMIZATION #33: Application-level DNS Cache
// Wraps dns.lookup() (the system resolver) with an in-memory cache.
// This is fully compatible with all network configurations (macOS, DoH, VPN, etc.)
// because it uses the same system resolver that Node.js uses by default.
// TTL: 5 minutes (300,000ms)

import * as dns from 'dns';

const cache = new Map();
const TTL = 300000; // 5 minutes

/**
 * Create a custom `lookup` function suitable for http.Agent options.
 * Wraps dns.lookup() with caching for the resolved (address, family) pair.
 * Cache key is "hostname:family" to differentiate IPv4/IPv6 results.
 *
 * Compatible with Node.js http.Agent, net.createConnection, and fetch().
 * Callback signature: (err, address, family)
 */
function createCachedLookup() {
    return function lookup(hostname, options, callback) {
        // Handle optional options parameter
        if (typeof options === 'function') {
            callback = options;
            options = {};
        }

        const family = options.family || 0;
        const cacheKey = `${hostname}:${family}`;
        const now = Date.now();
        const entry = cache.get(cacheKey);

        // Cache hit: return cached (address, family) on next tick
        if (entry && (now - entry.cachedAt) < TTL) {
            process.nextTick(() => {
                callback(null, entry.address, entry.family);
            });
            return;
        }

        // Cache miss: call dns.lookup (system resolver), cache result
        dns.lookup(hostname, options, (err, addresses, resultFamily) => {
            if (err) {
                // Fallback: if we have a stale cache entry, use it
                if (entry) {
                    process.nextTick(() => {
                        callback(null, entry.address, entry.family);
                    });
                    return;
                }
                // No cache entry, pass through the error
                callback(err, addresses, resultFamily);
                return;
            }

            // Handle all=true (returns array of addresses)
            let normalizedAddress = addresses;
            let normalizedFamily = resultFamily || family || 4;
            if (Array.isArray(addresses)) {
                normalizedAddress = addresses[0]?.address || addresses[0];
                normalizedFamily = addresses[0]?.family || resultFamily || family || 4;
            }

            // Validate the resolved address
            if (!normalizedAddress || typeof normalizedAddress !== 'string') {
                // If we have a stale cache entry, use it
                if (entry) {
                    process.nextTick(() => {
                        callback(null, entry.address, entry.family);
                    });
                    return;
                }
                callback(new Error(`Invalid DNS result for ${hostname}`), null, 0);
                return;
            }

            // Cache the result
            cache.set(cacheKey, {
                address: normalizedAddress,
                family: normalizedFamily,
                cachedAt: Date.now()
            });

            callback(null, normalizedAddress, normalizedFamily);
        });
    };
}

/**
 * Clear the DNS cache entirely.
 */
function clearCache() {
    cache.clear();
}

/**
 * Get cache stats.
 */
function getStats() {
    return {
        size: cache.size,
        entries: Array.from(cache.keys()),
    };
}

export {
    createCachedLookup,
    clearCache,
    getStats,
};
