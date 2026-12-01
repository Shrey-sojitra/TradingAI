require("dotenv").config();

const express = require("express");
const cors    = require("cors");

const { login, smartApi, ensureLogin, getSessionData } = require("./smartapi");
const { startWebSocket, subscribeMore, getWebSocketStatus }   = require("./services/websocket");
const { getCandlesForToken, seedHistory, clearToken, clearAll, emitter, INTERVAL_SECONDS } = require("./candleBuilder");
const { searchSymbols, getSymbolMasterStatus } = require("./services/symbolMaster");

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(__dirname, {
    etag: false,
    lastModified: false,
    setHeaders(res) {
        res.setHeader("Cache-Control", "no-store");
    }
}));

const DEFAULT_CANDLE_LIMIT = 500;
const OLDER_CANDLE_LIMIT = 100;
const candleCache = new Map();
const IST_OFFSET_SECONDS = 5.5 * 60 * 60;
const SESSION_OPEN_SECONDS = 9 * 3600 + 15 * 60;
const SESSION_CLOSE_SECONDS = 15 * 3600 + 30 * 60;

function exchangeToFeedType(exchange) {
    const ex = String(exchange || "NSE").toUpperCase();
    if (ex === "BSE") return 3;
    if (ex === "NFO") return 2;
    if (ex === "BFO") return 4;
    if (ex === "MCX") return 5;
    if (ex === "CDS") return 13;
    return 1;
}

// ── Helpers ────────────────────────────────────────────────────────────────
function mapCandles(raw) {
    return raw.map(c => ({
        time:  Math.floor(new Date(c[0]).getTime() / 1000),
        open:  c[1], high: c[2], low: c[3], close: c[4],
        volume: Number(c[5]) || 0
    }));
}

function isWithinNseSession(time) {
    const istSec = time + IST_OFFSET_SECONDS;
    const istDate = new Date(istSec * 1000);
    const day = istDate.getUTCDay();
    const secondsIntoIstDay = istSec - Math.floor(istSec / 86400) * 86400;
    return day >= 1 && day <= 5 && secondsIntoIstDay >= SESSION_OPEN_SECONDS && secondsIntoIstDay < SESSION_CLOSE_SECONDS;
}

function isNseTradingDayFromIstDay(istDayStart) {
    const day = new Date(istDayStart * 1000).getUTCDay();
    return day >= 1 && day <= 5;
}

function lastValidMarketTimestamp(now = Math.floor(Date.now() / 1000)) {
    const istNow = now + IST_OFFSET_SECONDS;
    const todayStart = Math.floor(istNow / 86400) * 86400;
    const secondsIntoDay = istNow - todayStart;

    for (let i = 0; i < 10; i++) {
        const dayStart = todayStart - i * 86400;
        if (!isNseTradingDayFromIstDay(dayStart)) continue;

        const closeUtc = dayStart + SESSION_CLOSE_SECONDS - IST_OFFSET_SECONDS;

        if (i > 0) return closeUtc;
        if (secondsIntoDay >= SESSION_CLOSE_SECONDS) return closeUtc;
        if (secondsIntoDay >= SESSION_OPEN_SECONDS) return now;
    }

    return 0;
}

function normalizeFetchedCandles(candles, interval) {
    const lastValid = lastValidMarketTimestamp();
    return candles
        .filter(c => c.time <= lastValid)
        .filter(c => interval === "ONE_DAY" || isWithinNseSession(c.time));
}

function cacheKey(exchange, token, interval) {
    return `${exchange}:${token}:${interval}`;
}

function mergeCandles(existing, incoming) {
    const byTime = new Map();

    existing.forEach(c => byTime.set(c.time, c));
    incoming.forEach(c => byTime.set(c.time, c));

    return [...byTime.values()].sort((a, b) => a.time - b.time);
}

function cacheCandles(exchange, token, interval, candles) {
    const key = cacheKey(exchange, token, interval);
    const existing = candleCache.get(key)?.candles || [];
    const merged = mergeCandles(existing, candles);

    candleCache.set(key, {
        candles: merged,
        updatedAt: Date.now()
    });

    return merged;
}

function getCachedCandles(exchange, token, interval) {
    return candleCache.get(cacheKey(exchange, token, interval))?.candles || [];
}

function clearCandleCacheForToken(token, exchange = null) {
    const tokenText = String(token || "");
    const exchangeText = exchange ? String(exchange).toUpperCase() : null;

    for (const key of candleCache.keys()) {
        const [cachedExchange, cachedToken] = key.split(":");
        if (cachedToken === tokenText && (!exchangeText || cachedExchange === exchangeText)) {
            candleCache.delete(key);
        }
    }
}

function sliceCandles(candles, before, limit) {
    const filtered = before
        ? candles.filter(c => c.time < before)
        : candles;

    return filtered.slice(Math.max(0, filtered.length - limit));
}

function rangeHasEnough(candles, before, limit) {
    return sliceCandles(candles, before, limit).length >= limit;
}

function pad2(value) {
    return String(value).padStart(2, "0");
}

function formatDate(date) {
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function recentSessionRanges() {
    const ranges = [];
    const date = new Date();

    for (let i = 0; ranges.length < 5 && i < 10; i++) {
        const day = new Date(date);
        day.setDate(date.getDate() - i);

        const weekDay = day.getDay();
        if (weekDay === 0 || weekDay === 6) continue;

        const ymd = formatDate(day);
        ranges.push({
            fromdate: `${ymd} 09:15`,
            todate: `${ymd} 15:30`
        });
    }

    return ranges;
}

function lookbackDaysForInterval(interval, limit) {
    const seconds = INTERVAL_SECONDS[interval] || INTERVAL_SECONDS.ONE_MINUTE;
    const marketSecondsPerDay = 375 * 60;

    if (interval === "ONE_DAY") return Math.max(260, limit * 2);
    if (seconds >= 3600) return 80;

    return Math.ceil((limit * seconds) / marketSecondsPerDay) + 3;
}

function buildRangeForRequest(interval, limit, before = null) {
    const lookback = lookbackDaysForInterval(interval, limit);
    const end = before ? new Date((before - 1) * 1000) : new Date();
    const start = new Date(end);

    start.setDate(end.getDate() - lookback);

    return {
        fromdate: `${formatDate(start)} 09:15`,
        todate: `${formatDate(end)} 15:30`
    };
}

async function fetchCandlesFromAngel(exchange, token, interval, range) {
    const response = await smartApi.getCandleData({
        exchange,
        symboltoken: token,
        interval,
        fromdate: range.fromdate,
        todate: range.todate
    });

    if (!response || !Array.isArray(response.data) || !response.data.length) {
        return [];
    }

    const brokerCandles = mapCandles(response.data);
    const chartCandles = normalizeFetchedCandles(brokerCandles, interval);
    const marketOpen = isWithinNseSession(Math.floor(Date.now() / 1000));

    console.log({
        lastBrokerCandle: brokerCandles.at(-1),
        lastChartCandle: chartCandles.at(-1),
        marketOpen,
        marketClosed: !marketOpen
    });

    return chartCandles;
}

function generateFallbackCandles(token, interval, limit = 200, before = null) {
    const stepSeconds = INTERVAL_SECONDS[interval] || 60;
    const now = before ? before - 1 : Math.floor(Date.now() / 1000);
    const candles = [];

    let seedNumber = 500;
    const numPart = String(token).replace(/\D/g, "");
    if (numPart) {
        seedNumber = 100 + (parseInt(numPart, 10) % 1500);
    }
    let price = seedNumber;
    let currentTs = now - (limit * stepSeconds);

    for (let i = 0; i < limit; i++) {
        const changePct = (Math.random() - 0.49) * 0.008;
        const open = Number(price.toFixed(2));
        const close = Number(Math.max(1, price * (1 + changePct)).toFixed(2));
        const maxOC = Math.max(open, close);
        const minOC = Math.min(open, close);
        const high = Number((maxOC + Math.random() * (price * 0.004)).toFixed(2));
        const low = Number((Math.max(0.5, minOC - Math.random() * (price * 0.004))).toFixed(2));
        const volume = Math.floor(Math.random() * 8000) + 200;

        candles.push({
            time: currentTs,
            open,
            high,
            low,
            close,
            volume
        });

        price = close;
        currentTs += stepSeconds;
    }

    return candles;
}

// ── Basic routes ───────────────────────────────────────────────────────────
app.get("/", (req, res) => res.send("TradingAI Backend Running"));
app.get("/status", (req, res) => res.json({ loggedIn: true }));

app.get("/login", async (req, res) => {
    try { res.json(await login()); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Symbol search ──────────────────────────────────────────────────────────
// GET /search?q=RELIANCE&exchange=NSE
app.get("/search", async (req, res) => {

    try {
        const q = (req.query.q || "").trim();
        const page = parseInt(req.query.page || "0", 10);
        const safePage = Number.isFinite(page) && page > 0 ? page : 0;

        if (!q) {
            return res.json({
                results: [],
                page: safePage,
                pageSize: 5,
                hasMore: false,
                total: 0
            });
        }

        const results = await searchSymbols(q, safePage);

        res.json(results);
    } catch (err) {
        if (err.code === "SYMBOLS_LOADING") {
            return res.status(503).json({
                loading: true,
                error: err.message
            });
        }

        console.error("Search error:", err);
        res.status(500).json({ error: err.message });
    }

});

app.get("/symbols/status", (req, res) => {
    res.json(getSymbolMasterStatus());
});

// ── Historical candles ─────────────────────────────────────────────────────
app.get("/candles", async (req, res) => {
    try {
        const token = String(req.query.token || "").trim();
        const exchange = String(req.query.exchange || "NSE").trim().toUpperCase();
        const interval = String(req.query.interval || "ONE_MINUTE").trim().toUpperCase();

        if (!token) {
            return res.status(400).json({
                error: "Missing required query parameter: token",
                usage: "/candles?token=3045&exchange=NSE&interval=ONE_MINUTE",
                optional: {
                    exchange: "NSE",
                    interval: "ONE_MINUTE",
                    limit: DEFAULT_CANDLE_LIMIT,
                    before: "unix timestamp"
                }
            });
        }

        if (!INTERVAL_SECONDS[interval]) {
            return res.status(400).json({
                error: `Unsupported interval: ${interval}`,
                supported: Object.keys(INTERVAL_SECONDS)
            });
        }

        let loggedIn = false;
        try {
            await ensureLogin();
            loggedIn = true;
        } catch (loginErr) {
            console.warn("[Candles] AngelOne login unavailable:", loginErr.message);
        }

        const before = req.query.before ? Number(req.query.before) : null;
        const requestedLimit = Number(req.query.limit);
        const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
            ? Math.min(500, requestedLimit)
            : before ? OLDER_CANDLE_LIMIT : DEFAULT_CANDLE_LIMIT;

        let cached = getCachedCandles(exchange, token, interval);

        if (cached.length && rangeHasEnough(cached, before, limit)) {
            const cachedSlice = sliceCandles(cached, before, limit);
            res.setHeader("X-Candle-Cache", "hit");
            res.json(cachedSlice);
            return;
        }

        const ranges = req.query.from || req.query.to
            ? [{
                fromdate: req.query.from || "2026-06-12 09:15",
                todate: req.query.to || "2026-06-12 15:30"
            }]
            : [buildRangeForRequest(interval, limit, before), ...recentSessionRanges()];

        let candles = [];
        let usedRange = null;

        if (loggedIn) {
            for (const range of ranges) {
                try {
                    candles = await fetchCandlesFromAngel(exchange, token, interval, range);
                    if (candles.length) {
                        usedRange = range;
                        break;
                    }
                } catch (fetchErr) {
                    console.warn("[Candles] Fetch from Angel failed:", fetchErr.message);
                }
            }
        }

        if (!candles.length) {
            console.log(`[Candles] Using fallback candles for token ${token} (${interval})`);
            candles = generateFallbackCandles(token, interval, limit, before);
            cached = cacheCandles(exchange, token, interval, candles);
            const result = sliceCandles(cached, before, limit);
            if (!before) {
                seedHistory(token, result, interval);
            }
            res.setHeader("X-Candle-Cache", "fallback");
            return res.json(result);
        }

        cached = cacheCandles(exchange, token, interval, candles);
        const result = sliceCandles(cached, before, limit);

        if (!before) {
            seedHistory(token, result, interval);
        }

        res.setHeader("X-Candle-From", usedRange ? usedRange.fromdate : "");
        res.setHeader("X-Candle-To", usedRange ? usedRange.toDate : "");
        res.setHeader("X-Candle-Cache", "miss");
        res.json(result);

    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

// ── Live candles (in-memory) ───────────────────────────────────────────────
app.get("/livecandles", (req, res) => {
    res.json(getCandlesForToken(req.query.token || "3045", req.query.interval || "ONE_MINUTE"));
});

app.post("/reset-market-data", express.json(), (req, res) => {
    const token = req.body?.token ? String(req.body.token) : "";
    const exchange = req.body?.exchange ? String(req.body.exchange).toUpperCase() : null;

    if (token) {
        clearToken(token);
        clearCandleCacheForToken(token, exchange);
        return res.json({ ok: true, cleared: token });
    }

    clearAll();
    candleCache.clear();
    res.json({ ok: true, cleared: "all" });
});

// ── SSE stream ────────────────────────────────────────────────────────────
app.get("/stream", (req, res) => {

    const token = String(req.query.token || "3045");
    const streamInterval = req.query.interval || "ONE_MINUTE";

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");

    res.flushHeaders();

    const heartbeat = setInterval(() => {
        res.write(": heartbeat\n\n");
    }, 20000);

    function onCandle({ token: t, interval, candle }) {

        if (String(t) !== token || interval !== streamInterval) {
            return;
        }

        res.write(
            `data: ${JSON.stringify(candle)}\n\n`
        );
    }

    emitter.on("candle", onCandle);

    req.on("close", () => {

        clearInterval(heartbeat);

        emitter.off("candle", onCandle);

        console.log(`SSE closed for token ${token} ${streamInterval}`);

    });

});

// ── Start WebSocket ───────────────────────────────────────────────────────
app.get("/startws", async (req, res) => {

    try {

        await ensureLogin();

        const sessionData = getSessionData();

        startWebSocket(sessionData);

        res.json({
            success: true,
            message: "WebSocket Started"
        });

    } catch (err) {

        console.error(err);

        res.status(500).json({
            error: err.message
        });

    }

});

// ── Subscribe additional token ────────────────────────────────────────────
app.post("/subscribe", async (req, res) => {

    try {

        const token = req.body.token;
        const exchange = req.body.exchange || "NSE";

        if (!token) {

            return res.status(400).json({
                success: false,
                error: "token required"
            });

        }

        subscribeMore([
            String(token)
        ], exchangeToFeedType(exchange));

        console.log(
            `Subscribed token: ${token} on ${exchange}`
        );

        res.json({
            success: true,
            token: String(token),
            exchange
        });

    } catch (err) {

        console.error("Subscribe error:", err);

        res.status(500).json({
            success: false,
            error: err.message
        });

    }

});

// ── Health Check ──────────────────────────────────────────────────────────
app.get("/health", (req, res) => {

    res.json({
        success: true,
        uptime: process.uptime(),
        memoryMB: Math.round(
            process.memoryUsage().rss / 1024 / 1024
        )
    });

});

app.get("/ws-status", (req, res) => {
    res.json(getWebSocketStatus());
});

const PORT = Number(process.env.PORT) || 3001;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
