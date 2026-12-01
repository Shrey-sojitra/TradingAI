const { WebSocketV2 } = require("smartapi-javascript");
const { processTick } = require("../candleBuilder");

let socket = null;
let isConnected = false;
let isConnecting = false;
const lastCumulativeVolume = new Map();
let tickCount = 0;
let lastTick = null;
let lastError = null;

function startWebSocket(sessionData) {

    if (socket && (isConnected || isConnecting)) {
        console.log("WebSocket already running/connecting");
        return;
    }

    socket = new WebSocketV2({
        jwttoken:   sessionData.data.jwtToken,
        apikey:     process.env.API_KEY,
        clientcode: process.env.CLIENT_CODE,
        feedtype:   sessionData.data.feedToken
    });

    isConnecting = true;
    socket.connect()
        .then(() => {
            console.log("WebSocket connected - subscribing to ticks...");
            isConnecting = false;
            isConnected = true;
            subscribeTokens();
            flushPendingSubscriptions();
        })
        .catch((err) => {
            console.error("WS CONNECT ERROR:", err);
            lastError = err?.message || String(err);
            isConnecting = false;
            isConnected = false;
        });

    // ── Angel One fires "open", not "connect" ──────────────────────────────
    socket.on("open", () => {
        console.log("✅ WebSocket Open – subscribing to ticks...");
        isConnected = true;
        subscribeTokens();
        flushPendingSubscriptions();
    });

    // Some SDK versions also fire "connect"
    socket.on("connect", () => {
        console.log("✅ WebSocket Connected – subscribing to ticks...");
        isConnected = true;
        subscribeTokens();
        flushPendingSubscriptions();
    });

    socket.on("tick", (data) => {
        handleTick(data);
    });

    socket.on("message", (msg) => {
        // Raw binary/text frames arrive here in some SDK versions
        if (Buffer.isBuffer(msg)) {
            // Angel One sends a binary frame for tick data
            // The SDK's WebSocketV2 should decode it, but log raw length for debug
            console.log("RAW binary frame, bytes:", msg.length);
        } else {
            console.log("RAW message:", msg);
        }
    });

    socket.on("error", (err) => {
        console.error("WS ERROR:", err);
        lastError = err?.message || String(err);
        isConnected = false;
    });

    socket.on("close", () => {
        console.log("WebSocket Closed");
        isConnected = false;
    });
}

// ── Subscription helper ────────────────────────────────────────────────────
const subscribedTokens = new Set();
const pendingSubscriptions = new Map();

function subscriptionKey(exchangeType, token) {
    return `${exchangeType}:${token}`;
}

function queueSubscription(tokens, exchangeType, mode = 1) {
    const key = `${exchangeType}:${mode}`;
    const queued = pendingSubscriptions.get(key) || { exchangeType, mode, tokens: new Set() };

    tokens.forEach(t => queued.tokens.add(String(t)));
    pendingSubscriptions.set(key, queued);
}

function flushPendingSubscriptions() {
    for (const pending of pendingSubscriptions.values()) {
        subscribeMore([...pending.tokens], pending.exchangeType, pending.mode);
    }
    pendingSubscriptions.clear();
}

function tickVolumeFromData(data, token) {
    const direct = Number(
        data.last_traded_quantity ??
        data.last_traded_qty ??
        data.last_trade_quantity ??
        data.ltq ??
        0
    );
    if (Number.isFinite(direct) && direct > 0) return direct;

    const cumulative = Number(
        data.volume_trade_for_the_day ??
        data.volume_traded_today ??
        data.total_traded_volume ??
        data.volume ??
        0
    );
    if (!Number.isFinite(cumulative) || cumulative <= 0) return 0;

    const key = String(token);
    const previous = lastCumulativeVolume.get(key) || 0;
    lastCumulativeVolume.set(key, cumulative);
    return Math.max(0, cumulative - previous);
}

function normalizeExchangeTimestamp(value) {
    if (value === undefined || value === null || value === "") return Date.now();

    if (typeof value === "string") {
        const trimmed = value.trim().replace(/^"|"$/g, "");
        if (/^\d+$/.test(trimmed)) {
            value = Number(trimmed);
        } else {
            const parsed = Date.parse(trimmed);
            return Number.isFinite(parsed) ? parsed : Date.now();
        }
    }

    let ts = Number(value);
    if (!Number.isFinite(ts) || ts <= 0) return Date.now();

    if (ts < 1e12) ts *= 1000;
    return ts;
}

function normalizeToken(value) {
    return String(value ?? "3045").replace(/^"|"$/g, "");
}

function subscribeTokens(tokens = ["3045"], exchangeType = 1) {
    try {
        socket.fetchData({
            correlationID: "tradingai",
            action: 1,
            mode: 1,
            exchangeType,
            tokens
        });

        tokens.forEach(t => subscribedTokens.add(subscriptionKey(exchangeType, String(t))));

        console.log("Subscribed:", tokens, "exchangeType:", exchangeType);
    } catch (err) {
        console.error(err);
    }
}

// ── Tick handler ───────────────────────────────────────────────────────────
function handleTick(data) {
    /*
     * Angel One LTP mode tick shape (mode 1):
     * {
     *   exchange_type, token, sequence_number,
     *   exchange_timestamp,   // epoch ms or "YYYY-MM-DD HH:mm:ss"
     *   last_traded_price     // integer paise, divide by 100
     * }
     *
     * SnapQuote (mode 3) adds open/high/low/close/volume etc.
     * We derive OHLC candles ourselves from LTP ticks.
     */

    if (!data || typeof data !== "object") return;

    // Normalise price: Angel sends paise (integer), convert to rupees
    const price = (data.last_traded_price ?? data.ltp ?? 0) / 100;
    if (!price) return;

    // Normalise timestamp
    const ts = normalizeExchangeTimestamp(data.exchange_timestamp);

    const token = normalizeToken(data.token);
    const tickVolume = tickVolumeFromData(data, token);

    tickCount++;
    lastTick = {
        token,
        price,
        ts,
        tickVolume,
        exchange_type: data.exchange_type,
        sequence_number: data.sequence_number
    };

    processTick(token, price, ts, tickVolume);
}

function getWebSocketStatus() {
    return {
        connected: isConnected,
        connecting: isConnecting,
        subscribed: [...subscribedTokens],
        pending: [...pendingSubscriptions.values()].map(item => ({
            exchangeType: item.exchangeType,
            mode: item.mode,
            tokens: [...item.tokens]
        })),
        tickCount,
        lastTick,
        lastError
    };
}

// ── Expose for additional subscriptions at runtime ─────────────────────────
function subscribeMore(tokens, exchangeType = 1, mode = 1){

    if(!socket || !isConnected){
        queueSubscription(tokens, exchangeType, mode);
        console.warn("WS not connected; queued subscription:", tokens, "exchangeType:", exchangeType);
        return true;
    }

    tokens = tokens.filter(t =>
        !subscribedTokens.has(subscriptionKey(exchangeType, String(t)))
    );

    if(!tokens.length){
        return true;
    }

    socket.fetchData({
        correlationID:"tradingai",
        action:1,
        mode,
        exchangeType,
        tokens
    });

    tokens.forEach(t =>
        subscribedTokens.add(subscriptionKey(exchangeType, String(t)))
    );

    console.log("New subscriptions:", tokens, "exchangeType:", exchangeType);

    return true;
}

module.exports = {
    startWebSocket,
    subscribeMore,
    getWebSocketStatus
};
