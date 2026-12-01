// ════════════════════════════════════════════════════════════════
//  TradingAI  –  app.js   (with Symbol Search)
// ════════════════════════════════════════════════════════════════

const BASE = window.location.origin.includes("localhost")
    ? window.location.origin
    : "http://localhost:3001";

// ── Shared chart options ─────────────────────────────────────────
const CHART_OPTS = {
  layout:    { background:{ color:"#131722" }, textColor:"#d1d4dc" },
  grid:      { vertLines:{ color:"#1e222d" }, horzLines:{ color:"#1e222d" } },
  crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
  rightPriceScale: { borderColor:"#2a2e39" },
  timeScale: { borderColor:"#2a2e39", timeVisible:true, secondsVisible:false },
  handleScroll: true,
  handleScale:  true,
};

const $ = id => document.getElementById(id);
function setStatus(txt){
  const el = $("status-txt");
  if(el) el.textContent = txt;
}
function paneSize(paneId){ const e=$( paneId); return { width:e.clientWidth, height:e.clientHeight }; }

// ── State ────────────────────────────────────────────────────────
let currentToken  = "3045";
let currentSymbol = "SBIN";
let currentExchange = "NSE";
let currentTF     = "ONE_MINUTE";
let allCandles    = [];
let openPrice     = null;
let sseSource     = null;
window.__TAI_DEBUG__ = {
  lastCandleLoad: null,
  liveTicks: 0,
  candleUpdates: 0,
  chartUpdates: 0,
  indicatorUpdates: 0,
  liveCandleUpdates: 0,
  chartSeriesUpdates: 0,
  droppedTicks: 0,
  missingBucketsFilled: 0
};

const TF_SECONDS = {
  ONE_MINUTE: 60,
  THREE_MINUTE: 180,
  FIVE_MINUTE: 300,
  FIFTEEN_MINUTE: 900,
  ONE_HOUR: 3600,
  ONE_DAY: 86400
};

const INITIAL_CANDLE_LIMITS = {
  ONE_MINUTE: 500,
  THREE_MINUTE: 500,
  FIVE_MINUTE: 500,
  FIFTEEN_MINUTE: 500,
  ONE_HOUR: 300,
  ONE_DAY: 300
};
const OLDER_CANDLE_LIMIT = 100;
const candleCache = new Map();
const vwapBaseCache = new Map();
let loadingOlderCandles = false;
let hasMoreOlderCandles = true;
let loadRequestSeq = 0;

// ── Chart series ─────────────────────────────────────────────────
let chartMain, chartRSI, chartMACD;
let candleSeries, ema20Series, ema50Series;
let vwapSeries, vwapUpperSeries, vwapLowerSeries;
let vwapBandSeries = {};
let rsiSeries;
let macdLineSeries, macdSignalSeries, macdHistSeries;
let drawings = [];
let activeDrawTool = "crosshair";
let pendingDrawPoint = null;
let pendingDrawPoints = [];
let selectedDrawingId = null;
let selectedDrawingIds = [];
let hoveredDrawingId = null;
let dragState = null;
let selectionBox = null;
let previewPoint = null;
let historyStack = [];
let redoStack = [];
let renderQueued = false;
let tradeAIZones = [];
let tradeAIPriceLines = [];
let IndicatorManager = null;
let IndicatorLegendManager = null;
let vwapMappedData = [];
let pendingLiveCandle = null;
let pendingRenderCandles = [];
let liveRenderTimer = null;
let lastRenderedLiveCandle = null;
let liveDirty = false;
let lastVWAPDebugSignature = "";
let liveAutoFollow = true;
let liveNeedsFullSync = false;
let lastFullRenderAt = 0;
const syncedCharts = new WeakSet();
let syncingTimeScales = false;

const TF_LABELS = {
  ONE_MINUTE:"1m",
  THREE_MINUTE:"3m",
  FIVE_MINUTE:"5m",
  FIFTEEN_MINUTE:"15m",
  ONE_HOUR:"1h",
  ONE_DAY:"1D"
};

const LayoutManager = {
  init(){ this.updateMeta(); this.updateSession(); },
  updateMeta(){
    $("status-symbol") && ($("status-symbol").textContent = currentSymbol);
    $("status-exchange") && ($("status-exchange").textContent = currentExchange);
    $("status-tf") && ($("status-tf").textContent = TF_LABELS[currentTF] || currentTF);
    $("status-count") && ($("status-count").textContent = `${allCandles.length} candles`);
    $("status-zone") && ($("status-zone").textContent = "Asia/Kolkata");
  },
  updateSession(){
    const open = typeof isNseMarketOpenNow === "function" && isNseMarketOpenNow();
    $("status-session") && ($("status-session").textContent = open ? "Market Open" : "Market Closed");
  },
  updateFeed(text, state=""){
    const el = $("status-feed");
    if(!el) return;
    el.textContent = text;
    el.className = state ? `status-chip ${state}` : "status-chip";
  },
  updateHover(candle, change, pct){
    $("status-change") && ($("status-change").textContent = `${change>=0?"+":""}${change.toFixed(2)} (${pct.toFixed(2)}%)`);
  }
};

// ════════════════════════════════════════════════════════════════
//  BUILD CHARTS
// ════════════════════════════════════════════════════════════════
function buildCharts(){
  chartMain = LightweightCharts.createChart($("chart-main"), { ...CHART_OPTS, ...paneSize("pane-main") });
  candleSeries = chartMain.addSeries(LightweightCharts.CandlestickSeries,{
    upColor:"#26a69a", downColor:"#ef5350", borderVisible:false,
    wickUpColor:"#26a69a", wickDownColor:"#ef5350"
  });
  ema20Series = chartMain.addSeries(LightweightCharts.LineSeries,{
    color:"#f7941d", lineWidth:1, priceLineVisible:false, lastValueVisible:false
  });
  ema50Series = chartMain.addSeries(LightweightCharts.LineSeries,{
    color:"#2962ff", lineWidth:1, priceLineVisible:false, lastValueVisible:false
  });
  vwapSeries = chartMain.addSeries(LightweightCharts.LineSeries,{
    color:"#2962ff", lineWidth:2, priceLineVisible:true, lastValueVisible:true, visible:false,
    title:"VWAP"
  });
  vwapUpperSeries = chartMain.addSeries(LightweightCharts.LineSeries,{
    color:"#4caf50", lineWidth:1, priceLineVisible:true, lastValueVisible:true, visible:false,
    title:"Upper"
  });
  vwapLowerSeries = chartMain.addSeries(LightweightCharts.LineSeries,{
    color:"#4caf50", lineWidth:1, priceLineVisible:true, lastValueVisible:true, visible:false,
    title:"Lower"
  });
  vwapBandSeries = {
    p1:vwapUpperSeries,
    m1:vwapLowerSeries,
    p2:chartMain.addSeries(LightweightCharts.LineSeries,{color:"#ff9800",lineWidth:1,priceLineVisible:true,lastValueVisible:true,visible:false,title:"+2σ"}),
    m2:chartMain.addSeries(LightweightCharts.LineSeries,{color:"#ff9800",lineWidth:1,priceLineVisible:true,lastValueVisible:true,visible:false,title:"-2σ"}),
    p3:chartMain.addSeries(LightweightCharts.LineSeries,{color:"#ef5350",lineWidth:1,priceLineVisible:true,lastValueVisible:true,visible:false,title:"+3σ"}),
    m3:chartMain.addSeries(LightweightCharts.LineSeries,{color:"#ef5350",lineWidth:1,priceLineVisible:true,lastValueVisible:true,visible:false,title:"-3σ"})
  };

  createPane("rsi");
  createPane("macd");

  syncTimeScales();
  setupCrosshairHover();
  setupResizeObserver();
  setupHistoricalScrollLoader();
  setupDrawingSystem();
}

function syncTimeScales(){
  [chartMain, chartRSI, chartMACD].filter(Boolean).forEach(from=>{
    if(syncedCharts.has(from)) return;
    syncedCharts.add(from);
    from.timeScale().subscribeVisibleLogicalRangeChange(range => {
      if (syncingTimeScales || !range) return;
      syncingTimeScales = true;
      [chartMain, chartRSI, chartMACD].filter(t=>t && t!==from).forEach(t => t.timeScale().setVisibleLogicalRange(range));
      syncingTimeScales = false;
      scheduleScaleAwareDrawings();
    });
  });
}

function createPane(type){
  const isRSI = type === "rsi";
  const pane = $(isRSI ? "pane-rsi" : "pane-macd");
  const host = $(isRSI ? "chart-rsi" : "chart-macd");
  pane.classList.remove("hidden-pane");

  if(isRSI && chartRSI) return;
  if(!isRSI && chartMACD) return;

  host.innerHTML = "";
  const chart = LightweightCharts.createChart(host, {
    ...CHART_OPTS, ...paneSize(pane.id),
    rightPriceScale:{ borderColor:"#2a2e39", scaleMargins:{ top:0.1, bottom:0.1 } }
  });
  chart.applyOptions({ timeScale:{ visible:false } });

  if(isRSI){
    chartRSI = chart;
    rsiSeries = chartRSI.addSeries(LightweightCharts.LineSeries,{
      color:"#ab47bc", lineWidth:1, priceLineVisible:false, lastValueVisible:true
    });
  } else {
    chartMACD = chart;
    macdHistSeries   = chartMACD.addSeries(LightweightCharts.HistogramSeries,{ priceLineVisible:false, lastValueVisible:false });
    macdLineSeries   = chartMACD.addSeries(LightweightCharts.LineSeries,{ color:"#2962ff", lineWidth:1, priceLineVisible:false, lastValueVisible:false });
    macdSignalSeries = chartMACD.addSeries(LightweightCharts.LineSeries,{ color:"#ff6d00", lineWidth:1, priceLineVisible:false, lastValueVisible:false });
  }

  syncTimeScales();
}

function destroyPane(type){
  const isRSI = type === "rsi";
  const pane = $(isRSI ? "pane-rsi" : "pane-macd");
  pane.classList.add("hidden-pane");
}

function setupResizeObserver(){
  const ro = new ResizeObserver(()=>{
    chartMain?.applyOptions(paneSize("pane-main"));
    chartRSI ?.applyOptions(paneSize("pane-rsi"));
    chartMACD?.applyOptions(paneSize("pane-macd"));
    scheduleScaleAwareDrawings();
  });
  ro.observe($("charts-wrap"));
}

function setupCrosshairHover(){
  chartMain.subscribeCrosshairMove(param => {
    const c = param?.seriesData?.get(candleSeries) || latestCandleForTooltip();
    if(c){
      updateCandleTooltip(c);
      updateVWAPStatusForTime(c.time);
    }
  });
  $("pane-main").addEventListener("mouseleave",()=>{
    const latest=latestCandleForTooltip();
    updateCandleTooltip(latest);
    if(latest) updateVWAPStatusForTime(latest.time);
  });
}

function latestCandleForTooltip(){
  return allCandles.length ? allCandles[allCandles.length - 1] : null;
}

function prevCloseForCandle(candle){
  const idx = allCandles.findIndex(c=>c.time === candle.time);
  if(idx > 0) return allCandles[idx - 1].close;
  return null;
}

function candleColorClass(candle){
  if(candle.close > candle.open) return "up";
  if(candle.close < candle.open) return "down";
  return "neutral";
}

function formatCandleTime(time){
  return new Intl.DateTimeFormat("en-GB", {
    timeZone:"Asia/Kolkata",
    day:"2-digit",
    month:"short",
    year:"numeric",
    hour:"2-digit",
    minute:"2-digit",
    hour12:false
  }).format(new Date(time * 1000)).replace(",", "");
}

function updateCandleTooltip(candle){
  const el = $("candle-tooltip");
  if(!el || !candle){
    if(el) el.innerHTML = "";
    return;
  }
  const cls = candleColorClass(candle);
  const prevClose = prevCloseForCandle(candle);
  const change = prevClose ? candle.close - prevClose : candle.close - candle.open;
  const changePct = prevClose ? change / prevClose * 100 : 0;
  const range = candle.high - candle.low;
  const chgClass = change > 0 ? "up" : change < 0 ? "down" : "neutral";
  const signed = value => `${value >= 0 ? "+" : ""}${value.toFixed(2)}`;

  el.innerHTML = `
    <div class="ct-date">${formatCandleTime(candle.time)}</div>
    <div class="ct-row">
      <span><span class="ct-label">O</span><span class="ct-value ${cls}">${candle.open.toFixed(2)}</span></span>
      <span><span class="ct-label">H</span><span class="ct-value ${cls}">${candle.high.toFixed(2)}</span></span>
      <span><span class="ct-label">L</span><span class="ct-value ${cls}">${candle.low.toFixed(2)}</span></span>
      <span><span class="ct-label">C</span><span class="ct-value ${cls}">${candle.close.toFixed(2)}</span></span>
    </div>
    <div class="ct-row">
      <span><span class="ct-label">Change</span><span class="ct-value ${chgClass}">${signed(change)}</span></span>
      <span><span class="ct-label">Change %</span><span class="ct-value ${chgClass}">${signed(changePct)}%</span></span>
      <span><span class="ct-label">Range</span><span class="ct-value neutral">${range.toFixed(2)}</span></span>
    </div>`;
}

function setupHistoricalScrollLoader(){
  chartMain.timeScale().subscribeVisibleLogicalRangeChange(range => {
    if(!range || !allCandles.length || loadingOlderCandles || !hasMoreOlderCandles) return;
    liveAutoFollow = range.to >= allCandles.length - 3;
    window.__TAI_DEBUG__.liveAutoFollow = liveAutoFollow;
    window.__TAI_DEBUG__.lastVisibleRange = range;

    if(range.from < 20 && Date.now() - lastFullRenderAt > 1500){
      loadOlderCandles();
    }

    scheduleScaleAwareDrawings();
  });
}

function drawingKey(){
  return `${currentSymbol}_${currentTF}`;
}

function saveDrawings(){
  localStorage.setItem(`drawings:${drawingKey()}`, JSON.stringify(drawings));
}

function loadDrawings(){
  try {
    drawings = JSON.parse(localStorage.getItem(`drawings:${drawingKey()}`) || "[]").map(normalizeDrawing);
  } catch(e){
    drawings = [];
  }
  selectedDrawingId = null;
  historyStack = [];
  redoStack = [];
  renderDrawings();
  renderObjectTree();
}

function clearTradeAI(){
  tradeAIZones = [];
  clearTradeAIPriceLines();
  hideTradeAITooltip();
  $("btn-tradeai")?.classList.remove("on");
}

function clearTradeAIPriceLines(){
  if(candleSeries && tradeAIPriceLines.length){
    tradeAIPriceLines.forEach(line=>{
      try{ candleSeries.removePriceLine(line); }catch{}
    });
  }
  tradeAIPriceLines = [];
}

function normalizeDrawing(d){
  const base = { selected:false, locked:false, hidden:false, points:[], ...d };
  if(!base.points.length){
    if(base.p1 && base.p2) base.points = [base.p1, base.p2];
    else if(base.type==="horizontal") base.points = [{ time:allCandles.at(-1)?.time || Math.floor(Date.now()/1000), price:base.price }];
    else if(base.type==="vertical") base.points = [{ time:base.time, price:allCandles.at(-1)?.close || 0 }];
    else if(base.type==="text") base.points = [{ time:base.time, price:base.price }];
  }
  if(base.type==="text"){ base.w = base.w || 120; base.h = base.h || 28; base.text = base.text || "Text"; }
  return base;
}

function snapshot(){
  return JSON.stringify(drawings);
}

function restoreSnapshot(data){
  drawings = JSON.parse(data || "[]").map(normalizeDrawing);
  selectedDrawingId = drawings.some(d=>d.id===selectedDrawingId) ? selectedDrawingId : null;
  selectedDrawingIds = selectedDrawingId ? [selectedDrawingId] : [];
  saveDrawings();
  renderDrawings();
  renderObjectTree();
}

function pushHistory(before){
  historyStack.push(before);
  if(historyStack.length > 80) historyStack.shift();
  redoStack = [];
}

function addDrawing(drawing){
  const before = snapshot();
  const d = normalizeDrawing({ id:`${drawing.type}_${Date.now()}`, ...drawing });
  drawings.push(d);
  selectedDrawingId = d.id;
  pushHistory(before);
  saveDrawings();
  renderDrawings();
  renderObjectTree();
  return d;
}

function removeDrawing(id){
  const before = snapshot();
  const ids = Array.isArray(id) ? id : [id];
  drawings = drawings.filter(d=>!ids.includes(d.id));
  selectedDrawingIds = selectedDrawingIds.filter(x=>!ids.includes(x));
  if(ids.includes(selectedDrawingId)) selectedDrawingId = selectedDrawingIds.at(-1) || null;
  pushHistory(before);
  saveDrawings();
  renderDrawings();
  renderObjectTree();
}

function updateDrawing(id, patch, track=false){
  const before = track ? snapshot() : null;
  drawings = drawings.map(d=>d.id===id ? normalizeDrawing({ ...d, ...patch }) : d);
  if(track) pushHistory(before);
  saveDrawings();
  renderDrawings();
  renderObjectTree();
}

function undoDrawing(){
  if(!historyStack.length) return;
  redoStack.push(snapshot());
  restoreSnapshot(historyStack.pop());
}

function redoDrawing(){
  if(!redoStack.length) return;
  historyStack.push(snapshot());
  restoreSnapshot(redoStack.pop());
}

function scheduleRenderDrawings(){
  if(renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(()=>{
    renderQueued = false;
    renderDrawings();
  });
}

function scheduleScaleAwareDrawings(){
  scheduleRenderDrawings();
  setTimeout(scheduleRenderDrawings, 0);
  setTimeout(scheduleRenderDrawings, 60);
}

function chartPointFromEvent(evt){
  const rect = $("draw-layer").getBoundingClientRect();
  const x = evt.clientX - rect.left;
  const y = evt.clientY - rect.top;
  const time = chartMain.timeScale().coordinateToTime(x);
  const price = candleSeries.coordinateToPrice(y);
  if(time === null || price === null) return null;
  return { time, price };
}

function coord(point){
  return {
    x: chartMain.timeScale().timeToCoordinate(point.time),
    y: candleSeries.priceToCoordinate(point.price)
  };
}

function pointFromXY(x, y){
  const time = chartMain.timeScale().coordinateToTime(x);
  const price = candleSeries.coordinateToPrice(y);
  if(time === null || price === null) return null;
  return { time, price };
}

function makeSvg(tag, attrs){
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  Object.entries(attrs).forEach(([k,v])=>el.setAttribute(k,v));
  el.classList.add("draw-shape");
  return el;
}

function addShape(svg, d, tag, attrs){
  const el = makeSvg(tag, attrs);
  el.dataset.id = d.id;
  if(d.type==="rectangle" || d.type==="text") el.classList.add("fill-hit");
  if(isSelected(d.id)) el.classList.add("selected");
  if(d.id===hoveredDrawingId) el.classList.add("hovered");
  svg.appendChild(el);
  return el;
}

function addHitShape(svg, d, tag, attrs){
  const el = makeSvg(tag, { ...attrs, stroke:"rgba(255,255,255,0)", "stroke-width":10, fill:"none" });
  el.dataset.id = d.id;
  el.classList.add("hit-shape");
  svg.appendChild(el);
  return el;
}

function addHandle(svg, d, kind, x, y){
  const h = document.createElementNS("http://www.w3.org/2000/svg", "circle");
  h.setAttribute("cx", x);
  h.setAttribute("cy", y);
  h.setAttribute("r", kind==="center" ? 5 : 4);
  h.dataset.id = d.id;
  h.dataset.handle = kind;
  h.classList.add("draw-handle");
  if(kind==="center") h.classList.add("center");
  svg.appendChild(h);
}

function midPoint(a,b){ return { x:(a.x+b.x)/2, y:(a.y+b.y)/2 }; }

function drawingPoints(d){
  if(d.points?.length) return d.points;
  if(d.p1 && d.p2) return [d.p1,d.p2];
  return [];
}

function fibLevels(){
  return [4.236,3.618,2.618,1.618,1,.786,.618,.5,.382,.236,0].map(level=>({
    level,
    r: 1 - level,
    c: level>=4 ? "#ff2d55" : level>=3 ? "#9c27b0" : level>=2 ? "#ff1744" :
       level>=1.5 ? "#2962ff" : level===1 ? "#8e8e93" : level>=.786 ? "#00bcd4" :
       level>=.618 ? "#00a676" : level>=.5 ? "#4caf50" : level>=.382 ? "#ffb300" :
       level>=.236 ? "#ff6d00" : "#ff5252"
  }));
}

function getVisibleCandles(max=1500){
  if(!allCandles.length) return [];
  const range = chartMain?.timeScale().getVisibleLogicalRange?.();
  if(!range) return allCandles.slice(-Math.min(max, allCandles.length));

  const from = Math.max(0, Math.floor(range.from));
  const to = Math.min(allCandles.length - 1, Math.ceil(range.to));
  return allCandles.slice(from, to + 1).slice(-max);
}

function calcATR(candles, period=14){
  if(candles.length < 2) return 0;
  const trs = [];
  for(let i=1; i<candles.length; i++){
    const c = candles[i], p = candles[i-1];
    trs.push(Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close)));
  }
  const sample = trs.slice(-Math.min(period, trs.length));
  return sample.reduce((sum,v)=>sum+v,0) / sample.length;
}

function avgVolume(candles){
  const vols = candles.map(c=>Number(c.volume) || 0).filter(v=>v > 0);
  return vols.length ? vols.reduce((sum,v)=>sum+v,0) / vols.length : 0;
}

function tradeAIRecencyWeight(age){
  if(age <= 50) return 1;
  if(age <= 100) return .75;
  if(age <= 200) return .5;
  return .25;
}

function tradeAITrend(candles){
  if(candles.length < 40) return "range";
  const sample = candles.slice(-Math.min(80, candles.length));
  const first = sample[0].close;
  const last = sample.at(-1).close;
  const atr = calcATR(sample) || Math.max(last * .001, .01);
  if(last - first > atr * 2) return "up";
  if(first - last > atr * 2) return "down";
  return "range";
}

function tradeAIStrengthLabel(value, low, high){
  if(value >= high) return "High";
  if(value >= low) return "Medium";
  return "Low";
}

function formatTradeAITime(time){
  return new Intl.DateTimeFormat("en-GB", {
    timeZone:"Asia/Kolkata",
    day:"2-digit",
    month:"short",
    hour:"2-digit",
    minute:"2-digit",
    hour12:false
  }).format(new Date(time * 1000)).replace(",", "");
}

function formatCompactVolume(value){
  const v = Number(value) || 0;
  if(v >= 1e7) return `${(v/1e7).toFixed(2)}Cr`;
  if(v >= 1e5) return `${(v/1e5).toFixed(2)}L`;
  if(v >= 1e3) return `${(v/1e3).toFixed(1)}K`;
  return `${Math.round(v)}`;
}

function detectSwingLevels(candles, side, atr){
  const pivots = [];
  const lookback = 2;
  const minMove = Math.max(atr * 0.45, 0.01);

  for(let i=lookback; i<candles.length-lookback; i++){
    const c = candles[i];
    const price = side === "support" ? c.low : c.high;
    let pivot = true;

    for(let j=1; j<=lookback; j++){
      if(side === "support" && !(price < candles[i-j].low && price < candles[i+j].low)) pivot = false;
      if(side === "resistance" && !(price > candles[i-j].high && price > candles[i+j].high)) pivot = false;
    }
    if(!pivot) continue;

    const leftClose = candles[Math.max(0, i-lookback-1)]?.close ?? c.close;
    const rightClose = candles[Math.min(candles.length-1, i+lookback+1)]?.close ?? c.close;
    const bounce = side === "support"
      ? Math.max(c.high - price, rightClose - price, leftClose - price, 0)
      : Math.max(price - c.low, price - rightClose, price - leftClose, 0);

    if(bounce >= minMove) pivots.push({ price, index:i, time:c.time, bounce });
  }

  return pivots;
}

function clusterLevels(candles, pivots, side, atr){
  const maxClose = Math.max(...candles.map(c=>c.close));
  const tolerance = Math.max(atr * 0.25, maxClose * 0.00035);
  const zones = [];
  const averageVolume = avgVolume(candles);
  const trend = tradeAITrend(candles);
  const maxHigh = Math.max(...candles.map(c=>c.high));
  const minLow = Math.min(...candles.map(c=>c.low));
  const range = Math.max(maxHigh - minLow, atr, 0.01);

  pivots.sort((a,b)=>a.price-b.price).forEach(p=>{
    let z = zones.find(zone => Math.abs(zone.price - p.price) <= tolerance);
    if(!z){
      z = { side, price:p.price, points:[], touches:0, bounce:0, recency:0, score:0, volumeScore:0, reactionScore:0 };
      zones.push(z);
    }
    z.points.push(p);
    z.price = z.points.reduce((sum,x)=>sum+x.price,0) / z.points.length;
  });

  zones.forEach(z=>{
    const band = Math.max(atr * 0.25, maxClose * 0.00035);
    const touched = [];
    candles.forEach((c,index) => {
      const test = side === "support" ? c.low : c.high;
      if(Math.abs(test - z.price) <= band) touched.push({ candle:c, index });
    });
    z.touches = touched.length;
    const reactions = touched.map(t=>{
      const future = candles.slice(t.index + 1, Math.min(candles.length, t.index + 9));
      if(!future.length) return 0;
      return side === "support"
        ? Math.max(...future.map(c=>c.high)) - z.price
        : z.price - Math.min(...future.map(c=>c.low));
    }).filter(v=>v > 0);
    z.bounce = reactions.length ? reactions.reduce((sum,v)=>sum+v,0) / reactions.length : 0;
    z.reactionPct = z.price ? z.bounce / z.price * 100 : 0;
    z.avgVolume = touched.length ? touched.reduce((sum,t)=>sum+(Number(t.candle.volume)||0),0) / touched.length : 0;
    const lastIdx = touched.length ? Math.max(...touched.map(t=>t.index)) : Math.max(...z.points.map(p=>p.index));
    const firstIdx = touched.length ? Math.min(...touched.map(t=>t.index)) : Math.min(...z.points.map(p=>p.index));
    z.lastTouchAge = Math.max(0, candles.length - 1 - lastIdx);
    z.firstSeen = candles[firstIdx]?.time;
    z.lastTouch = candles[lastIdx]?.time;
    z.recency = tradeAIRecencyWeight(z.lastTouchAge);

    const touchScore = Math.min(100, z.touches / 8 * 100);
    const volumeRatio = averageVolume ? z.avgVolume / averageVolume : 1;
    z.volumeScore = Math.min(100, volumeRatio * 60);
    z.reactionScore = Math.min(100, z.bounce / range * 220);
    const recencyScore = z.recency * 100;
    let score = touchScore * .4 + z.volumeScore * .3 + z.reactionScore * .2 + recencyScore * .1;
    if((trend === "up" && side === "support") || (trend === "down" && side === "resistance")) score += 6;
    z.score = Math.max(0, Math.min(100, Math.round(score)));
    z.volumeLabel = tradeAIStrengthLabel(volumeRatio, 1, 1.5);
    z.reactionLabel = tradeAIStrengthLabel(z.reactionPct, .12, .28);
  });

  return zones
    .filter(z=>z.touches >= 3)
    .filter(z=>z.score >= 60)
    .sort((a,b)=>b.score-a.score);
}

function calculateTradeAISupportResistance(){
  const candles = getVisibleCandles();
  if(candles.length < 20){
    setStatus("TradeAI needs more visible candles");
    return [];
  }

  const atr = calcATR(candles) || ((Math.max(...candles.map(c=>c.high)) - Math.min(...candles.map(c=>c.low))) / 80);
  const maxClose = Math.max(...candles.map(c=>c.close));
  const lastClose = candles.at(-1).close;
  const priceCap = maxClose * 0.0015;
  const zoneSizeFor = () => Math.min(priceCap, Math.max(atr * 0.08, maxClose * 0.00015));
  const smartFilter = (levels, side) => {
    const kept = [];
    levels.forEach(z=>{
      if(kept.some(k=>Math.abs(k.price - z.price) < atr * 0.75)) return;
      if(side === "support" && z.price > lastClose + zoneSizeFor(z)) return;
      if(side === "resistance" && z.price < lastClose - zoneSizeFor(z)) return;
      kept.push(z);
    });
    return kept.slice(0,2);
  };
  const supports = smartFilter(clusterLevels(candles, detectSwingLevels(candles, "support", atr), "support", atr), "support")
    .sort((a,b)=>b.price-a.price)
    .map((z,i)=>{
      const half = zoneSizeFor(z);
      const label = `S${i+1}`;
      return { ...z, id:`tradeai-${label}`, label, top:z.price+half, bottom:z.price-half };
    });
  const resistances = smartFilter(clusterLevels(candles, detectSwingLevels(candles, "resistance", atr), "resistance", atr), "resistance")
    .sort((a,b)=>a.price-b.price)
    .map((z,i)=>{
      const half = zoneSizeFor(z);
      const label = `R${i+1}`;
      return { ...z, id:`tradeai-${label}`, label, top:z.price+half, bottom:z.price-half };
    });

  return [...supports, ...resistances];
}

function runTradeAI(){
  clearTradeAIPriceLines();
  tradeAIZones = calculateTradeAISupportResistance();
  if(candleSeries){
    tradeAIZones.forEach(zone=>{
      const color = zone.side === "support" ? "#26a69a" : "#ef5350";
      tradeAIPriceLines.push(candleSeries.createPriceLine({
        price: zone.price,
        color,
        lineWidth: 1,
        lineVisible: false,
        lineStyle: LightweightCharts.LineStyle.Dotted,
        axisLabelVisible: true,
        title: `${zone.label} (${zone.score})`
      }));
    });
  }
  $("btn-tradeai")?.classList.toggle("on", tradeAIZones.length > 0);
  setStatus(tradeAIZones.length ? `TradeAI: ${tradeAIZones.length} zones` : "TradeAI: no zones");
  renderDrawings();
}

function tradeAITooltipHtml(zone){
  const title = zone.side === "support" ? "Support" : "Resistance";
  return `
    <div class="tai-title">${title}</div>
    <div class="tai-price">${zone.price.toFixed(2)}</div>
    <div class="tai-row"><span>Score</span><b>${zone.score}</b></div>
    <div class="tai-row"><span>Touches</span><b>${zone.touches}</b></div>
    <div class="tai-row"><span>Volume</span><b>${zone.volumeLabel} ${formatCompactVolume(zone.avgVolume)}</b></div>
    <div class="tai-row"><span>Reaction</span><b>${zone.reactionLabel}</b></div>
    <div class="tai-row"><span>Move</span><b>${zone.reactionPct.toFixed(2)}%</b></div>
    <div class="tai-row"><span>First Seen</span><b>${zone.firstSeen ? formatTradeAITime(zone.firstSeen) : "--"}</b></div>
    <div class="tai-row"><span>Last Touch</span><b>${zone.lastTouchAge} candles ago</b></div>`;
}

function showTradeAITooltip(zone, evt){
  const tip = $("tradeai-tooltip");
  const wrap = $("charts-wrap");
  if(!tip || !wrap || !zone) return;
  const r = wrap.getBoundingClientRect();
  tip.innerHTML = tradeAITooltipHtml(zone);
  tip.style.display = "block";
  tip.style.left = `${Math.min(r.width - 210, Math.max(8, evt.clientX - r.left + 12))}px`;
  tip.style.top = `${Math.min(r.height - 180, Math.max(8, evt.clientY - r.top + 12))}px`;
}

function hideTradeAITooltip(){
  const tip = $("tradeai-tooltip");
  if(tip) tip.style.display = "none";
}

function tradeAIZoneAtEvent(evt){
  if(!tradeAIZones.length || !chartMain || !candleSeries) return null;
  const layer = $("draw-layer");
  if(!layer) return null;
  const box = layer.getBoundingClientRect();
  const x = evt.clientX - box.left;
  const y = evt.clientY - box.top;
  if(x < 0 || y < 0 || x > box.width || y > box.height) return null;
  return tradeAIZones.find(zone=>{
    const yTop = candleSeries.priceToCoordinate(zone.top);
    const yBottom = candleSeries.priceToCoordinate(zone.bottom);
    if(yTop === null || yBottom === null) return false;
    return y >= Math.min(yTop,yBottom) - 2 && y <= Math.max(yTop,yBottom) + 2;
  }) || null;
}

function fibZones(){
  return [
    ["#ff2d55",.5],["#e040fb",.5],["#ff5252",.5],["#2962ff",.5],["#8e8e93",.5],
    ["#00bcd4",.5],["#00a676",.5],["#ffeb3b",.5],["#ff9800",.5],["#ff5252",.5]
  ];
}

function toolClicks(tool){
  if(["horizontal","vertical","horizontalray","crossline","text"].includes(tool)) return 1;
  if(["parallelchannel","flattopbottom","pitchfork","schiffpitchfork","modifiedschiffpitchfork","insidepitchfork"].includes(tool)) return 3;
  if(tool==="disjointchannel") return 4;
  return 2;
}

function isLineTool(type){
  return ["trendline","ray","arrow","extendedline","infoline","trendangle"].includes(type);
}

function lineEndPoints(type,a,b,box){
  if(type==="ray" && b.x!==a.x){
    const m=(b.y-a.y)/(b.x-a.x), x2=box.width;
    return [a,{x:x2,y:a.y+m*(x2-a.x)}];
  }
  if(type==="extendedline" && b.x!==a.x){
    const m=(b.y-a.y)/(b.x-a.x);
    return [{x:0,y:a.y+m*(0-a.x)},{x:box.width,y:a.y+m*(box.width-a.x)}];
  }
  return [a,b];
}

function angleDeg(a,b){ return Math.atan2(b.y-a.y,b.x-a.x)*180/Math.PI; }

function addTextSvg(svg, text, x, y, cls="draw-label"){
  const t=makeSvg("text",{x,y,class:cls});
  t.textContent=text;
  svg.appendChild(t);
  return t;
}

function renderInfoLine(svg,d,a,b,pts){
  const priceDiff=pts[1].price-pts[0].price;
  const pct=pts[0].price ? priceDiff/pts[0].price*100 : 0;
  const bars=Math.round(Math.abs(b.x-a.x)/8);
  const dist=Math.hypot(b.x-a.x,b.y-a.y).toFixed(0);
  const ang=Math.abs(angleDeg(a,b)).toFixed(2);
  const x=Math.min(a.x,b.x)+24, y=Math.min(a.y,b.y)-70;
  svg.appendChild(makeSvg("rect",{x,y,width:230,height:70,rx:4,fill:"rgba(30,34,45,.92)",stroke:"none"}));
  addTextSvg(svg,`${priceDiff.toFixed(2)} (${pct.toFixed(2)}%), ${bars} bars`,x+10,y+22);
  addTextSvg(svg,`Distance: ${dist}px`,x+10,y+43);
  addTextSvg(svg,`Angle: ${ang} deg`,x+10,y+64);
}

function renderTrendAngle(svg,a,b){
  const mx=(a.x+b.x)/2, my=(a.y+b.y)/2;
  svg.appendChild(makeSvg("path",{d:`M${a.x},${a.y} L${b.x},${a.y} L${b.x},${b.y}`,fill:"none",stroke:"#4da3ff","stroke-width":1,"stroke-dasharray":"2 3"}));
  addTextSvg(svg,`${Math.abs(angleDeg(a,b)).toFixed(2)} deg`,mx+8,my+10);
}

function renderRegressionTrend(svg,d,pts,box){
  const t1=Math.min(pts[0].time,pts[1].time), t2=Math.max(pts[0].time,pts[1].time);
  const cs=allCandles.filter(c=>c.time>=t1 && c.time<=t2);
  if(cs.length<2) return;
  const n=cs.length, sx=n*(n-1)/2, sx2=(n-1)*n*(2*n-1)/6;
  const sy=cs.reduce((s,c)=>s+c.close,0), sxy=cs.reduce((s,c,i)=>s+i*c.close,0);
  const m=(n*sxy-sx*sy)/(n*sx2-sx*sx || 1), b0=(sy-m*sx)/n;
  const dev=Math.sqrt(cs.reduce((s,c,i)=>s+(c.close-(m*i+b0))**2,0)/n);
  const pA={time:cs[0].time,price:b0}, pB={time:cs.at(-1).time,price:m*(n-1)+b0};
  const upA={time:pA.time,price:pA.price+dev}, upB={time:pB.time,price:pB.price+dev};
  const loA={time:pA.time,price:pA.price-dev}, loB={time:pB.time,price:pB.price-dev};
  const ca=coord(pA), cb=coord(pB), ua=coord(upA), ub=coord(upB), la=coord(loA), lb=coord(loB);
  if([ca,cb,ua,ub,la,lb].some(p=>p.x===null||p.y===null)) return;
  svg.appendChild(makeSvg("polygon",{points:`${ua.x},${ua.y} ${ub.x},${ub.y} ${lb.x},${lb.y} ${la.x},${la.y}`,fill:"rgba(38,166,154,.15)",stroke:"none"}));
  [[ua,ub,"#2962ff"],[ca,cb,"#d64d4d"],[la,lb,"#2962ff"]].forEach(([u,v,c])=>addShape(svg,d,"line",{x1:u.x,y1:u.y,x2:v.x,y2:v.y,stroke:c,"stroke-width":1.5}));
}

function renderPitchfork(svg,d,pts,box){
  const a=coord(pts[0]), b=coord(pts[1]), c=coord(pts[2]);
  if([a,b,c].some(p=>p.x===null||p.y===null)) return;
  let origin=a;
  if(d.type==="schiffpitchfork") origin={x:a.x,y:(a.y+b.y)/2};
  if(d.type==="modifiedschiffpitchfork") origin={x:(a.x+b.x)/2,y:(a.y+b.y)/2};
  if(d.type==="insidepitchfork") origin={x:(a.x+b.x)/2,y:(a.y+b.y)/2};
  if(d.type==="insidepitchfork"){
    const project = (p)=>{
      const dx=box.width-p.x, slope=(c.y-origin.y)/(c.x-origin.x || 1);
      return { x:box.width, y:p.y+slope*dx };
    };
    const pointAtX = (p,x)=>{
      const slope=(c.y-origin.y)/(c.x-origin.x || 1);
      return { x, y:p.y+slope*(x-p.x) };
    };
    const bd25={x:b.x+(c.x-b.x)*.25,y:b.y+(c.y-b.y)*.25};
    const bd50={x:b.x+(c.x-b.x)*.5,y:b.y+(c.y-b.y)*.5};
    const bd75={x:b.x+(c.x-b.x)*.75,y:b.y+(c.y-b.y)*.75};
    const lines=[
      [b,project(b),"#2962ff",1.8],
      [bd25,project(bd25),"#009688",1.5],
      [bd50,project(bd50),"#d64d4d",1.6],
      [bd75,project(bd75),"#009688",1.5],
      [c,project(c),"#2962ff",1.8]
    ];
    const fillStartX = Math.max(...lines.map(line=>line[0].x));
    lines.slice(0,-1).forEach((line,i)=>{
      const next=lines[i+1];
      const a1=pointAtX(line[0],fillStartX), a2=pointAtX(next[0],fillStartX);
      svg.appendChild(makeSvg("polygon",{
        points:`${a1.x},${a1.y} ${line[1].x},${line[1].y} ${next[1].x},${next[1].y} ${a2.x},${a2.y}`,
        fill:"rgba(38,166,154,.14)",
        stroke:"none"
      }));
    });
    [[a,origin],[origin,b],[origin,c],[b,c]].forEach(([u,v])=>{
      addShape(svg,d,"line",{x1:u.x,y1:u.y,x2:v.x,y2:v.y,stroke:"#ff4d5a","stroke-width":1.2});
      addHitShape(svg,d,"line",{x1:u.x,y1:u.y,x2:v.x,y2:v.y});
    });
    lines.forEach(([u,v,col,w])=>{
      addShape(svg,d,"line",{x1:u.x,y1:u.y,x2:v.x,y2:v.y,stroke:col,"stroke-width":w});
      addHitShape(svg,d,"line",{x1:u.x,y1:u.y,x2:v.x,y2:v.y});
    });
    return;
  }
  const mid=midPoint(b,c), dx=box.width-origin.x, dy=(mid.y-origin.y)/(mid.x-origin.x || 1)*dx;
  const end={x:box.width,y:origin.y+dy};
  const offB={x:b.x-mid.x,y:b.y-mid.y}, offC={x:c.x-mid.x,y:c.y-mid.y};
  const bEnd={x:end.x+offB.x,y:end.y+offB.y}, cEnd={x:end.x+offC.x,y:end.y+offC.y};
  const innerTop={x:(b.x+mid.x)/2,y:(b.y+mid.y)/2}, innerTopEnd={x:(bEnd.x+end.x)/2,y:(bEnd.y+end.y)/2};
  const innerBot={x:(c.x+mid.x)/2,y:(c.y+mid.y)/2}, innerBotEnd={x:(cEnd.x+end.x)/2,y:(cEnd.y+end.y)/2};
  svg.appendChild(makeSvg("polygon",{points:`${b.x},${b.y} ${bEnd.x},${bEnd.y} ${cEnd.x},${cEnd.y} ${c.x},${c.y}`,fill:"rgba(38,166,154,.14)",stroke:"none"}));
  const construction = d.type==="insidepitchfork"
    ? [[a,origin],[origin,b],[origin,c]]
    : [[a,b],[a,origin],[b,c]];
  [...construction.map(x=>[x[0],x[1],"#ff4d5a",1.2,""]),
   [b,bEnd,"#2962ff",1.8,""],[innerTop,innerTopEnd,"#009688",1.5,""],[origin,end,"#d64d4d",1.6,""],
   [innerBot,innerBotEnd,"#009688",1.5,""],[c,cEnd,"#2962ff",1.8,""]].forEach(([u,v,col,w,dash])=>{
    addShape(svg,d,"line",{x1:u.x,y1:u.y,x2:v.x,y2:v.y,stroke:col,"stroke-width":1.5});
    const last=svg.lastChild;
    if(w) last.setAttribute("stroke-width",w);
    if(dash) last.setAttribute("stroke-dasharray",dash);
    addHitShape(svg,d,"line",{x1:u.x,y1:u.y,x2:v.x,y2:v.y});
  });
}

function isSelected(id){ return selectedDrawingIds.includes(id); }
function isPointerTool(){ return activeDrawTool === "pointer" || activeDrawTool === "cursor"; }
function isHandTool(){ return activeDrawTool === "hand"; }
function isCrosshairTool(){ return activeDrawTool === "crosshair"; }
function isPassiveDrawTool(tool=activeDrawTool){ return ["pointer","cursor","crosshair","hand"].includes(tool); }
function isDrawingTool(tool=activeDrawTool){ return !isPassiveDrawTool(tool); }
function isActiveDrawing(d){ return !isHandTool() && (isSelected(d.id) || d.id === hoveredDrawingId); }

function renderHandles(svg, d, pts, box){
  if(!isActiveDrawing(d) || d.locked) return;
  if((isLineTool(d.type) || ["fib","parallelchannel","regressiontrend","flattopbottom","disjointchannel","pitchfork","schiffpitchfork","modifiedschiffpitchfork","insidepitchfork"].includes(d.type)) && pts.length>=2){
    const coords=pts.map(coord).filter(p=>p.x!==null && p.y!==null);
    if(coords.length<2) return;
    coords.forEach((p,i)=>addHandle(svg,d,`p${i}`,p.x,p.y));
    const cx=coords.reduce((s,p)=>s+p.x,0)/coords.length, cy=coords.reduce((s,p)=>s+p.y,0)/coords.length;
    addHandle(svg,d,"center",cx,cy);
  } else if(d.type==="rectangle" && pts.length>=2){
    const a=coord(pts[0]), b=coord(pts[1]);
    if(a.x===null || a.y===null || b.x===null || b.y===null) return;
    const l=Math.min(a.x,b.x), r=Math.max(a.x,b.x), t=Math.min(a.y,b.y), bt=Math.max(a.y,b.y);
    [
      ["tl",l,t],["top",(l+r)/2,t],["tr",r,t],
      ["right",r,(t+bt)/2],["br",r,bt],["bottom",(l+r)/2,bt],
      ["bl",l,bt],["left",l,(t+bt)/2],["center",(l+r)/2,(t+bt)/2]
    ].forEach(p=>addHandle(svg,d,p[0],p[1],p[2]));
  } else if(d.type==="text" && pts.length){
    const p=coord(pts[0]);
    if(p.x===null || p.y===null) return;
    addHandle(svg,d,"center",p.x+d.w/2,p.y+d.h/2);
    addHandle(svg,d,"resize",p.x+d.w,p.y+d.h);
  } else if(d.type==="horizontal"){
    const y=candleSeries.priceToCoordinate(d.price);
    if(y!==null) addHandle(svg,d,"center",box.width/2,y);
  } else if(d.type==="vertical"){
    const x=chartMain.timeScale().timeToCoordinate(d.time);
    if(x!==null) addHandle(svg,d,"center",x,box.height/2);
  } else if(["horizontalray","crossline"].includes(d.type) && pts.length){
    const p=coord(pts[0]);
    if(p.x!==null && p.y!==null) addHandle(svg,d,"center",p.x,p.y);
  }
}

function renderVWAPFills(svg){
  if(!IndicatorManager?.items?.vwap?.active || vwapMappedData.length < 2) return;
  const zones=[
    ["p3","p2","#ef5350",.12],["p2","p1","#ff9800",.12],["p1","vwap","#4caf50",.10],
    ["vwap","m1","#4caf50",.10],["m1","m2","#ff9800",.12],["m2","m3","#ef5350",.12]
  ];
  zones.forEach(([top,bottom,color,opacity])=>{
    const upper=[], lower=[];
    vwapMappedData.forEach(v=>{
      const x=chartMain.timeScale().timeToCoordinate(v.time);
      const y1=candleSeries.priceToCoordinate(v[top]);
      const y2=candleSeries.priceToCoordinate(v[bottom]);
      if(x!==null && y1!==null && y2!==null){ upper.push(`${x},${y1}`); lower.unshift(`${x},${y2}`); }
    });
    if(upper.length>1){
      svg.appendChild(makeSvg("polygon",{points:[...upper,...lower].join(" "),fill:color,"fill-opacity":opacity,stroke:"none"}));
    }
  });
}

function renderTradeAIZones(svg, box){
  if(!tradeAIZones.length || !allCandles.length) return;
  const range = chartMain.timeScale().getVisibleLogicalRange?.();
  const fromIdx = Math.max(0, Math.floor(range?.from ?? 0));
  const toIdx = Math.min(allCandles.length - 1, Math.ceil(range?.to ?? allCandles.length - 1));
  const fromTime = allCandles[fromIdx]?.time ?? allCandles[0].time;
  const toTime = allCandles[toIdx]?.time ?? allCandles.at(-1).time;
  const x1 = chartMain.timeScale().timeToCoordinate(fromTime) ?? 0;
  const x2 = chartMain.timeScale().timeToCoordinate(toTime) ?? box.width;
  const left = Math.max(0, Math.min(x1,x2));
  const width = Math.max(1, Math.abs(x2-x1));
  const labelX = Math.max(8, box.width - 118);

  tradeAIZones.forEach(zone=>{
    const yTop = candleSeries.priceToCoordinate(zone.top);
    const yBottom = candleSeries.priceToCoordinate(zone.bottom);
    const yMid = candleSeries.priceToCoordinate(zone.price);
    if(yTop===null || yBottom===null || yMid===null) return;
    const isSupport = zone.side === "support";
    const color = isSupport ? "#26a69a" : "#ef5350";
    const fill = isSupport ? "rgba(38,166,154,.15)" : "rgba(239,83,80,.15)";
    const y = Math.min(yTop,yBottom);
    const h = Math.max(2, Math.abs(yBottom-yTop));

    const rect = makeSvg("rect",{
      x:left,
      y,
      width,
      height:h,
      rx:2,
      fill,
      stroke:color,
      "stroke-width":1,
      "stroke-opacity":.6,
      "stroke-dasharray":"4 3"
    });
    rect.classList.add("tradeai-zone");
    rect.dataset.zoneId = zone.id || zone.label;
    rect.style.pointerEvents = "all";
    svg.appendChild(rect);

    const label = makeSvg("text",{x:labelX,y:yMid+4,class:"draw-label"});
    label.textContent = `${zone.label} ${zone.price.toFixed(2)} (${zone.score})`;
    label.setAttribute("fill", color);
    svg.appendChild(label);
  });
}

function renderDrawings(){
  const svg = $("draw-layer");
  if(!svg || !chartMain || !candleSeries) return;
  const box = svg.getBoundingClientRect();
  svg.setAttribute("viewBox", `0 0 ${box.width} ${box.height}`);
  svg.innerHTML = "";
  renderVWAPFills(svg);
  renderTradeAIZones(svg, box);

  drawings.forEach(d=>{
    if(d.hidden) return;
    const pts = drawingPoints(d);
    if(pts.length >= 2){
      const a=coord(pts[0]), b=coord(pts[1]);
      if(a.x===null || a.y===null || b.x===null || b.y===null) return;
      if(d.type==="rectangle"){
        addShape(svg,d,"rect",{x:Math.min(a.x,b.x),y:Math.min(a.y,b.y),width:Math.abs(b.x-a.x),height:Math.abs(b.y-a.y),fill:"rgba(41,98,255,.12)",stroke:"#4da3ff","stroke-width":1});
        addHitShape(svg,d,"rect",{x:Math.min(a.x,b.x),y:Math.min(a.y,b.y),width:Math.abs(b.x-a.x),height:Math.abs(b.y-a.y)});
      } else if(d.type==="fib"){
        addShape(svg,d,"line",{x1:a.x,y1:a.y,x2:b.x,y2:b.y,stroke:isActiveDrawing(d)?"#f7c948":"rgba(212,167,44,.45)","stroke-width":1.2});
        addHitShape(svg,d,"line",{x1:a.x,y1:a.y,x2:b.x,y2:b.y});
        const levels = fibLevels();
        const xs = [Math.min(a.x,b.x), Math.max(a.x,b.x)];
        levels.slice(0,-1).forEach((f,i)=>{
          const y1=a.y+(b.y-a.y)*f.r, y2=a.y+(b.y-a.y)*levels[i+1].r;
          svg.appendChild(makeSvg("rect",{x:xs[0],y:Math.min(y1,y2),width:Math.max(1,xs[1]-xs[0]),height:Math.abs(y2-y1),fill:fibZones()[i][0],"fill-opacity":fibZones()[i][1],stroke:"none"}));
        });
        levels.forEach(f=>{
          const y=a.y+(b.y-a.y)*f.r;
          const price = pts[0].price + (pts[1].price - pts[0].price) * f.r;
          addShape(svg,d,"line",{x1:xs[0],y1:y,x2:xs[1],y2:y,stroke:f.c,"stroke-width":f.r===1 || f.r===0 ? 1.6 : 1.2});
          addHitShape(svg,d,"line",{x1:a.x,y1:y,x2:b.x,y2:y});
          const label = makeSvg("text",{x:Math.min(a.x,b.x)+6,y:y-4,class:"draw-label fib-label"});
          label.textContent = `${f.level.toString().replace(/^0\./,"0.")} (${price.toFixed(2)})`;
          label.dataset.id = d.id;
          if(isActiveDrawing(d)) label.classList.add("hovered");
          svg.appendChild(label);
        });
      } else if(isLineTool(d.type)){
        const [s,e]=lineEndPoints(d.type,a,b,box);
        addShape(svg,d,"line",{x1:s.x,y1:s.y,x2:e.x,y2:e.y,stroke:"#4da3ff","stroke-width":1.5,"marker-end":d.type==="arrow"?"url(#draw-arrow)":""});
        addHitShape(svg,d,"line",{x1:s.x,y1:s.y,x2:e.x,y2:e.y});
        if(d.type==="infoline") renderInfoLine(svg,d,a,b,pts);
        if(d.type==="trendangle") renderTrendAngle(svg,a,b);
      } else if(["parallelchannel","flattopbottom","disjointchannel"].includes(d.type) && pts.length>=3){
        const c=coord(pts[2]), d4=pts[3]?coord(pts[3]):null;
        if(c.x===null || c.y===null) return;
        let q1, q2;
        if(d.type==="disjointchannel" && d4 && d4.x!==null){ q1=c; q2=d4; }
        else if(d.type==="flattopbottom"){ q1=c; q2={x:c.x+(b.x-a.x),y:c.y}; }
        else { q1={x:a.x+(c.x-a.x),y:a.y+(c.y-a.y)}; q2={x:b.x+(c.x-a.x),y:b.y+(c.y-a.y)}; }
        svg.appendChild(makeSvg("polygon",{points:`${a.x},${a.y} ${b.x},${b.y} ${q2.x},${q2.y} ${q1.x},${q1.y}`,fill:"rgba(38,166,154,.16)",stroke:"none"}));
        [[a,b],[q1,q2],[a,q1],[b,q2]].forEach(([u,v])=>{ addShape(svg,d,"line",{x1:u.x,y1:u.y,x2:v.x,y2:v.y,stroke:"#00a39b","stroke-width":1.5}); addHitShape(svg,d,"line",{x1:u.x,y1:u.y,x2:v.x,y2:v.y}); });
      } else if(d.type==="regressiontrend" && pts.length>=2){
        renderRegressionTrend(svg,d,pts,box);
      } else if(["pitchfork","schiffpitchfork","modifiedschiffpitchfork","insidepitchfork"].includes(d.type) && pts.length>=3){
        renderPitchfork(svg,d,pts,box);
      }
      renderHandles(svg,d,pts,box);
    } else if(d.type==="horizontal"){
      const y=candleSeries.priceToCoordinate(d.price);
      if(y!==null){
        addShape(svg,d,"line",{x1:0,y1:y,x2:box.width,y2:y,stroke:"#d4a72c","stroke-width":1});
        addHitShape(svg,d,"line",{x1:0,y1:y,x2:box.width,y2:y});
        renderHandles(svg,d,pts,box);
      }
    } else if(d.type==="vertical"){
      const x=chartMain.timeScale().timeToCoordinate(d.time);
      if(x!==null){
        addShape(svg,d,"line",{x1:x,y1:0,x2:x,y2:box.height,stroke:"#d4a72c","stroke-width":1});
        addHitShape(svg,d,"line",{x1:x,y1:0,x2:x,y2:box.height});
        renderHandles(svg,d,pts,box);
      }
    } else if(d.type==="horizontalray"){
      const p=coord(pts[0]);
      if(p.x!==null && p.y!==null){
        addShape(svg,d,"line",{x1:p.x,y1:p.y,x2:box.width,y2:p.y,stroke:"#d4a72c","stroke-width":1.2});
        addHitShape(svg,d,"line",{x1:p.x,y1:p.y,x2:box.width,y2:p.y});
        renderHandles(svg,d,pts,box);
      }
    } else if(d.type==="crossline"){
      const p=coord(pts[0]);
      if(p.x!==null && p.y!==null){
        addShape(svg,d,"line",{x1:0,y1:p.y,x2:box.width,y2:p.y,stroke:"#4da3ff","stroke-width":1});
        addShape(svg,d,"line",{x1:p.x,y1:0,x2:p.x,y2:box.height,stroke:"#4da3ff","stroke-width":1});
        addHitShape(svg,d,"line",{x1:0,y1:p.y,x2:box.width,y2:p.y});
        addHitShape(svg,d,"line",{x1:p.x,y1:0,x2:p.x,y2:box.height});
        renderHandles(svg,d,pts,box);
      }
    } else if(d.type==="text"){
      const p=coord(pts[0] || {time:d.time,price:d.price});
      if(p.x!==null && p.y!==null){
        addShape(svg,d,"rect",{x:p.x,y:p.y,width:d.w,height:d.h,rx:2,fill:"rgba(19,23,34,.55)",stroke:isActiveDrawing(d)?"#4da3ff":"transparent","stroke-width":1});
        const t=makeSvg("text",{x:p.x+6,y:p.y+17,class:"draw-label"});
        t.textContent=d.text;
        t.dataset.id = d.id;
        svg.appendChild(t);
        renderHandles(svg,d,pts,box);
      }
    }
  });

  if(pendingDrawPoint && previewPoint && isDrawingTool() && !["horizontal","vertical","horizontalray","crossline","text"].includes(activeDrawTool)){
    const previewPts = [...pendingDrawPoints, previewPoint];
    const d = normalizeDrawing({ id:"preview", type:activeDrawTool, points:previewPts, p1:previewPts[0], p2:previewPts[1] });
    const a=coord(d.points[0]), b=coord(d.points[1]);
    if(a.x!==null && a.y!==null && b.x!==null && b.y!==null){
      if(d.type==="rectangle"){
        svg.appendChild(makeSvg("rect",{x:Math.min(a.x,b.x),y:Math.min(a.y,b.y),width:Math.abs(b.x-a.x),height:Math.abs(b.y-a.y),fill:"rgba(77,163,255,.10)",stroke:"#4da3ff","stroke-width":1,"stroke-dasharray":"4 3"}));
      } else if(d.type==="fib"){
        const xs=[Math.min(a.x,b.x),Math.max(a.x,b.x)];
        fibLevels().slice(0,-1).forEach((f,i)=>{
          const y1=a.y+(b.y-a.y)*f.r, y2=a.y+(b.y-a.y)*fibLevels()[i+1].r;
          svg.appendChild(makeSvg("rect",{x:xs[0],y:Math.min(y1,y2),width:Math.max(1,xs[1]-xs[0]),height:Math.abs(y2-y1),fill:fibZones()[i][0],"fill-opacity":fibZones()[i][1],stroke:"none"}));
        });
        fibLevels().forEach(f=>{
          const y=a.y+(b.y-a.y)*f.r, price=d.points[0].price+(d.points[1].price-d.points[0].price)*f.r;
          svg.appendChild(makeSvg("line",{x1:xs[0],y1:y,x2:xs[1],y2:y,stroke:f.c,"stroke-width":1.2,"stroke-dasharray":"3 2"}));
          const label=makeSvg("text",{x:xs[0]+6,y:y-4,class:"draw-label fib-label"});
          label.textContent=`${f.level.toString().replace(/^0\./,"0.")} (${price.toFixed(2)})`;
          svg.appendChild(label);
        });
      } else if(isLineTool(d.type) || d.type==="ray"){
        svg.appendChild(makeSvg("line",{x1:a.x,y1:a.y,x2:b.x,y2:b.y,stroke:"#4da3ff","stroke-width":1.5,"stroke-dasharray":"4 3","marker-end":d.type==="arrow"?"url(#draw-arrow)":""}));
      } else if(previewPts.length>=3 && ["parallelchannel","flattopbottom","disjointchannel"].includes(d.type)){
        const c=coord(previewPts[2]), d4=previewPts[3]?coord(previewPts[3]):null;
        if(c.x!==null){
          let q1, q2;
          if(d.type==="disjointchannel" && d4 && d4.x!==null){ q1=c; q2=d4; }
          else if(d.type==="flattopbottom"){ q1=c; q2={x:c.x+(b.x-a.x),y:c.y}; }
          else { q1={x:a.x+(c.x-a.x),y:a.y+(c.y-a.y)}; q2={x:b.x+(c.x-a.x),y:b.y+(c.y-a.y)}; }
          svg.appendChild(makeSvg("polygon",{points:`${a.x},${a.y} ${b.x},${b.y} ${q2.x},${q2.y} ${q1.x},${q1.y}`,fill:"rgba(38,166,154,.12)",stroke:"#00a39b","stroke-width":1,"stroke-dasharray":"4 3"}));
        }
      } else if(previewPts.length>=3 && ["pitchfork","schiffpitchfork","modifiedschiffpitchfork","insidepitchfork"].includes(d.type)){
        const c=coord(previewPts[2]);
        if(c.x!==null){
          const mid=midPoint(b,c);
          svg.appendChild(makeSvg("line",{x1:a.x,y1:a.y,x2:mid.x,y2:mid.y,stroke:"#4da3ff","stroke-width":1.3,"stroke-dasharray":"4 3"}));
          svg.appendChild(makeSvg("line",{x1:a.x,y1:a.y,x2:b.x,y2:b.y,stroke:"#d64d4d","stroke-width":1,"stroke-dasharray":"4 3"}));
          svg.appendChild(makeSvg("line",{x1:a.x,y1:a.y,x2:c.x,y2:c.y,stroke:"#d64d4d","stroke-width":1,"stroke-dasharray":"4 3"}));
        }
      }
    }
  }

  if(selectionBox){
    const x=Math.min(selectionBox.x1,selectionBox.x2), y=Math.min(selectionBox.y1,selectionBox.y2);
    svg.appendChild(makeSvg("rect",{x,y,width:Math.abs(selectionBox.x2-selectionBox.x1),height:Math.abs(selectionBox.y2-selectionBox.y1),fill:"rgba(77,163,255,.10)",stroke:"#4da3ff","stroke-dasharray":"4 3","stroke-width":1}));
  }

  svg.insertAdjacentHTML("afterbegin", `<defs><marker id="draw-arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 Z" fill="#4da3ff"/></marker></defs>`);
}

function selectDrawing(id){
  selectedDrawingId = id;
  selectedDrawingIds = id ? [id] : [];
  renderDrawings();
  renderObjectTree();
}

function toggleDrawingSelection(id){
  if(selectedDrawingIds.includes(id)) selectedDrawingIds = selectedDrawingIds.filter(x=>x!==id);
  else selectedDrawingIds.push(id);
  selectedDrawingId = selectedDrawingIds.at(-1) || null;
  renderDrawings();
  renderObjectTree();
}

function moveDrawing(d, dx, dy){
  if(d.type==="horizontal"){
    const y = candleSeries.priceToCoordinate(d.price);
    return { ...d, price:candleSeries.coordinateToPrice(y + dy) };
  }
  if(d.type==="vertical"){
    const x = chartMain.timeScale().timeToCoordinate(d.time);
    return { ...d, time:chartMain.timeScale().coordinateToTime(x + dx) };
  }
  const points = drawingPoints(d).map(p=>{
    const c=coord(p);
    return pointFromXY(c.x + dx, c.y + dy) || p;
  });
  const next = { ...d, points };
  if(d.type==="text"){ next.time=points[0].time; next.price=points[0].price; }
  return next;
}

function resizeDrawing(d, handle, x, y){
  const p = pointFromXY(x,y);
  if(!p || d.locked) return d;
  const pts = drawingPoints(d).slice();
  if(handle?.startsWith("p")){
    const idx = +handle.slice(1);
    pts[idx] = p;
    return { ...d, points:pts, p1:pts[0], p2:pts[1] };
  }
  if(d.type==="rectangle"){
    const a=coord(pts[0]), b=coord(pts[1]);
    let leftX=Math.min(a.x,b.x), rightX=Math.max(a.x,b.x), topY=Math.min(a.y,b.y), bottomY=Math.max(a.y,b.y);
    const moveLeft = handle==="left" || handle==="tl" || handle==="bl";
    const moveRight = handle==="right" || handle==="tr" || handle==="br";
    const moveTop = handle==="top" || handle==="tl" || handle==="tr";
    const moveBottom = handle==="bottom" || handle==="bl" || handle==="br";
    if(moveLeft) leftX = Math.min(x, rightX - 2);
    if(moveRight) rightX = Math.max(x, leftX + 2);
    if(moveTop) topY = Math.min(y, bottomY - 2);
    if(moveBottom) bottomY = Math.max(y, topY + 2);
    pts[0] = pointFromXY(leftX, topY) || pts[0];
    pts[1] = pointFromXY(rightX, bottomY) || pts[1];
    return { ...d, points:pts, p1:pts[0], p2:pts[1] };
  }
  if(d.type==="text" && handle==="resize"){
    const c=coord(pts[0]);
    return { ...d, w:Math.max(40,x-c.x), h:Math.max(20,y-c.y) };
  }
  return d;
}

function drawingBounds(d){
  const pts = drawingPoints(d), box = $("draw-layer").getBoundingClientRect();
  if(d.type==="horizontal"){
    const y=candleSeries.priceToCoordinate(d.price);
    return y===null ? null : { left:0,right:box.width,top:y,bottom:y };
  }
  if(d.type==="vertical"){
    const x=chartMain.timeScale().timeToCoordinate(d.time);
    return x===null ? null : { left:x,right:x,top:0,bottom:box.height };
  }
  if(d.type==="text" && pts.length){
    const p=coord(pts[0]);
    return p.x===null || p.y===null ? null : { left:p.x,right:p.x+d.w,top:p.y,bottom:p.y+d.h };
  }
  if(pts.length>=2){
    const a=coord(pts[0]), b=coord(pts[1]);
    if(a.x===null || a.y===null || b.x===null || b.y===null) return null;
    return { left:Math.min(a.x,b.x), right:Math.max(a.x,b.x), top:Math.min(a.y,b.y), bottom:Math.max(a.y,b.y) };
  }
  return null;
}

function pointLineDistance(px,py,a,b){
  const dx=b.x-a.x, dy=b.y-a.y;
  if(dx===0 && dy===0) return Math.hypot(px-a.x,py-a.y);
  const t=Math.max(0,Math.min(1,((px-a.x)*dx+(py-a.y)*dy)/(dx*dx+dy*dy)));
  return Math.hypot(px-(a.x+t*dx), py-(a.y+t*dy));
}

function hitDrawingAt(x,y){
  for(let i=drawings.length-1;i>=0;i--){
    const d=drawings[i];
    if(d.hidden) continue;
    const pts=drawingPoints(d);
    if(d.type==="text"){
      const b=drawingBounds(d);
      if(b && x>=b.left-4 && x<=b.right+4 && y>=b.top-4 && y<=b.bottom+4) return d;
    } else if(d.type==="rectangle"){
      const b=drawingBounds(d);
      if(b && x>=b.left-6 && x<=b.right+6 && y>=b.top-6 && y<=b.bottom+6) return d;
    } else if(d.type==="horizontal"){
      const yy=candleSeries.priceToCoordinate(d.price);
      if(yy!==null && Math.abs(y-yy)<=8) return d;
    } else if(d.type==="vertical"){
      const xx=chartMain.timeScale().timeToCoordinate(d.time);
      if(xx!==null && Math.abs(x-xx)<=8) return d;
    } else if(d.type==="horizontalray" && pts.length){
      const p=coord(pts[0]);
      if(p.x!==null && Math.abs(y-p.y)<=8 && x>=p.x-8) return d;
    } else if(d.type==="crossline" && pts.length){
      const p=coord(pts[0]);
      if(p.x!==null && (Math.abs(y-p.y)<=8 || Math.abs(x-p.x)<=8)) return d;
    } else if(pts.length>=2){
      const a=coord(pts[0]), b=coord(pts[1]);
      if(a.x===null || b.x===null) continue;
      if(d.type==="fib"){
        const levels = fibLevels();
        if(pointLineDistance(x,y,a,b)<=8) return d;
        for(const f of levels){
          const yy=a.y+(b.y-a.y)*f.r;
          if(Math.abs(y-yy)<=8 && x>=Math.min(a.x,b.x)-8 && x<=Math.max(a.x,b.x)+8) return d;
        }
      } else if(pointLineDistance(x,y,a,b)<=8) return d;
    }
  }
  return null;
}

function setDrawingHover(id){
  const layer=$("draw-layer");
  if(isHandTool()){
    hoveredDrawingId=null;
    layer.style.pointerEvents="none";
    chartMain?.applyOptions({ handleScroll:{ pressedMouseMove:true, mouseWheel:true, horzTouchDrag:true, vertTouchDrag:true } });
    scheduleRenderDrawings();
    return;
  }
  if(id){
    hoveredDrawingId=id;
    layer.style.pointerEvents="auto";
    chartMain?.applyOptions({ handleScroll:{ pressedMouseMove:false, mouseWheel:true, horzTouchDrag:false, vertTouchDrag:false } });
  } else if(!dragState && !pendingDrawPoint && isPassiveDrawTool()){
    hoveredDrawingId=null;
    layer.style.pointerEvents=isPointerTool() ? "auto" : "none";
    chartMain?.applyOptions({ handleScroll:{ pressedMouseMove:isCrosshairTool() || isHandTool(), mouseWheel:true, horzTouchDrag:isCrosshairTool() || isHandTool(), vertTouchDrag:isCrosshairTool() || isHandTool() } });
  }
  scheduleRenderDrawings();
}

function selectInsideBox(box){
  const l=Math.min(box.x1,box.x2), r=Math.max(box.x1,box.x2), t=Math.min(box.y1,box.y2), b=Math.max(box.y1,box.y2);
  selectedDrawingIds = drawings.filter(d=>{
    if(d.hidden) return false;
    const db=drawingBounds(d);
    return db && db.right>=l && db.left<=r && db.bottom>=t && db.top<=b;
  }).map(d=>d.id);
  selectedDrawingId = selectedDrawingIds.at(-1) || null;
  renderDrawings();
  renderObjectTree();
}

function renderObjectTree(){
  const tree = $("object-tree"), list = $("object-list");
  if(!tree || !list) return;
  tree.style.display = drawings.length ? "block" : "none";
  const counts = {};
  list.innerHTML = "";
  drawings.forEach(d=>{
    counts[d.type] = (counts[d.type] || 0) + 1;
    const row = document.createElement("div");
    row.className = `obj-row ${isSelected(d.id)?"active":""}`;
    row.innerHTML = `<span>${d.type} ${counts[d.type]}</span><span>${d.hidden?"H":d.locked?"L":""}</span>`;
    row.onclick = ()=>selectDrawing(d.id);
    row.ondblclick = ()=>updateDrawing(d.id,{ hidden:!d.hidden },true);
    list.appendChild(row);
  });
}

function showContextMenu(evt, id){
  evt.preventDefault();
  selectDrawing(id);
  const d = drawings.find(x=>x.id===id);
  if(!d) return;
  const menu = $("draw-context");
  const item = (name, fn)=>`<div class="ctx-item" data-action="${fn}">${name}</div>`;
  menu.innerHTML = [
    item("Delete","delete"), item("Duplicate","duplicate"),
    item(d.locked?"Unlock":"Lock","lock"), item(d.hidden?"Show":"Hide","hide"),
    item("Bring To Front","front"), item("Send To Back","back"),
    item("Properties","props")
  ].join("");
  menu.style.left = `${evt.clientX}px`;
  menu.style.top = `${evt.clientY}px`;
  menu.style.display = "block";
}

function startTextEdit(d){
  const pts = drawingPoints(d);
  const p = coord(pts[0]);
  if(p.x===null || p.y===null) return;
  const layerBox = $("draw-layer").getBoundingClientRect();
  const editor = $("text-editor");
  editor.textContent = d.text || "";
  editor.style.left = `${layerBox.left + p.x}px`;
  editor.style.top = `${layerBox.top + p.y}px`;
  editor.style.width = `${d.w}px`;
  editor.style.height = `${d.h}px`;
  editor.style.display = "block";
  editor.focus();
  document.execCommand?.("selectAll", false, null);
  const finish = ()=>{
    editor.style.display = "none";
    updateDrawing(d.id,{ text:editor.textContent.trim() || "Text" },true);
    editor.removeEventListener("blur", finish);
  };
  editor.addEventListener("blur", finish);
  editor.onkeydown = e=>{
    if(e.key==="Enter" && !e.shiftKey){ e.preventDefault(); editor.blur(); }
    if(e.key==="Escape"){
      e.preventDefault();
      editor.style.display="none";
      editor.removeEventListener("blur", finish);
      ToolManager.activate(ToolManager.defaultTool);
    }
  };
}

function activateDrawTool(tool, btn=null){
  activeDrawTool=tool;
  pendingDrawPoint=null;
  pendingDrawPoints=[];
  previewPoint=null;
  hoveredDrawingId = null;
  document.querySelectorAll(".draw-btn,.trend-item").forEach(b=>b.classList.remove("active"));
  btn?.classList.add("active");
  const label = btn?.dataset?.label || btn?.textContent?.trim() || tool.replace(/([a-z])([A-Z])/g,"$1 $2");
  if($("active-tool-name")) $("active-tool-name").textContent = label || "Crosshair";
  const layer=$("draw-layer");
  const pane=$("pane-main");
  const drawing = isDrawingTool();
  const hand = isHandTool();
  const pointer = isPointerTool();
  layer.classList.toggle("drawing", drawing);
  layer.style.pointerEvents = (drawing || pointer) ? "auto" : "none";
  const cursor = hand ? "grab" : isCrosshairTool() ? "crosshair" : drawing ? "crosshair" : "default";
  if(pane) pane.style.cursor = cursor;
  layer.style.cursor = cursor;
  chartMain?.applyOptions({ handleScroll:{ pressedMouseMove:hand || isCrosshairTool(), mouseWheel:true, horzTouchDrag:hand || isCrosshairTool(), vertTouchDrag:hand || isCrosshairTool() } });
  renderDrawings();
}

function activateToolById(tool){
  const btn = document.querySelector(`.draw-btn[data-tool="${tool}"]`) || document.querySelector(`.trend-item[data-tool="${tool}"]`);
  activateDrawTool(tool, btn);
  if(btn?.classList.contains("trend-item")){
    const trendButton = document.querySelector('.draw-btn[data-tool="trendline"]');
    trendButton?.classList.add("active");
    if($("active-tool-name")) $("active-tool-name").textContent = btn.childNodes[0].textContent.trim();
  }
}

const ToolManager = {
  defaultTool: "crosshair",
  previousTool: "crosshair",
  temporaryHand: false,
  setDefaultTool(tool){
    this.defaultTool = tool || "crosshair";
  },
  activate(tool, btn=null){
    const resolved = btn || document.querySelector(`.draw-btn[data-tool="${tool}"]`) || document.querySelector(`.trend-item[data-tool="${tool}"]`);
    activateDrawTool(tool, resolved);
  },
  isTypingTarget(target){
    return target?.tagName === "INPUT" || target?.tagName === "TEXTAREA" || target?.isContentEditable;
  },
  handleKeyDown(evt){
    if(this.isTypingTarget(evt.target)) return false;
    if(evt.code === "Space" && !evt.repeat){
      evt.preventDefault();
      this.previousTool = activeDrawTool;
      this.temporaryHand = true;
      activateToolById("hand");
      return true;
    }
    if(evt.altKey){
      const k = evt.key.toLowerCase();
      const shortcuts = { t:"trendline", h:"horizontal", v:"vertical", j:"horizontalray", c:"crossline" };
      if(shortcuts[k]){
        evt.preventDefault();
        this.temporaryHand = false;
        activateToolById(shortcuts[k]);
        return true;
      }
    }
    if(!evt.ctrlKey && !evt.metaKey && !evt.altKey){
      const k = evt.key.toLowerCase();
      if(k === "v"){ evt.preventDefault(); activateToolById("pointer"); return true; }
      if(k === "h"){ evt.preventDefault(); activateToolById("hand"); return true; }
    }
    return false;
  },
  handleKeyUp(evt){
    if(evt.code === "Space" && this.temporaryHand){
      evt.preventDefault();
      this.temporaryHand = false;
      activateToolById(this.previousTool || this.defaultTool);
      return true;
    }
    return false;
  }
};

function resetDrawingState(){
  pendingDrawPoint=null;
  pendingDrawPoints=[];
  previewPoint=null;
  dragState=null;
  selectionBox=null;
  hoveredDrawingId=null;
  selectedDrawingId=null;
  selectedDrawingIds=[];
  $("draw-context").style.display="none";
  $("trend-menu")?.classList.remove("visible");
  ToolManager.temporaryHand = false;
  ToolManager.activate(ToolManager.defaultTool);
  renderDrawings();
  renderObjectTree();
}

function setupDrawingSystem(){
  const layer = $("draw-layer");
  renderObjectTree();
  const trendMenu = $("trend-menu");
  const trendButton = document.querySelector('.draw-btn[data-tool="trendline"]');
  let trendMenuTimer = null;
  const showTrendMenu = ()=>{
    clearTimeout(trendMenuTimer);
    if(trendButton && trendMenu){
      const r = trendButton.getBoundingClientRect();
      trendMenu.style.left = `${r.right + 10}px`;
      trendMenu.style.top = `${Math.max(42, r.top - 8)}px`;
      trendMenu.classList.add("visible");
    }
  };
  const hideTrendMenuSoon = ()=>{
    clearTimeout(trendMenuTimer);
    trendMenuTimer = setTimeout(()=>trendMenu?.classList.remove("visible"), 180);
  };
  trendButton?.addEventListener("mouseenter", showTrendMenu);
  trendButton?.addEventListener("mouseleave", hideTrendMenuSoon);
  trendMenu?.addEventListener("mouseenter", ()=>clearTimeout(trendMenuTimer));
  trendMenu?.addEventListener("mouseleave", hideTrendMenuSoon);
  document.querySelectorAll(".draw-btn").forEach(btn=>{
    btn.addEventListener("click",()=>{
      if(btn.classList.contains("disabled")) return;
      if(btn.id==="trend-menu-btn"){
        $("trend-menu")?.classList.toggle("visible");
        return;
      }
      ToolManager.activate(btn.dataset.tool, btn);
    });
  });
  document.querySelectorAll(".trend-item").forEach(item=>{
    item.addEventListener("click",()=>{
      ToolManager.activate(item.dataset.tool, trendButton || item);
      if($("active-tool-name")) $("active-tool-name").textContent = item.childNodes[0].textContent.trim();
      $("trend-menu")?.classList.remove("visible");
      trendButton?.classList.add("active");
    });
  });

  layer.addEventListener("pointerdown", evt=>{
    const target = evt.target;
    const id = target.dataset?.id;
    const handle = target.dataset?.handle;
    $("draw-context").style.display = "none";
    if(id){
      const d = drawings.find(x=>x.id===id);
      if(evt.ctrlKey) toggleDrawingSelection(id);
      else if(!isSelected(id)) selectDrawing(id);
      if(d && !d.locked){
        const before = snapshot();
        const groupIds = (!handle && isSelected(id) && selectedDrawingIds.length>1) ? selectedDrawingIds.slice() : [id];
        dragState = {
          id, handle:handle || "center", startX:evt.clientX, startY:evt.clientY, before,
          original:JSON.stringify(d),
          group:groupIds.map(gid=>drawings.find(x=>x.id===gid)).filter(Boolean).map(x=>JSON.stringify(x))
        };
        layer.setPointerCapture(evt.pointerId);
      }
      evt.preventDefault();
      return;
    }
    if(isPointerTool()){
      const box = layer.getBoundingClientRect();
      selectionBox = { x1:evt.clientX-box.left, y1:evt.clientY-box.top, x2:evt.clientX-box.left, y2:evt.clientY-box.top };
      if(!evt.ctrlKey) selectDrawing(null);
    }
  });

  layer.addEventListener("pointermove", evt=>{
    if(pendingDrawPoint && isDrawingTool()){
      previewPoint = chartPointFromEvent(evt);
      scheduleRenderDrawings();
    }
    if(dragState){
      const d = drawings.find(x=>x.id===dragState.id);
      if(!d) return;
      const box = layer.getBoundingClientRect();
      const x = evt.clientX - box.left, y = evt.clientY - box.top;
      let next = JSON.parse(dragState.original);
      if(dragState.handle==="center" && dragState.group?.length>1){
        const moved = dragState.group.map(raw=>moveDrawing(JSON.parse(raw), evt.clientX-dragState.startX, evt.clientY-dragState.startY));
        drawings = drawings.map(item=>moved.find(m=>m.id===item.id) || item).map(normalizeDrawing);
        saveDrawings();
        scheduleRenderDrawings();
        renderObjectTree();
        return;
      }
      if(dragState.handle==="center") next = moveDrawing(next, evt.clientX-dragState.startX, evt.clientY-dragState.startY);
      else next = resizeDrawing(next, dragState.handle, x, y);
      drawings = drawings.map(item=>item.id===next.id ? normalizeDrawing(next) : item);
      saveDrawings();
      scheduleRenderDrawings();
      renderObjectTree();
      return;
    }
    const id = evt.target.dataset?.id || null;
    if(selectionBox){
      const box = layer.getBoundingClientRect();
      selectionBox.x2 = evt.clientX - box.left;
      selectionBox.y2 = evt.clientY - box.top;
      scheduleRenderDrawings();
      return;
    }
    if(id !== hoveredDrawingId){
      if(id) setDrawingHover(id);
      else setDrawingHover(null);
      layer.style.cursor = evt.target.dataset?.handle ? (evt.target.dataset.handle==="center"?"move":"nwse-resize") : id ? "pointer" : (isHandTool() ? "grab" : "default");
    }
  });

  layer.addEventListener("pointerup", evt=>{
    if(dragState){
      pushHistory(dragState.before);
      dragState = null;
      saveDrawings();
      renderDrawings();
      renderObjectTree();
      try { layer.releasePointerCapture(evt.pointerId); } catch(e){}
    }
    if(selectionBox){
      if(Math.abs(selectionBox.x2-selectionBox.x1)>6 && Math.abs(selectionBox.y2-selectionBox.y1)>6) selectInsideBox(selectionBox);
      selectionBox = null;
      renderDrawings();
    }
  });

  layer.addEventListener("click", evt=>{
    if(evt.target.dataset?.id) return;
    if(!isDrawingTool()) return;
    const p=chartPointFromEvent(evt);
    if(!p) return;
    const finishDrawing = d=>{
      const made = addDrawing(d);
      ToolManager.activate(ToolManager.defaultTool);
      return made;
    };

    if(activeDrawTool==="horizontal") return finishDrawing({type:"horizontal",price:p.price,points:[p]});
    if(activeDrawTool==="vertical") return finishDrawing({type:"vertical",time:p.time,points:[p]});
    if(activeDrawTool==="horizontalray") return finishDrawing({type:"horizontalray",points:[p]});
    if(activeDrawTool==="crossline") return finishDrawing({type:"crossline",points:[p]});
    if(activeDrawTool==="text"){
      const d = finishDrawing({type:"text",time:p.time,price:p.price,points:[p],text:"Text"});
      setTimeout(()=>startTextEdit(d),0);
      return;
    }

    pendingDrawPoints.push(p);
    pendingDrawPoint = pendingDrawPoints[0];
    previewPoint = p;
    if(pendingDrawPoints.length < toolClicks(activeDrawTool)) return;
    const completedTool = activeDrawTool;
    const completedPoints = pendingDrawPoints.slice();
    addDrawing({type:completedTool,p1:completedPoints[0],p2:completedPoints[1],points:completedPoints});
    pendingDrawPoint=null;
    pendingDrawPoints=[];
    previewPoint=null;
    ToolManager.activate(ToolManager.defaultTool);
  });

  layer.addEventListener("dblclick", evt=>{
    const id = evt.target.dataset?.id;
    const d = drawings.find(x=>x.id===id);
    if(d?.type==="text" && !d.locked){
      startTextEdit(d);
    } else if(d && !d.locked){
      showContextMenu(evt,d.id);
    }
  });

  layer.addEventListener("contextmenu", evt=>{
    const id = evt.target.dataset?.id;
    if(id) showContextMenu(evt,id);
  });

  $("draw-context").addEventListener("click", evt=>{
    const action = evt.target.dataset?.action;
    const id = selectedDrawingId;
    const i = drawings.findIndex(d=>d.id===id);
    if(!action || i<0) return;
    const before = snapshot();
    if(action==="delete") drawings.splice(i,1);
    if(action==="duplicate") drawings.splice(i+1,0,normalizeDrawing({...drawings[i],id:`${drawings[i].type}_${Date.now()}`}));
    if(action==="lock") drawings[i].locked = !drawings[i].locked;
    if(action==="hide") drawings[i].hidden = !drawings[i].hidden;
    if(action==="front") drawings.push(...drawings.splice(i,1));
    if(action==="back") drawings.unshift(...drawings.splice(i,1));
    if(action==="props") alert(JSON.stringify(drawings[i], null, 2));
    pushHistory(before);
    $("draw-context").style.display = "none";
    saveDrawings();
    renderDrawings();
    renderObjectTree();
  });

  document.addEventListener("keydown", evt=>{
    if(ToolManager.handleKeyDown(evt)) return;
    if(ToolManager.isTypingTarget(evt.target)) return;
    if(evt.key==="Escape"){
      evt.preventDefault();
      const editor=$("text-editor");
      if(editor?.style.display==="block") editor.style.display="none";
      resetDrawingState();
      return;
    }
    if((evt.key==="Delete" || evt.key==="Backspace") && selectedDrawingIds.length) removeDrawing(selectedDrawingIds.slice());
    if(evt.ctrlKey && evt.key.toLowerCase()==="z"){ evt.preventDefault(); undoDrawing(); }
    if(evt.ctrlKey && evt.key.toLowerCase()==="y"){ evt.preventDefault(); redoDrawing(); }
  });

  document.addEventListener("keyup", evt=>{
    ToolManager.handleKeyUp(evt);
  });

  document.addEventListener("click", evt=>{
    if(!$("draw-context").contains(evt.target)) $("draw-context").style.display = "none";
  });

  $("pane-main").addEventListener("pointerdown", evt=>{
    if(isHandTool()){
      $("pane-main").style.cursor = "grabbing";
      return;
    }
    if(!isPointerTool() || evt.target.dataset?.id) return;
    const box = layer.getBoundingClientRect();
    const hit = hitDrawingAt(evt.clientX-box.left, evt.clientY-box.top);
    if(hit){
      setDrawingHover(hit.id);
      if(evt.ctrlKey) toggleDrawingSelection(hit.id);
      else selectDrawing(hit.id);
      chartMain?.applyOptions({ handleScroll:{ pressedMouseMove:false, mouseWheel:true, horzTouchDrag:false, vertTouchDrag:false } });
      evt.preventDefault();
      return;
    }
    selectionBox = { x1:evt.clientX-box.left, y1:evt.clientY-box.top, x2:evt.clientX-box.left, y2:evt.clientY-box.top };
    chartMain?.applyOptions({ handleScroll:{ pressedMouseMove:false, mouseWheel:true, horzTouchDrag:false, vertTouchDrag:false } });
    if(!evt.ctrlKey) selectDrawing(null);
  });
  $("pane-main").addEventListener("pointermove", evt=>{
    const box = layer.getBoundingClientRect();
    if(pendingDrawPoint && isDrawingTool()){
      previewPoint = chartPointFromEvent(evt);
      scheduleRenderDrawings();
      return;
    }
    if(!selectionBox || dragState) return;
    selectionBox.x2 = evt.clientX - box.left;
    selectionBox.y2 = evt.clientY - box.top;
    scheduleRenderDrawings();
  });
  $("pane-main").addEventListener("pointerup", ()=>{
    if(isHandTool()) $("pane-main").style.cursor = "grab";
    if(!selectionBox || dragState) return;
    if(Math.abs(selectionBox.x2-selectionBox.x1)>6 && Math.abs(selectionBox.y2-selectionBox.y1)>6) selectInsideBox(selectionBox);
    selectionBox = null;
    chartMain?.applyOptions({ handleScroll:{ pressedMouseMove:true, mouseWheel:true, horzTouchDrag:true, vertTouchDrag:true } });
    renderDrawings();
  });

  $("pane-main").addEventListener("mousemove", evt=>{
    const zone = tradeAIZoneAtEvent(evt);
    if(zone){
      showTradeAITooltip(zone, evt);
    } else {
      hideTradeAITooltip();
    }
    if(isHandTool()){
      if(hoveredDrawingId) setDrawingHover(null);
      return;
    }
    if(dragState || selectionBox || !isPointerTool()) return;
    const box = layer.getBoundingClientRect();
    const hit = hitDrawingAt(evt.clientX-box.left, evt.clientY-box.top);
    if((hit?.id || null) !== hoveredDrawingId) setDrawingHover(hit?.id || null);
  });

  const rerenderEvents = ["wheel","mousedown","mousemove","mouseup","touchmove","touchend"];
  rerenderEvents.forEach(name=>$("pane-main").addEventListener(name, scheduleRenderDrawings, { passive:true }));
  $("pane-main").addEventListener("mouseleave", hideTradeAITooltip);
  ToolManager.setDefaultTool("crosshair");
  ToolManager.activate(ToolManager.defaultTool);
  setInterval(()=>{ if(drawings.length || tradeAIZones.length) scheduleRenderDrawings(); }, 120);
}

// ════════════════════════════════════════════════════════════════
//  INDICATORS
// ════════════════════════════════════════════════════════════════
function calcEMA(arr, p){ const k=2/(p+1); let e=null; return arr.map(v=>{ e=e===null?v:v*k+e*(1-k); return e; }); }

function calcRSI(closes, p=14){
  const out=[];
  if(closes.length<p+1) return out;
  let g=0,l=0;
  for(let i=1;i<=p;i++){ const d=closes[i]-closes[i-1]; d>0?g+=d:l-=d; }
  let ag=g/p, al=l/p;
  for(let i=p;i<closes.length;i++){
    if(i===p){ out.push(al===0?100:100-100/(1+ag/al)); continue; }
    const d=closes[i]-closes[i-1], gv=d>0?d:0, lv=d<0?-d:0;
    ag=(ag*(p-1)+gv)/p; al=(al*(p-1)+lv)/p;
    out.push(al===0?100:100-100/(1+ag/al));
  }
  return out;
}

function calcMACD(closes, fast=12, slow=26, signal=9){
  const ef=calcEMA(closes,fast), es=calcEMA(closes,slow);
  const ml=ef.map((v,i)=>v-es[i]);
  const sl=calcEMA(ml.slice(slow-1),signal);
  const off=slow-1;
  const hist=sl.map((v,i)=>ml[off+i]-v);
  return { ml, sl, hist, off };
}

const INDICATOR_SETTINGS_KEY = "tradingai.indicatorSettings.v2";
const VWAP_DEFAULT_SETTINGS = {
  inputs:{ hideOnDWM:false, anchor:"Session", source:"HLC3", offset:0, calcMode:"Standard Deviation",
    bands:{ 1:{enabled:true,mult:1}, 2:{enabled:false,mult:2}, 3:{enabled:false,mult:3} } },
  style:{ vwap:{visible:true,color:"#2962ff",width:2,type:"line"},
    bands:{ 1:{upper:true,lower:true,color:"#4caf50",width:1,fill:"#4caf50",transparency:50},
      2:{upper:true,lower:true,color:"#ff9800",width:1,fill:"#ff9800",transparency:50},
      3:{upper:true,lower:true,color:"#ef5350",width:1,fill:"#ef5350",transparency:50} } },
  visibility:{ ONE_MINUTE:true,THREE_MINUTE:true,FIVE_MINUTE:true,FIFTEEN_MINUTE:true,ONE_HOUR:true,FOUR_HOUR:true,ONE_DAY:true,ONE_WEEK:true,ONE_MONTH:true },
  status:{ showValues:true, showInputs:false, showPriceLabels:true }
};

function clone(obj){ return JSON.parse(JSON.stringify(obj)); }
function deepMerge(base, extra){
  const out=clone(base);
  const merge=(a,b)=>Object.entries(b||{}).forEach(([k,v])=>{
    if(v && typeof v==="object" && !Array.isArray(v)){ a[k]=a[k]||{}; merge(a[k],v); }
    else a[k]=v;
  });
  merge(out, extra);
  return out;
}
function savedIndicatorSettings(){
  try{ return JSON.parse(localStorage.getItem(INDICATOR_SETTINGS_KEY) || "{}"); }catch{ return {}; }
}
function persistIndicatorSettings(){
  if(!IndicatorManager?.items) return;
  const data={};
  Object.entries(IndicatorManager.items).forEach(([id,it])=>{ if(it.settings) data[id]=it.settings; });
  localStorage.setItem(INDICATOR_SETTINGS_KEY, JSON.stringify(data));
}
function indicatorActionIcon(name){
  const icons={
    eye:'<svg viewBox="0 0 24 24"><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>',
    settings:'<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M19 12a7 7 0 0 0-.1-1l2-1.5-2-3.4-2.4 1a7 7 0 0 0-1.8-1L14.4 3h-4l-.4 3.1a7 7 0 0 0-1.8 1l-2.4-1-2 3.4L6 11a7 7 0 0 0 0 2l-2.1 1.5 2 3.4 2.4-1a7 7 0 0 0 1.8 1l.4 3.1h4l.4-3.1a7 7 0 0 0 1.8-1l2.4 1 2-3.4-2-1.5c.1-.3.1-.7.1-1z"/></svg>',
    delete:'<svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V5h6v2M7 7l1 14h8l1-14"/></svg>',
    more:'<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/></svg>'
  };
  return icons[name] || "";
}
function setupIndicatorLegendManager(){
  IndicatorLegendManager = {
    items:{},
    addLegend(id, label, values=[]){ this.items[id]={label,values,visible:true,hidden:false}; this.render(); },
    removeLegend(id){ delete this.items[id]; this.render(); },
    updateLegend(id, values=[]){ if(this.items[id]){ this.items[id].values=values; this.render(); } },
    toggleLegend(id, visible){ if(this.items[id]){ this.items[id].visible=visible; this.render(); } },
    setHidden(id, hidden){ if(this.items[id]){ this.items[id].hidden=hidden; this.render(); } },
    render(){
      const rows = Object.entries(this.items).filter(([,it])=>it.visible).map(([id,it])=>{
        const item=IndicatorManager?.items?.[id];
        const hidden=item?.hidden || it.hidden;
        const values = hidden ? [] : (it.values || []);
        return `<div class="indicator-status-row" data-id="${id}">
          <span class="indicator-status-name">${it.label}</span>
          <span class="indicator-status-values">${values.map(v=>`<span style="color:${v.color}">${v.text}</span>`).join("")}</span>
          <span class="indicator-status-actions">
            <button class="indicator-action" data-action="eye" title="${hidden?"Show":"Hide"}">${indicatorActionIcon("eye")}</button>
            <button class="indicator-action" data-action="settings" title="Settings">${indicatorActionIcon("settings")}</button>
            <button class="indicator-action" data-action="delete" title="Delete">${indicatorActionIcon("delete")}</button>
            <button class="indicator-action" data-action="more" title="More">${indicatorActionIcon("more")}</button>
          </span>
        </div>`;
      }).join("");
      $("indicator-legends").innerHTML = rows;
      $("indicator-legends").querySelectorAll(".indicator-action").forEach(btn=>btn.onclick=e=>{
        e.stopPropagation();
        const row=btn.closest(".indicator-status-row");
        const id=row?.dataset.id, action=btn.dataset.action;
        if(!id || !IndicatorManager) return;
        if(action==="eye") (IndicatorManager.items[id]?.hidden ? IndicatorManager.showIndicator(id) : IndicatorManager.hideIndicator(id));
        if(action==="settings") IndicatorManager.openSettings(id);
        if(action==="delete") IndicatorManager.removeIndicator(id);
      });
    }
  };
}

function sessionKey(time){
  const ist = new Date((time + 19800) * 1000);
  if(ist.getUTCHours() < 9 || (ist.getUTCHours() === 9 && ist.getUTCMinutes() < 15)){
    ist.setUTCDate(ist.getUTCDate() - 1);
  }
  return `${ist.getUTCFullYear()}-${ist.getUTCMonth()+1}-${ist.getUTCDate()}`;
}

function vwapSettings(){
  return IndicatorManager?.items?.vwap?.settings || VWAP_DEFAULT_SETTINGS;
}
function vwapAnchorKey(time, anchor=vwapSettings().inputs.anchor){
  const ist = new Date((time + 19800) * 1000);
  const y=ist.getUTCFullYear(), m=ist.getUTCMonth(), d=ist.getUTCDate();
  if(anchor==="Session") return sessionKey(time);
  if(anchor==="Week"){ const day=ist.getUTCDay() || 7; ist.setUTCDate(d - day + 1); return `W-${ist.getUTCFullYear()}-${ist.getUTCMonth()+1}-${ist.getUTCDate()}`; }
  if(anchor==="Month") return `M-${y}-${m+1}`;
  if(anchor==="Quarter") return `Q-${y}-${Math.floor(m/3)+1}`;
  if(anchor==="Year") return `Y-${y}`;
  if(anchor==="Decade") return `D-${Math.floor(y/10)*10}`;
  if(anchor==="Century") return `C-${Math.floor(y/100)*100}`;
  return sessionKey(time);
}
function vwapSource(c, source=vwapSettings().inputs.source){
  if(source==="Open") return c.open;
  if(source==="High") return c.high;
  if(source==="Low") return c.low;
  if(source==="Close") return c.close;
  if(source==="HL2") return (c.high+c.low)/2;
  if(source==="OHLC4") return (c.open+c.high+c.low+c.close)/4;
  return (c.high+c.low+c.close)/3;
}
function isVWAPVisibleOnTimeframe(){
  const s=vwapSettings();
  if(s.inputs.hideOnDWM && currentTF==="ONE_DAY") return false;
  return s.visibility?.[currentTF] !== false;
}
function applyVWAPSeriesOptions(){
  const s=vwapSettings(), item=IndicatorManager?.items?.vwap;
  const enabled=!!item?.active && !item?.hidden && isVWAPVisibleOnTimeframe();
  const labels=!!s.status.showPriceLabels;
  vwapSeries?.applyOptions({ color:s.style.vwap.color, lineWidth:+s.style.vwap.width || 2, visible:enabled && !!s.style.vwap.visible, priceLineVisible:labels, lastValueVisible:labels });
  [1,2,3].forEach(n=>{
    const st=s.style.bands[n], bandOn=enabled && !!s.inputs.bands[n].enabled;
    vwapBandSeries[`p${n}`]?.applyOptions({ color:st.color, lineWidth:+st.width || 1, visible:bandOn && !!st.upper, priceLineVisible:labels, lastValueVisible:labels });
    vwapBandSeries[`m${n}`]?.applyOptions({ color:st.color, lineWidth:+st.width || 1, visible:bandOn && !!st.lower, priceLineVisible:labels, lastValueVisible:labels });
  });
}

function calcSessionVWAP(baseCandles){
  const settings=vwapSettings();
  let session=null, cumPV=0, cumV=0, cumTP2V=0;
  return baseCandles.map(c=>{
    const d=vwapAnchorKey(c.time, settings.inputs.anchor);
    if(d!==session){ session=d; cumPV=0; cumV=0; cumTP2V=0; }
    const tp=vwapSource(c, settings.inputs.source);
    const vol=Number(c.volume ?? c.vol ?? c.v ?? 1) || 1;
    cumPV += tp*vol; cumTP2V += tp*tp*vol; cumV += vol;
    const vwap=cumPV/cumV;
    const variance=Math.max(0,(cumTP2V/cumV)-(vwap*vwap));
    const sd=Math.sqrt(variance);
    const basis=settings.inputs.calcMode==="Percentage" ? vwap*0.01 : sd;
    const b1=+(settings.inputs.bands[1]?.mult ?? 1), b2=+(settings.inputs.bands[2]?.mult ?? 2), b3=+(settings.inputs.bands[3]?.mult ?? 3);
    return {
      time:c.time,vwap,
      p1:vwap+basis*b1,m1:vwap-basis*b1,
      p2:vwap+basis*b2,m2:vwap-basis*b2,
      p3:vwap+basis*b3,m3:vwap-basis*b3
    };
  });
}

function mapVWAPToVisible(vwapData, candles){
  const byTime = new Map(vwapData.map(v=>[v.time,v]));
  let j=0, last=null;
  return candles.map(c=>{
    while(j<vwapData.length && vwapData[j].time<=c.time){ last=vwapData[j]; j++; }
    const v=byTime.get(c.time) || last;
    return v ? {...v,time:c.time} : null;
  }).filter(Boolean);
}

function updateVWAPStatus(last){
  const s=vwapSettings();
  if(!s.status.showValues || !isVWAPVisibleOnTimeframe() || IndicatorManager?.items?.vwap?.hidden){
    IndicatorLegendManager?.updateLegend("vwap",[]);
    return;
  }
  const values=[];
  if(s.style.vwap.visible) values.push({text:`VWAP: ${last.vwap.toFixed(2)}`,color:s.style.vwap.color});
  [1,2,3].forEach(n=>{
    if(!s.inputs.bands[n].enabled) return;
    const st=s.style.bands[n];
    if(st.upper) values.push({text:`Upper #${n}: ${last[`p${n}`].toFixed(2)}`,color:st.color});
    if(st.lower) values.push({text:`Lower #${n}: ${last[`m${n}`].toFixed(2)}`,color:st.color});
  });
  IndicatorLegendManager?.updateLegend("vwap",values);
}

function updateVWAPStatusForTime(time){
  if(!time || !vwapMappedData.length) return;
  const point = vwapMappedData.find(v=>v.time===time) || vwapMappedData.reduce((prev,v)=>v.time<=time?v:prev,null);
  if(point) updateVWAPStatus(point);
}

function validateVWAPBands(vwapData){
  const bad = (vwapData || []).find(v =>
    !(v.p1 >= v.vwap && v.vwap >= v.m1) ||
    !(v.p2 >= v.vwap && v.vwap >= v.m2) ||
    !(v.p3 >= v.vwap && v.vwap >= v.m3)
  );
  if(bad){
    console.warn("[VWAP validation] band ordering failed", bad);
  }
}

function applyVWAPFromBase(baseCandles, visibleCandles=allCandles){
  if(!IndicatorManager?.items?.vwap?.active || !baseCandles?.length || !visibleCandles.length) return;
  const vwapData=calcSessionVWAP(baseCandles);
  const mapped=mapVWAPToVisible(vwapData, visibleCandles);
  const latest=vwapData.at(-1), lastVisible=visibleCandles.at(-1);
  if(latest && lastVisible && mapped.length){
    mapped[mapped.length-1] = {...latest, time:lastVisible.time};
  }
  vwapMappedData = mapped;
  vwapSeries.setData(mapped.map(v=>({time:v.time,value:+v.vwap.toFixed(2)})));
  Object.entries(vwapBandSeries).forEach(([key,series])=>{
    series.setData(mapped.map(v=>({time:v.time,value:+v[key].toFixed(2)})));
  });
  const last=mapped.at(-1);
  if(last) IndicatorLegendManager?.updateLegend("vwap",[
    {text:`VWAP ${last.vwap.toFixed(2)}`,color:"#2962ff"},
    {text:`+1σ ${last.p1.toFixed(2)}`,color:"#4caf50"},
    {text:`-1σ ${last.m1.toFixed(2)}`,color:"#4caf50"},
    {text:`+2σ ${last.p2.toFixed(2)}`,color:"#ff9800"},
    {text:`-2σ ${last.m2.toFixed(2)}`,color:"#ff9800"},
    {text:`+3σ ${last.p3.toFixed(2)}`,color:"#ef5350"},
    {text:`-3σ ${last.m3.toFixed(2)}`,color:"#ef5350"}
  ]);
  scheduleRenderDrawings();
}

async function ensureVWAPBaseCandles(token=currentToken, exchange=currentExchange){
  const key=`${exchange}:${token}:ONE_MINUTE`;
  if(vwapBaseCache.has(key)) return vwapBaseCache.get(key);
  const cached=candleCache.get(candleCacheKey(token,"ONE_MINUTE",exchange));
  if(cached?.length >= 1000){ vwapBaseCache.set(key,cached); return cached; }
  const r=await fetch(`${BASE}/candles?token=${encodeURIComponent(token)}&exchange=${encodeURIComponent(exchange)}&interval=ONE_MINUTE&limit=1500`);
  const d=await r.json();
  const candles=Array.isArray(d)?d:[];
  vwapBaseCache.set(key,candles);
  return candles;
}

async function refreshVWAP(){
  if(!IndicatorManager?.items?.vwap?.active) return;
  const token=currentToken, exchange=currentExchange;
  const base=await ensureVWAPBaseCandles(token, exchange);
  if(token!==currentToken || exchange!==currentExchange) return;
  applyVWAPFromBase(base);
}

function updateVWAPIncrementalFromBase(){
  if(!IndicatorManager?.items?.vwap?.active || currentTF!=="ONE_MINUTE") return false;
  const base=vwapBaseCache.get(`${currentExchange}:${currentToken}:ONE_MINUTE`);
  if(!base?.length) return false;
  const last=calcSessionVWAP(base).at(-1);
  if(!last) return false;
  vwapSeries.update({time:last.time,value:+last.vwap.toFixed(2)});
  Object.entries(vwapBandSeries).forEach(([key,series])=>{
    series.update({time:last.time,value:+last[key].toFixed(2)});
  });
  IndicatorLegendManager?.updateLegend("vwap",[
    {text:`VWAP ${last.vwap.toFixed(2)}`,color:"#2962ff"},
    {text:`+1σ ${last.p1.toFixed(2)}`,color:"#4caf50"},
    {text:`-1σ ${last.m1.toFixed(2)}`,color:"#4caf50"},
    {text:`+2σ ${last.p2.toFixed(2)}`,color:"#ff9800"},
    {text:`-2σ ${last.m2.toFixed(2)}`,color:"#ff9800"},
    {text:`+3σ ${last.p3.toFixed(2)}`,color:"#ef5350"},
    {text:`-3σ ${last.m3.toFixed(2)}`,color:"#ef5350"}
  ]);
  vwapMappedData = mapVWAPToVisible(calcSessionVWAP(base), allCandles);
  scheduleRenderDrawings();
  return true;
}

function renderVWAPFills(svg){
  const item=IndicatorManager?.items?.vwap, s=vwapSettings();
  if(!item?.active || item.hidden || !isVWAPVisibleOnTimeframe() || vwapMappedData.length < 2) return;
  [1,2,3].forEach(n=>{
    if(!s.inputs.bands[n].enabled) return;
    const st=s.style.bands[n];
    const upper=[], lower=[];
    vwapMappedData.forEach(v=>{
      const x=chartMain.timeScale().timeToCoordinate(v.time);
      const y1=candleSeries.priceToCoordinate(v[`p${n}`]);
      const y2=candleSeries.priceToCoordinate(v[`m${n}`]);
      if(x!==null && y1!==null && y2!==null){ upper.push(`${x},${y1}`); lower.unshift(`${x},${y2}`); }
    });
    if(upper.length>1){
      svg.appendChild(makeSvg("polygon",{points:[...upper,...lower].join(" "),fill:st.fill,"fill-opacity":Math.max(0,Math.min(1,(100-(+st.transparency||50))/100)),stroke:"none"}));
    }
  });
}

function applyVWAPFromBase(baseCandles, visibleCandles=allCandles){
  const sourceCandles = (visibleCandles?.length ? visibleCandles : allCandles).slice().sort((a,b)=>a.time-b.time);
  if(!IndicatorManager?.items?.vwap?.active || !sourceCandles.length) return;
  applyVWAPSeriesOptions();
  const vwapData=calcSessionVWAP(sourceCandles);
  validateVWAPBands(vwapData);
  vwapMappedData = vwapData;
  vwapSeries.setData(vwapData.map(v=>({time:v.time,value:+v.vwap.toFixed(2)})));
  Object.entries(vwapBandSeries).forEach(([key,series])=>{
    series.setData(vwapData.map(v=>({time:v.time,value:+v[key].toFixed(2)})));
  });
  logVWAPDebug(sourceCandles, vwapData);
  const last=vwapData.at(-1);
  if(last) updateVWAPStatus(last);
  scheduleRenderDrawings();
}

function updateVWAPIncrementalFromBase(){
  if(!IndicatorManager?.items?.vwap?.active || !allCandles.length) return false;
  const vwapData = calcSessionVWAP(allCandles);
  const last = vwapData.at(-1);
  if(!last) return false;
  vwapSeries.update({time:last.time,value:+last.vwap.toFixed(2)});
  Object.entries(vwapBandSeries).forEach(([key,series])=>{
    series.update({time:last.time,value:+last[key].toFixed(2)});
  });
  const idx = vwapMappedData.findIndex(v=>v.time === last.time);
  if(idx >= 0) vwapMappedData[idx] = last;
  else vwapMappedData.push(last);
  updateVWAPStatus(last);
  return true;
}

async function refreshVWAP(){
  if(!IndicatorManager?.items?.vwap?.active || !allCandles.length) return;
  applyVWAPFromBase(allCandles, allCandles);
}

function applyIndicators(candles){
  const closes=candles.map(c=>c.close), times=candles.map(c=>c.time);
  const e20=calcEMA(closes,20), e50=calcEMA(closes,50);
  ema20Series.setData(e20.map((v,i)=>({time:times[i],value:v})));
  ema50Series.setData(e50.map((v,i)=>({time:times[i],value:v})));
  const rsiV=calcRSI(closes,14), rOff=closes.length-rsiV.length;
  rsiSeries?.setData(rsiV.map((v,i)=>({time:times[rOff+i],value:+v.toFixed(2)})));
  const {ml,sl,hist,off}=calcMACD(closes);
  const sOff=off;
  macdLineSeries?.setData(ml.slice(off).map((v,i)=>({time:times[off+i],value:+v.toFixed(4)})));
  macdSignalSeries?.setData(sl.map((v,i)=>({time:times[sOff+i],value:+v.toFixed(4)})));
  macdHistSeries?.setData(hist.map((v,i)=>({time:times[sOff+i],value:+v.toFixed(4),color:v>=0?"#26a69a":"#ef5350"})));
  refreshIndicatorStatus(candles);
  refreshVWAP();
}

function updateIndicators(candles){
  if(candles.length<30) return;
  const closes=candles.map(c=>c.close), times=candles.map(c=>c.time), last=times[times.length-1];
  const e20=calcEMA(closes,20), e50=calcEMA(closes,50);
  ema20Series.update({time:last,value:e20[e20.length-1]});
  ema50Series.update({time:last,value:e50[e50.length-1]});
  if($("leg-ema20")) $("leg-ema20").textContent=e20[e20.length-1].toFixed(2);
  if($("leg-ema50")) $("leg-ema50").textContent=e50[e50.length-1].toFixed(2);
  const rsiV=calcRSI(closes,14);
  if(rsiV.length) rsiSeries?.update({time:last,value:+rsiV[rsiV.length-1].toFixed(2)});
  const {ml,sl,hist}=calcMACD(closes);
  if(ml.length) macdLineSeries?.update({time:last,value:+ml[ml.length-1].toFixed(4)});
  if(sl.length){ macdSignalSeries?.update({time:last,value:+sl[sl.length-1].toFixed(4)}); const h=hist[hist.length-1]; macdHistSeries?.update({time:last,value:+h.toFixed(4),color:h>=0?"#26a69a":"#ef5350"}); }
  refreshIndicatorStatus(candles);
  if(!updateVWAPIncrementalFromBase()) refreshVWAP();
}

function refreshIndicatorStatus(candles=allCandles){
  if(!IndicatorManager?.items || !candles?.length) return;
  const closes=candles.map(c=>c.close);
  const set=(id, values)=>{
    const item=IndicatorManager.items[id];
    if(!item || !item.active || item.deleted) return IndicatorLegendManager?.toggleLegend(id,false);
    IndicatorLegendManager?.toggleLegend(id,true);
    IndicatorLegendManager?.updateLegend(id,item.hidden ? [] : values);
  };
  const e20=calcEMA(closes,20).at(-1), e50=calcEMA(closes,50).at(-1);
  if(Number.isFinite(e20)) set("ema20",[{text:e20.toFixed(2),color:"#f7941d"}]);
  if(Number.isFinite(e50)) set("ema50",[{text:e50.toFixed(2),color:"#2962ff"}]);
  const rsi=calcRSI(closes,14).at(-1);
  if(Number.isFinite(rsi)) set("rsi",[{text:rsi.toFixed(2),color:"#ab47bc"}]);
  const macd=calcMACD(closes);
  const ml=macd.ml.at(-1), sl=macd.sl.at(-1), h=macd.hist.at(-1);
  if(Number.isFinite(ml) && Number.isFinite(sl) && Number.isFinite(h)){
    set("macd",[
      {text:ml.toFixed(2),color:"#2962ff"},
      {text:sl.toFixed(2),color:"#ff6d00"},
      {text:h.toFixed(2),color:h>=0?"#26a69a":"#ef5350"}
    ]);
  }
}

// ════════════════════════════════════════════════════════════════
//  PRICE INFO
// ════════════════════════════════════════════════════════════════
function updatePriceInfo(candle){
  $("ltp").textContent=candle.close.toFixed(2);
  $("s-o").textContent=candle.open.toFixed(2);
  $("s-h").textContent=candle.high.toFixed(2);
  $("s-l").textContent=candle.low.toFixed(2);
  $("s-c").textContent=candle.close.toFixed(2);
  if(openPrice===null) openPrice=candle.open;
  const chg=candle.close-openPrice, pct=chg/openPrice*100;
  const el=$("chg");
  el.textContent=`${chg>=0?"+":""}${chg.toFixed(2)} (${pct.toFixed(2)}%)`;
  el.className="price-chg "+(chg>=0?"up":"down");
  LayoutManager.updateHover(candle, chg, pct);
  LayoutManager.updateMeta();
  LayoutManager.updateSession();
}

// ════════════════════════════════════════════════════════════════
//  LOAD CANDLES
// ════════════════════════════════════════════════════════════════
function candleCacheKey(token, tf, exchange=currentExchange){
  return `${exchange}:${token}:${tf}`;
}

function mergeCandles(existing, incoming){
  const byTime = new Map();
  existing.forEach(c => byTime.set(c.time, c));
  incoming.forEach(c => byTime.set(c.time, c));
  return [...byTime.values()].sort((a,b)=>a.time-b.time);
}

function fmtDebugTime(time){
  return time ? new Date(time * 1000).toLocaleString("en-IN", { timeZone:"Asia/Kolkata", hour12:false }) : null;
}

function logLoadedCandles(context, candles){
  const first=candles?.[0], last=candles?.at(-1);
  console.log({
    context,
    loadedCandlesCount:candles?.length || 0,
    volumeImported:!!candles?.some(c=>Number(c.volume ?? c.vol ?? c.v) > 0),
    candlesWithVolume:(candles || []).filter(c=>Number(c.volume ?? c.vol ?? c.v) > 0).length,
    firstCandleTimestamp:first?.time,
    firstCandleIST:fmtDebugTime(first?.time),
    lastCandleTimestamp:last?.time,
    lastCandleIST:fmtDebugTime(last?.time)
  });
}

function logVWAPDebug(candles, vwapData){
  const last=vwapData?.at(-1);
  const signature = `${candles?.length || 0}:${candles?.[0]?.time || 0}:${candles?.at(-1)?.time || 0}`;
  if(signature === lastVWAPDebugSignature) return;
  lastVWAPDebugSignature = signature;
  const anchorKey=last ? vwapAnchorKey(last.time) : null;
  const anchorCandles=(candles || []).filter(c=>vwapAnchorKey(c.time)===anchorKey);
  console.log({
    candles: candles?.length || 0,
    vwapPoints: vwapData?.length || 0,
    upperBand: vwapData?.length || 0,
    lowerBand: vwapData?.length || 0
  });
  console.log({
    anchorStart:fmtDebugTime(anchorCandles[0]?.time),
    anchorEnd:fmtDebugTime(anchorCandles.at(-1)?.time),
    candlesUsed:anchorCandles.length,
    chartCandles:candles?.length || 0,
    vwapArrayLength:vwapData?.length || 0,
    bandArrayLength:vwapData?.length || 0,
    vwapFirst:vwapData?.[0]?.vwap,
    vwapLast:last?.vwap
  });
}

const IST_OFFSET_SECONDS = 5.5 * 60 * 60;
const NSE_OPEN_SECONDS = 9 * 3600 + 15 * 60;
const NSE_CLOSE_SECONDS = 15 * 3600 + 30 * 60;

function isNseSessionTime(time){
  const istSec = time + IST_OFFSET_SECONDS;
  const day = new Date(Math.floor(istSec / 86400) * 86400 * 1000).getUTCDay();
  const secondsIntoDay = istSec - Math.floor(istSec / 86400) * 86400;
  return day >= 1 && day <= 5 && secondsIntoDay >= NSE_OPEN_SECONDS && secondsIntoDay < NSE_CLOSE_SECONDS;
}

function isNseMarketOpenNow(){
  return isNseSessionTime(Math.floor(Date.now() / 1000));
}

function nextLiveBucketTime(time, tf=currentTF){
  const step = TF_SECONDS[tf] || 60;
  if(tf === "ONE_DAY") return time + step;

  let next = time + step;
  for(let i=0; i<10000; i++){
    if(isNseSessionTime(next)) return next;
    next += step;
  }
  return time + step;
}

function makeSyntheticCandle(time, close){
  return { time, open: close, high: close, low: close, close, volume: 0, synthetic: true };
}

function resetVisibleValues(){
  openPrice = null;
  allCandles = [];
  candleSeries.setData([]);
  ema20Series.setData([]);
  ema50Series.setData([]);
  vwapSeries.setData([]);
  Object.values(vwapBandSeries).forEach(s=>s.setData([]));
  vwapMappedData = [];
  rsiSeries?.setData([]);
  macdLineSeries?.setData([]);
  macdSignalSeries?.setData([]);
  macdHistSeries?.setData([]);
  $("ltp").textContent="--";
  $("chg").textContent="--";
  $("chg").className="price-chg";
  $("s-o").textContent="--";
  $("s-h").textContent="--";
  $("s-l").textContent="--";
  $("s-c").textContent="--";
  $("status-change") && ($("status-change").textContent="--");
  IndicatorLegendManager?.updateLegend("vwap",[]);
  LayoutManager.updateMeta();
}

function indicatorPrefs(){
  const prefs = {};
  if(!IndicatorManager?.items) return prefs;
  Object.entries(IndicatorManager.items).forEach(([id,item])=>{
    if(!item.future) prefs[id] = !!item.active;
  });
  return prefs;
}

function saveIndicatorPrefs(){
  localStorage.setItem("indicatorPrefs", JSON.stringify(indicatorPrefs()));
}

function restoreIndicatorPrefs(){
  try {
    const prefs = JSON.parse(localStorage.getItem("indicatorPrefs") || "{}");
    Object.entries(prefs).forEach(([id,active])=>{
      if(IndicatorManager?.items?.[id] && !IndicatorManager.items[id].future){
        IndicatorManager.toggleIndicator(id, !!active, { persist:false, recalc:false });
      }
    });
  } catch(e){}
}

function clearClientMarketData(){
  loadRequestSeq++;
  stopLiveRenderScheduler();
  pendingLiveCandle = null;
  pendingRenderCandles = [];
  lastRenderedLiveCandle = null;
  liveDirty = false;
  liveNeedsFullSync = false;
  CandleEngine.reset();
  clearTradeAI();
  candleCache.clear();
  vwapBaseCache.clear();
  loadingOlderCandles = false;
  hasMoreOlderCandles = true;
  resetVisibleValues();
  chartMain.timeScale().resetTimeScale();
  chartRSI?.timeScale().resetTimeScale();
  chartMACD?.timeScale().resetTimeScale();
  scheduleRenderDrawings();
}

async function clearServerMarketData(token, exchange){
  if(!token) return;
  await fetch(`${BASE}/reset-market-data`, {
    method:"POST",
    headers:{"Content-Type":"application/json"},
    body:JSON.stringify({ token, exchange })
  }).catch(()=>{});
}

function renderCandleSet(candles, fit=false){
  lastFullRenderAt = Date.now();
  allCandles = candles;
  logLoadedCandles(fit ? "initial/cached candle render" : "merged candle render", allCandles);
  candleSeries.setData(allCandles);
  applyIndicators(allCandles);
  if(allCandles.length){
    updatePriceInfo(allCandles[allCandles.length-1]);
    updateCandleTooltip(allCandles[allCandles.length-1]);
  }
  if(fit){
    liveAutoFollow = true;
    chartMain.timeScale().fitContent();
    setTimeout(()=>chartMain.timeScale().scrollToRealTime(), 0);
  }
  LayoutManager.updateMeta();
  renderDrawings();
}

async function loadCandles(token, tf, exchange=currentExchange, options={}){
  const { useCache=true } = options;
  const requestId = ++loadRequestSeq;
  setStatus("Loading...");
  window.__TAI_DEBUG__.lastCandleLoad = { token, exchange, tf, status: "loading" };
  resetVisibleValues();
  hasMoreOlderCandles = true;

  const key = candleCacheKey(token, tf, exchange);
  const cached = useCache ? candleCache.get(key) : null;

  if(cached?.length){
    if(requestId !== loadRequestSeq) return false;
    renderCandleSet(cached, true);
    setStatus(`Cached ${cached.length} candles`);
    return true;
  }

  try {
    const limit = INITIAL_CANDLE_LIMITS[tf] || 500;
    const r=await fetch(`${BASE}/candles?token=${encodeURIComponent(token)}&exchange=${encodeURIComponent(exchange)}&interval=${encodeURIComponent(tf)}&limit=${limit}`);
    const d=await r.json();
    if(d.error){
      if(requestId !== loadRequestSeq) return false;
      window.__TAI_DEBUG__.lastCandleLoad = { token, exchange, tf, status: "error", error: d.error };
      setStatus("Error: "+d.error);
      return false;
    }
    if(!Array.isArray(d) || !d.length){
      if(requestId !== loadRequestSeq) return false;
      window.__TAI_DEBUG__.lastCandleLoad = { token, exchange, tf, status: "empty", length: Array.isArray(d) ? d.length : null };
      setStatus(`No candles for ${exchange}:${token}`);
      return false;
    }
    if(requestId !== loadRequestSeq) return false;
    candleCache.set(key, d);
    if(tf==="ONE_MINUTE") vwapBaseCache.set(`${exchange}:${token}:ONE_MINUTE`, d);
    renderCandleSet(d, true);
    window.__TAI_DEBUG__.lastCandleLoad = { token, exchange, tf, status: "ok", count: d.length };
    setStatus(`${allCandles.length} candles`);
    return true;
  } catch(e){
    window.__TAI_DEBUG__.lastCandleLoad = { token, exchange, tf, status: "error", error: e.message };
    setStatus("Load error: "+e.message);
    return false;
  }
}

async function loadOlderCandles(){
  if(!allCandles.length) return;

  loadingOlderCandles = true;
  setStatus("Loading older candles...");

  const before = allCandles[0].time;
  const key = candleCacheKey(currentToken, currentTF, currentExchange);

  try {
    const r=await fetch(`${BASE}/candles?token=${encodeURIComponent(currentToken)}&exchange=${encodeURIComponent(currentExchange)}&interval=${encodeURIComponent(currentTF)}&before=${before}&limit=${OLDER_CANDLE_LIMIT}`);
    const d=await r.json();

    if(d.error || !Array.isArray(d) || !d.length){
      hasMoreOlderCandles = false;
      setStatus("No older candles");
      return;
    }

    const merged = mergeCandles(allCandles, d);
    if(merged.length === allCandles.length){
      hasMoreOlderCandles = false;
      setStatus("No older candles");
      return;
    }

    candleCache.set(key, merged);
    renderCandleSet(merged, false);
    setStatus(`${d.length} older candles loaded`);
  } catch(e){
    setStatus("Older load error: "+e.message);
  } finally {
    loadingOlderCandles = false;
  }
}

// ════════════════════════════════════════════════════════════════
//  SSE
// ════════════════════════════════════════════════════════════════
const CandleEngine = {
  current: null,
  reset(){
    this.current = null;
  },
  queueRender(candle){
    pendingRenderCandles.push(candle);
    pendingLiveCandle = candle;
    liveDirty = true;
    ChartUpdateEngine?.requestRender?.();
  },
  fillMissingBuckets(last, incoming){
    if(!last || incoming.time <= last.time) return [];
    const filled = [];
    let next = nextLiveBucketTime(last.time, currentTF);
    let guard = 0;

    while(next < incoming.time && guard++ < 2000){
      const flat = makeSyntheticCandle(next, Number(last.close));
      allCandles.push(flat);
      filled.push(flat);
      last = flat;
      next = nextLiveBucketTime(last.time, currentTF);
    }

    if(filled.length){
      window.__TAI_DEBUG__.missingBucketsFilled = (window.__TAI_DEBUG__.missingBucketsFilled || 0) + filled.length;
      console.log("Missing live buckets filled", { count: filled.length, from: filled[0]?.time, to: filled.at(-1)?.time });
    }

    return filled;
  },
  applyTick(rawCandle){
    if(!rawCandle) return null;
    const last = allCandles[allCandles.length - 1];
    const previousVolume = Number(last?.volume ?? 0) || 0;
    const incomingVolume = Number(rawCandle.volume ?? rawCandle.vol ?? rawCandle.v ?? previousVolume) || previousVolume;
    const incoming = {
      time: rawCandle.time,
      open: Number(rawCandle.open),
      high: Number(rawCandle.high),
      low: Number(rawCandle.low),
      close: Number(rawCandle.close),
      volume: incomingVolume
    };
    if(!Number.isFinite(incoming.time) || !Number.isFinite(incoming.close)) return null;

    let candle;
    let idx = allCandles.findIndex(c=>c.time === incoming.time);
    if(idx >= 0){
      const base = allCandles[idx];
      candle = {
        ...base,
        open: Number.isFinite(base.open) ? base.open : incoming.open,
        high: Math.max(Number(base.high) || incoming.high, incoming.high, incoming.close),
        low: Math.min(Number(base.low) || incoming.low, incoming.low, incoming.close),
        close: incoming.close,
        volume: incomingVolume || Number(base.volume ?? 0) || previousVolume
      };
      allCandles[idx] = candle;
      if(idx < allCandles.length - 1){
        console.warn("Live candle updated historical bar without resync.", { liveTime: candle.time, chartLastTime:last?.time });
      }
    } else if(last && incoming.time < last.time){
      window.__TAI_DEBUG__.droppedTicks = (window.__TAI_DEBUG__.droppedTicks || 0) + 1;
      console.warn("Stale live candle ignored.", { liveTime:incoming.time, chartLastTime:last.time });
      return null;
    } else {
      if(last){
        this.fillMissingBuckets(last, incoming).forEach(c=>this.queueRender(c));
      }
      candle = incoming;
      allCandles.push(candle);
    }

    this.current = candle;
    if(liveDirty){
      window.__TAI_DEBUG__.droppedTicks = (window.__TAI_DEBUG__.droppedTicks || 0) + 1;
    }
    this.queueRender(candle);
    window.__TAI_DEBUG__.candleUpdates++;
    window.__TAI_DEBUG__.liveCandleUpdates = window.__TAI_DEBUG__.candleUpdates;
    console.log("Current Candle Updated", { count: window.__TAI_DEBUG__.candleUpdates, candle });
    return candle;
  }
};

const ChartUpdateEngine = {
  timer:null,
  running:false,
  start(){
    if(this.running) return;
    this.running = true;
  },
  stop(){
    this.running = false;
    if(this.timer) clearTimeout(this.timer);
    this.timer = null;
  },
  requestRender(){
    if(!this.running || this.timer) return;
    this.timer = setTimeout(()=>this.render(), 0);
  },
  render(){
    this.timer = null;
    const queue = pendingRenderCandles.splice(0);
    const candle = queue.at(-1) || pendingLiveCandle;
    if(!liveDirty || !candle) return;
    liveDirty = false;
    lastRenderedLiveCandle = candle;
    try {
      (queue.length ? queue : [candle]).forEach(c=>{
        candleSeries.update({
          time: c.time,
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close
        }, c.time < (allCandles.at(-1)?.time || c.time));
      });
      liveNeedsFullSync = false;
      if(liveAutoFollow) chartMain.timeScale().scrollToRealTime();
      updatePriceInfo(candle);
      updateCandleTooltip(candle);
      updateVWAPStatusForTime(candle.time);
      window.__TAI_DEBUG__.chartUpdates++;
      window.__TAI_DEBUG__.chartSeriesUpdates = window.__TAI_DEBUG__.chartUpdates;
      console.log("Chart Series Updated", { count: window.__TAI_DEBUG__.chartUpdates, time: candle.time, close: candle.close });
    } catch(e){
      console.error("Chart Update Engine failed", e);
    }
    IndicatorEngine.markDirty();
    if(liveDirty) this.requestRender();
  }
};

const IndicatorEngine = {
  dirty:false,
  timer:null,
  running:false,
  start(){
    if(this.running) return;
    this.running = true;
  },
  stop(){
    this.running = false;
    if(this.timer) clearTimeout(this.timer);
    this.timer = null;
  },
  markDirty(){
    this.dirty = true;
    this.start();
    if(!this.timer){
      this.timer = setTimeout(()=>this.render(), 0);
    }
  },
  render(){
    this.timer = null;
    if(!this.dirty || !allCandles.length) return;
    this.dirty = false;
    try {
      updateIndicators(allCandles);
      window.__TAI_DEBUG__.indicatorUpdates++;
    } catch(e){
      console.error("Indicator Engine failed", e);
    }
  }
};

function startLiveRenderScheduler(){
  ChartUpdateEngine.start();
  IndicatorEngine.start();
}

function stopLiveRenderScheduler(){
  ChartUpdateEngine.stop();
  IndicatorEngine.stop();
}

function connectSSE(token, interval=currentTF){
  if(sseSource){ sseSource.close(); sseSource=null; }
  pendingLiveCandle = null;
  pendingRenderCandles = [];
  lastRenderedLiveCandle = null;
  liveDirty = false;
  const dot=$("conn-dot");
  const src=new EventSource(`${BASE}/stream?token=${encodeURIComponent(token)}&interval=${encodeURIComponent(interval)}`);
  sseSource=src;

  src.onopen=()=>{
    dot.className="live";
    LayoutManager.updateFeed("Connected", "up");
    if(isNseMarketOpenNow()) {
      startLiveRenderScheduler();
      if(allCandles.length) setStatus("Live");
    } else {
      stopLiveRenderScheduler();
      setStatus("MARKET CLOSED");
      LayoutManager.updateSession();
    }
  };
  src.onmessage=(evt)=>{
    try {
      if(String(token)!==String(currentToken) || interval!==currentTF) return;
      const candle=JSON.parse(evt.data);
      if(!isNseSessionTime(candle.time)) return;
      const last=allCandles[allCandles.length-1];

      if(!last){
        return;
      }

      if(!isReasonableLiveCandle(candle, last)){
        setStatus("Live tick ignored: price mismatch");
        return;
      }

      const liveCandle = {
        ...candle,
        volume: Number(candle.volume ?? candle.vol ?? candle.v ?? last.volume ?? 0) || Number(last.volume ?? 0) || 0
      };
      startLiveRenderScheduler();
      window.__TAI_DEBUG__.liveTicks++;
      console.log("Tick Received", { count: window.__TAI_DEBUG__.liveTicks, time: liveCandle.time, close: liveCandle.close, volume: liveCandle.volume });
      const isNewLiveCandle = !(last&&last.time===liveCandle.time);
      const updatedCandle = CandleEngine.applyTick(liveCandle);
      if(!updatedCandle) return;
      candleCache.set(
        candleCacheKey(currentToken, currentTF, currentExchange),
        allCandles.slice()
      );
      if(currentTF==="ONE_MINUTE"){
        const baseKey=`${currentExchange}:${currentToken}:ONE_MINUTE`;
          vwapBaseCache.set(baseKey, mergeCandles(vwapBaseCache.get(baseKey) || [], allCandles));
      }
      window.__TAI_DEBUG__.pendingLive = { dirty: liveDirty, autoFollow: liveAutoFollow, isNewLiveCandle, time: updatedCandle.time, close: updatedCandle.close };
    } catch(e){
      console.error("SSE candle handling failed", e);
    }
  };
  src.onerror=()=>{ dot.className="error"; LayoutManager.updateFeed("Reconnecting", "down"); setStatus("Reconnecting..."); };
}

function isReasonableLiveCandle(candle, last){
  const live = Number(candle?.close);
  const ref = Number(last?.close);

  if(!Number.isFinite(live) || !Number.isFinite(ref) || ref <= 0) return false;

  const ratio = live / ref;
  return ratio > 0.5 && ratio < 1.5;
}

// ════════════════════════════════════════════════════════════════
//  SYMBOL SEARCH
// ════════════════════════════════════════════════════════════════
const searchInput   = $("search-input");
const searchResults = $("search-results");
const searchBox     = $("search-box");
let searchTimer = null;
let searchRequestId = 0;
let searchState = {
  query: "",
  page: 0,
  hasMore: false,
  loading: false,
  items: []
};

const RECENT_SEARCHES_KEY = "tradingai.recentSymbols";

// Show/hide search box
$("sym-badge").addEventListener("click", ()=>{
  searchBox.classList.toggle("visible");
  if(searchBox.classList.contains("visible")){
    searchInput.value="";
    resetSearchState("");
    renderRecentSearches();
    searchInput.focus();
  }
});

// Close on Escape
document.addEventListener("keydown", e=>{
  if(e.key==="Escape") closeSearch();
});

// Close when clicking outside
document.addEventListener("click", e=>{
  if(!searchBox.contains(e.target) && !$("sym-badge").contains(e.target))
    closeSearch();
  if($("indicator-box") && !$("indicator-box").contains(e.target) && e.target!==$("btn-indicators"))
    $("indicator-box").classList.remove("visible");
});

function closeSearch(){ searchBox.classList.remove("visible"); }

// Debounced search
searchInput.addEventListener("input", ()=>{
  clearTimeout(searchTimer);
  const q=searchInput.value.trim();
  resetSearchState(q);
  if(q.length<1){ renderRecentSearches(); return; }
  searchResults.innerHTML=`<div class="sr-loading">Searching...</div>`;
  searchTimer=setTimeout(()=>loadSearchPage(0), 150);
});

searchResults.addEventListener("scroll", ()=>{
  loadMoreIfReady();
});

searchResults.addEventListener("wheel", e=>{
  if(e.deltaY > 0) loadMoreIfReady();
}, { passive:true });

searchResults.addEventListener("touchmove", ()=>{
  loadMoreIfReady();
}, { passive:true });

searchResults.addEventListener("click", e=>{
  if(e.target.closest(".sr-more")){
    loadMoreIfReady(true);
  }
});

function loadMoreIfReady(force=false){
  const nearBottom = searchResults.scrollTop + searchResults.clientHeight >= searchResults.scrollHeight - 40;
  if((force || nearBottom) && searchState.hasMore && !searchState.loading){
    loadSearchPage(searchState.page + 1);
  }
}

async function loadSearchPage(page){
  const q = searchState.query;
  if(!q || searchState.loading) return;

  const requestId = ++searchRequestId;
  searchState.loading = true;

  if(page > 0){
    searchResults.insertAdjacentHTML("beforeend", `<div class="sr-more" id="sr-more">Loading more...</div>`);
  }

  try {
    const r=await fetch(`${BASE}/search?q=${encodeURIComponent(q)}&page=${page}`);
    const data=await r.json();

    if(requestId !== searchRequestId) return;

    if(!r.ok){
      searchResults.innerHTML=`<div class="sr-loading">${data.error || "Loading symbols..."}</div>`;
      return;
    }

    const items = Array.isArray(data) ? data : data.results || [];
    searchState.page = data.page ?? page;
    searchState.hasMore = Boolean(data.hasMore);
    searchState.items = page === 0 ? items : searchState.items.concat(items);

    renderResults(searchState.items, searchState.hasMore);
  } catch(e){
    searchResults.innerHTML=`<div class="sr-err">Error: ${e.message}</div>`;
  } finally {
    searchState.loading = false;
    $("sr-more")?.remove();
  }
}

function resetSearchState(query){
  searchRequestId++;
  searchState = {
    query,
    page: 0,
    hasMore: false,
    loading: false,
    items: []
  };
}

function getRecentSearches(){
  try {
    return JSON.parse(localStorage.getItem(RECENT_SEARCHES_KEY) || "[]");
  } catch(e){
    return [];
  }
}

function saveRecentSearch(item){
  const existing = getRecentSearches()
    .filter(s => String(s.token) !== String(item.token));
  const next = [item].concat(existing).slice(0, 10);
  localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(next));
}

function renderRecentSearches(){
  const recent = getRecentSearches();
  if(!recent.length){
    searchResults.innerHTML=`<div class="sr-empty">No recent searches</div>`;
    return;
  }

  searchResults.innerHTML = `<div class="sr-section">Recent Searches</div>` + recent.map(resultTemplate).join("");
  bindResultClicks();
}

function resultTemplate(s){
  const symbol = String(s.symbol || "").replace("-EQ","");
  const exchange = s.exchange || "NSE";
  const name = s.name || "";
  return `
    <div class="sr-item" data-token="${s.token}" data-name="${escapeAttr(name)}" data-sym="${escapeAttr(s.symbol || symbol)}" data-exchange="${escapeAttr(exchange)}">
      <span class="sr-sym">${escapeHtml(symbol)}</span>
      <span class="sr-name">${escapeHtml(name)}</span>
      <span class="sr-badge">${escapeHtml(exchange)}</span>
    </div>
  `;
}

function renderResults(items, hasMore){
  if(!items.length){ searchResults.innerHTML=`<div class="sr-empty">No results</div>`; return; }
  searchResults.innerHTML = items.map(resultTemplate).join("") + (hasMore ? `<div class="sr-more">Scroll for more</div>` : "");
  bindResultClicks();
}

function bindResultClicks(){
  searchResults.querySelectorAll(".sr-item").forEach(el=>{
    el.addEventListener("click", ()=>{
      selectSymbol(el.dataset.token, el.dataset.sym, el.dataset.name, el.dataset.exchange);
    });
  });
}

function escapeHtml(value){
  return String(value ?? "").replace(/[&<>"']/g, ch => ({
    "&":"&amp;",
    "<":"&lt;",
    ">":"&gt;",
    "\"":"&quot;",
    "'":"&#39;"
  }[ch]));
}

function escapeAttr(value){
  return escapeHtml(value).replace(/`/g, "&#96;");
}

async function selectSymbol(token, symbol, name, exchange="NSE"){
  closeSearch();
  const previousToken = currentToken;
  const previousExchange = currentExchange;
  const nextSymbol = symbol.replace("-EQ","");
  const nextExchange = String(exchange || "NSE").toUpperCase();

  if(sseSource){ sseSource.close(); sseSource=null; }
  saveIndicatorPrefs();
  clearClientMarketData();
  await clearServerMarketData(previousToken, previousExchange);

  currentToken  = token;
  currentSymbol = nextSymbol;
  currentExchange = nextExchange;
  ToolManager.activate(ToolManager.defaultTool);
  $("sym-badge").textContent = `${currentSymbol} - ${nextExchange}`;
  document.title = `${currentSymbol} - TradingAI`;
  LayoutManager.updateMeta();
  saveRecentSearch({ token, symbol, name, exchange: nextExchange });
  loadDrawings();
  restoreIndicatorPrefs();

  // Subscribe to live ticks for new token
  await fetch(`${BASE}/subscribe`, {
    method:"POST",
    headers:{"Content-Type":"application/json"},
    body: JSON.stringify({ token, exchange: nextExchange })
  }).catch(()=>{});

  const loaded = await loadCandles(token, currentTF, nextExchange, { useCache:false });
  if(loaded) connectSSE(token, currentTF);
}

// ════════════════════════════════════════════════════════════════
//  TIMEFRAME BUTTONS
// ════════════════════════════════════════════════════════════════
document.querySelectorAll(".interval-btn").forEach(btn=>{
  btn.addEventListener("click",()=>{
    document.querySelectorAll(".interval-btn").forEach(b=>b.classList.remove("active"));
    btn.classList.add("active");
    currentTF=btn.dataset.tf;
    ToolManager.activate(ToolManager.defaultTool);
    clearTradeAI();
    LayoutManager.updateMeta();
    loadDrawings();
    loadCandles(currentToken, currentTF, currentExchange).then(loaded=>{
      if(loaded) connectSSE(currentToken, currentTF);
    });
  });
});

// ════════════════════════════════════════════════════════════════
//  INDICATOR MANAGER
// ════════════════════════════════════════════════════════════════
function resizePanes(){
  chartMain?.applyOptions(paneSize("pane-main"));
  chartRSI ?.applyOptions(paneSize("pane-rsi"));
  chartMACD?.applyOptions(paneSize("pane-macd"));
  scheduleScaleAwareDrawings();
}

const PaneManager = {
  panes: {
    main:{ id:"main", visible:true, collapsed:false, height:70 },
    rsi:{ id:"rsi", visible:true, collapsed:false, height:15 },
    macd:{ id:"macd", visible:true, collapsed:false, height:15 }
  },
  init(){
    this.load();
    if(IndicatorManager?.items?.rsi) IndicatorManager.items.rsi.active = this.panes.rsi.visible;
    if(IndicatorManager?.items?.macd) IndicatorManager.items.macd.active = this.panes.macd.visible;
    document.querySelectorAll(".pane-action").forEach(btn=>{
      btn.addEventListener("click", evt=>{
        evt.stopPropagation();
        const { pane, action } = btn.dataset;
        if(action==="collapse") this.toggleCollapse(pane);
        if(action==="hide") IndicatorManager?.toggleIndicator(pane, false);
      });
    });
    document.querySelectorAll(".pane-splitter").forEach(splitter=>{
      splitter.addEventListener("pointerdown", evt=>this.startResize(evt, splitter.dataset.pane));
    });
    this.updateLayout();
  },
  load(){
    try {
      const saved = JSON.parse(localStorage.getItem("paneManager") || "{}");
      Object.entries(saved).forEach(([id,state])=>{
        if(this.panes[id]) this.panes[id] = { ...this.panes[id], ...state };
      });
    } catch(e){}
  },
  save(){
    localStorage.setItem("paneManager", JSON.stringify(this.panes));
  },
  showPane(id){
    if(!this.panes[id]) return;
    this.panes[id].visible = true;
    this.panes[id].collapsed = false;
    this.updateLayout();
  },
  hidePane(id){
    if(!this.panes[id]) return;
    this.panes[id].visible = false;
    this.updateLayout();
  },
  toggleCollapse(id){
    if(!this.panes[id] || !this.panes[id].visible) return;
    this.panes[id].collapsed = !this.panes[id].collapsed;
    this.updateLayout();
  },
  activeIndicatorPanes(){
    return ["rsi","macd"].filter(id=>this.panes[id].visible);
  },
  updateLayout(){
    const rsi = this.panes.rsi;
    const macd = this.panes.macd;
    const visible = this.activeIndicatorPanes();
    const collapsedPx = 24;
    const activeHeights = visible.reduce((sum,id)=>sum + (this.panes[id].collapsed ? 0 : this.panes[id].height), 0);
    const mainHeight = visible.length ? Math.max(30, 100 - activeHeights) : 100;

    $("pane-main").style.flex = `0 0 ${mainHeight}%`;
    this.applyPane("rsi", rsi, collapsedPx);
    this.applyPane("macd", macd, collapsedPx);
    $("split-rsi")?.classList.toggle("visible", rsi.visible);
    $("split-macd")?.classList.toggle("visible", macd.visible);
    this.save();
    setTimeout(resizePanes, 0);
  },
  applyPane(id, state, collapsedPx){
    const pane = $(`pane-${id}`);
    const chartHost = $(`chart-${id}`);
    const collapseBtn = document.querySelector(`.pane-action[data-pane="${id}"][data-action="collapse"]`);
    pane.classList.toggle("hidden-pane", !state.visible);
    pane.classList.toggle("collapsed", state.visible && state.collapsed);
    pane.style.flex = state.visible
      ? state.collapsed ? `0 0 ${collapsedPx}px` : `0 0 ${state.height}%`
      : "0 0 0";
    if(chartHost) chartHost.style.display = state.visible && !state.collapsed ? "block" : "none";
    if(collapseBtn) collapseBtn.textContent = state.collapsed ? ">" : "v";
  },
  startResize(evt, paneId){
    const pane = this.panes[paneId];
    if(!pane?.visible || pane.collapsed) return;
    evt.preventDefault();
    const splitter = evt.currentTarget;
    const startY = evt.clientY;
    const startHeight = pane.height;
    const wrapHeight = $("charts-wrap").clientHeight || 1;
    splitter.classList.add("dragging");
    const move = e=>{
      const deltaPct = (e.clientY - startY) / wrapHeight * 100;
      pane.height = Math.max(8, Math.min(45, startHeight - deltaPct));
      this.updateLayout();
    };
    const up = ()=>{
      splitter.classList.remove("dragging");
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      this.save();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up, { once:true });
  }
};

function updatePaneLayout(){
  PaneManager.updateLayout();
}

function settingInput(path, value, type="text", attrs=""){
  return `<input data-setting="${path}" type="${type}" value="${value}" ${attrs}>`;
}
function settingCheck(path, value){
  return `<input data-setting="${path}" type="checkbox" ${value?"checked":""}>`;
}
function settingSelect(path, value, options){
  return `<select data-setting="${path}">${options.map(o=>`<option value="${o}" ${o===value?"selected":""}>${o}</option>`).join("")}</select>`;
}
function settingsValue(settings, path){
  return path.split(".").reduce((o,k)=>o?.[k], settings);
}
function setSettingsValue(settings, path, value){
  const parts=path.split(".");
  const last=parts.pop();
  const target=parts.reduce((o,k)=>o[k]=o[k]||{}, settings);
  target[last]=value;
}
function renderVWAPSettingsModal(){
  const settings=vwapSettings();
  const sourceOptions=["Open","High","Low","Close","HL2","HLC3","OHLC4"];
  const anchorOptions=["Session","Week","Month","Quarter","Year","Decade","Century"];
  const tfRows=[["ONE_MINUTE","1m"],["THREE_MINUTE","3m"],["FIVE_MINUTE","5m"],["FIFTEEN_MINUTE","15m"],["ONE_HOUR","1h"],["FOUR_HOUR","4h"],["ONE_DAY","1D"],["ONE_WEEK","1W"],["ONE_MONTH","1M"]];
  return `<div class="settings-dialog" data-indicator="vwap">
    <div class="settings-head"><span>VWAP Session Settings</span><button class="settings-close" data-close="1">x</button></div>
    <div class="settings-tabs">
      <button class="settings-tab active" data-tab="inputs">Inputs</button>
      <button class="settings-tab" data-tab="style">Style</button>
      <button class="settings-tab" data-tab="visibility">Visibility</button>
    </div>
    <div class="settings-body">
      <div class="settings-page" data-page="inputs">
        <div class="settings-section"><div class="settings-section-title">VWAP Settings</div><div class="settings-grid">
          <label>Hide VWAP on 1D or Above</label>${settingCheck("inputs.hideOnDWM",settings.inputs.hideOnDWM)}
          <label>Anchor Period</label>${settingSelect("inputs.anchor",settings.inputs.anchor,anchorOptions)}
          <label>Source</label>${settingSelect("inputs.source",settings.inputs.source,sourceOptions)}
          <label>Offset</label>${settingInput("inputs.offset",settings.inputs.offset,"number",'step="1"')}
          <label>Bands Calculation</label>${settingSelect("inputs.calcMode",settings.inputs.calcMode,["Standard Deviation","Percentage"])}
        </div></div>
        <div class="settings-section"><div class="settings-section-title">Bands</div><div class="settings-grid">
          ${[1,2,3].map(n=>`<label>Band #${n}</label><div class="settings-inline">${settingCheck(`inputs.bands.${n}.enabled`,settings.inputs.bands[n].enabled)} <span>Enable</span> ${settingInput(`inputs.bands.${n}.mult`,settings.inputs.bands[n].mult,"number",'step="0.5" min="0"')} <span>Multiplier</span></div>`).join("")}
        </div></div>
      </div>
      <div class="settings-page" data-page="style" style="display:none">
        <div class="settings-section"><div class="settings-section-title">VWAP</div><div class="settings-grid">
          <label>Visible</label>${settingCheck("style.vwap.visible",settings.style.vwap.visible)}
          <label>Color</label>${settingInput("style.vwap.color",settings.style.vwap.color,"color")}
          <label>Line Width</label>${settingInput("style.vwap.width",settings.style.vwap.width,"number",'min="1" max="5"')}
          <label>Line Type</label>${settingSelect("style.vwap.type",settings.style.vwap.type,["line"])}
        </div></div>
        ${[1,2,3].map(n=>`<div class="settings-section"><div class="settings-section-title">Band #${n}</div><div class="settings-grid">
          <label>Upper Visible</label>${settingCheck(`style.bands.${n}.upper`,settings.style.bands[n].upper)}
          <label>Lower Visible</label>${settingCheck(`style.bands.${n}.lower`,settings.style.bands[n].lower)}
          <label>Color</label>${settingInput(`style.bands.${n}.color`,settings.style.bands[n].color,"color")}
          <label>Width</label>${settingInput(`style.bands.${n}.width`,settings.style.bands[n].width,"number",'min="1" max="5"')}
          <label>Fill Color</label>${settingInput(`style.bands.${n}.fill`,settings.style.bands[n].fill,"color")}
          <label>Transparency</label>${settingInput(`style.bands.${n}.transparency`,settings.style.bands[n].transparency,"number",'min="0" max="100"')}
        </div></div>`).join("")}
      </div>
      <div class="settings-page" data-page="visibility" style="display:none">
        <div class="settings-section"><div class="settings-section-title">Show On</div><div class="settings-grid">
          ${tfRows.map(([key,label])=>`<label>${label}</label>${settingCheck(`visibility.${key}`,settings.visibility[key] !== false)}`).join("")}
        </div></div>
        <div class="settings-section"><div class="settings-section-title">Status Line Options</div><div class="settings-grid">
          <label>Show values in status line</label>${settingCheck("status.showValues",settings.status.showValues)}
          <label>Show inputs in status line</label>${settingCheck("status.showInputs",settings.status.showInputs)}
          <label>Show labels on price scale</label>${settingCheck("status.showPriceLabels",settings.status.showPriceLabels)}
        </div></div>
      </div>
    </div>
    <div class="settings-foot"><button class="settings-btn" data-close="1">Cancel</button><button class="settings-btn primary" data-save="1">Save</button></div>
  </div>`;
}
function openIndicatorSettingsModal(id){
  const modal=$("indicator-settings-modal");
  if(!modal) return;
  if(id!=="vwap"){
    const item=IndicatorManager?.items?.[id];
    modal.innerHTML=`<div class="settings-dialog"><div class="settings-head"><span>${item?.name || "Indicator"} Settings</span><button class="settings-close" data-close="1">x</button></div><div class="settings-body"><div class="settings-section"><div class="settings-section-title">Settings</div><div style="color:var(--text2);font-size:12px">Settings panel is ready for this indicator architecture. Detailed controls will be added when this indicator is upgraded.</div></div></div><div class="settings-foot"><button class="settings-btn primary" data-close="1">Close</button></div></div>`;
    modal.classList.add("visible");
    modal.querySelectorAll("[data-close]").forEach(btn=>btn.onclick=()=>modal.classList.remove("visible"));
    return;
  }
  modal.innerHTML=renderVWAPSettingsModal();
  modal.classList.add("visible");
  modal.querySelectorAll(".settings-tab").forEach(tab=>tab.onclick=()=>{
    modal.querySelectorAll(".settings-tab").forEach(t=>t.classList.toggle("active",t===tab));
    modal.querySelectorAll(".settings-page").forEach(p=>p.style.display=p.dataset.page===tab.dataset.tab?"block":"none");
  });
  modal.querySelectorAll("[data-close]").forEach(btn=>btn.onclick=()=>modal.classList.remove("visible"));
  modal.querySelector("[data-save]").onclick=()=>{
    const next=clone(vwapSettings());
    modal.querySelectorAll("[data-setting]").forEach(el=>{
      let value=el.type==="checkbox" ? el.checked : el.value;
      if(el.type==="number") value=Number(value);
      setSettingsValue(next, el.dataset.setting, value);
    });
    IndicatorManager.saveSettings("vwap", next);
    modal.classList.remove("visible");
  };
}
function enhanceIndicatorManager(){
  const saved=savedIndicatorSettings();
  Object.entries(IndicatorManager.items).forEach(([id,item])=>{
    item.hidden=false;
    item.deleted=false;
    item.settings = id==="vwap" ? deepMerge(VWAP_DEFAULT_SETTINGS, saved.vwap) : (saved[id] || {});
    IndicatorLegendManager.addLegend(id,item.name,[]);
    IndicatorLegendManager.toggleLegend(id,!!item.active);
  });
  IndicatorManager.registerIndicator = function(id, def){ this.items[id]=def; IndicatorLegendManager.addLegend(id,def.name,[]); };
  IndicatorManager.showIndicator = function(id){
    const item=this.items[id]; if(!item || item.deleted) return;
    item.hidden=false; item.series().forEach(s=>s.applyOptions({visible:item.active}));
    if(id==="vwap") applyVWAPSeriesOptions();
    IndicatorLegendManager.setHidden(id,false);
    refreshIndicatorStatus(allCandles);
    scheduleScaleAwareDrawings();
  };
  IndicatorManager.hideIndicator = function(id){
    const item=this.items[id]; if(!item) return;
    item.hidden=true; item.series().forEach(s=>s.applyOptions({visible:false}));
    IndicatorLegendManager.setHidden(id,true);
    scheduleScaleAwareDrawings();
  };
  IndicatorManager.removeIndicator = function(id){
    const item=this.items[id]; if(!item) return;
    item.active=false; item.deleted=true; item.hidden=false;
    item.series().forEach(s=>{ s.setData?.([]); s.applyOptions?.({visible:false}); });
    if(id==="vwap") vwapMappedData=[];
    IndicatorLegendManager.removeLegend(id);
    saveIndicatorPrefs();
    renderIndicatorList();
    updatePaneLayout();
    scheduleScaleAwareDrawings();
  };
  IndicatorManager.openSettings = openIndicatorSettingsModal;
  IndicatorManager.saveSettings = function(id, settings){
    if(!this.items[id]) return;
    this.items[id].settings=settings;
    persistIndicatorSettings();
    if(id==="vwap"){ applyVWAPSeriesOptions(); refreshVWAP(); scheduleScaleAwareDrawings(); }
  };
  IndicatorManager.loadSettings = function(id){ return this.items[id]?.settings; };
  IndicatorManager.renderStatusLine = ()=>refreshIndicatorStatus(allCandles);
}

function setupIndicatorManager(){
  setupIndicatorLegendManager();
  IndicatorLegendManager.addLegend("vwap","VWAP Session",[]);
  IndicatorLegendManager.toggleLegend("vwap", false);
  IndicatorManager = {
    items: {
      ema20:{ name:"EMA 20", active:true, series:()=>[ema20Series].filter(Boolean) },
      ema50:{ name:"EMA 50", active:true, series:()=>[ema50Series].filter(Boolean) },
      rsi:{ name:"RSI 14", active:true, pane:"pane-rsi", series:()=>[rsiSeries].filter(Boolean) },
      macd:{ name:"MACD", active:true, pane:"pane-macd", series:()=>[macdLineSeries, macdSignalSeries, macdHistSeries].filter(Boolean) },
      vwap:{ name:"VWAP Session", active:false, series:()=>[vwapSeries, ...Object.values(vwapBandSeries)].filter(Boolean) },
      supertrend:{ name:"SuperTrend", active:false, future:true },
      atr:{ name:"ATR", active:false, future:true },
      adx:{ name:"ADX", active:false, future:true },
      bollinger:{ name:"Bollinger Bands", active:false, future:true },
      stochrsi:{ name:"Stochastic RSI", active:false, future:true },
      ichimoku:{ name:"Ichimoku", active:false, future:true },
      pivots:{ name:"Pivot Points", active:false, future:true },
      cci:{ name:"CCI", active:false, future:true },
      obv:{ name:"OBV", active:false, future:true },
      mfi:{ name:"MFI", active:false, future:true }
    },
    addIndicator(id){ this.toggleIndicator(id, true); },
    removeIndicator(id){ this.toggleIndicator(id, false); },
    toggleIndicator(id, force=null, options={}){
      const { persist=true, recalc=true } = options;
      const item=this.items[id];
      if(!item || item.future) return;
      if(item.deleted){
        item.deleted=false;
        item.hidden=false;
        IndicatorLegendManager.addLegend(id,item.name,[]);
      }
      item.active = force===null ? !item.active : force;
      item.hidden = false;
      if(id==="rsi"){
        createPane("rsi");
        item.active ? PaneManager.showPane("rsi") : PaneManager.hidePane("rsi");
      }
      if(id==="macd"){
        createPane("macd");
        item.active ? PaneManager.showPane("macd") : PaneManager.hidePane("macd");
      }
      item.series().forEach(s=>s.applyOptions({visible:item.active}));
      IndicatorLegendManager.toggleLegend(id,item.active);
      IndicatorLegendManager.setHidden(id,false);
      if(id==="vwap"){
        if(item.active){
          if(recalc) refreshVWAP();
        } else {
          vwapSeries.setData([]);
          Object.values(vwapBandSeries).forEach(s=>s.setData([]));
          vwapMappedData=[];
          IndicatorLegendManager.updateLegend("vwap",[]);
          scheduleScaleAwareDrawings();
        }
      }
      if((id==="rsi" || id==="macd") && item.active && allCandles.length) applyIndicators(allCandles);
      if(persist) saveIndicatorPrefs();
      ToolManager.activate(ToolManager.defaultTool);
      renderIndicatorList();
      updatePaneLayout();
      scheduleScaleAwareDrawings();
    }
  };
  enhanceIndicatorManager();

  $("btn-indicators").addEventListener("click",()=>{
    $("indicator-box").classList.toggle("visible");
    $("indicator-search").value="";
    renderIndicatorList();
    $("indicator-search").focus();
  });
  $("btn-tradeai")?.addEventListener("click", runTradeAI);
  $("indicator-search").addEventListener("input", renderIndicatorList);
  renderIndicatorList();
  PaneManager.init();
}

function renderIndicatorList(){
  const q=($("indicator-search")?.value || "").toUpperCase();
  $("indicator-list").innerHTML = Object.entries(IndicatorManager.items)
    .filter(([,it])=>it.name.toUpperCase().includes(q))
    .map(([id,it])=>`<div class="indicator-item ${it.active?"on":""}" data-id="${id}">
      <span>${it.name}</span><span>${it.future?"Soon":it.deleted?"Add":it.hidden?"Hidden":it.active?"On":"Off"}</span>
    </div>`).join("");
  $("indicator-list").querySelectorAll(".indicator-item").forEach(el=>{
    el.addEventListener("click",()=>IndicatorManager.toggleIndicator(el.dataset.id));
  });
}

// ════════════════════════════════════════════════════════════════
//  INIT
// ════════════════════════════════════════════════════════════════
async function init(){
  buildCharts();
  setupIndicatorManager();
  restoreIndicatorPrefs();
  loadDrawings();
  LayoutManager.init();

  const loaded = await loadCandles(currentToken, currentTF, currentExchange);
  await fetch(`${BASE}/startws`).catch(()=>{});
  if(loaded) connectSSE(currentToken, currentTF);
}

init();
