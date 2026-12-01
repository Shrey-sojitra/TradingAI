const https = require("https");
const zlib = require("zlib");

const SYMBOL_MASTER_URLS = [
    "https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json",
    "https://margincalculator.angelone.in/OpenAPI_File/files/OpenAPIScripMaster.json"
];

const REFRESH_MS = 60 * 60 * 1000;
const LOAD_TIMEOUT_MS = 45000;
const PAGE_SIZE = 5;

let symbols = [];
let loadingPromise = null;
let lastLoadedAt = 0;
let lastError = null;

function downloadJson(url) {
    return new Promise((resolve, reject) => {
        const req = https.get(url, {
            headers: {
                "Accept-Encoding": "gzip, deflate"
            }
        }, res => {
            if (res.statusCode !== 200) {
                res.resume();
                reject(new Error(`HTTP ${res.statusCode}`));
                return;
            }

            const encoding = String(res.headers["content-encoding"] || "").toLowerCase();
            const stream = encoding.includes("gzip")
                ? res.pipe(zlib.createGunzip())
                : encoding.includes("deflate")
                    ? res.pipe(zlib.createInflate())
                    : res;

            const chunks = [];

            stream.on("data", chunk => {
                chunks.push(Buffer.from(chunk));
            });

            stream.on("end", () => {
                try {
                    const body = Buffer.concat(chunks).toString("utf8");
                    resolve(JSON.parse(body));
                } catch (err) {
                    reject(err);
                }
            });

            stream.on("error", reject);
        });

        req.setTimeout(LOAD_TIMEOUT_MS, () => {
            req.destroy(new Error("Symbol master load timed out"));
        });

        req.on("error", reject);
    });
}

function prepareSymbol(item) {
    const symbol = String(item.symbol || "").toUpperCase();
    const name = String(item.name || "").toUpperCase();
    const baseSymbol = symbol.replace(/-EQ$/, "");
    const searchText = `${symbol} ${name} ${String(item.exch_seg || "").toUpperCase()}`;
    const words = `${symbol} ${name}`
        .toUpperCase()
        .split(/[\s\-&(),.]+/)
        .filter(Boolean);
    
    return {
        symbol: item.symbol,
        token: item.token,
        name: item.name,
        exchange: item.exch_seg,
        instrumenttype: item.instrumenttype,
        lotsize: item.lotsize,
        _symbol: symbol,
        _baseSymbol: baseSymbol,
        _name: name,
        _searchText: searchText,
        _words: words,
        _category: getCategory(item)
    };
}

function getCategory(item) {
    const exchange = String(item.exch_seg || "").toUpperCase();
    const type = String(item.instrumenttype || "").toUpperCase();
    const symbol = String(item.symbol || "").toUpperCase();
    const name = String(item.name || "").toUpperCase();

    if (
        exchange === "NSE" &&
        (type.includes("AMXIDX") || type.includes("INDEX") || name.includes("NIFTY") || symbol.includes("NIFTY"))
    ) {
        return 0;
    }

    if (exchange === "NSE" || type === "" || type === "EQ") return 1;
    if (type.includes("FUT")) return 2;
    if (type.includes("OPT")) return 3;
    if (exchange.includes("CDS") || exchange.includes("BCD") || type.includes("CUR")) return 4;
    if (exchange.includes("MCX") || exchange.includes("NCDEX") || type.includes("COM")) return 5;

    return 6;
}

function publicSymbol(item) {
    return {
        symbol: item.symbol,
        token: item.token,
        name: item.name,
        exchange: item.exchange,
        instrumenttype: item.instrumenttype,
        lotsize: item.lotsize
    };
}

async function loadSymbols() {
    for (const url of SYMBOL_MASTER_URLS) {
        try {
            console.log(`Loading symbols from ${url}`);
            const all = await downloadJson(url);

            symbols = all.map(prepareSymbol);

            lastLoadedAt = Date.now();
            lastError = null;
            console.log(`Loaded ${symbols.length} symbols from Angel OpenAPI`);

            return symbols;
        } catch (err) {
            lastError = err;
            console.error(`Symbol master load failed for ${url}:`, err.message);
        }
    }

    throw lastError || new Error("Unable to load Angel OpenAPI symbol master");
}

function ensureSymbolsLoading() {
    const expired = lastLoadedAt && Date.now() - lastLoadedAt > REFRESH_MS;

    if (!loadingPromise && (!symbols.length || expired)) {
        loadingPromise = loadSymbols().finally(() => {
            loadingPromise = null;
        });
    }

    return loadingPromise;
}

function scoreSymbol(item, query){

    const symbol = item._baseSymbol || "";
    const name   = item._name || "";

    if(symbol === query) return 0;
    if(name === query) return 1;

    if(symbol.startsWith(query)) return 10;
    if(name.startsWith(query)) return 20;

    const words = item._words || [];

    if(words.some(w => w.startsWith(query)))
        return 30;

    if(symbol.includes(query))
        return 40;

    if(name.includes(query))
        return 50;

    return Infinity;
}

function compactText(value) {
    return String(value || "")
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, "")
        .replace(/[AEIOU]/g, "");
}

function levenshtein(a, b) {
    if (Math.abs(a.length - b.length) > 3) return 4;

    const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    const curr = new Array(b.length + 1);

    for (let i = 1; i <= a.length; i++) {
        curr[0] = i;
        for (let j = 1; j <= b.length; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            curr[j] = Math.min(
                curr[j - 1] + 1,
                prev[j] + 1,
                prev[j - 1] + cost
            );
        }
        for (let j = 0; j <= b.length; j++) prev[j] = curr[j];
    }

    return prev[b.length];
}

function fuzzyScoreSymbol(item, query) {
    const compactQuery = compactText(query);
    const compactSymbol = compactText(item._baseSymbol);
    const compactName = compactText(item._name);

    if (!compactQuery || compactQuery.length < 3) return Infinity;
    if (compactSymbol.startsWith(compactQuery) || compactName.startsWith(compactQuery)) return 70;

    const distance = levenshtein(query, item._baseSymbol);
    const allowed = query.length <= 4 ? 1 : 2;

    return distance <= allowed ? 80 + distance : Infinity;
}

async function searchSymbols(query, page = 0) {

    const q = String(query || "")
        .toUpperCase()
        .trim();
    const safePage = Math.max(0, Number.parseInt(page, 10) || 0);

    if (!q) {
        return {
            results: [],
            page: safePage,
            pageSize: PAGE_SIZE,
            hasMore: false,
            total: 0
        };
    }

    await ensureSymbolsLoading();

    let matches = symbols
        .map(item => ({
            item,
            score: scoreSymbol(item, q)
        }))
        .filter(x => x.score !== Infinity);

    if (matches.length < PAGE_SIZE) {
        const normalTokens = new Set(matches.map(x => String(x.item.token)));
        const fuzzyMatches = symbols
            .filter(item => !normalTokens.has(String(item.token)))
            .map(item => ({
                item,
                score: fuzzyScoreSymbol(item, q)
            }))
            .filter(x => x.score !== Infinity);

        matches = matches.concat(fuzzyMatches);
    }

    matches.sort((a, b) =>
            a.score - b.score ||
            a.item._category - b.item._category ||
            a.item._baseSymbol.localeCompare(b.item._baseSymbol) ||
            a.item._name.localeCompare(b.item._name)
        );

    const start = safePage * PAGE_SIZE;
    const pageItems = matches
        .slice(start, start + PAGE_SIZE)
        .map(x => publicSymbol(x.item));

    return {
        results: pageItems,
        page: safePage,
        pageSize: PAGE_SIZE,
        hasMore: start + PAGE_SIZE < matches.length,
        total: matches.length
    };
}

function getSymbolMasterStatus() {
    return {
        loaded: symbols.length > 0,
        loading: Boolean(loadingPromise),
        count: symbols.length,
        lastLoadedAt,
        error: lastError ? lastError.message : null
    };
}

ensureSymbolsLoading().catch(() => {});
setInterval(() => {
    ensureSymbolsLoading()?.catch(() => {});
}, REFRESH_MS).unref();

module.exports = {
    searchSymbols,
    getSymbolMasterStatus,
    PAGE_SIZE
};
