const EventEmitter = require("events");

const emitter = new EventEmitter();

const INTERVAL_SECONDS = {
    ONE_MINUTE: 60,
    THREE_MINUTE: 180,
    FIVE_MINUTE: 300,
    FIFTEEN_MINUTE: 900,
    ONE_HOUR: 3600,
    ONE_DAY: 86400
};

const IST_OFFSET_SECONDS = 5.5 * 60 * 60;
const SESSION_OPEN_SECONDS = 9 * 3600 + 15 * 60;
const SESSION_CLOSE_SECONDS = 15 * 3600 + 30 * 60;

// Map<token, Map<interval, { completed: Candle[], current: Candle|null }>>
const state = {};

function makeCandle(time, price, volume = 0) {
    return {
        time,
        open: price,
        high: price,
        low: price,
        close: price,
        volume: Number(volume) || 0
    };
}

function nextBucketTs(time, interval) {
    const seconds = INTERVAL_SECONDS[interval] || INTERVAL_SECONDS.ONE_MINUTE;
    if (interval === "ONE_DAY") return time + seconds;

    let next = time + seconds;
    for (let i = 0; i < 10000; i++) {
        if (toBucketTs(next * 1000, interval) === next) return next;
        next += seconds;
    }

    return time + seconds;
}

function makeSyntheticCandle(time, price) {
    return makeCandle(time, price, 0);
}

function toBucketTs(epochMs, interval) {
    const seconds = INTERVAL_SECONDS[interval] || INTERVAL_SECONDS.ONE_MINUTE;
    const epochSec = Math.floor(epochMs / 1000);
    const istSec = epochSec + IST_OFFSET_SECONDS;
    const sessionDay = Math.floor(istSec / 86400) * 86400;
    const day = new Date(sessionDay * 1000).getUTCDay();
    const secondsIntoIstDay = istSec - sessionDay;

    if (day === 0 || day === 6 || secondsIntoIstDay < SESSION_OPEN_SECONDS || secondsIntoIstDay >= SESSION_CLOSE_SECONDS) {
        return null;
    }

    if (interval === "ONE_DAY") {
        return sessionDay - IST_OFFSET_SECONDS;
    }

    const sessionOpenUtc = sessionDay + SESSION_OPEN_SECONDS - IST_OFFSET_SECONDS;
    return sessionOpenUtc + Math.floor((epochSec - sessionOpenUtc) / seconds) * seconds;
}

function ensureBucket(token, interval) {
    token = String(token);
    if (!state[token]) state[token] = {};
    if (!state[token][interval]) {
        state[token][interval] = { completed: [], current: null };
    }
    return state[token][interval];
}

function updateInterval(token, interval, price, epochMs, tickVolume = 0) {
    const bucket = ensureBucket(token, interval);
    const bucketTs = toBucketTs(epochMs, interval);
    const vol = Math.max(0, Number(tickVolume) || 0);

    if (bucketTs === null) {
        return;
    }

    if (!bucket.current) {
        bucket.current = makeCandle(bucketTs, price, vol);
        emitter.emit("candle", { token, interval, candle: { ...bucket.current }, type: "new" });
        return;
    }

    if (bucketTs > bucket.current.time) {
        const sealed = { ...bucket.current };
        bucket.completed.push(sealed);

        emitter.emit("candle", { token, interval, candle: sealed, type: "closed" });

        let prev = sealed;
        let next = nextBucketTs(prev.time, interval);
        let filled = 0;

        while (next < bucketTs && filled++ < 2000) {
            const synthetic = makeSyntheticCandle(next, prev.close);
            bucket.completed.push(synthetic);
            emitter.emit("candle", { token, interval, candle: { ...synthetic }, type: "synthetic" });
            prev = synthetic;
            next = nextBucketTs(prev.time, interval);
        }

        while (bucket.completed.length > 500) {
            bucket.completed.shift();
        }

        bucket.current = makeCandle(bucketTs, price, vol);
        emitter.emit("candle", { token, interval, candle: { ...bucket.current }, type: "new" });
        return;
    }

    const c = bucket.current;
    if (price > c.high) c.high = price;
    if (price < c.low) c.low = price;
    c.close = price;
    c.volume = (Number(c.volume) || 0) + vol;

    emitter.emit("candle", { token, interval, candle: { ...c }, type: "update" });
}

function processTick(token, price, epochMs = Date.now(), tickVolume = 0) {
    token = String(token);

    Object.keys(INTERVAL_SECONDS).forEach(interval => {
        updateInterval(token, interval, price, epochMs, tickVolume);
    });
}

function getCandlesForToken(token, interval = "ONE_MINUTE") {
    token = String(token);
    const bucket = state[token]?.[interval];
    if (!bucket) return [];

    const { completed, current } = bucket;
    return current ? [...completed, { ...current }] : [...completed];
}

function seedHistory(token, historicalCandles, interval = "ONE_MINUTE") {
    const bucket = ensureBucket(String(token), interval);

    bucket.completed = historicalCandles.slice();
    bucket.current = null;

    console.log(`[candleBuilder] Seeded ${historicalCandles.length} ${interval} candles for token ${token}`);
}

function clearToken(token, interval = null) {
    token = String(token);

    if (interval && state[token]) {
        delete state[token][interval];
        return;
    }

    delete state[token];
}

function clearAll() {
    Object.keys(state).forEach(token => delete state[token]);
}

module.exports = {
    processTick,
    getCandlesForToken,
    seedHistory,
    clearToken,
    clearAll,
    emitter,
    INTERVAL_SECONDS
};
